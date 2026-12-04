import fs from "node:fs";
import { privateCapsuleFiles } from "./private-capsules.js";
import path from "node:path";
import crypto from "node:crypto";
import { WorkflowRunDatabaseReader } from "../persistence/run-database.js";
import { parseWorkflowRunProjectContext, WORKFLOW_RUN_PROJECT_FILE } from "../persistence/run-project-root.js";
import { importExclusions } from "../workspaces/project-ignore.js";
import type { ProjectIgnorePolicy } from "../workspaces/project-ignore-policy.js";
import { BtrfsNativeHelper, btrfsPhysicalAuthority,
  type BtrfsBootstrapResult, type BtrfsSnapshotResult } from "../workspaces/btrfs-native.js";
import { WORKFLOW_STORAGE_POLICY, WORKFLOW_STORAGE_POLICY_HASH } from "../workspaces/storage-policy.js";
import type { WorkflowPrivilegedLaunchPolicy } from "./privileged-run-binding.js";
import { checkedPrivateQuota, type PrivateQuotaObservation } from "./private-storage-quota.js";
import type { prepareWorkflowWorkspaceIntake } from "./workspace-intake.js";
import { openRootDirectory } from "./root-directory-custody.js";
import { lockDirectory } from "./directory-lease.js";
import { openRootLifecycleDirectory, readRootLifecycleRecord } from "./root-directory-custody.js";
import { publishTerminalEvidenceRecord, recoverTerminalEvidenceStaging } from "./terminal-evidence-files.js";
import { stableJson } from "../utils/stable-json.js";
import { stableHash } from "../utils/hashes.js";
import type { PrivateScratchObservation, PrivateScratchStorage } from "./private-scratch-storage.js";
import { readPrivateExecutionCompletion } from "./private-execution-completion.js";
import type { WorkflowSemanticRunOutcome } from "./semantic-engine.js";
import { DIR, READ, fd } from "./held.js";
import { STORAGE_UID } from "./identities.js";

const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);
type Intake = Awaited<ReturnType<typeof prepareWorkflowWorkspaceIntake>>;
type QuotaInput = { root: fs.promises.FileHandle; runId: string; filesystemUuid: string; metadataUuid: string };
type Quota = {
  ensureRunQuota(input: QuotaInput): Promise<PrivateQuotaObservation>;
  inspectRunQuotaMember(input: QuotaInput & { subvolumeId: string }): Promise<PrivateQuotaObservation>;
};
export interface PrivateWorkspaceAdmission {
  format: string; productionAdmission: false; runId: string; intakeHash: string; qName: string; wName: string;
  q: BtrfsBootstrapResult; w: BtrfsSnapshotResult; scratch: PrivateScratchObservation;
  quota: PrivateQuotaObservation;
}
export interface PrivateRecoveryWorkspace {
  parent: fs.promises.FileHandle; intake: fs.promises.FileHandle; directory: fs.promises.FileHandle;
  input: Intake; ignored: readonly string[]; ignorePolicy: ProjectIgnorePolicy | null;
  admissionHash: string; admitted: PrivateWorkspaceAdmission;
}
export interface PrivateCheckpointReceipt {
  format: "pi-workflow-private-checkpoint-complete";
  runId: string;
  admissionHash: string;
  intentHash: string;
  observationHash: string;
  accountingHash: string;
  objectName: string;
  generation: number;
  disposition: "captured-not-accepted";
}

async function hashInput(base: string, name: string, maximum: number) {
  const h = await fs.promises.open(path.join(base, name), READ);
  try {
    const s = await h.stat();
    if (!s.isFile() || s.nlink !== 1 || s.uid !== 0 || s.gid !== 0
      || (s.mode & 0o7777) !== 0o600 || s.size < 1 || s.size > maximum) throw new Error("Private workspace input lost custody");
    const digest = crypto.createHash("sha256");
    for await (const chunk of h.createReadStream({ autoClose: false, highWaterMark: 65536 })) digest.update(chunk);
    return `sha256:${digest.digest("hex")}`;
  } finally { await h.close(); }
}

/** No symlink component, including ancestors. These are input handles, not trusted
 * executable ancestry. The private binding and native importer constrain their use. */
