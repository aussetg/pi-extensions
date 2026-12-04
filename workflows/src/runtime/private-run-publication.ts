import fs from "node:fs";
import type { WorkflowRunRecord } from "../persistence/run-database-types.js";
import type { JsonObject, JsonValue } from "../types.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { openRootDirectory } from "./root-directory-custody.js";
import type { WorkflowSemanticRunOutcome } from "./semantic-engine.js";
import { publishTerminalEvidenceFile, terminalPresentationStagingPath } from "./terminal-evidence-files.js";
import { lockDirectory } from "./directory-lease.js";
import { workflowUsesPrivilegedWorkspace } from "../proposals/workflow-authority.js";
import { assertPrivateRunReport, type PrivateRunReport } from "./private-run-report.js";
import { READ, fd } from "./held.js";
import { STORAGE_UID } from "./identities.js";
import { assertPrivateLiveProjection, PRIVATE_LIVE_BYTES, PRIVATE_LIVE_NAME, type PrivateLiveProjection } from "./private-live-presentation.js";

export const PRIVATE_RUN_PUBLICATION_ROOT = "/var/lib/pi-workflows/bindings";
export const PRIVATE_RUN_PUBLICATION_BYTES = 1024 * 1024;
const FORMAT = "pi-workflow-private-presentation";
const DISPOSITION = "semantic-result-not-workspace-acceptance";
const HASH = /^sha256:[a-f0-9]{64}$/u;

interface PrivateRunStart {
  format: typeof FORMAT;
  disposition: typeof DISPOSITION;
  runId: string;
  /** Identity of the original admitted record, not the delegated database. */
  runHash: string;
  startedAt: string;
}
type PresentedOutcome =
  | { status: "completed"; result: JsonValue }
  | { status: "failed" | "waiting" | "paused" | "stopped"; failure: JsonObject };
interface PrivateRunTerminal {
  format: typeof FORMAT;
  startHash: string;
  endedAt: string;
  outcome: PresentedOutcome;
}
/** A worker group that still had tasks after 30 seconds of SIGKILLs, as the owner saw it. */
export interface PrivateRunWedge {
  format: "pi-workflow-private-wedge";
  observedAt: string;
  group: string;
  tasks: Array<{ pid: number; state: string; wchan: string }>;
}
export interface PrivateRunPublication {
  start: PrivateRunStart;
  terminal?: PrivateRunTerminal;
  /** Read only with a terminal record. Absent or invalid reports are omitted. */
  report?: PrivateRunReport;
  /** Read only without a terminal record: why a live or dead owner is stuck. */
  wedged?: PrivateRunWedge;
  /** Newest live projection; after the terminal record, the final one. */
  live?: PrivateLiveProjection;
}
type RecordName = "start" | "terminal" | "report" | "wedged" | "live";

export function privateRunReconciliationReason(runId: string): JsonObject {
  return {
    code: "private-run-reconciliation-required",
    summary: `Private execution ended without a published result; nothing relaunches it. `
      + `Conclude it with /flow reconcile ${runId}.`,
    retryable: false,
  };
}

/** The tasks are named so that the operator can find what holds them. */
export function privateRunWedgedReason(runId: string, wedge: PrivateRunWedge, active: boolean): JsonObject {
  const tasks = wedge.tasks.map(task => `${task.pid} ${task.state} ${task.wchan}`).join(", ");
  return {
    code: "private-run-wedged",
    summary: `Worker tasks in ${wedge.group} ignored SIGKILL from ${wedge.observedAt}: ${tasks || "none listed"}. `
      + (active ? `Stop the run with /flow stop ${runId}; systemd kills its owner after a minute and fails the unit two minutes later. ` : "")
      + `Once those tasks are gone, conclude it with /flow reconcile ${runId}.`,
    retryable: false,
    tasks: wedge.tasks.map(task => ({ ...task })),
  };
}

export function assertPrivateRunWedge(value: unknown): asserts value is PrivateRunWedge {
  const wedge = value as PrivateRunWedge;
  if (!keys(wedge, "format,group,observedAt,tasks") || wedge.format !== "pi-workflow-private-wedge"
    || !timestamp(wedge.observedAt) || typeof wedge.group !== "string" || wedge.group.length > 512
    || !Array.isArray(wedge.tasks) || wedge.tasks.length > 16
    || wedge.tasks.some(task => !keys(task, "pid,state,wchan") || !Number.isSafeInteger(task.pid) || task.pid < 1
      || !/^[A-Za-z]$/u.test(task.state) || typeof task.wchan !== "string" || !/^[\w.]{0,64}$/u.test(task.wchan))) {
    throw new Error("Invalid private wedge record");
  }
}

