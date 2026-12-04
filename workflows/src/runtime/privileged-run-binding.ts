import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import {
  WorkflowRunDatabaseReader,
} from "../persistence/run-database.js";
import type {
  WorkflowProjectBindingRecord,
  WorkflowRunRecord,
} from "../persistence/run-database-types.js";
import {
  workflowProposalAuthority,
  workflowUsesPrivilegedWorkspace,
  type WorkflowProposalAuthority,
} from "../proposals/workflow-authority.js";
import {
  readWorkflowInvocationSnapshot,
} from "../persistence/workflow-invocation.js";
import { workflowRunRoot } from "../persistence/paths.js";
import { stableJson } from "../utils/stable-json.js";
import {
  assertExactWorkflowRunId,
  type WorkflowPrivilegedLaunchErrorCode,
} from "./privileged-launch-contract.js";
import {
  verifyInstalledWorkflowRelease,
  verifyWorkflowRelease,
  type VerifiedWorkflowRelease,
} from "./release-manifest.js";
import {
  WORKFLOW_STORAGE_POLICY_HASH,
} from "../workspaces/storage-policy.js";
import {
  copyStorageDatabase,
  storagePathIdentity,
  type StoragePathIdentity,
} from "./storage-admission-custody.js";
import { openRootDirectory } from "./root-directory-custody.js";
import { STORAGE_UID } from "./identities.js";
import { DIR, READ, fd } from "./held.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const ADMISSIONS = new Set(["guest", "disposable-host"]);

export type WorkflowPrivilegedTestAdmission = "guest" | "disposable-host";

export interface WorkflowPrivilegedLaunchPolicy {
  releaseRoot: string;
  releaseHash: string;
  releaseAttestationPath: string;
  runRoot: string;
  bindingRoot: string;
  agentDir: string;
  userHome: string;
  admission: WorkflowPrivilegedTestAdmission;
  storageUid: typeof STORAGE_UID;
  storageGid: typeof STORAGE_UID;
}

export interface PreparedWorkflowPrivilegedStorageRun {
  policy: WorkflowPrivilegedLaunchPolicy;
  release: VerifiedWorkflowRelease;
  run: WorkflowRunRecord;
  runDirectory: string;
  projectBinding: WorkflowProjectBindingRecord;
  directoryIdentity: StoragePathIdentity;
  databaseIdentity: StoragePathIdentity;
  validationDatabasePath: string;
  directoryHandle: fs.promises.FileHandle;
  databaseHandle: fs.promises.FileHandle;
  dispose(): Promise<void>;
}

export class WorkflowPrivilegedRunBindingError extends Error {
  constructor(
    readonly code: WorkflowPrivilegedLaunchErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WorkflowPrivilegedRunBindingError";
  }
}

export function workflowPrivilegedLaunchPolicyFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): WorkflowPrivilegedLaunchPolicy {
  const releaseRoot = exactAbsoluteEnvironment(
    environment.PI_WORKFLOW_RELEASE_ROOT,
    "release root",
  );
  const releaseHash = exactHashEnvironment(
    environment.PI_WORKFLOW_RELEASE_HASH,
    "release hash",
  );
  if (path.basename(releaseRoot) !== releaseHash.slice("sha256:".length)) {
    throw new WorkflowPrivilegedRunBindingError(
      "runtime-unavailable",
      "Installed release directory differs from its release hash",
    );
  }
  const admission = environment.PI_WORKFLOW_PRIVILEGED_ADMISSION;
  if (!admission || !ADMISSIONS.has(admission)) {
    throw new WorkflowPrivilegedRunBindingError(
      "run-not-admitted",
      "Privileged proposal admission is disabled",
    );
  }
  return Object.freeze({
    releaseRoot,
    releaseHash,
    releaseAttestationPath: exactAbsoluteEnvironment(
      environment.PI_WORKFLOW_RELEASE_ATTESTATION,
      "release attestation",
    ),
    runRoot: exactAbsoluteEnvironment(
      environment.PI_WORKFLOW_PRIVILEGED_RUN_ROOT,
      "run root",
    ),
    bindingRoot: exactAbsoluteEnvironment(
      environment.PI_WORKFLOW_PRIVILEGED_BINDING_ROOT,
      "binding root",
    ),
    agentDir: exactAbsoluteEnvironment(
      environment.PI_CODING_AGENT_DIR,
      "agent directory",
    ),
    userHome: exactAbsoluteEnvironment(
      environment.HOME,
      "storage user home",
    ),
    admission: admission as WorkflowPrivilegedTestAdmission,
    storageUid: STORAGE_UID,
    storageGid: STORAGE_UID,
  });
}

