/**
 * Explicit -e fixture only; never loaded by rich-tools/index.ts.
 * Real Pi dispatcher + real shell/socket, deterministic in-process model.
 * All submitted patches are rejected WITHOUT touching their target files.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
const RECORD = "patch-bridge-spike";
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;

async function processContext(pid) {
  const base = `/proc/${pid}`;
  const status = await fs.readFile(`${base}/status`, "utf8");
  const fields = ["Uid", "Gid", "Groups", "CapEff", "NoNewPrivs", "Seccomp", "Seccomp_filters"];
  const security = Object.fromEntries(fields.map((key) => [
    key, status.match(new RegExp(`^${key}:\\s*(.*)$`, "m"))?.[1]?.trim() ?? "",
  ]));
  const namespaces = Object.fromEntries(await Promise.all(
    ["user", "mnt", "pid"].map(async (name) => [name, await fs.readlink(`${base}/ns/${name}`)]),
  ));
  const root = await fs.stat(`${base}/root`);
  return { security, namespaces, root: `${root.dev}:${root.ino}` };
}

export default function (pi) {
  const root = process.env.SPIKE_ROOT;
  const scenario = process.env.SPIKE_SCENARIO;
  assert(root && scenario, "This fixture must be launched by the isolated spike runner");
  assert(process.versions.bun, "Must run inside the installed standalone Pi");
  const generation = randomBytes(16).toString("hex");
  const socketPath = path.join(root, "bridge.sock");
  const reportPath = path.join(root, `${scenario}.json`);
  const invocations = new Map();
  const byCall = new Map();
  const connections = new Set();
  const observations = [];
  const starts = [];
  const ends = [];
  let server;
  let native;
  let baseline;
  let round = 0;
  let rendezvousRelease;
  const rendezvous = new Promise((resolve) => { rendezvousRelease = resolve; });
  let arrivals = 0;

  const record = (data) => pi.appendEntry(RECORD, data);
  const receipts = () => [...byCall.values()].flatMap((inv) => inv.receipts);
  const renderReceipt = (receipt) =>
    new Text(`${receipt.origin.toolCallId}: ${receipt.mutation.outcome}`, 0, 0);
  pi.registerEntryRenderer(RECORD, (entry) => {
    const data = entry.data;
    return data.phase === "settled" ? renderReceipt(data.receipt) : new Text("", 0, 0);
  });

  async function serve(socket, line) {
    const request = JSON.parse(line);
    const inv = invocations.get(request.capability);
    if (!inv?.active) throw new Error("unknown or revoked capability");
    // A Bun/Node compatibility implementation detail, deliberately tested here.
    const fd = socket._handle?.fd;
    assert(Number.isInteger(fd) && fd >= 0, "Bun net.Socket does not expose a usable fd");
    const pid = new Int32Array(1), uid = new Uint32Array(1), gid = new Uint32Array(1);
    const error = native.symbols.spike_peer(fd, ptr(pid), ptr(uid), ptr(gid));
    assert.equal(error, 0, "SO_PEERCRED failed");
    const peer = { pid: pid[0], uid: uid[0], gid: gid[0] };
    assert.equal(peer.uid, process.getuid());
    assert.equal(peer.gid, process.getgid());
    const context = await processContext(peer.pid);
    if (JSON.stringify(context) !== JSON.stringify(baseline)) {
      observations.push({ kind: "context-rejected", peer, context });
      throw new Error("execution context mismatch");
    }
    const cwd = await fs.readlink(`/proc/${peer.pid}/cwd`);
    assert([root, path.join(root, "nested")].includes(cwd), "unexpected probe cwd");
    assert(!cwd.endsWith(" (deleted)"));
    if (!inv.active || inv.controller.signal.aborted) throw new Error("revoked capability");
    const identity = {
      operationId: request.operationId,
      sessionGeneration: generation,
      origin: { kind: "bash", toolCallId: inv.id },
      cwd,
      patchHash: `sha256:${createHash("sha256").update(request.patch).digest("hex")}`,
    };
    const startedAt = Date.now();
    record({ version: 1, phase: "started", identity, startedAt });
    observations.push({
      kind: "request", parent: inv.id, peer, cwd,
      claimedPid: request.claimedPid, claimedCwd: request.claimedCwd,
      activeParents: [...byCall.values()].filter((item) => item.active).map((item) => item.id),
    });
    inv.update?.({ content: [{ type: "text", text: `probe received: ${inv.id}` }], details: { spikeProgress: inv.id } });

    if (request.mode === "rendezvous") {
      if (++arrivals === 2) rendezvousRelease();
      let timer;
      try {
        await Promise.race([
          rendezvous,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("parallel rendezvous timed out")), 4_000);
          }),
        ]);
      } finally { clearTimeout(timer); }
    }
    if (request.mode === "hold") {
      inv.enteredHold = true;
      if (scenario === "abort") {
        // Exercise Pi's actual abort path, not just a private controller.
        setTimeout(() => inv.ctx.abort(), 30);
      }
      try {
        await delay(5_000, undefined, { signal: inv.controller.signal });
      } catch (error) {
        if (!inv.controller.signal.aborted) throw error;
      }
    }
    const receipt = {
      ...identity, version: 1, startedAt, settledAt: Date.now(),
      mutation: { outcome: "rejected", results: [], explanation: "Stage-1 probe: mutation disabled" },
      formatting: { status: "skipped", explanation: "Stage-1 probe" },
      diagnostics: { status: "skipped", explanation: "Stage-1 probe" },
      interruptedBy: inv.interruptedBy,
      warnings: [],
    };
    inv.receipts.push(receipt);
    record({ version: 1, phase: "settled", receipt });
    if (!socket.destroyed) socket.end(`${JSON.stringify({ accepted: true, peer, cwd, receipt })}\n`);
  }

  pi.on("session_start", async (_event, ctx) => {
    baseline = await processContext(process.pid);
    if (scenario === "restore") {
      const records = ctx.sessionManager.getBranch()
        .filter((entry) => entry.type === "custom" && entry.customType === RECORD)
        .map((entry) => entry.data);
      const settled = records.filter((item) => item.phase === "settled");
      assert(settled.length > 0, "No child receipts restored");
      const lines = settled.flatMap((item) => renderReceipt(item.receipt).render(80));
      await fs.writeFile(reportPath, JSON.stringify({ restored: settled, rendered: lines }));
      return;
    }
    assert.equal(baseline.security.NoNewPrivs, "0", "Run this probe from an unrestricted local session");
    native = dlopen(process.env.SPIKE_PEER_LIBRARY, {
      spike_peer: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    });
    server = net.createServer((socket) => {
      connections.add(socket);
      socket.setEncoding("utf8");
      socket.setTimeout(8_000, () => socket.destroy());
      let buffer = "";
      let handled = false;
      socket.on("error", () => {});
      socket.on("close", () => connections.delete(socket));
      socket.on("data", (chunk) => {
        if (handled) return;
        buffer += chunk;
        if (Buffer.byteLength(buffer) > 16_384) { socket.destroy(); return; }
        if (!buffer.includes("\n")) return;
        handled = true;
        const line = buffer.slice(0, buffer.indexOf("\n"));
        // Track every accepted callback before it can await. Parent finalization
        // drains these promises; socket loss does not discard operation state.
        let inv;
        try { inv = invocations.get(JSON.parse(line).capability); } catch {}
        const pending = serve(socket, line).catch((error) => {
          observations.push({ kind: "request-error", message: String(error) });
          if (!socket.destroyed) socket.end(`${JSON.stringify({ accepted: false, error: String(error) })}\n`);
        });
        inv?.pending.add(pending);
        void pending.finally(() => inv?.pending.delete(pending));
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    await fs.chmod(socketPath, 0o600);
  });

  pi.registerTool({
    ...createBashTool(root),
    async execute(id, params, signal, update, ctx) {
      const capability = randomBytes(24).toString("hex");
      const controller = new AbortController();
      const inv = {
        id, capability, controller, active: true, receipts: [], pending: new Set(),
        ctx, update, enteredHold: false, interruptedBy: undefined,
      };
      invocations.set(capability, inv);
      byCall.set(id, inv);
      const abort = () => {
        inv.interruptedBy = "abort";
        controller.abort();
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      const timer = scenario === "deadline" ? setTimeout(() => {
        inv.interruptedBy = "deadline";
        controller.abort();
      }, 600) : undefined;
      const bash = createBashTool(root, {
        spawnHook: ({ command, cwd, env }) => ({
          command, cwd,
          env: { ...env, SPIKE_SOCKET: socketPath, SPIKE_CAPABILITY: capability },
        }),
      });
      try {
        return await bash.execute(id, params, controller.signal, update, ctx);
      } finally {
        inv.active = false;
        observations.push({
          kind: "bash-finally", parent: id, incomingAborted: signal?.aborted ?? false,
          operationAborted: controller.signal.aborted, enteredHold: inv.enteredHold,
        });
        if (!controller.signal.aborted) {
          inv.interruptedBy = "parent-exit";
          controller.abort();
        }
        await Promise.all([...inv.pending]);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        // Verify revocation while the server is still alive.
        if (scenario === "parallel") {
          const response = await new Promise((resolve, reject) => {
            const late = net.createConnection(socketPath);
            let text = "";
            late.setEncoding("utf8");
            late.setTimeout(1_000, () => late.destroy(new Error("late probe timeout")));
            late.on("connect", () => late.write(`${JSON.stringify({ capability })}\n`));
            late.on("data", (chunk) => { text += chunk; });
            late.on("end", () => resolve(text));
            late.on("error", reject);
          });
          assert.equal(JSON.parse(response).accepted, false);
        }
        invocations.delete(capability);
      }
    },
  });
  // Prove that we merge, rather than replace, another result handler's details.
  pi.on("tool_result", (event) => event.toolName === "bash"
    ? { details: { ...event.details, previousHandler: "preserved" } } : undefined);
  pi.on("tool_result", (event) => {
    if (event.toolName !== "bash") return;
    const inv = byCall.get(event.toolCallId);
    assert(inv);
    assert.equal(inv.pending.size, 0, "Bash finalized before child work settled");
    observations.push({ kind: "tool-result", parent: inv.id, isError: event.isError });
    return {
      content: [...event.content, { type: "text", text: `probe receipts: ${inv.receipts.length}` }],
      details: { ...event.details, patchBridgeSpike: { receipts: inv.receipts } },
    };
  });
  pi.on("tool_execution_start", (event) => { starts.push(event.toolCallId); });
  pi.on("tool_execution_end", (event) => { ends.push(event.toolCallId); });
  pi.on("agent_end", async (_event, ctx) => {
    if (scenario === "restore") return;
    await fs.writeFile(reportPath, JSON.stringify({
      runtime: { bun: process.versions.bun, execPath: process.execPath },
      baseline, observations, starts, ends, receipts: receipts(),
      entries: ctx.sessionManager.getBranch(),
    }, null, 2));
  });
  pi.on("session_shutdown", async () => {
    for (const inv of invocations.values()) {
      inv.active = false;
      inv.interruptedBy = "shutdown";
      inv.controller.abort();
    }
    await Promise.all([...invocations.values()].flatMap((inv) => [...inv.pending]));
    for (const socket of connections) socket.destroy();
    if (server) await new Promise((resolve) => server.close(() => resolve()));
    native?.close();
    await fs.rm(socketPath, { force: true });
  });

  const client = `${quote(process.env.SPIKE_NODE)} ${quote(process.env.SPIKE_CLIENT)}`;
  const calls = scenario === "parallel"
    ? [
        ["alpha", `cd nested && ${client} rendezvous`, undefined],
        ["beta", `${client} rendezvous; exit 17`, undefined],
        ["restricted", `${quote(process.env.SPIKE_RESTRICT_LAUNCHER)} ${client} restricted`, undefined],
        ["bad-token", `${client} bad-token`, undefined],
      ]
    : scenario === "restore" ? [] : [
        [scenario, `${client} hold`, scenario === "timeout" ? 0.6 : undefined],
      ];
  pi.registerProvider("patch-bridge-spike", {
    baseUrl: "http://invalid.invalid", apiKey: "test-only", api: "spike",
    models: [{
      id: "deterministic", name: "Deterministic bridge probe", reasoning: false,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000, maxTokens: 4_096,
    }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const content = round++ === 0 ? calls.map(([id, command, timeout]) => ({
        type: "toolCall", id, name: "bash",
        arguments: { command, ...(timeout === undefined ? {} : { timeout }) },
      })) : [];
      const message = {
        role: "assistant", content: content.length ? content : [{ type: "text", text: "probe complete" }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: content.length ? "toolUse" : "stop", timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: message });
      content.forEach((toolCall, contentIndex) => {
        stream.push({ type: "toolcall_start", contentIndex, partial: message });
        stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
      });
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
}
