import fs from "node:fs";
import path from "node:path";
import { WorkflowRunDatabase } from "../persistence/run-database.js";
import { readAdmittedWorkflowInvocationSnapshot, reviewedWorkflowFromInvocationSnapshot } from "../persistence/admitted-workflow-invocation.js";
import { WorkflowArtifactStore } from "../artifacts/store.js";
import { WorkflowControlAuthorityRegistry } from "./control-authority.js";
import { WorkflowLaunchAuthority } from "./launch-authority.js";
import { WorkflowExecutableRuntime } from "./executable-runtime.js";
import { WorkflowProductionAgentExecutor } from "./production-effects.js";
import { AgentProtocolServer } from "../agents/sdk-protocol-server.js";
import { parseAgentProtocolClientMessage } from "../agents/sdk-protocol.js";
import { sdkAgentWorkerDescriptor } from "../agents/sdk-descriptor.js";
import type { AgentEvent, AgentExecutionResult, AgentExecutor } from "../agents/executor.js";
import type { WorkflowAgentEffectExecutor, WorkflowCommandEffectExecutor, WorkflowStaticEffectResources } from "./effect-adapters.js";
import type { WorkflowSemanticEngineOptions } from "./semantic-engine.js";
import type { PrivateCheckpointReceipt } from "./private-workspace.js";
import type { PrivateAgentAssociation, PrivateSemanticResult } from "./private-semantic.js";
import { finalizePrivateAgentCompletion } from "./private-agent-finalizer.js";
import { assertAgentCheckpoint, agentCheckpoint } from "../evidence/agent-checkpoint.js";
import { readAgentEvidenceBoundary, type PrivateJoinedWorkspaceEvidence } from "../evidence/agent-evidence.js";
import { PrivateMailbox, privateEntryHandshake, privateMailboxClient } from "./private-mailbox.js";
import { sha256 } from "../utils/hashes.js";
import type { JsonObject, JsonValue } from "../types.js";
import { privateExperimentAdapters } from "./private-experiment-adapters.js";
import { buildPrivateRunReport, type PrivateRunReport } from "./private-run-report.js";
import { writePrivateLivePresentation } from "./private-live-presentation.js";
import { privateStopControl } from "./private-control-stop.js";
import { WORKER_UID } from "./identities.js";
import { DIR } from "./held.js";

type AgentRequest = Parameters<WorkflowAgentEffectExecutor["execute"]>[0];
type CommandRequest = Parameters<WorkflowCommandEffectExecutor["execute"]>[0];
type StructureExecutor = NonNullable<WorkflowSemanticEngineOptions["workspaceStructure"]>;
type Rpc = ReturnType<typeof privateMailboxClient>;

/** What the owner returns for `acquire`. */
interface Slot {
  ordinal: number;
  objectName: string;
  joinedWorkspaces: PrivateJoinedWorkspaceEvidence[];
}

/** One live, unprivileged semantic coordinator. SDKs execute elsewhere, with
 * separate state roots and namespaces. SDK completion never suspends the run;
 * it returns here only after native drain and a held private capture. */
