import { randomBytes, randomUUID, createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { executePatchOperation } from "../patch-operation.ts";
import { executeEditOperation } from "../edit-operation.ts";
import type { ManagedMutationOptions } from "../managed-mutation.ts";
import type { QueueLease } from "../apply.ts";
import { patchToolResult } from "../patch-tool-result.ts";
import { skippedPatchFeedback, type PatchFeedbackParticipant } from "../patch-feedback.ts";
import { patchMutationExitCode, type BridgeTool, type PatchOperationReceipt, type PatchOperationResult, type PatchOperationRecord } from "../patch-operation-contract.ts";
import { buildPatchReceipt, MAX_INVOCATION_EVIDENCE_BYTES } from "./records.ts";
import { loadPeerProbe, type PeerProbe } from "./peer.ts";
import {
  VERSION, MAX_FRAME_BYTES, MAX_RESPONSE_BYTES, SOCKET_ENV, CAPABILITY_ENV, BIN_ENV,
  TOOL_GATES, parseRequest, parseEditFiles, boundedText, type PatchBridgeRequest,
} from "./protocol.ts";

const MAX_CONNECTIONS = 32;
const MAX_INVOCATIONS = 16;
const MAX_IN_FLIGHT = 8;
const MAX_INVOCATION_IN_FLIGHT = 4;
const MAX_REQUESTS = 32;
const MAX_INVOCATION_PATCH_BYTES = 2 * 1024 * 1024;
const OPERATION_TIMEOUT_MS = 60_000;
const LIMITS = { maxOperations: 128, maxFileBytes: 2 * 1024 * 1024, maxTotalFileBytes: 8 * 1024 * 1024 };

type Run = (options: ManagedMutationOptions) => Promise<PatchOperationResult>;

/** Parsed at admission, so bad input is a usage error and nothing runs. */
const TOOLS: Record<BridgeTool, { noun: string; prepare(input: string): Run }> = {
  apply_patch: { noun: "Patch", prepare: (input) => (options) => executePatchOperation({ ...options, input: { patch: input } }) },
  apply_edit: {
    noun: "Edit",
    prepare(input) {
      const files = parseEditFiles(input);
      return (options) => executeEditOperation({ ...options, files });
    },
  },
};

type Interruption = PatchOperationReceipt["interruptedBy"];
export interface BridgeInvocation {
  id: string;
  capability: string;
  controller: AbortController;
  active: boolean;
  interruptedBy?: Interruption;
  receipts: PatchOperationReceipt[];
  requests: Map<string, { hash: string; cwd: string; result: Promise<Reply> }>;
  pending: Set<Promise<unknown>>;
  patchBytes: number;
  /** Without a tool: may this invocation use any bridge executable at all. */
  allowed(tool?: BridgeTool): boolean;
  feedback(): PatchFeedbackParticipant | undefined;
  progress?(message: string, operationId?: string): void;
  /** Started persistence must succeed before execution. Settled failures never undo edits. */
  record?(record: PatchOperationRecord): void;
  evidenceBudget: { bytes: number };
  /** Queues the parent holds for its declared files, lent to its children. */
  lease?: QueueLease;
}

interface Reply {
  version: number;
  ok: true;
  requestId: string;
  exitCode: number;
  text: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Explicitly trusted local capability, NOT a sandbox-preserving RPC service. */
export class PatchBridgeServer {
  readonly generation = randomUUID();
  private readonly invocations = new Map<string, BridgeInvocation>();
  private readonly sockets = new Set<net.Socket>();
  private server?: net.Server;
  private peer?: PeerProbe;
  private directory?: string;
  private starting?: Promise<void>;
  private closing = false;
  private inFlight = 0;

  private readonly peerLoader: typeof loadPeerProbe;

  constructor(peerLoader: typeof loadPeerProbe = loadPeerProbe) {
    this.peerLoader = peerLoader;
  }

  private async start(): Promise<void> {
    if (this.closing) throw new Error("Patch bridge is shutting down.");
    return this.starting ??= this.initialize();
  }

  private async initialize(): Promise<void> {
    const directory = await fs.mkdtemp("/tmp/pi-patch-bridge-");
    this.directory = directory;
    try {
      await fs.chmod(directory, 0o700);
      await fs.access("/usr/bin/node", fs.constants.X_OK);
      this.peer = await this.peerLoader(directory);
      const bin = path.join(directory, "bin");
      await fs.mkdir(bin, { mode: 0o700 });
      for (const name of Object.keys(TOOLS)) {
        const client = fileURLToPath(new URL(`../../bin/${name}.mjs`, import.meta.url));
        const quoted = `'${client.replaceAll("'", "'\\''")}'`;
        await fs.writeFile(path.join(bin, name), `#!/bin/sh\nexec /usr/bin/node ${quoted} "$@"\n`, { mode: 0o700 });
      }
      this.server = net.createServer((socket) => this.accept(socket));
      // Errors during listen reject startup. Later server errors revoke authority.
      this.server.on("error", () => {
        for (const inv of this.invocations.values()) this.cancel(inv, "shutdown");
      });
      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject);
        this.server!.listen(path.join(directory, "bridge.sock"), () => {
          this.server!.off("error", reject);
          resolve();
        });
      });
      await fs.chmod(path.join(directory, "bridge.sock"), 0o600);
    } catch (error) {
      this.server?.close();
      this.peer?.close();
      this.peer = undefined;
      await fs.rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async open(options: Pick<BridgeInvocation, "id" | "allowed" | "feedback" | "progress" | "record">): Promise<BridgeInvocation> {
    if (!options.id || Buffer.byteLength(options.id) > 512) throw new Error("Invalid patch bridge parent call ID.");
    await this.start();
    if (this.closing || !options.allowed()) throw new Error("Patch bridge authority unavailable.");
    if (this.invocations.size >= MAX_INVOCATIONS) throw new Error("Too many active patch bridge invocations.");
    const inv = this.detached(options);
    inv.capability = randomBytes(32).toString("hex");
    inv.active = true;
    this.invocations.set(inv.capability, inv);
    return inv;
  }

  /**
   * Receipts, cancellation and lifetime without socket admission: a Bash call
   * that declares files while the bridge is off. Never pass it to environment().
   */
  detached(options: Pick<BridgeInvocation, "id" | "allowed" | "feedback" | "progress" | "record">): BridgeInvocation {
    return {
      ...options, capability: "", active: false,
      controller: new AbortController(), receipts: [], requests: new Map(), pending: new Set(), patchBytes: 0,
      evidenceBudget: { bytes: MAX_INVOCATION_EVIDENCE_BYTES },
    };
  }

  environment(inv: BridgeInvocation): Record<string, string> {
    return {
      [SOCKET_ENV]: path.join(this.directory!, "bridge.sock"),
      [CAPABILITY_ENV]: inv.capability,
      [BIN_ENV]: path.join(this.directory!, "bin"),
    };
  }

  cancel(inv: BridgeInvocation, reason: Interruption): void {
    inv.active = false;
    if (!inv.controller.signal.aborted) {
      inv.interruptedBy = reason;
      inv.controller.abort();
    }
  }

  async finish(inv: BridgeInvocation, reason: Interruption = "parent-exit"): Promise<void> {
    this.cancel(inv, reason);
    // Admission registers pending callbacks synchronously before their first
    // await. Revocation above prevents new callbacks joining this invocation.
    await Promise.allSettled([...inv.pending]);
    this.invocations.delete(inv.capability);
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.starting?.catch(() => {});
    await Promise.all([...this.invocations.values()].map((inv) => this.finish(inv, "shutdown")));
    for (const socket of this.sockets) socket.destroy();
    if (this.server?.listening) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.peer?.close();
    this.peer = undefined;
    if (this.directory) await fs.rm(this.directory, { recursive: true, force: true });
  }

  private send(socket: net.Socket, reply: Reply | { version: number; ok: false; error: string }): void {
    if (socket.destroyed) return;
    const frame = `${JSON.stringify(reply)}\n`;
    if (Buffer.byteLength(frame) > MAX_RESPONSE_BYTES) { socket.destroy(); return; }
    socket.setTimeout(5_000, () => socket.destroy());
    socket.end(frame);
  }

  private accept(socket: net.Socket): void {
    socket.on("error", () => {});
    if (this.closing || this.sockets.size >= MAX_CONNECTIONS) { socket.destroy(); return; }
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.setTimeout(5_000, () => socket.destroy());
    let peer: ReturnType<PeerProbe["capture"]>;
    try { peer = this.peer!.capture(socket); }
    catch (error) {
      this.send(socket, { version: VERSION, ok: false, error: boundedText(errorText(error), 1024) });
      return;
    }
    // Fixed backing storage bounds fragment overhead too; a slow client cannot
    // accumulate millions of separately allocated one-byte Buffer objects.
    let buffer = Buffer.allocUnsafe(MAX_FRAME_BYTES);
    let size = 0, handled = false;
    const admissionTimer = setTimeout(() => socket.destroy(), 5_000);
    socket.once("close", () => clearTimeout(admissionTimer));
    socket.on("data", (chunk: Buffer) => {
      if (handled) return;
      if (size + chunk.length > MAX_FRAME_BYTES) { socket.destroy(); return; }
      chunk.copy(buffer, size);
      size += chunk.length;
      if (!chunk.includes(10)) return;
      handled = true;
      clearTimeout(admissionTimer);
      try {
        const request = parseRequest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size))));
        buffer = Buffer.alloc(0);
        const inv = this.invocations.get(request.capability);
        if (!inv?.active || !inv.allowed()) throw new Error("Unknown, revoked, or disabled patch bridge capability.");
        if (!inv.allowed(request.tool)) throw new Error(`${request.tool} needs the ${TOOL_GATES[request.tool]} tool to be active.`);
        const run = TOOLS[request.tool].prepare(request.input);
        if (inv.pending.size >= MAX_INVOCATION_IN_FLIGHT || this.inFlight >= MAX_IN_FLIGHT) {
          throw new Error("Patch bridge request queue is full.");
        }
        socket.setTimeout(0);
        this.inFlight++;
        const pending = this.serve(inv, request, run, peer)
          .then((reply) => this.send(socket, reply), (error) => {
            this.send(socket, { version: VERSION, ok: false, error: boundedText(errorText(error), 1024) });
          })
          .finally(() => {
            inv.pending.delete(pending);
            this.inFlight--;
          });
        inv.pending.add(pending);
      } catch (error) {
        buffer = Buffer.alloc(0);
        this.send(socket, { version: VERSION, ok: false, error: boundedText(errorText(error), 1024) });
      }
    });
  }

  private async serve(
    inv: BridgeInvocation, request: PatchBridgeRequest, run: Run, peer: ReturnType<PeerProbe["capture"]>,
  ): Promise<Reply> {
    const cwd = await peer.cwd();
    if (Buffer.byteLength(cwd) > 16 * 1024) throw new Error("Patch bridge cwd exceeds the receipt identity limit.");
    const { tool, input } = request;
    const hash = createHash("sha256").update(input).digest("hex");
    if (!inv.active || !inv.allowed(tool)) throw new Error("Patch bridge capability revoked before admission.");
    const previous = inv.requests.get(request.requestId);
    if (previous) {
      if (previous.hash !== `${tool}:${hash}` || previous.cwd !== cwd) throw new Error("Request ID reused with different input or cwd.");
      return previous.result;
    }
    if (inv.requests.size >= MAX_REQUESTS || inv.patchBytes + Buffer.byteLength(input) > MAX_INVOCATION_PATCH_BYTES) {
      throw new Error("Patch bridge invocation request budget exhausted.");
    }
    inv.patchBytes += Buffer.byteLength(input);
    const result = this.execute(inv, request, run, cwd, hash);
    inv.requests.set(request.requestId, { hash: `${tool}:${hash}`, cwd, result });
    return result;
  }

  private async execute(inv: BridgeInvocation, request: PatchBridgeRequest, run: Run, cwd: string, hash: string): Promise<Reply> {
    const startedAt = Date.now();
    const { tool } = request;
    const { noun } = TOOLS[tool];
    const identity = {
      operationId: `${inv.id}:${request.requestId}`, sessionGeneration: this.generation,
      origin: { kind: "bash" as const, toolCallId: inv.id }, cwd,
      patchHash: `sha256:${hash}` as const, tool,
    };
    // Failure here is an admission error, not an unknown filesystem mutation.
    inv.record?.({ version: 1, phase: "started", identity, startedAt });
    const controller = new AbortController();
    let interruption: Interruption;
    const abort = () => { interruption = inv.interruptedBy; controller.abort(); };
    inv.controller.signal.addEventListener("abort", abort, { once: true });
    if (inv.controller.signal.aborted) abort();
    const timer = setTimeout(() => {
      interruption = "deadline";
      controller.abort();
    }, OPERATION_TIMEOUT_MS);
    let operation: PatchOperationResult;
    try {
      if (!inv.active || !inv.allowed(tool)) throw new Error("Patch bridge capability revoked before execution.");
      const feedback = inv.feedback();
      // Participant preparation can run arbitrary extension code. Check again.
      if (!inv.active || !inv.allowed(tool)) throw new Error("Patch bridge capability revoked before execution.");
      operation = await run({
        cwd, signal: controller.signal,
        operationId: `${inv.id}:${request.requestId}`, feedback, limits: LIMITS,
        capturePreview: true, lease: inv.lease,
        authorize: () => {
          if (!inv.active || !inv.allowed(tool)) throw new Error("Patch bridge capability revoked before mutation.");
        },
        onProgress: (message) => inv.progress?.(boundedText(message, 512), identity.operationId),
      });
    } catch (error) {
      // executePatchOperation contains mutation failures. This catch normally
      // handles admission/discovery failures, but never asserts no writes.
      operation = {
        mutation: { outcome: "unknown", results: [], explanation: errorText(error) },
        fuzz: 0, warnings: [], feedback: skippedPatchFeedback("Bridge operation failed."),
      };
    } finally {
      clearTimeout(timer);
      inv.controller.signal.removeEventListener("abort", abort);
    }
    // Once started, never answer ok:false: the client reads that as "nothing ran".
    try {
      if (controller.signal.aborted) operation.interruptedBy = interruption ?? "abort";
      const receipt = buildPatchReceipt(operation, identity, startedAt, inv.evidenceBudget);
      inv.receipts.push(receipt);
      try { inv.record?.({ version: 1, phase: "settled", receipt }); }
      catch {
        receipt.warnings.push("Terminal operation record could not be saved; retain this result and inspect files before retrying.");
      }
      try { inv.progress?.(`${noun} ${receipt.operationId}: ${receipt.mutation.outcome}`, identity.operationId); } catch {}
      return {
        version: VERSION, ok: true, requestId: request.requestId,
        exitCode: patchMutationExitCode(operation.mutation.outcome),
        text: boundedText([
          `${noun} ${receipt.operationId}: ${operation.mutation.outcome}`,
          ...patchToolResult(operation, noun).content.map((block) => block.text),
          operation.interruptedBy ? `Interrupted by ${operation.interruptedBy}; mutation outcome above remains authoritative.` : "",
          ...receipt.warnings,
        ].filter(Boolean).join("\n")),
      };
    } catch (error) {
      return {
        version: VERSION, ok: true, requestId: request.requestId, exitCode: 1,
        text: boundedText(`${noun} ${identity.operationId}: outcome unknown after a bridge error: ${errorText(error)}\n` +
          "Inspect the files before retrying."),
      };
    }
  }
}