/**
 * One-shot root-owned presentation, separate from execution and admission.
 * The caller supplies an original-admission identity and publishes success only
 * after the private owner returns from validation and whole-group drain.
 * No execution SQLite, evidence path, checkpoint or physical grant is exported.
 */
export async function beginPrivateRunPublication(
  bindingRoot: string,
  admission: { runId: string; runHash: string },
) {
  if (process.geteuid?.() !== 0) throw new Error("Private result publication requires root");
  assertIdentity(admission.runId, admission.runHash);
  const parent = await openRootDirectory(bindingRoot);
  let directory: fs.promises.FileHandle | undefined;
  try {
    const target = `${fd(parent)}/${admission.runId}.presentation`;
    try {
      await fs.promises.lstat(target);
      throw new Error("Private result publication already exists");
    } catch (error) { if (!missing(error)) throw error; }
    const staging = `${fd(parent)}/.${admission.runId}.presentation.pending`;
    await fs.promises.mkdir(staging, { mode: 0o700 });
    directory = await fs.promises.open(staging, READ | fs.constants.O_DIRECTORY);
    await lockDirectory(directory);
    const start: PrivateRunStart = {
      format: FORMAT, disposition: DISPOSITION, ...admission,
      startedAt: new Date().toISOString(),
    };
    await publish(directory, "start", start);
    await directory.chown(0, STORAGE_UID);
    await directory.chmod(0o710);
    await directory.sync();
    await fs.promises.rename(staging, target);
    await parent.sync();
    const held = directory;
    let consumed = false, wedged = false;
    return {
      /** Presentation only, before the terminal record. Never part of retry
       * identity: a resumed delivery publishes its terminal without it. */
      async report(value: PrivateRunReport): Promise<void> {
        if (consumed) throw new Error("Private result publication is consumed");
        assertPrivateRunReport(value);
        await publish(held, "report", value);
      },
      async finish(outcome: WorkflowSemanticRunOutcome, endedAt = new Date().toISOString()): Promise<void> {
        if (consumed) throw new Error("Private result publication is consumed");
        consumed = true;
        const terminal: PrivateRunTerminal = {
          format: FORMAT, startHash: stableHash(start), endedAt,
          outcome: outcome.status === "completed"
            ? { status: "completed", result: outcome.result }
            : { status: outcome.status, failure: outcome.failure },
        };
        assertTerminal(terminal, start);
        await publish(held, "terminal", terminal);
      },
      /** Replaces the live projection. Presentation only, before the terminal
       * record, so the final picture is immutable once the run has ended. */
      async live(value: PrivateLiveProjection): Promise<void> {
        if (consumed) return;
        assertPrivateLiveProjection(value, admission.runId);
        await replaceLive(held, value);
      },
      /** First wedge only, and only while the run has no terminal record. */
      async wedged(value: PrivateRunWedge): Promise<void> {
        if (consumed || wedged) return;
        wedged = true;
        assertPrivateRunWedge(value);
        await publish(held, "wedged", value);
      },
      close: () => held.close(),
    };
  } catch (error) {
    await directory?.close();
    throw error;
  } finally { await parent.close(); }
}

/** Root terminal-delivery continuation only. Original execution/intake custody
 * is the caller's responsibility. This function grants no execution or physical
 * authority. A changed terminal (including a reconciliation wait) is immutable. */
export async function resumePrivateRunPublication(
  bindingRoot: string, admission: { runId: string; runHash: string },
  outcome: WorkflowSemanticRunOutcome, endedAt: string,
): Promise<void> {
  if (process.geteuid?.() !== 0) throw new Error("Private result recovery requires root");
  assertIdentity(admission.runId, admission.runHash);
  const parent = await openRootDirectory(bindingRoot);
  let directory: fs.promises.FileHandle | undefined;
  try {
    directory = await fs.promises.open(`${fd(parent)}/${admission.runId}.presentation`,
      READ | fs.constants.O_DIRECTORY);
    const status = await directory.stat();
    if (status.uid || status.gid !== STORAGE_UID || (status.mode & 0o7777) !== 0o710) {
      throw new Error("Private result recovery directory changed custody");
    }
    await lockDirectory(directory);
    const start = await readRecord(directory, "start") as PrivateRunStart | undefined;
    assertStart(start, admission);
    const terminal: PrivateRunTerminal = { format: FORMAT, startHash: stableHash(start), endedAt,
      outcome: outcome.status === "completed"
        ? { status: "completed", result: outcome.result } : { status: outcome.status, failure: outcome.failure } };
    assertTerminal(terminal, start);
    // Deterministic completion time makes all no-replace publication cuts exact
    // retries, including the authenticated two-link window after SIGKILL.
    await publish(directory, "terminal", terminal);
    await parent.sync();
  } finally { try { await directory?.close(); } finally { await parent.close(); } }
}

