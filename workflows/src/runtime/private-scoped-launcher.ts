import fs from "node:fs";
import type { BtrfsNativeHelper } from "../workspaces/btrfs-native.js";
import type { PrivateQuotaObservation } from "./private-storage-quota.js";
import type { PrivateExecutionContext } from "./private-execution.js";
import type { PrivateAgentAssociation, PrivateSemanticResult } from "./private-semantic.js";
import type { AgentExecutionResult } from "../agents/executor.js";
import { withPrivateScopeWorkspace, type PrivateFinalWorkspace, type PrivateHeldScopeTree } from "./private-scope-workspace.js";
import type { PrivateScopeCustody, PrivateScopeLease, PrivateScopeTerminal } from "./private-scope-custody.js";
import { privateProcessLimits, runPrivateNativeProcess, type PrivateProcessFence } from "./private-native-process.js";
import { PrivateMailbox } from "./private-mailbox.js";
import { relayPrivateLivePresentation } from "./private-live-presentation.js";
import { parseScopedRequest, type EvidenceMount, type ScopedRequest } from "./private-scoped-protocol.js";
import { Semaphore } from "../utils/semaphore.js";
import { copyPrivateInputTree } from "./private-input-tree.js";
import { agentCheckpoint } from "../evidence/agent-checkpoint.js";
import type { HostInferenceChannel } from "./host-inference-channel.js";
import { hostInferenceRunLimits, hostRequestFrames } from "../agents/host-inference-contract.js";
import { publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { PrivateMeasurementLauncher } from "./private-measurement-launcher.js";
import { PrivateCommandOutputBudget } from "./private-command-budget.js";
import { preparePrivateFinalProposal, inventoryPrivateFinalProposal } from "./private-final-plan.js";
import { constructPrivateFinalCandidate, verifyPrivateFinalCandidate } from "./private-final-candidate.js";
import { settlePrivateFinalCandidate } from "./private-final-settle.js";
import { withPrivateSettlementStore } from "./private-settlement-store.js";
import { assertPrivateRunReport } from "./private-run-report.js";
import { STORAGE_UID } from "./identities.js";
import { DIR, closeHandles, fd, fresh, withHandles } from "./held.js";

type Custody = PrivateScopeCustody<PrivateHeldScopeTree>;
type Request<K extends ScopedRequest["kind"]> = Extract<ScopedRequest, { kind: K }>;

export interface PrivateScopedLaunchInput {
  programs: ReadonlyMap<string, string>;
  runtime: fs.promises.FileHandle;
  identity: fs.promises.FileHandle;
  groups: fs.promises.FileHandle;
  capsule: fs.promises.FileHandle;
  inference: HostInferenceChannel;
  closeInference(): Promise<void>;
  helper: BtrfsNativeHelper;
  quota(input: { root: fs.promises.FileHandle; runId: string; filesystemUuid: string;
    metadataUuid: string; subvolumeId: string }): Promise<PrivateQuotaObservation>;
  /** Graceful stop, answered to authored control's single `stop-wait`. */
  stop?: AbortSignal;
}

/** Directories the owner creates before scope custody exists. */
interface ScopedStorage {
  /** Authored control's request mailbox. */
  mailbox: PrivateMailbox;
  /** Authored control's live projection, relayed to the run's presentation. */
  presentation: fs.promises.FileHandle;
  controlInputs: fs.promises.FileHandle;
  /** Root-private: native process roots and evidence records. */
  root: fs.promises.FileHandle;
  /** Root-private: opaque host request/response archives. */
  relays: fs.promises.FileHandle;
  /** Run-lifetime descriptors. */
  held: fs.promises.FileHandle[];
  /** One list per SDK lane; each lane closes its own when it drains. */
  lanes: fs.promises.FileHandle[][];
}

/** One SDK lane, from `acquire` to drained capture. */
interface Slot {
  lease: PrivateScopeLease<PrivateHeldScopeTree>;
  admission: ReturnType<PrivateExecutionContext["agentDefinition"]>;
  attemptId: string;
  executionId: string;
  controller: AbortController;
  state: fs.promises.FileHandle;
  notes: fs.promises.FileHandle;
  execution: fs.promises.FileHandle;
  inputs: fs.promises.FileHandle;
  /** Lane-lifetime descriptors, closed once the lane drains. */
  handles: fs.promises.FileHandle[];
  inference: PrivateMailbox;
  research: PrivateMailbox;
  inferenceOrdinal: number;
  researchOrdinal: number;
  started: boolean;
  nativeIssued: boolean;
  discarded: boolean;
  discarding?: Promise<void>;
  finalized: boolean;
  captured?: PrivateHeldScopeTree;
  task?: Promise<unknown>;
}

interface CommandJob {
  scopeId: string;
  number: number;
  command: ReturnType<PrivateExecutionContext["commandAuthority"]>;
  controller: AbortController;
  started: boolean;
  task?: Promise<unknown>;
}

/** Root owns physical scope/process state only. The separate control process
 * owns SQLite and authored execution; separate SDKs own only their leaf views.
 * HTTP, credentials, provider parsing and run-wide budgets stay in the existing
 * unprivileged inference process. Joins never merge. Final settlement is a
 * separate owner continuation after authored control and inference drain. */
export async function launchPrivateScopedWorkflow(
  context: PrivateExecutionContext, input: PrivateScopedLaunchInput,
): Promise<PrivateSemanticResult> {
  if (process.geteuid?.() !== 0) throw new Error("Private scoped launcher requires root");
  const { workspace } = context;
  const held: fs.promises.FileHandle[] = [], lanes: fs.promises.FileHandle[][] = [];
  let failure: unknown;
  try {
    const control = await fresh(context.agentStorage.state, "control", held);
    const presentation = await fresh(context.agentStorage.state, "presentation", held);
    const controlInputs = await fresh(workspace.scratch, "scope-control-inputs", held);
    const root = await fresh(workspace.directory, "scope-storage", held);
    await root.chown(0, 0);
    const relays = await fresh(root, "relay", held);
    await relays.chown(0, 0);
    const storage = { mailbox: new PrivateMailbox(control, STORAGE_UID), presentation, controlInputs, root, relays, held, lanes };
    return await withPrivateScopeWorkspace(context, context.rootScopeId, input, (custody, checkStorage, finalWorkspace) =>
      new ScopedOwner(context, input, storage, custody, checkStorage, finalWorkspace).run());
  } catch (error) { failure = error; throw error; }
  finally {
    await closeHandles([...held, ...lanes.flat()], "Private scoped storage close failed", failure);
  }
}

class ScopedOwner {
  private readonly slots = new Map<number, Slot>();
  private readonly commands = new Map<string, CommandJob>();
  private readonly completed = new Map<string, PrivateAgentAssociation>();
  private readonly seenRequests = new Set<number>();
  /** SDK lanes and commands share one run-wide concurrency budget. */
  private readonly concurrency: Semaphore;
  private readonly relayFrames: number;
  private readonly outputBudget: PrivateCommandOutputBudget;
  private readonly experiments: PrivateMeasurementLauncher;
  private requests = 0;
  private relayOrdinal = 0;
  private stopWaiting = false;

  constructor(
    private readonly context: PrivateExecutionContext,
    private readonly input: PrivateScopedLaunchInput,
    private readonly storage: ScopedStorage,
    private readonly custody: Custody,
    private readonly checkStorage: () => Promise<void>,
    private readonly finalWorkspace: PrivateFinalWorkspace,
  ) {
    this.concurrency = new Semaphore(Math.min(64, context.safety.concurrency));
    this.relayFrames = hostRequestFrames(hostInferenceRunLimits(context.safety));
    this.outputBudget = new PrivateCommandOutputBudget(context.safety.outputBytes);
    this.experiments = new PrivateMeasurementLauncher(context, custody, {
      common: { ...this.host(), program: this.program("native/workflow-private-command-worker"),
        cwdRelative: context.workspace.cwdRelative },
      helper: input.helper, outputBudget: this.outputBudget,
      fresh: (parent, name, handles = storage.held) => fresh(parent, name, handles),
    });
  }

  /** Authored control, then (for a completed writer run) final settlement.
   * Every lane and command is cancelled and awaited on the way out. */
  async run(): Promise<PrivateSemanticResult> {
    let controlFailure: unknown;
    try {
      const result = await this.control();
      if (result.outcome.status === "completed") this.custody.assertComplete();
      if (this.context.requiresSettlement && result.outcome.status === "completed") await this.settle(result);
      return result;
    } catch (error) { controlFailure = error; throw error; }
    finally {
      for (const slot of this.slots.values()) slot.controller.abort(new Error("Private scoped owner ended"));
      for (const job of this.commands.values()) job.controller.abort(new Error("Private scoped owner ended"));
      await this.experiments.close();
      const settled = await Promise.allSettled([...this.slots.values(), ...this.commands.values()].flatMap(slot => slot.task ? [slot.task] : []));
      const errors = settled.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (errors.length && controlFailure === undefined) throw new AggregateError(errors, "Private SDK owners did not settle");
    }
  }

  private program(name: string) {
    const value = this.input.programs.get(name);
    if (!value) throw new Error(`Private scoped program is not verified: ${name}`);
    return value;
  }

  /** Host resources every issued process shares. */
  private host() {
    const { context, input, storage } = this;
    return {
      root: storage.root, groups: input.groups, lease: context.workspace.lease, identity: input.identity,
      runtime: input.runtime, capsule: input.capsule, beforeGrant: this.checkStorage,
    };
  }

  /** Common options for a process that runs in the project's working directory. */
  private native() {
    const { context } = this;
    return { ...this.host(), runId: context.runId, admissionHash: context.workspace.admissionHash,
      cwdRelative: context.workspace.cwdRelative };
  }

  private async control(): Promise<PrivateSemanticResult> {
    const { context, storage } = this;
    const live = relayPrivateLivePresentation({ directory: storage.presentation, runId: context.runId });
    try { return await this.controlProcess(); }
    finally { await live.stop(); }
  }

  private controlProcess(): Promise<PrivateSemanticResult> {
    const { context, storage } = this;
    return runPrivateNativeProcess({
      ...this.native(),
      program: this.program("native/workflow-private-scoped-control"),
      entry: "src/runtime/private-scoped-control-entry.js", name: `${context.runId}-control`,
      execution: context.execution, project: context.workspace.q, state: context.agentStorage.state,
      evidence: context.agentStorage.evidence, inputs: storage.controlInputs, mounts: [],
      configuration: { role: "control", runId: context.runId, runDirectory: `/execution/${context.runId}`, launch: context.launch },
      grant: { access: "read", role: "control" },
      limits: privateProcessLimits(context.safety, context.safety.runWallClockMs),
      ...(context.signal ? { signal: context.signal } : {}),
      message: (record, signal) => this.answer(record, signal),
      afterDrain: async (value, fence) => this.controlResult(value, fence),
    });
  }

  /** One control mailbox request: parse, dispatch, answer. */
  private async answer(record: Record<string, unknown>, signal: AbortSignal) {
    const number = record.ordinal;
    if (record.stage !== "request" || !Number.isSafeInteger(number)
      || Number(number) < 1 || Number(number) > 8192 || this.seenRequests.has(Number(number))
      || ++this.requests > 8192) throw new Error("Private control request is replayed or exceeds its bound");
    this.seenRequests.add(Number(number));
    const bytes = await this.storage.mailbox.read(Number(number), "request");
    if (!bytes) throw new Error(`Private control request ${number} is missing from the mailbox`);
    const request = parseScopedRequest(JSON.parse(bytes.toString()));
    let result: unknown = null;
    if (request.kind === "stop-wait") {
      // Held open for the whole control lifetime. When control ends
      // first there is nobody to answer: return without a response.
      if (this.stopWaiting) throw new Error("Private stop wait is already issued");
      this.stopWaiting = true;
      if (!await stopRequested(this.input.stop, signal)) return;
    } else result = await this.dispatch(request, signal);
    // A cancelled lane's late answer after control has exited: nobody waits.
    if (signal.aborted && isCancellation(result)) return;
    signal.throwIfAborted();
    await this.storage.mailbox.put(Number(number), "response", Buffer.from(JSON.stringify({ requestHash: sha256(bytes), result })));
  }

  private async dispatch(request: Exclude<ScopedRequest, { kind: "stop-wait" }>, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    switch (request.kind) {
      case "measure": return await this.experiments.measure(request.body, signal);
      case "settle-experiment": return await this.experiments.settle(request.body, signal);
      case "command-acquire": return this.acquireCommand(request);
      case "command-cancel": return this.cancelCommand(request);
      case "command-start": return await this.startCommand(request, signal);
      case "acquire": return await this.acquire(request);
      case "start": return await this.cancellable(request.ordinal, () => this.start(request, signal));
      case "cancel": return await this.cancel(request);
      case "research": return await this.cancellable(request.ordinal, () => this.research(request, signal));
      case "finalized": return await this.finalized(request);
      case "fork":
        this.context.structureSite(request.sourceSite, request.structure);
        await this.custody.fork(request.parentScopeId, request.operationId, request.children);
        return null;
      case "terminal":
        await this.custody.completeLane(request.scopeId,
          { operationId: request.operationId, outcome: request.outcome, terminalKey: request.terminalKey });
        return null;
      case "join":
        await this.custody.join(request.parentScopeId, request.operationId, request.lanes);
        return null;
    }
  }

  private controlResult(value: unknown, fence: PrivateProcessFence): PrivateSemanticResult {
    if (fence.cancelled) throw this.context.signal?.reason ?? new Error("Private scoped control interrupted");
    this.experiments.assertComplete();
    const result = value as PrivateSemanticResult;
    // Presentation only: an invalid report is dropped, never fatal.
    if (result?.report !== undefined) {
      try { assertPrivateRunReport(result.report); } catch { delete result.report; }
    }
    if (!result?.outcome || !Array.isArray(result.scopedAgents)) {
      throw new Error(`Private scoped control of run ${this.context.runId} returned no outcome`);
    }
    if (result.scopedAgents.length !== this.completed.size
      || result.scopedAgents.some(agent => stableHash(agent) !== stableHash(this.completed.get(agent.operationId) ?? null))) {
      throw new Error(`Private scoped control of run ${this.context.runId} reports ${result.scopedAgents.length} finalized agents; the owner holds ${this.completed.size}`);
    }
    if ([...this.commands.values()].some(job => !job.started && !job.controller.signal.aborted)
      || [...this.slots.values()].some(slot => slot.started && !slot.captured && !slot.discarded)) {
      throw new Error(`Private scoped control of run ${this.context.runId} ended with an unstarted command or an uncaptured SDK lane`);
    }
    return result;
  }

  /** The project's writer lane starts here, not at launch: authored work
   * needs no lane, and every exit below leaves the row terminal. */
  private async settle(result: PrivateSemanticResult) {
    const { context, input, storage } = this;
    // Control cleanup has now removed its issued group. Authored tasks
    // are complete, and provider custody must end before acceptance.
    await input.closeInference();
    const q = await input.helper.inspect(context.workspace.q);
    await withPrivateSettlementStore(context.workspace.settlementParent, {
      projectRoot: context.workspace.projectRoot, filesystemUuid: q.filesystemUuid, metadataUuid: q.metadataUuid,
    }, { runId: context.runId, admissionHash: context.workspace.admissionHash }, async settlement => {
      const proposal = await preparePrivateFinalProposal(context, this.custody, input.helper, this.checkStorage);
      const measuredBest = this.experiments.assertFinalState(proposal.final.hash, proposal.plan.entries.map(entry => entry.path));
      if (measuredBest) await publishTerminalEvidenceRecord(fd(context.workspace.directory), "final-measured-best.json", measuredBest);
      const environment = {
        common: { ...this.host(), program: this.program("native/workflow-private-command-worker") },
        helper: input.helper,
        fresh: (parent: fs.promises.FileHandle, name: string) => fresh(parent, name, storage.held),
      };
      const inventory = await inventoryPrivateFinalProposal(context, proposal);
      const candidate = await constructPrivateFinalCandidate(context, proposal, stableHash(inventory), this.finalWorkspace, environment);
      const verification = await verifyPrivateFinalCandidate(context, candidate, this.finalWorkspace, environment, this.outputBudget);
      await settlePrivateFinalCandidate(context, proposal, candidate, verification, this.finalWorkspace, environment, settlement, result);
    });
  }

  private acquireCommand(request: Request<"command-acquire">) {
    if (this.commands.has(request.operationId) || this.commands.size >= 256) {
      throw new Error(`Private command ${request.operationId} is already issued or exceeds 256 commands`);
    }
    const command = this.context.commandAuthority(request.descriptorSourceSite, request.bindingHash, request.args);
    this.commands.set(request.operationId, { scopeId: request.scopeId, command, number: this.commands.size + 1,
      controller: new AbortController(), started: false });
    return null;
  }

  private job(operationId: string) {
    const job = this.commands.get(operationId);
    if (!job) throw new Error(`Private command ${operationId} was not issued by this owner`);
    return job;
  }

  private cancelCommand(request: Request<"command-cancel">) {
    this.job(request.operationId).controller.abort(new Error("Private command cancelled"));
    return null;
  }

  private async startCommand(request: Request<"command-start">, signal: AbortSignal) {
    const job = this.job(request.operationId);
    if (job.started) throw new Error(`Private command ${request.operationId} was already started`);
    job.started = true;
    const commandSignal = AbortSignal.any([signal, job.controller.signal]);
    if (commandSignal.aborted) return { cancelled: true };
    job.task = (async () => {
      if (!await this.concurrency.acquire(commandSignal)) return { cancelled: true };
      try {
        if (commandSignal.aborted) return { cancelled: true };
        return await this.runCommand(job, request.operationId, commandSignal);
      } finally { this.concurrency.release(); }
    })();
    void job.task.catch(() => {});
    return await job.task;
  }

  private runCommand(job: CommandJob, operationId: string, signal: AbortSignal) {
    const { context, storage } = this;
    const name = `command-${job.number}`, temporary = job.command.invocation.effect === "temporary";
    return this.custody.command(job.scopeId, operationId, temporary, tree => withHandles(
      `Private ${name} handles did not close`, async handles => {
        const state = await fresh(context.workspace.scratch, `scope-${name}-state`, handles);
        const notes = await fresh(context.workspace.scratch, `scope-${name}-notes`, handles);
        const execution = await fresh(state, "execution", handles);
        const inputs = await fresh(context.workspace.scratch, `scope-${name}-inputs`, handles);
        const accountOutput = this.outputBudget.reserve(job.command.limits.outputBytes);
        return await runPrivateNativeProcess({
          ...this.native(),
          program: this.program("native/workflow-private-command-worker"),
          entry: "src/runtime/private-command-entry.js", name: `${context.runId}-${name}`,
          cpuAffinity: [], limits: privateProcessLimits(context.safety, job.command.limits.timeoutMs + 10_000),
          execution, project: tree.handle, state, evidence: notes, inputs, mounts: [],
          grant: { access: temporary ? "write" : "read", role: "command", operationId, bindingHash: job.command.bindingHash },
          configuration: { role: "command", runId: context.runId, operationId, objectName: tree.objectName, command: job.command },
          signal,
          async message() { throw new Error("Private command cannot request host services"); },
          async afterDrain(result, fence) {
            const outputBudget = fence.cancelled ? undefined : await accountOutput(notes);
            await publishTerminalEvidenceRecord(fd(storage.root), `${name}-complete.json`, {
              operationId, objectName: tree.objectName, issuanceHash: fence.issuanceHash,
              result: result ?? null, outputBudget: outputBudget ?? null,
              cancelled: fence.cancelled, disposition: "command-not-acceptance",
            });
            const exported = await fresh(context.agentStorage.evidence, name, handles);
            await copyPrivateInputTree(notes, exported);
            return { result, cancelled: fence.cancelled, evidenceRoot: `/evidence/${name}` };
          },
        });
      }));
  }

  private slot(ordinal: number) {
    const slot = this.slots.get(ordinal);
    if (!slot) throw new Error(`Private SDK ${ordinal} was not issued by this owner`);
    return slot;
  }

  /** Issues an SDK lease and its lane directories. Nothing runs yet. */
  private async acquire(request: Request<"acquire">) {
    const { context, custody } = this;
    if (this.slots.size >= Math.min(64, context.safety.maximumAgentLaunches)) throw new Error("Private SDK launch allowance exhausted");
    const admission = context.agentDefinition(request.descriptorSourceSite, request.bindingHash);
    const lease = custody.acquire(request.scopeId, request.operationId), number = lease.ordinal;
    const handles: fs.promises.FileHandle[] = [];
    this.storage.lanes.push(handles);
    const state = await fresh(context.agentStorage.state, `slot-${number}`, handles);
    const notes = await fresh(context.agentStorage.evidence, `slot-${number}`, handles);
    const execution = await fresh(state, "execution", handles);
    // Created for the sandbox; root never reopens these.
    await withHandles("Private SDK output directories did not close", async setup => {
      const run = await fresh(execution, context.runId, setup);
      await fresh(await fresh(run, "outputs", setup), request.executionId, setup);
      await fresh(state, "protocol", setup);
    });
    const inference = new PrivateMailbox(await fresh(state, "inference", handles), STORAGE_UID);
    const research = new PrivateMailbox(await fresh(state, "research", handles), STORAGE_UID);
    const inputs = await fresh(context.workspace.scratch, `scope-inputs-${number}`, handles);
    this.slots.set(number, {
      lease, admission, attemptId: request.attemptId, executionId: request.executionId,
      state, notes, execution, inputs, handles, inference, research,
      inferenceOrdinal: 0, researchOrdinal: 0, controller: new AbortController(),
      started: false, nativeIssued: false, discarded: false, finalized: false,
    });
    const joinedWorkspaces = custody.joinedEvidence(lease).map(joinedWorkspace);
    return { ordinal: number, objectName: lease.tree.objectName, joinedWorkspaces };
  }

  private async start(request: Request<"start">, signal: AbortSignal) {
    const slot = this.slot(request.ordinal);
    if (slot.started) throw new Error(`Private SDK ${request.ordinal} was already started`);
    slot.started = true;
    // Cancellation can overtake asynchronous input preparation. This
    // first start consumes the cancellation, not a worker permission.
    // A repeated start still refuses; no directory or SDK is recreated.
    if (slot.discarded) {
      if (!slot.controller.signal.aborted || slot.nativeIssued) throw new Error("Private SDK discard changed issuance");
      await this.discard(slot);
      return { cancelled: true };
    }
    // A cancelled lane drains before launch settles; its teardown error is
    // the cancellation itself, not an owner failure at the end of the run.
    slot.task = this.launch(slot, request.mounts, signal).catch(error => {
      if (slot.controller.signal.aborted && !this.context.signal?.aborted) return { cancelled: true as const };
      throw error;
    });
    void slot.task.catch(() => {});
    return await slot.task;
  }

  /** A lane that authored control cancelled (a graceful stop cancels them
   * all) answers its in-flight start or research with a cancellation, not a
   * session failure: that failure would kill the control process before it
   * commits `stopped`. A hard abort, or an error on a live lane, still fails. */
  private async cancellable<T>(ordinal: number, work: () => Promise<T>): Promise<T | { cancelled: true }> {
    try { return await work(); }
    catch (error) {
      // Control may already have committed `stopped` and exited; the
      // cancelled lane's request then settles late, with nobody to answer.
      const slot = this.slots.get(ordinal);
      if (slot?.controller.signal.aborted && !this.context.signal?.aborted) return { cancelled: true };
      throw error;
    }
  }

  private async cancel(request: Request<"cancel">) {
    const slot = this.slot(request.ordinal);
    slot.controller.abort(new Error("Private SDK lane cancelled"));
    if (!slot.started || slot.discarded) await this.discard(slot);
    return null;
  }

  private async research(request: Request<"research">, signal: AbortSignal) {
    const slot = this.slot(request.ordinal);
    if (!slot.started || slot.captured || slot.controller.signal.aborted
      || slot.admission.descriptor.network !== "research"
      || request.request !== ++slot.researchOrdinal || slot.researchOrdinal > 20) {
      throw new Error("Private research is not admitted for this live SDK");
    }
    await this.relay(slot, "research", slot.research, slot.researchOrdinal, AbortSignal.any([signal, slot.controller.signal]));
    return null;
  }

  /** Control's handoff of a drained, captured SDK. The owner recomputes the
   * association from its own capture and records it only if they match. */
  private async finalized(request: Request<"finalized">) {
    const { context } = this;
    const slot = this.slot(request.ordinal);
    if (slot.finalized || !slot.captured?.capture || slot.controller.signal.aborted) {
      throw new Error(`Private SDK ${request.ordinal} has no unconsumed capture to finalize`);
    }
    const checkpoint = agentCheckpoint({
      runId: context.runId, operationId: slot.lease.operationId, attemptId: slot.attemptId,
      executionId: slot.executionId, capture: slot.captured.capture,
    });
    const association = {
      operationId: slot.lease.operationId, attemptId: slot.attemptId, executionId: slot.executionId,
      checkpointId: checkpoint.checkpointId, checkpointHash: checkpoint.checkpointHash,
    };
    if (stableHash(request.association) !== stableHash(association)) {
      throw new Error(`Private SDK ${request.ordinal} handoff differs from the owner's capture ${checkpoint.checkpointId}`);
    }
    slot.finalized = true;
    context.recordScopedAgent(slot.captured.capture, association);
    this.completed.set(association.operationId, association);
    await publishTerminalEvidenceRecord(fd(this.storage.root), `sdk-${slot.lease.ordinal}-finalized.json`, {
      runId: context.runId, admissionHash: context.workspace.admissionHash,
      captureHash: stableHash(slot.captured.capture), association,
      disposition: "handoff-not-acceptance",
    });
    return null;
  }

  /** Copies the lane's inputs and runs its SDK to a drained capture. */
  private async launch(slot: Slot, mounts: EvidenceMount[], controlSignal: AbortSignal) {
    const { context, storage } = this;
    const signal = AbortSignal.any([controlSignal, slot.controller.signal, ...(context.signal ? [context.signal] : [])]);
    if (!await this.concurrency.acquire(signal)) { await this.discard(slot); return { cancelled: true }; }
    let failure: unknown;
    try {
      if (signal.aborted) { await this.discard(slot); return { cancelled: true }; }
      const selectors = this.evidenceMounts(slot, mounts);
      await withHandles("Private SDK evidence source did not close", async handles => {
        const source = await below(context.execution, [context.runId, "evidence", "agents", slot.lease.operationId], handles);
        await copyPrivateInputTree(source, slot.inputs);
      });
      // No asynchronous gap between this check and entering native
      // issuance. An aborted preparation must release its unissued lease.
      if (signal.aborted) { await this.discard(slot); return { cancelled: true }; }
      const grant = context.agentAccess(slot.admission.descriptor.identity.sourceSite, slot.admission.binding.hash);
      slot.nativeIssued = true;
      return await runPrivateNativeProcess({
        ...this.native(),
        program: this.program("native/workflow-private-scoped-worker"),
        entry: "src/agents/private-scoped-sdk-entry.js", name: `${context.runId}-sdk-${slot.lease.ordinal}`,
        execution: slot.execution, project: slot.lease.tree.handle,
        state: slot.state, evidence: slot.notes, inputs: slot.inputs,
        mounts: selectors.map(({ tree, destination }) => ({ source: tree.handle, destination })),
        grant, limits: privateProcessLimits(context.safety, context.safety.agentWallClockMs),
        configuration: {
          role: "sdk", runId: context.runId, admissionHash: context.workspace.admissionHash,
          operationId: slot.lease.operationId, attemptId: slot.attemptId, executionId: slot.executionId,
          objectName: slot.lease.tree.objectName, admission: slot.admission, safety: context.safety,
          mounts: selectors.map(({ tree, destination }) => ({ objectName: tree.objectName, destination })),
          evidenceAssociations: selectors.map(({ destination, association }) => ({ destination, ...association })),
        },
        outputLink: `/execution/${context.runId}/outputs/${slot.executionId}`,
        signal,
        message: async (record, workerSignal) => {
          if (record.stage !== "inference" || record.ordinal !== ++slot.inferenceOrdinal
            || slot.inferenceOrdinal > context.safety.inferenceRequestsPerAgent) {
            throw new Error("Private SDK inference sequence refused");
          }
          await this.relay(slot, "inference", slot.inference, slot.inferenceOrdinal, workerSignal);
        },
        afterDrain: async (observed, fence) => {
          slot.captured = await this.custody.capture(slot.lease, async () => {
            const events = await fs.promises.readFile(`${fd(fence.group)}/cgroup.events`, "utf8");
            if (!/^populated 0$/mu.test(events)) throw new Error("Private scoped SDK lost its live fence");
            await publishTerminalEvidenceRecord(fd(storage.root), `sdk-${slot.lease.ordinal}-fence.json`, {
              runId: context.runId, admissionHash: context.workspace.admissionHash, issuanceHash: fence.issuanceHash,
              operationId: slot.lease.operationId, scopeId: slot.lease.scopeId,
              ordinal: slot.lease.ordinal, objectName: slot.lease.tree.objectName, populated: 0,
            });
          });
          return { observed: observed as AgentExecutionResult, capture: slot.captured.capture!, cancelled: fence.cancelled };
        },
      });
    } catch (error) {
      failure = error;
      if (!slot.nativeIssued) await this.discard(slot);
      throw error;
    } finally {
      this.concurrency.release();
      await closeHandles(slot.handles, `Private SDK lane ${slot.lease.ordinal} handles did not close`, failure);
    }
  }

  /** Binds each requested mount to a tree this lane may see: a finalized
   * predecessor's capture, or a joined lane's terminal snapshot. */
  private evidenceMounts(slot: Slot, mounts: EvidenceMount[]) {
    const producers = new Set<string>();
    return mounts.map(mount => {
      const tree = this.custody.evidence(slot.lease, mount.objectName);
      if (!tree.inspection.readOnly) throw new Error(`Private incoming evidence ${mount.objectName} is mutable`);
      const agent = /^\/inputs\/incoming\/\d{4,}-(operation_[a-f0-9]{32})\/workspace$/u.exec(mount.destination);
      const lane = /^\/inputs\/incoming\/private-join-(scope_[a-f0-9]{32})\/workspace$/u.exec(mount.destination);
      let association: Record<string, unknown>;
      if (agent) {
        const producer = [...this.slots.values()].find(producer => producer.lease.operationId === agent[1]);
        const receipt = this.completed.get(agent[1]!);
        if (!receipt || !producer?.finalized || producer.captured !== tree || producers.has(agent[1]!)) {
          throw new Error(`Private evidence mount ${mount.destination} differs from its finalized producer`);
        }
        producers.add(agent[1]!);
        association = { kind: "agent", ...receipt };
      } else {
        const terminal = lane && this.custody.joinedEvidence(slot.lease).find(terminal => terminal.scopeId === lane[1]);
        if (!terminal || terminal.tree !== tree) throw new Error(`Private evidence mount ${mount.destination} differs from its terminal lane`);
        const { root: _root, ...metadata } = joinedWorkspace(terminal);
        association = { kind: "join", ...metadata };
      }
      return { tree, destination: mount.destination, association };
    });
  }

  /** Forwards one opaque host request from an SDK mailbox to the host
   * inference process and its reply back. Root never parses either. */
  private async relay(slot: Slot, kind: "inference" | "research", source: PrivateMailbox,
    current: number, signal: AbortSignal): Promise<void> {
    const { context, storage } = this;
    signal.throwIfAborted();
    const bytes = await source.read(current, "request");
    if (!bytes || ++this.relayOrdinal > this.relayFrames) throw new Error("Private host request is missing or exceeds the run bound");
    const record = this.relayOrdinal;
    // Opaque request/response custody: no model, prompt, research query,
    // endpoint or provider frame is deserialized by this root process.
    await writeNew(`${fd(storage.relays)}/${record}.request`, bytes);
    const authority = { kind, bindingHash: slot.admission.binding.hash, lane: slot.lease.ordinal };
    await publishTerminalEvidenceRecord(fd(storage.relays), `${record}-authority.json`, {
      runId: context.runId, admissionHash: context.workspace.admissionHash, ordinal: record,
      operationId: slot.lease.operationId, executionId: slot.executionId, sdkOrdinal: slot.lease.ordinal,
      authority, requestHash: sha256(bytes),
    });
    // Lane cancellation discards delivery, not another lane's provider
    // budget. Whole-run cancellation terminates the host channel itself.
    const reply = await this.input.inference.request(bytes, authority);
    await writeNew(`${fd(storage.relays)}/${record}.response`, reply);
    signal.throwIfAborted();
    await source.put(current, "response", reply);
  }

  private async discard(slot: Slot) {
    if (slot.discarding) return await slot.discarding;
    if (!slot.nativeIssued && !slot.discarded && !slot.captured) {
      slot.discarded = true;
      slot.discarding = this.custody.discardUnissued(slot.lease);
      await slot.discarding;
    }
  }
}

function isCancellation(value: unknown): boolean {
  return !!value && typeof value === "object" && (value as { cancelled?: unknown }).cancelled === true;
}

async function writeNew(file: string, bytes: Buffer) {
  const handle = await fs.promises.open(file, "wx", 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); }
  finally { await handle.close(); }
}