async function openSource(name: string) {
  if (path.resolve(name) !== name) throw new Error("Noncanonical workspace source");
  let current = await fs.promises.open("/", DIR);
  try {
    for (const part of name.split("/").filter(Boolean)) {
      const next = await fs.promises.open(path.join(fd(current), part), DIR);
      await current.close(); current = next;
    }
    return current;
  } catch (error) { await current.close(); throw error; }
}

async function readPrivateInput(intake: fs.promises.FileHandle, runId: string, policy: WorkflowPrivilegedLaunchPolicy) {
  const input = await readRootLifecycleRecord(fd(intake), "input.json") as Intake | undefined;
  const intent = await readRootLifecycleRecord(fd(intake), "intent.json");
  if (!input || input.format !== "pi-workflow-workspace-intake"
    || input.productionAdmission !== false || input.disposition !== "storage-unadmitted"
    || input.runId !== runId || input.releaseHash !== policy.releaseHash
    || input.runDirectory !== path.join(policy.runRoot, runId)
    || !intent || Object.entries(intent).some(([k, v]) => !same(v, input[k as keyof Intake]))) {
    throw new Error("Private workspace intake changed authority");
  }
  const capsules = await fs.promises.open(path.join(fd(intake), "capsules"), DIR);
  let capsuleFiles: string[];
  try { capsuleFiles = privateCapsuleFiles(await fs.promises.readdir(fd(capsules))); }
  finally { await capsules.close(); }
  const names = [...capsuleFiles, "source.flow.ts", "context/static-resources.json", "context/executable.js", "context/invocation.json",
    "context/registry-policy.json", "context/invocation-resources.json", "context/runtime-api.json", WORKFLOW_RUN_PROJECT_FILE];
  if (!same(Object.keys(input.inputs).sort(), names.sort())) throw new Error("Private workspace input surface changed");
  if (await hashInput(fd(intake), "run.sqlite", 256 * 1024 * 1024) !== input.databaseHash) throw new Error("Private workspace database changed");
  for (const name of names) if (await hashInput(fd(intake), name, 4 * 1024 * 1024) !== input.inputs[name]) throw new Error("Private workspace source changed");
  const db = WorkflowRunDatabaseReader.open(path.join(fd(intake), "run.sqlite"));
  let binding;
  try {
    db.validateIntegrity();
    const run = db.readRun();
    binding = db.readProjectBinding();
    if (!binding || run.runId !== runId || run.status !== "queued"
      || !run.capabilities.includes("read-project")
      || run.capabilities.some(capability => !["read-project", "mediated-network", "proposal-write", "host-command"].includes(capability))
      || run.workflow.snapshotHash !== input.snapshotHash || stableHash(run) !== input.runHash
      || binding.bindingHash !== input.projectBindingHash || binding.bootstrapFormat !== "pi-workflow-ancestor-source"
      || run.storagePolicyHash !== WORKFLOW_STORAGE_POLICY_HASH
      || db.listSubvolumeObjects().length || db.listSubvolumeActions().length
      || db.listRunStorageQuotas().length || db.listRunStorageQuotaMembers().length) {
      throw new Error("Private workspace requires queued, unadmitted workspace input");
    }
  } finally { db.close(); }
  const relative = path.relative(binding.canonicalRoot, input.projectRoot);
  const cwdRelative = path.relative(input.projectRoot, input.projectCwd);
  const confined = (p: string) => p !== ".." && !p.startsWith("../") && !path.isAbsolute(p);
  if (!confined(relative) || !confined(cwdRelative) || input.projectRelative !== (relative || ".")
    || path.join(binding.canonicalRoot, binding.cwdRelative) !== input.projectCwd) throw new Error("Private workspace project escaped binding");
  // The hashed intake copy, never the public run directory.
  const project = parseWorkflowRunProjectContext(
    await fs.promises.readFile(path.join(fd(intake), WORKFLOW_RUN_PROJECT_FILE), "utf8"), binding);
  if (project.projectRoot !== input.projectRoot) throw new Error("Private workspace project context changed");
  return { input, binding, relative, cwdRelative, ignored: Object.freeze(project.ignored), ignorePolicy: project.ignorePolicy };
}