async function publish(directory: fs.promises.FileHandle, name: RecordName, value: unknown) {
  const bytes = Buffer.from(`${stableJson(value)}\n`);
  if (bytes.length > PRIVATE_RUN_PUBLICATION_BYTES) throw new Error("Private result exceeds publication bound");
  // Older fixed-name staging consumed a one-shot publication. Do not silently
  // ignore it or adopt its bytes under the new publisher.
  try {
    await fs.promises.lstat(`${fd(directory)}/.${name}.pending`);
    throw Object.assign(new Error("Private result staging requires reconciliation"), { code: "EEXIST" });
  } catch (error) { if (!missing(error)) throw error; }
  // One-shot directory/stage ownership is unchanged. The shared no-replace
  // publisher also keeps failed writes out of the authoritative namespace.
  await publishTerminalEvidenceFile({
    target: `${fd(directory)}/${name}.json`, content: bytes,
    bytes: bytes.length, hash: sha256(bytes), visibility: "presentation",
  });
}

/** The one replaceable record: written aside, then renamed over. */
async function replaceLive(directory: fs.promises.FileHandle, value: PrivateLiveProjection) {
  const bytes = Buffer.from(`${stableJson(value)}\n`);
  if (bytes.length > PRIVATE_LIVE_BYTES) throw new Error("Private live presentation exceeds its bound");
  const next = `${fd(directory)}/.${PRIVATE_LIVE_NAME}.next`;
  await fs.promises.rm(next, { force: true });
  const file = await fs.promises.open(next, "wx", 0o600);
  try {
    await file.writeFile(bytes);
    await file.chown(0, STORAGE_UID);
    await file.chmod(0o440);
    await file.sync();
  } finally { await file.close(); }
  await fs.promises.rename(next, `${fd(directory)}/${PRIVATE_LIVE_NAME}`);
}

async function readLive(directory: fs.promises.FileHandle, runId: string): Promise<PrivateLiveProjection | undefined> {
  try {
    const value = await readRecord(directory, "live");
    if (value === undefined) return undefined;
    assertPrivateLiveProjection(value, runId);
    return value;
  } catch { return undefined; /* presentation; the run's status does not depend on it */ }
}

/** Read-only presentation. Never use these records for replay or settlement. */
export async function readPrivateRunPublication(
  bindingRoot: string, original: WorkflowRunRecord,
): Promise<PrivateRunPublication | undefined> {
  assertIdentity(original.runId, stableHash(original));
  let parent: fs.promises.FileHandle;
  try { parent = await openRootDirectory(bindingRoot, "search"); }
  catch (error) { if (missing(error)) return undefined; throw error; }
  let directory: fs.promises.FileHandle | undefined;
  try {
    try {
      directory = await fs.promises.open(
        `${fd(parent)}/${original.runId}.presentation`,
        0x200000 | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
      );
    } catch (error) { if (missing(error)) return undefined; throw error; }
    const status = await directory.stat();
    if (status.uid !== 0 || status.gid !== STORAGE_UID || (status.mode & 0o7777) !== 0o710) {
      throw new Error("Private result directory changed custody");
    }
    const start = await readRecord(directory, "start") as PrivateRunStart | undefined;
    // The directory becomes visible only with a committed start record.
    if (!start) throw new Error("Private result start record is missing");
    assertStart(start, { runId: original.runId, runHash: stableHash(original) });
    const terminal = await readRecord(directory, "terminal") as PrivateRunTerminal | undefined;
    if (!terminal) {
      let wedged: PrivateRunWedge | undefined;
      try {
        const value = await readRecord(directory, "wedged");
        if (value !== undefined) { assertPrivateRunWedge(value); wedged = value; }
      } catch { /* a diagnosis; the run's status does not depend on it */ }
      const live = await readLive(directory, original.runId);
      return { start, ...(wedged ? { wedged } : {}), ...(live ? { live } : {}) };
    }
    assertTerminal(terminal, start);
    let report: PrivateRunReport | undefined;
    try {
      const value = await readRecord(directory, "report");
      if (value !== undefined) { assertPrivateRunReport(value); report = value; }
    } catch { /* the report is presentation; the terminal record stands alone */ }
    const live = await readLive(directory, original.runId);
    return { start, terminal, ...(report ? { report } : {}), ...(live ? { live } : {}) };
  } finally {
    try { await directory?.close(); } finally { await parent.close(); }
  }
}