function joinedWorkspace(terminal: PrivateScopeTerminal<PrivateHeldScopeTree>) {
  const metadata = {
    operationId: terminal.operationId, scopeId: terminal.scopeId,
    terminalKey: terminal.terminalKey, outcome: terminal.outcome,
    objectName: terminal.tree.objectName, observation: terminal.tree.inspection,
  };
  const checkpointHash = stableHash(metadata);
  return {
    operationId: terminal.operationId, scopeId: terminal.scopeId,
    terminalKey: terminal.terminalKey, outcome: terminal.outcome,
    checkpointId: `checkpoint_${checkpointHash.slice(7, 39)}`, checkpointHash,
    root: `/private-snapshot/${terminal.tree.objectName}`,
  };
}

/** Resolves true on a graceful stop request, false once the asker has ended. */
function stopRequested(stop: AbortSignal | undefined, ended: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (stop?.aborted) return resolve(true);
    if (ended.aborted) return resolve(false);
    const done = (value: boolean) => {
      stop?.removeEventListener("abort", onStop);
      ended.removeEventListener("abort", onEnd);
      resolve(value);
    };
    const onStop = () => done(true), onEnd = () => done(false);
    stop?.addEventListener("abort", onStop, { once: true });
    ended.addEventListener("abort", onEnd, { once: true });
  });
}

async function below(parent: fs.promises.FileHandle, parts: readonly string[], held: fs.promises.FileHandle[]) {
  let current = parent;
  for (const part of parts) {
    if (!/^[a-z0-9_-]+$/u.test(part)) throw new Error(`Private scoped storage component ${JSON.stringify(part)} refused`);
    current = await fs.promises.open(`${fd(current)}/${part}`, DIR);
    held.push(current);
  }
  return current;
}