const RECONCILE_FORMAT = "pi-workflow-private-reconcile-request";
export interface PrivateReconcileRequest {
  format: typeof RECONCILE_FORMAT; productionAdmission: false; runId: string; requestedAt: string;
}

/** Operator authority, recorded once in the intake, to conclude a run whose
 * owner is gone. Without it an interrupted run is only ever refused. */
export async function readPrivateReconcileRequest(intake: string, runId: string): Promise<PrivateReconcileRequest | undefined> {
  const value = await readRootLifecycleRecord(intake, "reconcile.json") as PrivateReconcileRequest | undefined;
  if (value && (Object.keys(value).sort().join(",") !== "format,productionAdmission,requestedAt,runId"
    || value.format !== RECONCILE_FORMAT || value.productionAdmission !== false || value.runId !== runId
    || typeof value.requestedAt !== "string" || new Date(value.requestedAt).toISOString() !== value.requestedAt)) {
    throw new Error("Private reconcile request changed identity");
  }
  return value;
}

/** What reconciliation commits for a run that left no result and no bundle:
 * nothing reached the project, and everything retained stays as evidence. */
export function privateInterruptedOutcome() {
  return { status: "failed" as const, failure: {
    code: "interrupted-private-execution",
    summary: "The private owner ended without a result. Reconciliation concluded the run as failed; "
      + "nothing was accepted or applied to the project, and its retained state is kept as evidence.",
    retryable: false,
  } };
}

/** Root broker side of `/flow reconcile`: under the intake lease, record the
 * request once and return the admitted run directory. Undefined when the run
 * was never admitted. The run-ID owner does the actual work. */