async function readRecord(directory: fs.promises.FileHandle, name: RecordName) {
  let file: fs.promises.FileHandle;
  try { file = await fs.promises.open(`${fd(directory)}/${name}.json`, READ); }
  catch (error) { if (missing(error)) return undefined; throw error; }
  try {
    const assertCustody = (status: fs.Stats) => {
      if (!status.isFile() || status.nlink < 1 || status.nlink > 2 || status.uid !== 0 || status.gid !== STORAGE_UID
        || (status.mode & 0o7777) !== 0o440 || status.size < 1 || status.size > PRIVATE_RUN_PUBLICATION_BYTES) {
        throw new Error("Private result file changed custody or exceeds bound");
      }
    };
    let before = await file.stat();
    assertCustody(before);
    // The no-replace publisher briefly holds both staging and final links.
    // A concurrent terminal poll must defer, not report corrupted evidence.
    // A dead owner at this cut still requires reconciliation. Never accept a
    // multiply-linked result or relax the already-committed start contract.
    if (before.nlink !== 1) {
      if (name === "start") throw new Error("Private result start file changed link custody");
      try {
        const pending = await fs.promises.lstat(terminalPresentationStagingPath(`${fd(directory)}/${name}.json`));
        if (pending.isFile() && !pending.isSymbolicLink() && pending.dev === before.dev && pending.ino === before.ino) {
          return undefined;
        }
        throw new Error("Private result file changed link custody");
      } catch (error) {
        if (!missing(error)) throw error;
        // Staging can disappear between the first stat and its name lookup.
        before = await file.stat();
        assertCustody(before);
        if (before.nlink !== 1) throw new Error("Private result file changed link custody");
      }
    }
    const bytes = Buffer.alloc(before.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const after = await file.stat();
    if (used !== before.size || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error("Private result changed while reading");
    }
    const source = bytes.subarray(0, used).toString("utf8");
    const value: unknown = JSON.parse(source);
    if (`${stableJson(value)}\n` !== source) throw new Error("Private result is not canonical");
    return value;
  } finally { await file.close(); }
}

const ACTIVE = new Set(["active", "activating", "deactivating", "reloading"]);
const TERMINAL_CACHE = 512;

/**
 * The single status source for runs that execute privately. The public
 * run.sqlite stays the admitted queued image; root publishes the outcome under
 * the binding root. Every reader (catalog, caller, schedules, inbox, console)
 * goes through this overlay, so all of them see one status. A run without a
 * terminal record is running while its unit is live, otherwise it waits for
 * `/flow reconcile`; a published wedge explains either. Terminal records are
 * immutable, so they are cached; nothing else is.
 */
export interface PrivateRunPresented {
  run: WorkflowRunRecord;
  report?: PrivateRunReport;
  live?: PrivateLiveProjection;
}

export class PrivateRunPresentation {
  readonly bindingRoot: string;
  private readonly active: (run: WorkflowRunRecord) => Promise<boolean>;
  private readonly terminal = new Map<string, PrivateRunPresented>();

  constructor(options: { bindingRoot?: string; active?: (run: WorkflowRunRecord) => Promise<boolean> } = {}) {
    this.bindingRoot = options.bindingRoot ?? PRIVATE_RUN_PUBLICATION_ROOT;
    this.active = options.active ?? unitActive;
  }

  async present(original: WorkflowRunRecord): Promise<WorkflowRunRecord> {
    return (await this.read(original)).run;
  }

  /** Per-agent outcome and usage of a finished private run, if published. */
  async report(original: WorkflowRunRecord): Promise<PrivateRunReport | undefined> {
    return (await this.read(original)).report;
  }

  /** Presented status with the published report and live projection. */
  async presented(original: WorkflowRunRecord): Promise<PrivateRunPresented> {
    return await this.read(original);
  }

  private async read(original: WorkflowRunRecord): Promise<PrivateRunPresented> {
    if (!workflowUsesPrivilegedWorkspace(original.capabilities ?? [])) return { run: original };
    const key = `${original.runId}:${stableHash(original)}`;
    const cached = this.terminal.get(key);
    if (cached) return structuredClone(cached);
    let publication = await readPrivateRunPublication(this.bindingRoot, original);
    if (!publication?.terminal) {
      const active = await this.active(original);
      // A result may be published between the first read and unit exit.
      if (!active) publication = await readPrivateRunPublication(this.bindingRoot, original);
      // Never admitted (no root intake): still the queued, launchable image.
      if (!active && !publication && !await this.admitted(original.runId)) return { run: original };
      if (!publication?.terminal) {
        return { run: presentPrivateRun(original, publication, active),
          ...(publication?.live ? { live: publication.live } : {}) };
      }
    }
    const value = { run: presentPrivateRun(original, publication, false),
      ...(publication.report ? { report: publication.report } : {}),
      ...(publication.live ? { live: publication.live } : {}) };
    if (this.terminal.size >= TERMINAL_CACHE) this.terminal.delete(this.terminal.keys().next().value!);
    this.terminal.set(key, value);
    return structuredClone(value);
  }

  private async admitted(runId: string): Promise<boolean> {
    try { await fs.promises.lstat(`${this.bindingRoot}/${runId}.workspace-intake`); return true; }
    catch (error) { if (missing(error)) return false; throw error; }
  }
}

async function unitActive(run: WorkflowRunRecord): Promise<boolean> {
  const { SystemdWorkflowPrivilegedCoordinatorInspector } = await import("./privileged-launch-client.js");
  return ACTIVE.has((await new SystemdWorkflowPrivilegedCoordinatorInspector().inspect(run.runId)).activeState);
}

/** Detached view only: never write this over either database. */
export function presentPrivateRun(
  original: WorkflowRunRecord,
  publication: PrivateRunPublication | undefined,
  active: boolean,
): WorkflowRunRecord {
  const run = structuredClone(original);
  const outcome = publication?.terminal?.outcome;
  run.revision = original.revision + (outcome || !active ? 2 : 1);
  run.status = outcome?.status ?? (active ? "running" : "waiting");
  delete run.reason;
  delete run.result;
  delete run.rootTerminalKey;
  delete run.currentOperationId;
  delete run.endedAt;
  run.startedAt = publication?.start.startedAt;
  run.updatedAt = publication?.terminal?.endedAt ?? publication?.start.startedAt ?? original.updatedAt;
  if (outcome?.status === "completed") run.result = structuredClone(outcome.result);
  else if (outcome) run.reason = structuredClone(outcome.failure);
  else if (publication?.wedged) run.reason = privateRunWedgedReason(original.runId, publication.wedged, active);
  else if (!active) run.reason = privateRunReconciliationReason(original.runId);
  if (["completed", "failed", "stopped"].includes(run.status)) run.endedAt = run.updatedAt;
  return run;
}

function assertTerminal(value: PrivateRunTerminal, start: PrivateRunStart) {
  if (!keys(value, "endedAt,format,outcome,startHash") || value.format !== FORMAT
    || value.startHash !== stableHash(start) || !timestamp(value.endedAt)
    || value.endedAt < start.startedAt || !object(value.outcome)) {
    throw new Error("Private result changed start association");
  }
  const outcome = value.outcome;
  if (outcome.status === "completed") {
    if (!keys(outcome, "result,status") || outcome.result === undefined) throw new Error("Private result lacks authored output");
  } else if (!["failed", "waiting", "paused", "stopped"].includes(outcome.status)
    || !keys(outcome, "failure,status") || !object(outcome.failure)) {
    throw new Error("Invalid private result outcome");
  }
}
function assertStart(value: PrivateRunStart | undefined, admission: { runId: string; runHash: string }): asserts value is PrivateRunStart {
  if (!value || !keys(value, "disposition,format,runHash,runId,startedAt")
    || value.format !== FORMAT || value.disposition !== DISPOSITION
    || value.runId !== admission.runId || value.runHash !== admission.runHash
    || !timestamp(value.startedAt)) throw new Error("Private result changed admission identity");
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function keys(value: unknown, expected: string) {
  return object(value) && Object.keys(value).sort().join(",") === expected;
}
function timestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
function missing(error: unknown) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
function assertIdentity(runId: string, runHash: string) {
  if (!/^flow_[a-f0-9]{32}$/u.test(runId) || !HASH.test(runHash)) throw new Error("Invalid private result identity");
}