export async function prepareWorkflowPrivilegedStorageRun(
  runId: string,
  policyInput: WorkflowPrivilegedLaunchPolicy,
  options: {
    requireRoot?: boolean;
    requireRootOwnership?: boolean;
    preverifiedRelease?: VerifiedWorkflowRelease;
  } = {},
): Promise<PreparedWorkflowPrivilegedStorageRun> {
  return prepareStorageInput(runId, policyInput, options, "ordinary");
}

/** Preparation only. Does not admit physical storage or issue a worker. */
export async function prepareWorkflowPrivilegedWorkspaceInput(
  runId: string,
  policy: WorkflowPrivilegedLaunchPolicy,
  options: { preverifiedRelease?: VerifiedWorkflowRelease } = {},
): Promise<PreparedWorkflowPrivilegedStorageRun> {
  return prepareStorageInput(runId, policy, {
    ...(options.preverifiedRelease ? { preverifiedRelease: options.preverifiedRelease } : {}),
  }, "workspace");
}

async function prepareStorageInput(
  runId: string,
  policyInput: WorkflowPrivilegedLaunchPolicy,
  options: {
    requireRoot?: boolean; requireRootOwnership?: boolean;
    preverifiedRelease?: VerifiedWorkflowRelease;
  },
  route: "ordinary" | "workspace",
): Promise<PreparedWorkflowPrivilegedStorageRun> {
  assertExactWorkflowRunId(runId);
  const requireRoot = options.requireRoot ?? true;
  const requireRootOwnership = options.requireRootOwnership ?? true;
  if (requireRoot && (process.geteuid?.() ?? -1) !== 0) {
    throw new WorkflowPrivilegedRunBindingError(
      "peer-not-authorized",
      "Privileged storage admission requires root",
    );
  }
  const policy = normalizePolicy(policyInput);
  const release = options.preverifiedRelease
    ? exactPreverifiedRelease(options.preverifiedRelease, policy)
    : await (
      requireRootOwnership
        ? verifyInstalledWorkflowRelease(
            policy.releaseRoot,
            policy.releaseHash,
            policy.releaseAttestationPath,
            { requireRootOwnership: true },
          )
        : verifyWorkflowRelease(
            policy.releaseRoot,
            policy.releaseHash,
          )
    ).catch(error => {
      throw new WorkflowPrivilegedRunBindingError(
        "runtime-unavailable",
        "Installed workflow release failed validation",
        { cause: error },
      );
    });
  if (release.manifest.productionAdmission !== false) {
    throw new WorkflowPrivilegedRunBindingError(
      "runtime-unavailable",
      "Test boundary received a production-admitted release",
    );
  }
  await validatePolicyDirectories(policy, requireRootOwnership);
  const runDirectory = path.join(policy.runRoot, runId);
  let directoryIdentity: StoragePathIdentity;
  let databaseIdentity: StoragePathIdentity;
  try {
    const [runRootStatus, runStatus, realRun, databaseStatus] =
      await Promise.all([
        fs.promises.lstat(policy.runRoot),
        fs.promises.lstat(runDirectory),
        fs.promises.realpath(runDirectory),
        fs.promises.lstat(path.join(runDirectory, "run.sqlite")),
      ]);
    if (
      !runRootStatus.isDirectory()
      || runRootStatus.isSymbolicLink()
      || !runStatus.isDirectory()
      || runStatus.isSymbolicLink()
      || realRun !== runDirectory
      || !ownedByStorageOrRoot(runStatus, policy)
      || (runStatus.mode & 0o007) !== 0
      || !databaseStatus.isFile()
      || databaseStatus.isSymbolicLink()
      || databaseStatus.nlink !== 1
      || !ownedByStorageOrRoot(databaseStatus, policy)
      || (databaseStatus.mode & 0o027) !== 0
    ) {
      throw new Error("Unsafe privileged workflow storage path");
    }
    directoryIdentity = storagePathIdentity(runStatus);
    databaseIdentity = storagePathIdentity(databaseStatus);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new WorkflowPrivilegedRunBindingError(
        "run-not-found",
        `Privileged workflow run ${runId} does not exist`,
        { cause: error },
      );
    }
    if (error instanceof WorkflowPrivilegedRunBindingError) throw error;
    throw new WorkflowPrivilegedRunBindingError(
      "run-invalid",
      `Privileged workflow run ${runId} has unsafe storage`,
      { cause: error },
    );
  }
  const databasePath = path.join(runDirectory, "run.sqlite");
  let validationDatabasePath = databasePath;
  let directoryHandle: fs.promises.FileHandle | undefined;
  let databaseHandle: fs.promises.FileHandle | undefined;
  let reader: WorkflowRunDatabaseReader | undefined;
  let handedOff = false;
  let preparationError: unknown;
  async function disposeInput() {
    const errors: unknown[] = [];
    for (const dispose of [
      () => validationDatabasePath !== databasePath ? removeValidationDatabase(validationDatabasePath) : undefined,
      () => directoryHandle?.close(), () => databaseHandle?.close(),
    ]) {
      try { await dispose(); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, "Storage input cleanup failed", { cause: errors[0] });
  }
  try {
    directoryHandle = await fs.promises.open(runDirectory, DIR);
    databaseHandle = await fs.promises.open(`${fd(directoryHandle)}/run.sqlite`, READ);
    if (stableJson(storagePathIdentity(await directoryHandle.stat())) !== stableJson(directoryIdentity)
      || stableJson(storagePathIdentity(await databaseHandle.stat())) !== stableJson(databaseIdentity)) {
      throw new Error("Storage admission handles changed validation identity");
    }
    if (requireRootOwnership) {
      validationDatabasePath = await snapshotRunDatabaseForValidation(
        databasePath, policy.bindingRoot, runId,
        { directory: directoryHandle, source: databaseHandle },
      );
    }
    reader = WorkflowRunDatabaseReader.open(validationDatabasePath, {
      evidenceRunRoot: `${fd(directoryHandle)}`,
    });
    reader.validateIntegrity();
    const run = reader.readRun();
    const projectBinding = reader.readProjectBinding();
    const quotas = reader.listRunStorageQuotas();
    const members = reader.listRunStorageQuotaMembers();
    const ordinary = projectBinding && workflowOrdinaryStorageAuthorityIsAdmitted({
      run,
      projectBinding,
      quotaCount: quotas.length,
      quotas,
      memberCount: members.length,
      members,
    });
    const workspace = projectBinding
      && workflowProposalAuthority(run.capabilities) !== "ordinary"
      && projectBinding.bootstrapFormat === "pi-workflow-ancestor-source"
      && run.status === "queued" && projectBinding.runId === run.runId
      && projectBinding.bindingHash === run.projectBindingHash
      && run.storagePolicyHash === WORKFLOW_STORAGE_POLICY_HASH
      && !quotas.length && !members.length
      && !reader.listSubvolumeActions().length && !reader.listSubvolumeObjects().length;
    if (run.runId !== runId || !projectBinding || !(route === "ordinary" ? ordinary : workspace)) {
      throw new Error(
        route === "ordinary" ? "Run database is not awaiting ordinary storage admission"
          : "Run database is not awaiting private workspace intake",
      );
    }
    reader.close();
    reader = undefined;
    handedOff = true;
    return {
      policy,
      release,
      run,
      runDirectory,
      projectBinding,
      directoryIdentity,
      databaseIdentity,
      validationDatabasePath,
      directoryHandle,
      databaseHandle,
      dispose: disposeInput,
    };
  } catch (error) {
    preparationError = error instanceof WorkflowPrivilegedRunBindingError ? error : new WorkflowPrivilegedRunBindingError(
      "run-invalid",
      `Privileged workflow storage run ${runId} failed validation`,
      { cause: error },
    );
    throw preparationError;
  } finally {
    const errors: unknown[] = [];
    try { reader?.close(); } catch (error) { errors.push(error); }
    if (!handedOff) {
      try { await disposeInput(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(
      [...(preparationError === undefined ? [] : [preparationError]), ...errors],
      "Storage input validation and cleanup failed", { cause: preparationError ?? errors[0] });
  }
}

export function workflowOrdinaryStorageAuthorityIsAdmitted(input: {
  run: Pick<
    WorkflowRunRecord,
    | "runId"
    | "status"
    | "projectBindingHash"
    | "storagePolicyHash"
    | "capabilities"
  > & { workflow: Pick<WorkflowRunRecord["workflow"], "id"> };
  projectBinding: WorkflowProjectBindingRecord;
  quotaCount: number;
  quotas: Array<Pick<
    import("../persistence/run-database-types.js")
      .WorkflowRunStorageQuotaRecord,
    "runId" | "filesystemUuid" | "metadataUuid"
  >>;
  memberCount: number;
  members: Array<Pick<
    import("../persistence/run-database-types.js")
      .WorkflowRunStorageQuotaMemberRecord,
    "filesystemUuid"
  >>;
}): boolean {
  return input.run.runId === input.projectBinding.runId
    && !workflowUsesPrivilegedWorkspace(input.run.capabilities)
    && input.projectBinding.bootstrapFormat
      === "pi-workflow-btrfs-project"
    && input.projectBinding.bindingHash
      === input.run.projectBindingHash
    && input.run.status === "queued"
    && input.run.storagePolicyHash
      === WORKFLOW_STORAGE_POLICY_HASH
    && input.quotaCount <= 1
    && input.quotas.length === input.quotaCount
    && input.quotas.every(quota =>
      quota.runId === input.run.runId
      && quota.filesystemUuid
        === input.projectBinding.storageFilesystemUuid
      && quota.metadataUuid
        === input.projectBinding.storageMetadataUuid)
    && input.memberCount <= (input.run.capabilities.includes("read-project") ? 2 : 1)
    && input.members.length === input.memberCount
    && input.members.every(member =>
      member.filesystemUuid
        === input.projectBinding.storageFilesystemUuid)
    && (input.memberCount === 0 || input.quotaCount === 1);
}

export async function readPrivilegedProposalInvocation(
  runDirectory: string,
  release: VerifiedWorkflowRelease,
): Promise<{
  workflowId: string;
  snapshotHash: string;
  definitionHash: string;
  capabilities: string[];
  proposalAuthority: Exclude<WorkflowProposalAuthority, "ordinary">;
}> {
  const snapshot = await readWorkflowInvocationSnapshot(runDirectory);
  const proposalAuthority = workflowProposalAuthority(
    snapshot.review.capabilities,
  );
  if (proposalAuthority === "ordinary") {
    throw new Error(
      "Proposal invocation lacks reviewed workspace authority",
    );
  }
  const authority = release.proposalAuthority.workflows.find(entry =>
    entry.workflowId === snapshot.workflowId);
  if (snapshot.namespace === "builtin") {
    if (
      !authority
      || snapshot.name
        !== authority.workflowId.slice("builtin:".length)
      || snapshot.sourceHash !== authority.sourceHash
      || snapshot.executableSourceHash
        !== authority.executableSourceHash
      || snapshot.definitionHash !== authority.definitionHash
      || proposalAuthority !== authority.proposalAuthority
    ) {
      throw new Error(
        "Proposal invocation differs from its sealed built-in review",
      );
    }
  } else if (
    snapshot.namespace !== "user"
    && snapshot.namespace !== "project"
  ) {
    throw new Error("Proposal invocation has an invalid reviewed namespace");
  }
  return {
    workflowId: snapshot.workflowId,
    snapshotHash: snapshot.snapshotHash,
    definitionHash: snapshot.definitionHash,
    capabilities: [...snapshot.review.capabilities].sort(),
    proposalAuthority,
  };
}

function exactPreverifiedRelease(
  release: VerifiedWorkflowRelease,
  policy: WorkflowPrivilegedLaunchPolicy,
): VerifiedWorkflowRelease {
  if (
    release.root !== policy.releaseRoot
    || release.manifestPath !== path.join(policy.releaseRoot, "release.json")
    || release.manifest.releaseHash !== policy.releaseHash
    || release.manifest.productionAdmission !== false
  ) {
    throw new WorkflowPrivilegedRunBindingError(
      "runtime-unavailable",
      "Preverified workflow release differs from fixed policy",
    );
  }
  return release;
}

export function workflowPrivilegedBindingReleaseIsAdmitted(
  role: "semantic" | "cleanup",
  bindingReleaseHash: string,
  activeReleaseHash: string,
): boolean {
  return role === "cleanup"
    || bindingReleaseHash === activeReleaseHash;
}

function normalizePolicy(
  input: WorkflowPrivilegedLaunchPolicy,
): WorkflowPrivilegedLaunchPolicy {
  if (
    input.storageUid !== STORAGE_UID
    || input.storageGid !== STORAGE_UID
    || !ADMISSIONS.has(input.admission)
    || !HASH.test(input.releaseHash)
  ) {
    throw new WorkflowPrivilegedRunBindingError(
      "run-not-admitted",
      "Privileged launch policy is not the reviewed fixed identity",
    );
  }
  const result = {
    ...input,
    releaseRoot: exactAbsolute(input.releaseRoot, "release root"),
    releaseAttestationPath: exactAbsolute(
      input.releaseAttestationPath,
      "release attestation",
    ),
    runRoot: exactAbsolute(input.runRoot, "run root"),
    bindingRoot: exactAbsolute(input.bindingRoot, "binding root"),
    agentDir: exactAbsolute(input.agentDir, "agent directory"),
    userHome: exactAbsolute(input.userHome, "storage user home"),
  };
  if (
    path.basename(result.releaseRoot) !== result.releaseHash.slice(7)
    || !contained(result.userHome, result.agentDir)
    || result.runRoot !== workflowRunRoot(result.agentDir)
    || result.bindingRoot === result.runRoot
  ) {
    throw new WorkflowPrivilegedRunBindingError(
      "run-not-admitted",
      "Privileged launch policy paths changed authority",
    );
  }
  return Object.freeze(result);
}

async function validatePolicyDirectories(
  policy: WorkflowPrivilegedLaunchPolicy,
  requireRootOwnership: boolean,
): Promise<void> {
  const [runRoot, bindingRoot, agentDir, userHome] = await Promise.all([
    fs.promises.lstat(policy.runRoot),
    fs.promises.lstat(policy.bindingRoot),
    fs.promises.lstat(policy.agentDir),
    fs.promises.lstat(policy.userHome),
  ]);
  if (
    !runRoot.isDirectory()
    || runRoot.isSymbolicLink()
    || !bindingRoot.isDirectory()
    || bindingRoot.isSymbolicLink()
    || !agentDir.isDirectory()
    || agentDir.isSymbolicLink()
    || !userHome.isDirectory()
    || userHome.isSymbolicLink()
    || agentDir.uid !== policy.storageUid
    || userHome.uid !== policy.storageUid
    || (agentDir.mode & 0o007) !== 0
    || (userHome.mode & 0o002) !== 0
  ) {
    throw new WorkflowPrivilegedRunBindingError(
      "run-not-admitted",
      "Privileged launch policy directories are unsafe",
    );
  }
  if (
    requireRootOwnership
    && (
      bindingRoot.uid !== 0
      || bindingRoot.gid !== 0
      || (bindingRoot.mode & 0o7777) !== 0o711
      || !ownedByStorageOrRoot(runRoot, policy)
      || (runRoot.mode & 0o007) !== 0
    )
  ) {
    throw new WorkflowPrivilegedRunBindingError(
      "run-not-admitted",
      "Privileged launch custody directories are not root controlled",
    );
  }
}

async function snapshotRunDatabaseForValidation(
  databasePath: string,
  bindingRoot: string,
  runId: string,
  held?: { directory: fs.promises.FileHandle; source: fs.promises.FileHandle },
): Promise<string> {
  const root = await openRootDirectory(bindingRoot);
  const name = `.validate-${runId}-${crypto.randomUUID()}.sqlite`;
  const target = path.join(bindingRoot, name);
  const heldTarget = `${fd(root)}/${name}`;
  let directory: fs.promises.FileHandle | undefined;
  let source: fs.promises.FileHandle | undefined;
  let copy: fs.promises.FileHandle | undefined;
  try {
    directory = held?.directory ?? await fs.promises.open(path.dirname(databasePath), DIR);
    const heldSource = `${fd(directory)}/${path.basename(databasePath)}`;
    source = held?.source ?? await fs.promises.open(heldSource, READ);
    const before = await source.stat();
    if (!before.isFile() || before.nlink !== 1
      || !((before.uid === STORAGE_UID && before.gid === STORAGE_UID) || before.uid === 0)
      || (before.mode & 0o027) !== 0) throw new Error("Validation database has unsafe custody");
    async function assertInactive() {
      const wal = await optionalDatabaseSidecar(`${heldSource}-wal`);
      const shared = await optionalDatabaseSidecar(`${heldSource}-shm`);
      if ((wal && wal.size !== 0) || (shared && shared.size > 1024 * 1024)) {
        throw new Error("Privileged launch found an active run database");
      }
    }
    await assertInactive();
    copy = await fs.promises.open(heldTarget, "wx", 0o600);
    await copyStorageDatabase(source, copy);
    await assertInactive();
    await root.sync();
    return target;
  } catch (error) {
    if (copy) await fs.promises.unlink(heldTarget);
    throw error;
  } finally {
    await copy?.close();
    if (!held) await Promise.all([source?.close(), directory?.close()]);
    await root.close();
  }
}

async function optionalDatabaseSidecar(
  target: string,
): Promise<fs.Stats | undefined> {
  try {
    const status = await fs.promises.lstat(target);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.nlink !== 1
      || !(
        (status.uid === STORAGE_UID && status.gid === STORAGE_UID)
        || status.uid === 0
      )
      || (status.mode & 0o027) !== 0
    ) {
      throw new Error("Run database sidecar is unsafe");
    }
    return status;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function removeValidationDatabase(target: string): Promise<void> {
  await Promise.all(["", "-wal", "-shm"].map(suffix =>
    fs.promises.rm(`${target}${suffix}`, { force: true })));
}

function exactAbsoluteEnvironment(
  value: string | undefined,
  label: string,
): string {
  if (!value) {
    throw new WorkflowPrivilegedRunBindingError(
      "run-not-admitted",
      `Privileged launch policy lacks ${label}`,
    );
  }
  return exactAbsolute(value, label);
}

function exactHashEnvironment(
  value: string | undefined,
  label: string,
): string {
  if (!value || !HASH.test(value)) {
    throw new WorkflowPrivilegedRunBindingError(
      "run-not-admitted",
      `Privileged launch policy has invalid ${label}`,
    );
  }
  return value;
}

function exactAbsolute(value: string, label: string): string {
  if (
    !path.isAbsolute(value)
    || path.resolve(value) !== value
    || /[\u0000\r\n]/u.test(value)
  ) {
    throw new WorkflowPrivilegedRunBindingError(
      "run-not-admitted",
      `Privileged launch policy has invalid ${label}`,
    );
  }
  return value;
}

function contained(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

function ownedByStorageOrRoot(
  status: fs.Stats,
  policy: WorkflowPrivilegedLaunchPolicy,
): boolean {
  return (status.uid === policy.storageUid
    && status.gid === policy.storageGid)
    || status.uid === 0;
}