export async function requestPrivateReconciliation(
  runId: string, policy: WorkflowPrivilegedLaunchPolicy,
): Promise<string | undefined> {
  if (process.geteuid?.() !== 0 || !/^flow_[a-f0-9]{32}$/u.test(runId)) {
    throw new Error("Private reconciliation requires root and an original run identity");
  }
  const parent = await openRootDirectory(policy.bindingRoot);
  let intake: fs.promises.FileHandle | undefined;
  try {
    try { intake = await openRootLifecycleDirectory(fd(parent), `${runId}.workspace-intake`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    await lockDirectory(intake);
    const { input } = await readPrivateInput(intake, runId, policy);
    if (!await readPrivateReconcileRequest(fd(intake), runId)) {
      await publishTerminalEvidenceRecord(fd(intake), "reconcile.json", {
        format: RECONCILE_FORMAT, productionAdmission: false, runId, requestedAt: new Date().toISOString(),
      } satisfies PrivateReconcileRequest);
    }
    return input.runDirectory;
  } finally { try { await intake?.close(); } finally { await parent.close(); } }
}

/** Reopen only a committed terminal result under original intake custody.
 * Existence of any earlier intake consumes ordinary launch, even if completion
 * is missing or corrupt. No public source, W, quotas or semantic DB are opened.
 * A reconcile request also admits the two states with nothing to finish: an
 * owner that ended before workspace admission is delivered as interrupted
 * here, and one that ended before its execution intent goes to `recover`.
 * The trusted caller must hold the issued identity lease and observe absence. */
export async function withPrivateWorkspaceCompletion<T>(
  runId: string, policy: WorkflowPrivilegedLaunchPolicy,
  deliver: (saved: { outcome: WorkflowSemanticRunOutcome; endedAt: string }, input: Intake) => Promise<T>,
  recover?: (workspace: PrivateRecoveryWorkspace) => Promise<T>,
): Promise<{ result: T } | undefined> {
  if (process.geteuid?.() !== 0 || !/^flow_[a-f0-9]{32}$/u.test(runId)) {
    throw new Error("Private completion requires root and an original run identity");
  }
  const parent = await openRootDirectory(policy.bindingRoot);
  let intake: fs.promises.FileHandle | undefined, directory: fs.promises.FileHandle | undefined;
  try {
    try { intake = await openRootLifecycleDirectory(fd(parent), `${runId}.workspace-intake`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    await lockDirectory(intake);
    const { input, ignored, ignorePolicy } = await readPrivateInput(intake, runId, policy);
    const reconcile = await readPrivateReconcileRequest(fd(intake), runId);
    try { directory = await openRootLifecycleDirectory(fd(intake), "workspace"); }
    catch (error) { if (!reconcile || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (directory) await recoverTerminalEvidenceStaging(`${fd(directory)}/admitted.json`);
    const admitted = directory && await readRootLifecycleRecord(fd(directory), "admitted.json") as PrivateWorkspaceAdmission | undefined;
    if (!admitted && reconcile) {
      // No worker is issued before admission. The request time keeps every
      // retried delivery of this conclusion byte-identical.
      return { result: await deliver({ outcome: privateInterruptedOutcome(), endedAt: reconcile.requestedAt }, input) };
    }
    if (!directory || !admitted || admitted.format !== "pi-workflow-private-workspace" || admitted.productionAdmission !== false
      || admitted.runId !== runId || admitted.intakeHash !== stableHash(input)) {
      throw new Error("Private completion lacks original workspace admission");
    }
    const base = fd(directory);
    const admissionHash = stableHash(admitted);
    const intent = await readRootLifecycleRecord(base, "execution-intent.json");
    if (intent === undefined ? !reconcile
      : !same(intent, { format: "pi-workflow-private-execution", productionAdmission: false, runId, admissionHash })) {
      throw new Error("Private completion changed execution admission");
    }
    await recoverTerminalEvidenceStaging(`${base}/execution-complete.json`);
    await recoverTerminalEvidenceStaging(`${base}/execution-outcome.json`);
    if (recover && !await readRootLifecycleRecord(base, "execution-complete.json")) {
      return { result: await recover({ parent, intake, directory, input, ignored, ignorePolicy, admissionHash, admitted }) };
    }
    const { completion, outcome } = await readPrivateExecutionCompletion(base, { runId, admissionHash });
    return { result: await deliver({ outcome, endedAt: completion.endedAt }, input) };
  } finally {
    try { await directory?.close(); }
    finally { try { await intake?.close(); } finally { await parent.close(); } }
  }
}

/** Root-only, one-shot workspace ownership. Never accepts an intake receipt from
 * the caller. The existing private intake is reread under its lease. The callback
 * is trusted root code, not a coordinator request or a recovery permission.
 * Private records are authority; the queued input SQLite remains an input image.
 */
export async function withPrivateWorkspace<T>(
  runId: string, policy: WorkflowPrivilegedLaunchPolicy,
  dependencies: { helper: BtrfsNativeHelper; quota: Quota; scratch: PrivateScratchStorage; setupSignal?: AbortSignal },
  operate: (workspace: {
    runId: string; admissionHash: string; q: fs.promises.FileHandle; w: fs.promises.FileHandle;
    lease: fs.promises.FileHandle; directory: fs.promises.FileHandle;
    /** Every persistent semantic write belongs to this held subvolume. */
    scratch: fs.promises.FileHandle;
    checkScratch(): Promise<void>;
    retireScratch(): Promise<void>;
    /** Held root-private input; never passed to an unprivileged worker. */
    intake: fs.promises.FileHandle;
    /** Live source opened before Q creation, retained for conflict-safe apply. */
    project: fs.promises.FileHandle;
    /** Admitted ignored paths: never compared, selected or applied. */
    ignored: readonly string[];
    ignorePolicy: ProjectIgnorePolicy | null;
    projectRoot: string;
    settlementParent: fs.promises.FileHandle;
    cwdRelative: string;
  }) => Promise<T>,
): Promise<T> {
  if (process.geteuid?.() !== 0) throw new Error("Private workspace requires root");
  if (!/^flow_[a-f0-9]{32}$/u.test(runId)) throw new Error("Invalid private workspace run");
  const handles: fs.promises.FileHandle[] = [];
  const hold = (h: fs.promises.FileHandle) => { handles.push(h); return h; };
  let failure: unknown;
  let base: string | undefined;
  try {
    const signal = dependencies.setupSignal;
    signal?.throwIfAborted();
    const parent = hold(await openRootDirectory(policy.bindingRoot));
    const intake = hold(await openRootLifecycleDirectory(fd(parent), `${runId}.workspace-intake`));
    await lockDirectory(intake);
    const { input, binding, relative, cwdRelative, ignored, ignorePolicy } = await readPrivateInput(intake, runId, policy);
    const ancestor = hold(await openSource(binding.canonicalRoot));
    const { helper, quota } = dependencies;
    if (!same(btrfsPhysicalAuthority(await helper.inspect(ancestor, signal)), binding.liveAuthority)) throw new Error("Private workspace ancestor changed");
    let project = ancestor;
    for (const part of relative.split("/").filter(Boolean)) project = hold(await fs.promises.open(path.join(fd(project), part), DIR));
    const source = await helper.inspectPathIdentity(project, signal);
    const ancestorIdentity = await helper.inspectPathIdentity(ancestor, signal);
    if (source.subvolumeId !== ancestorIdentity.subvolumeId || source.mountId !== ancestorIdentity.mountId
      || source.uid !== String(STORAGE_UID) || source.gid !== String(STORAGE_UID)) throw new Error("Private workspace project changed tree");

    // Consume before any ioctl. Every existing attempt requires reconciliation.
    await fs.promises.mkdir(path.join(fd(intake), "workspace"), { mode: 0o700 });
    const directory = hold(await openRootLifecycleDirectory(fd(intake), "workspace"));
    base = fd(directory);
    await intake.sync();
    const qName = `obj_${stableHash({ runId, input: stableHash(input), role: "Q" }).slice(7, 39)}`;
    const wName = `obj_${stableHash({ runId, input: stableHash(input), role: "W" }).slice(7, 39)}`;
    const plan = { format: "pi-workflow-private-workspace", productionAdmission: false,
      runId, intakeHash: stableHash(input), storagePolicyHash: WORKFLOW_STORAGE_POLICY_HASH,
      source, ancestor: binding.liveAuthority, qName, wName, cwdRelative,
      ignored: { count: ignored.length, hash: stableHash(ignored), policyHash: stableHash(ignorePolicy) } };
    await publishTerminalEvidenceRecord(base, "intent.json", plan);
    // Btrfs st_dev differs between subvolumes on one filesystem. The native
    // quota operation validates the held destination's FS/metadata UUIDs
    // before effects; those UUIDs must also match the admitted source.
    if (binding.storageFilesystemUuid !== binding.liveAuthority.filesystemUuid
      || binding.storageMetadataUuid !== binding.liveAuthority.metadataUuid) throw new Error("Private workspace changed filesystem");
    const space = await fs.promises.statfs(base, { bigint: true });
    if (space.bavail * space.bsize < BigInt(WORKFLOW_STORAGE_POLICY.filesystem.admissionReserveBytes)) throw new Error("Private workspace reserve unavailable");
    const args = { root: directory, runId, filesystemUuid: binding.storageFilesystemUuid, metadataUuid: binding.storageMetadataUuid };
    const accounting = checkedPrivateQuota(await quota.ensureRunQuota(args), runId, binding.storageFilesystemUuid);
    signal?.throwIfAborted();
    const storageRunId = accounting.mode === "qgroup" ? runId : undefined;
    await publishTerminalEvidenceRecord(base, "quota.json", accounting);
    const scratchObservation = await dependencies.scratch.create(args);
    signal?.throwIfAborted();
    if (scratchObservation.readOnly || scratchObservation.mode !== accounting.mode) throw new Error("Private scratch changed admission mode or was not created writable");
    const scratch = hold(await openRootLifecycleDirectory(base, "scratch"));
    const scratchIdentity = await scratch.stat();
    let scratchRetired = false;
    await publishTerminalEvidenceRecord(base, "scratch.json", scratchObservation);
    async function checkScratch() {
      const named = await fs.promises.lstat(`${base}/scratch`);
      const held = await scratch.stat();
      const current = await dependencies.scratch.inspect(args);
      if (named.dev !== held.dev || named.ino !== held.ino
        || held.dev !== scratchIdentity.dev || held.ino !== scratchIdentity.ino
        || held.uid || held.gid || (held.mode & 0o7777) !== 0o700
        || current.subvolumeId !== scratchObservation.subvolumeId
        || current.subvolumeUuid !== scratchObservation.subvolumeUuid
        || current.mode !== scratchObservation.mode || current.qgroupId !== scratchObservation.qgroupId
        || current.maximumReferencedBytes !== scratchObservation.maximumReferencedBytes || current.readOnly !== scratchRetired
        || (await helper.children(scratch)).hasChildren) throw new Error("Private scratch changed held quota custody");
    }
    async function retireScratch() {
      await checkScratch();
      if (scratchRetired) throw new Error("Private scratch retirement is already consumed");
      await publishTerminalEvidenceRecord(base!, "scratch-retirement-intent.json", scratchObservation);
      const before = await helper.inspect(scratch);
      const after = await helper.sealHeld(scratch, before);
      scratchRetired = true;
      await checkScratch();
      await publishTerminalEvidenceRecord(base!, "scratch-retirement-complete.json", {
        subvolumeId: scratchObservation.subvolumeId, inspection: after,
        disposition: "immutable-retained-scratch",
      });
    }
    await checkScratch();
    signal?.throwIfAborted();
    const qResult = await helper.bootstrap({ sourcePath: project, parentPath: directory, name: qName,
      storageRunId: runId, storageQuota: accounting.mode === "qgroup",
      exclude: importExclusions(ignored), signal });
    await publishTerminalEvidenceRecord(base, "q.json", qResult);
    if (!same(qResult.sourceRoot, source)) throw new Error("Private workspace clean import changed source identity");
    const q = hold(await fs.promises.open(path.join(base, qName), DIR));
    if (!qResult.readOnly || qResult.createIoctlErrno !== 0 || (await helper.children(q, signal)).hasChildren) throw new Error("Invalid private baseline");
    const qQuota = checkedPrivateQuota(await quota.inspectRunQuotaMember({ ...args, subvolumeId: qResult.subvolumeId }),
      runId, binding.storageFilesystemUuid, accounting.mode, true);
    await publishTerminalEvidenceRecord(base, "q-quota.json", qQuota);
    await publishTerminalEvidenceRecord(base, "w-intent.json", { q: btrfsPhysicalAuthority(qResult), wName });
    const wResult = await helper.snapshot({ sourcePath: q, parentPath: directory, name: wName,
      expectedSource: qResult, readOnly: false, runId: storageRunId, signal });
    await publishTerminalEvidenceRecord(base, "w.json", wResult);
    const w = hold(await fs.promises.open(path.join(base, wName), DIR));
    if (wResult.snapshotIoctlErrno !== 0 || (await helper.children(w, signal)).hasChildren) throw new Error("Invalid private workspace");
    const wQuota = checkedPrivateQuota(await quota.inspectRunQuotaMember({ ...args, subvolumeId: wResult.subvolumeId }),
      runId, binding.storageFilesystemUuid, accounting.mode, true);
    const admitted = { ...plan, q: qResult, w: wResult, quota: accounting, qQuota, wQuota, scratch: scratchObservation };
    await publishTerminalEvidenceRecord(base, "admitted.json", admitted);
    signal?.throwIfAborted();
    const admissionHash = stableHash(admitted);
    return await operate({ runId, admissionHash, q, w, lease: intake, directory, scratch, checkScratch, retireScratch, intake, cwdRelative,
      project, ignored, ignorePolicy, projectRoot: input.projectRoot, settlementParent: parent });
  } catch (error) {
    failure = error;
    if (base) {
      try { await publishTerminalEvidenceRecord(base, "interrupted.json", { productionAdmission: false,
        runId, disposition: "retain", error: String(error), workerAbsence: "not-established-by-admission" }); }
      catch (publication) { failure = new AggregateError([error, publication], "Private workspace failure publication failed", { cause: error }); }
    }
    throw failure;
  } finally {
    const errors: unknown[] = [];
    for (const h of handles.reverse()) try { await h.close(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError([...(failure === undefined ? [] : [failure]), ...errors], "Private workspace cleanup failed", { cause: failure ?? errors[0] });
  }
}