export async function main() {
  const config = await privateEntryHandshake("Private scoped control");
  const control = await fs.promises.open("/state/control", DIR);
  const rpc = privateMailboxClient(new PrivateMailbox(control, WORKER_UID),
    { notify: ordinal => fs.writeSync(1, JSON.stringify({ stage: "request", ordinal }) + "\n") });
  const database = WorkflowRunDatabase.open(path.join(config.runDirectory, "run.sqlite"));
  const scoped = new ScopedControl(config, rpc, database);
  let failure: unknown;
  try {
    const result = await scoped.run();
    fs.writeSync(1, JSON.stringify({ stage: "outcome", result }) + "\n");
  } catch (error) { failure = error; throw error; }
  finally {
    const errors: unknown[] = [];
    try { await scoped.close(); } catch (error) { errors.push(error); }
    try { database.close(); } catch (error) { errors.push(error); }
    try { await control.close(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(
      [...(failure === undefined ? [] : [failure]), ...errors], "Private scoped control cleanup failed");
  }
}

class ScopedControl {
  private readonly runDirectory: string;
  private readonly artifacts: WorkflowArtifactStore;
  private readonly record: ReturnType<WorkflowRunDatabase["readRun"]>;
  private readonly outputs = new Map<string, string>();
  private readonly slots = new Map<string, Slot>();
  private readonly research = new Map<string, { mailbox: PrivateMailbox; ordinal: number; bindingHash: string }>();
  private readonly captures = new Map<string, PrivateCheckpointReceipt>();
  private readonly physicalScopes: Set<string>;
  private readonly finalized: PrivateAgentAssociation[] = [];
  /** A graceful stop arrives as the answer to one long-lived request. */
  private readonly stopping: ReturnType<typeof privateStopControl>;
  private readonly stopWait = new AbortController();
  private protocol?: AgentProtocolServer;

  constructor(private readonly config: Record<string, any>, private readonly rpc: Rpc,
    private readonly database: WorkflowRunDatabase) {
    this.runDirectory = config.runDirectory;
    this.artifacts = new WorkflowArtifactStore(this.runDirectory, database);
    this.record = database.readRun();
    this.physicalScopes = new Set([this.record.rootScopeId]);
    this.stopping = privateStopControl(database);
  }

  async run(): Promise<PrivateSemanticResult> {
    const { database, runDirectory, rpc } = this;
    const run = this.record;
    database.validateIntegrity();
    if (run.runId !== this.config.runId || run.status !== "queued" || database.hasAgentCompletion()) {
      throw new Error(`Private scoped control cannot resume or relaunch run ${run.runId} (status ${run.status})`);
    }
    void rpc({ kind: "stop-wait" }, this.stopWait.signal).then(() => this.stopping.stop())
      .catch(() => { /* control ended first */ });
    const snapshot = await readAdmittedWorkflowInvocationSnapshot(runDirectory);
    const workflow = reviewedWorkflowFromInvocationSnapshot(snapshot);
    const resources = JSON.parse(await fs.promises.readFile(path.join(runDirectory, "context/static-resources.json"), "utf8")) as WorkflowStaticEffectResources;
    const authority = new WorkflowControlAuthorityRegistry(run.runId);
    this.protocol = new AgentProtocolServer(runDirectory, database, this.artifacts, {
      outputRoot: executionId => {
        const root = this.outputs.get(executionId);
        if (!root) throw new Error(`Private SDK execution ${executionId} lacks issued output storage`);
        return root;
      },
      mediatedTools: { execute: request => this.webSearch(request), async cancel() {} },
    });
    const runtime = new WorkflowExecutableRuntime({
      workflow, invocation: snapshot, database, artifacts: this.artifacts, authority, resources,
      agent: { execute: request => this.executeAgent(request) },
      command: { execute: request => this.executeCommand(request) },
      signal: this.stopping.signal,
      experimentAdapters: privateExperimentAdapters({ rpc, database, artifacts: this.artifacts }),
      launchAuthority: new WorkflowLaunchAuthority(database, authority, this.config.launch),
      // No privateAgentEpoch override: the authored concurrency ceiling and
      // normal structured scheduler apply to independent SDK processes.
      workspaceStructure: this.structure(),
    });
    const live = writePrivateLivePresentation({ database, snapshot, directory: "/state/presentation" });
    let outcome: Awaited<ReturnType<typeof runtime.run>>;
    try { outcome = await this.stopping.run(() => runtime.run()); }
    finally { live.stop(); }
    database.validateIntegrity();
    for (const association of this.finalized) {
      const handoff = database.readAgentHandoff(association.operationId)!;
      const boundary = await readAgentEvidenceBoundary(
        path.join(runDirectory, "evidence/agents", association.operationId), handoff.evidenceBoundaryHash);
      if (boundary.checkpointHash !== association.checkpointHash) {
        throw new Error(`Private scoped handoff of ${association.operationId} changed before delivery`);
      }
    }
    let report: PrivateRunReport | undefined;
    try { report = buildPrivateRunReport(database); } catch { /* presentation only */ }
    return { outcome, scopedAgents: this.finalized, ...(report ? { report } : {}) };
  }

  async close() {
    this.stopWait.abort();
    await this.protocol?.close();
  }

  /** Lanes run in their fork's scope; the owner holds workspaces only for
   * the root and fork children, so map a nested scope to its holder. */
  private physicalScope(scopeId: string): string {
    const seen = new Set<string>();
    for (;;) {
      if (seen.has(scopeId)) throw new Error(`Private scope ${scopeId} has cyclic ancestry`);
      seen.add(scopeId);
      if (this.physicalScopes.has(scopeId)) return scopeId;
      const scope = this.database.readScope(scopeId);
      if (!scope?.parentScopeId) throw new Error(`Private scope ${scopeId} has no held workspace ancestor`);
      scopeId = scope.parentScopeId;
    }
  }

  /** The only mediated tool: one research request through the owner. */
  private async webSearch(request: { executionId: string; toolName: string; payload: unknown; signal: AbortSignal }) {
    const slot = this.slots.get(request.executionId);
    if (!slot || request.toolName !== "web_search") throw new Error("Private research lacks an issued SDK");
    const channel = this.research.get(request.executionId);
    if (!channel) throw new Error("Private research lacks an issued mailbox");
    const ordinal = ++channel.ordinal;
    const bytes = Buffer.from(JSON.stringify({
      kind: "web_search", bindingHash: channel.bindingHash, payload: request.payload,
    }));
    await channel.mailbox.put(ordinal, "request", bytes);
    await this.rpc({ kind: "research", ordinal: slot.ordinal, request: ordinal }, request.signal);
    const response = await channel.mailbox.read(ordinal, "response");
    if (!response) throw new Error(`Private research response ${ordinal} is missing`);
    const reply = JSON.parse(response.toString());
    if (reply.requestHash !== sha256(bytes) || reply.error) throw new Error("Private research refused");
    return reply.result as JsonValue;
  }

  private async executeAgent(request: AgentRequest) {
    request.signal.throwIfAborted();
    const run = this.record, rpc = this.rpc;
    const executionId = request.attempt.executionId!;
    // Once requested, consume the issued lease even if this lane is
    // cancelled while the owner prepares it. Then cancel by its exact
    // returned ordinal; never abandon an unknown outstanding grant.
    const slot = await rpc({
      kind: "acquire", scopeId: this.physicalScope(request.operation.scopeId),
      operationId: request.operation.operationId, attemptId: request.attempt.attemptId, executionId,
      descriptorSourceSite: request.descriptor.identity.sourceSite, bindingHash: request.binding.hash,
    }) as Slot;
    this.slots.set(executionId, slot);
    const stateRoot = `/state/slot-${slot.ordinal}`, notesRoot = `/evidence/slot-${slot.ordinal}`;
    this.outputs.set(executionId, `${stateRoot}/execution/${run.runId}/outputs/${executionId}`);
    const messages = await fs.promises.open(`${stateRoot}/protocol`, DIR);
    const researchDirectory = await fs.promises.open(`${stateRoot}/research`, DIR);
    this.research.set(executionId, { mailbox: new PrivateMailbox(researchDirectory, WORKER_UID),
      ordinal: 0, bindingHash: request.binding.hash });
    const lane = new SdkLane(rpc, this.protocol!, this.runDirectory, request, slot,
      new PrivateMailbox(messages, WORKER_UID), capture => this.captures.set(executionId, capture));
    request.signal.addEventListener("abort", lane.cancel, { once: true });
    if (request.signal.aborted) lane.cancel();
    try {
      return await new WorkflowProductionAgentExecutor(lane.executor(), this.protocol!, this.protocol!.eventSink, {
        capsuleCollection: true,
        resolveWorkspace: () => ({
          mode: request.descriptor.access === "write" ? "read-write" : "read-only",
          root: "/workspace", cwd: process.cwd(), hostRoot: "/workspace", hostCwd: process.cwd(),
          authorityHash: this.config.launch.authorityHash,
          workspace: { kind: "workspace", workspaceId: "workspace_private", objectId: slot.objectName,
            authorityHash: this.config.launch.authorityHash, generationAnchorHash: this.config.launch.authorityHash },
        }),
        resolveEvidenceWorkspace: async (_request, operation) => {
          const handoff = this.database.readAgentHandoff(operation.operationId);
          if (!handoff) throw new Error(`Private incoming agent ${operation.operationId} lacks a handoff`);
          const boundary = JSON.parse(await fs.promises.readFile(
            path.join(this.runDirectory, "evidence/agents", operation.operationId, "checkpoint.json"), "utf8"));
          const checkpoint = assertAgentCheckpoint(boundary.checkpoint);
          if (checkpoint.checkpointId !== handoff.checkpointId) {
            throw new Error(`Private incoming checkpoint of ${operation.operationId} differs from its handoff`);
          }
          return { checkpointId: checkpoint.checkpointId, root: `/private-snapshot/${checkpoint.capture.objectName}` };
        },
        scopedExecution: {
          stateRoot, notesRoot, joinedWorkspaces: slot.joinedWorkspaces,
          finalize: current => this.finalize(current, executionId, slot, notesRoot, lane),
        },
      }).execute(request);
    } finally {
      request.signal.removeEventListener("abort", lane.cancel);
      await lane.end();
      await messages.close();
      await researchDirectory.close();
      this.research.delete(executionId);
    }
  }

  /** Called once the SDK drained and the owner holds its capture. */
  private async finalize(current: { operation: { operationId: string }; attempt: { attemptId: string }; signal: AbortSignal },
    executionId: string, slot: Slot, notesRoot: string, lane: SdkLane) {
    const capture = this.captures.get(executionId);
    if (!capture || !lane.finished) throw new Error(`Private scoped finalizer of ${executionId} lacks its drained SDK capture`);
    const operationId = current.operation.operationId;
    const result = await finalizePrivateAgentCompletion(this.runDirectory, capture, { operationId, notesRoot }, current.signal);
    const association = result.finalizedAgent!;
    await this.rpc({ kind: "finalized", ordinal: slot.ordinal, association }, current.signal);
    this.finalized.push(association);
    const completion = this.database.readAgentCompletion(operationId)!;
    const checkpoint = agentCheckpoint({
      runId: this.record.runId, operationId, attemptId: current.attempt.attemptId, executionId, capture,
    });
    return {
      finish: { receiptId: completion.finish.toolCallId, outputSchemaHash: completion.finish.outputSchemaHash,
        output: completion.finish.value as JsonObject, handoff: completion.finish.handoff },
      checkpoint: checkpoint as unknown as JsonObject,
      usage: completion.usage, ...(completion.resources ? { resources: completion.resources } : {}),
      published: await this.protocol!.published(executionId),
    };
  }

  private async executeCommand(request: CommandRequest) {
    request.signal.throwIfAborted();
    const { rpc, database, artifacts } = this;
    const operationId = request.operation.operationId;
    await rpc({ kind: "command-acquire", operationId, scopeId: this.physicalScope(request.operation.scopeId),
      descriptorSourceSite: request.descriptor.identity.sourceSite, bindingHash: request.binding.hash,
      args: request.args });
    const cancel = () => { void rpc({ kind: "command-cancel", operationId }).catch(() => {}); };
    request.signal.addEventListener("abort", cancel, { once: true });
    if (request.signal.aborted) cancel();
    try {
      const returned = await rpc({ kind: "command-start", operationId }) as {
        cancelled: boolean; evidenceRoot: string;
        result: { status: string; exitCode: number; durationMs: number;
          streams: { name: string; bytes: number; hash: string }[] };
      };
      request.signal.throwIfAborted();
      if (returned.cancelled) throw new Error("Private command cancelled");
      const streams: Record<string, Buffer> = {};
      const published = [];
      for (const stream of returned.result.streams) {
        if (!["stdout", "stderr"].includes(stream.name)) throw new Error(`Private command stream ${stream.name} refused`);
        const bytes = await fs.promises.readFile(`${returned.evidenceRoot}/${stream.name}`);
        if (bytes.length !== stream.bytes || sha256(bytes) !== stream.hash) {
          throw new Error(`Private command ${operationId} ${stream.name} differs from its drained evidence`);
        }
        streams[stream.name] = bytes;
        const existing = database.readArtifact(sha256(bytes));
        published.push((existing ? await artifacts.read(existing)
          : await artifacts.putBytes({ kind: "private-command-stream", bytes, createdAt: this.record.createdAt })).record);
      }
      const text = streams.stdout!.subarray(0, 64 * 1024).toString("utf8");
      return {
        ok: returned.result.status === "completed" && returned.result.exitCode === 0,
        exitCode: returned.result.exitCode, durationMs: returned.result.durationMs,
        output: request.descriptor.output === "json" ? JSON.parse(text)
          : request.descriptor.output === "summary" ? null : text,
        stderrPreview: streams.stderr!.toString("utf8").slice(0, 8000),
        published,
      };
    } finally { request.signal.removeEventListener("abort", cancel); }
  }

  private structure(): StructureExecutor {
    return {
      fork: async input => {
        await this.rpc({ kind: "fork", parentScopeId: this.physicalScope(input.parentScope.scopeId),
          operationId: input.operation.operationId, sourceSite: input.operation.sourceSite,
          structure: input.kind, children: input.childScopes.map(scope => scope.scopeId) }, input.signal);
        for (const scope of input.childScopes) this.physicalScopes.add(scope.scopeId);
      },
      completeLane: async input => {
        await this.rpc({ kind: "terminal", scopeId: input.scope.scopeId, operationId: input.operation.operationId,
          outcome: input.outcome, terminalKey: input.terminalKey }, input.signal);
      },
      join: async input => {
        await this.rpc({ kind: "join", parentScopeId: this.physicalScope(input.parentScope.scopeId),
          operationId: input.operation.operationId,
          lanes: input.lanes.map(lane => ({ scopeId: lane.scope.scopeId, outcome: lane.outcome, terminalKey: lane.terminalKey })),
        }, input.signal);
      },
    };
  }
}

/** One SDK as authored control sees it: the owner runs the process; this
 * side serves its tool protocol mailbox and waits for the drained result. */
class SdkLane {
  finished = false;
  private started = false;
  private serving?: Promise<void>;
  private servingFailure: unknown;
  private readonly servingClosed = new AbortController();
  /** Fire-and-forget cancellation, safe to call from an abort listener. */
  readonly cancel = () => { void this.rpc({ kind: "cancel", ordinal: this.slot.ordinal }).catch(() => {}); };

  constructor(
    private readonly rpc: Rpc, private readonly protocol: AgentProtocolServer, private readonly runDirectory: string,
    private readonly request: AgentRequest, private readonly slot: Slot, private readonly mailbox: PrivateMailbox,
    private readonly captured: (capture: PrivateCheckpointReceipt) => void,
  ) {}

  executor(): AgentExecutor {
    return {
      describe: sdkAgentWorkerDescriptor,
      start: async sdkRequest => {
        const executionId = this.request.attempt.executionId!;
        const client = this.protocol.bindIssuedProtocol(executionId, sdkRequest.protocol.executionToken);
        this.serving = this.serve(client).catch(error => { this.servingFailure = error; this.cancel(); });
        // Opaque SDK request and its committed file evidence remain
        // separate from root's descriptor/mount selectors.
        const source = path.join(this.runDirectory, "evidence/agents", this.request.operation.operationId);
        await fs.promises.writeFile(path.join(source, "request.json"), JSON.stringify(sdkRequest), { flag: "wx", mode: 0o600 });
        this.started = true;
        const task = this.rpc({
          kind: "start", ordinal: this.slot.ordinal,
          mounts: sdkRequest.evidence.workspaceMounts.map(mount => ({
            objectName: path.basename(mount.source), destination: mount.destination,
          })),
        }).then(value => {
          const returned = value as { observed?: AgentExecutionResult; capture?: PrivateCheckpointReceipt; cancelled: boolean };
          if (returned.capture) this.captured(returned.capture);
          if (returned.cancelled || !returned.observed) throw this.request.signal.reason ?? new Error("Private SDK cancelled");
          if (this.servingFailure) throw this.servingFailure;
          this.finished = true;
          return returned.observed;
        });
        return {
          wait: () => task,
          cancel: async () => { await this.rpc({ kind: "cancel", ordinal: this.slot.ordinal }); },
          dispose: async () => {
            this.servingClosed.abort();
            await this.serving;
            await client.close();
          },
        };
      },
      async assertQuiescent() { throw new Error("Only the private owner can establish SDK absence"); },
    };
  }

  /** Answers the SDK's tool requests and events, in ordinal order. */
  private async serve(client: ReturnType<AgentProtocolServer["bindIssuedProtocol"]>) {
    const { mailbox, servingClosed } = this;
    for (let ordinal = 1; ; ++ordinal) {
      let bytes: Buffer;
      try { bytes = await mailbox.wait(ordinal, "request", servingClosed.signal); }
      catch (error) { if (servingClosed.signal.aborted) return; throw error; }
      let response: unknown;
      try {
        const value = parseAgentProtocolClientMessage(JSON.parse(bytes.toString()));
        if (value.type === "tool-request") response = await client.request(value.toolName, value.toolCallId, value.payload);
        else if (value.type === "agent-event") { await client.emit(value.event as unknown as AgentEvent); response = null; }
        else throw new Error("Private SDK cannot reauthenticate its bound mailbox");
        await mailbox.put(ordinal, "response", Buffer.from(JSON.stringify({ requestHash: sha256(bytes), result: response })));
      } catch (error) {
        await mailbox.put(ordinal, "response", Buffer.from(JSON.stringify({
          requestHash: sha256(bytes), error: String(error).slice(0, 8192),
        })));
      }
    }
  }

  /** Stops serving and, unless the SDK finished, cancels it at the owner. */
  async end() {
    this.servingClosed.abort();
    if (!this.started || !this.finished) await this.rpc({ kind: "cancel", ordinal: this.slot.ordinal });
    await this.serving;
  }
}
