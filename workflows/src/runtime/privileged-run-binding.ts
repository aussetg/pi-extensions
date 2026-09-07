import fs from "node:fs";
import path from "node:path";
import {
  WorkflowRunDatabaseReader,
} from "../persistence/run-database.js";
import type {
  WorkflowProjectBindingRecord,
  WorkflowRunRecord,
} from "../persistence/run-database-types.js";
import {
  normalizeWorkflowProposalRunContext,
  type WorkflowProposalRunContext,
} from "../proposals/run-context.js";
import {
  workflowProposalAuthority,
  workflowUsesPrivilegedWorkspace,
  type WorkflowProposalAuthority,
} from "../proposals/workflow-authority.js";
import {
  readWorkflowInvocationSnapshot,
} from "../persistence/workflow-invocation.js";
import { workflowRunRoot } from "../persistence/paths.js";
import { stableHash } from "../utils/hashes.js";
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

const HASH = /^sha256:[a-f0-9]{64}$/u;
const ADMISSIONS = new Set(["guest", "disposable-host"]);
const STORAGE_UID = 1_000;
const STORAGE_GID = 1_000;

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
  storageUid: 1000;
  storageGid: 1000;
}

export interface WorkflowPrivilegedRunBinding {
  format: "pi-workflow-privileged-run-binding";
  formatVersion: 2;
  productionAdmission: false;
  testAdmission: WorkflowPrivilegedTestAdmission;
  runId: string;
  workflowId: string;
  proposalAuthority: Exclude<WorkflowProposalAuthority, "ordinary">;
  runDirectory: string;
  databaseDevice: string;
  databaseInode: string;
  invocationSnapshotHash: string;
  projectBindingHash: string;
  proposalContextHash: string;
  releaseHash: string;
  boundAt: string;
  bindingHash: string;
}

export interface PreparedWorkflowPrivilegedStorageRun {
  policy: WorkflowPrivilegedLaunchPolicy;
  release: VerifiedWorkflowRelease;
  run: WorkflowRunRecord;
  runDirectory: string;
  projectBinding: WorkflowProjectBindingRecord;
}

export interface PreparedWorkflowPrivilegedRun {
  policy: WorkflowPrivilegedLaunchPolicy;
  release: VerifiedWorkflowRelease;
  run: WorkflowRunRecord;
  runDirectory: string;
  proposalContext: WorkflowProposalRunContext;
  projectBinding: WorkflowProjectBindingRecord;
  binding: WorkflowPrivilegedRunBinding;
  existing: boolean;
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
    storageGid: STORAGE_GID,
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
  const validationDatabasePath = requireRootOwnership
    ? await snapshotRunDatabaseForValidation(
        databasePath,
        policy.bindingRoot,
        runId,
      )
    : databasePath;
  let reader: WorkflowRunDatabaseReader | undefined;
  try {
    reader = WorkflowRunDatabaseReader.open(validationDatabasePath);
    reader.validateIntegrity();
    const run = reader.readRun();
    const projectBinding = reader.readProjectBinding();
    const quotas = reader.listRunStorageQuotas();
    const members = reader.listRunStorageQuotaMembers();
    if (!projectBinding || !workflowOrdinaryStorageAuthorityIsAdmitted({
      run,
      projectBinding,
      quotaCount: quotas.length,
      quotas,
      memberCount: members.length,
      members,
    })) {
      throw new Error(
        "Run database is not awaiting ordinary storage admission",
      );
    }
    return {
      policy,
      release,
      run,
      runDirectory,
      projectBinding,
    };
  } catch (error) {
    if (error instanceof WorkflowPrivilegedRunBindingError) throw error;
    throw new WorkflowPrivilegedRunBindingError(
      "run-invalid",
      `Privileged workflow storage run ${runId} failed validation`,
      { cause: error },
    );
  } finally {
    reader?.close();
    if (validationDatabasePath !== databasePath) {
      await removeValidationDatabase(validationDatabasePath);
    }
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
    && input.memberCount <= 1
    && input.members.length === input.memberCount
    && input.members.every(member =>
      member.filesystemUuid
        === input.projectBinding.storageFilesystemUuid)
    && (input.memberCount === 0 || input.quotaCount === 1);
}

export async function prepareWorkflowPrivilegedRun(
  runId: string,
  policyInput: WorkflowPrivilegedLaunchPolicy,
  options: {
    requireRoot?: boolean;
    requireRootOwnership?: boolean;
    now?: () => Date;
    preverifiedRelease?: VerifiedWorkflowRelease;
    onStage?: (
      stage:
        | "release-authority"
        | "policy-directories"
        | "run-path"
        | "database-snapshot"
        | "database-validation"
        | "proposal-context"
        | "durable-binding",
    ) => void;
  } = {},
): Promise<PreparedWorkflowPrivilegedRun> {
  assertExactWorkflowRunId(runId);
  const requireRoot = options.requireRoot ?? true;
  const requireRootOwnership = options.requireRootOwnership ?? true;
  if (requireRoot && (process.geteuid?.() ?? -1) !== 0) {
    throw new WorkflowPrivilegedRunBindingError(
      "peer-not-authorized",
      "Privileged run binding requires root",
    );
  }
  const policy = normalizePolicy(policyInput);
  const release = options.preverifiedRelease
    ? exactPreverifiedRelease(
        options.preverifiedRelease,
        policy,
      )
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
  options.onStage?.("release-authority");
  if (release.manifest.productionAdmission !== false) {
    throw new WorkflowPrivilegedRunBindingError(
      "runtime-unavailable",
      "Test boundary received a production-admitted release",
    );
  }
  await validatePolicyDirectories(policy, requireRootOwnership);
  options.onStage?.("policy-directories");
  const runDirectory = path.join(policy.runRoot, runId);
  let databaseStatus: fs.Stats;
  try {
    const [runRootStatus, runStatus, realRun, status] = await Promise.all([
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
      || !status.isFile()
      || status.isSymbolicLink()
      || status.nlink !== 1
      || !ownedByStorageOrRoot(status, policy)
      || (status.mode & 0o027) !== 0
    ) {
      throw new Error("Unsafe privileged workflow run path");
    }
    databaseStatus = status;
    options.onStage?.("run-path");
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
  const validationDatabasePath = requireRootOwnership
    ? await snapshotRunDatabaseForValidation(
        databasePath,
        policy.bindingRoot,
        runId,
      )
    : databasePath;
  options.onStage?.("database-snapshot");
  let reader: WorkflowRunDatabaseReader | undefined;
  let run: WorkflowRunRecord;
  let projectBinding: WorkflowProjectBindingRecord;
  try {
    reader = WorkflowRunDatabaseReader.open(validationDatabasePath);
    reader.validateIntegrity();
    run = reader.readRun();
    const storedProjectBinding = reader.readProjectBinding();
    if (
      run.runId !== runId
      || !workflowUsesPrivilegedWorkspace(run.capabilities)
      || !storedProjectBinding
      || storedProjectBinding.runId !== runId
      || storedProjectBinding.bootstrapFormat
        !== "pi-workflow-ancestor-source"
      || storedProjectBinding.bindingHash !== run.projectBindingHash
      || !["queued", "running", "waiting", "paused"].includes(run.status)
      || run.storagePolicyHash !== WORKFLOW_STORAGE_POLICY_HASH
    ) {
      throw new Error("Run database is not an admitted proposal workflow");
    }
    projectBinding = storedProjectBinding;
  } catch (error) {
    throw new WorkflowPrivilegedRunBindingError(
      "run-invalid",
      `Privileged workflow run ${runId} failed database validation`,
      { cause: error },
    );
  } finally {
    reader?.close();
    if (validationDatabasePath !== databasePath) {
      await removeValidationDatabase(validationDatabasePath);
    }
  }
  options.onStage?.("database-validation");
  let proposalContext: WorkflowProposalRunContext;
  let invocation: Awaited<
    ReturnType<typeof readPrivilegedProposalInvocation>
  >;
  try {
    const [reviewedInvocation, context] = await Promise.all([
      readPrivilegedProposalInvocation(
        runDirectory,
        release,
      ),
      readCanonicalProposalContext(runDirectory),
    ]);
    if (
      reviewedInvocation.workflowId !== run.workflow.id
      || reviewedInvocation.snapshotHash !== run.workflow.snapshotHash
      || reviewedInvocation.definitionHash !== run.workflow.definitionHash
      || stableJson(reviewedInvocation.capabilities)
        !== stableJson(run.capabilities)
      || reviewedInvocation.proposalAuthority
        !== workflowProposalAuthority(run.capabilities)
      || context.databasePath !== path.join(
        runDirectory,
        "proposal.sqlite",
      )
      || context.evidenceRoot !== path.join(
        runDirectory,
        "proposal-evidence",
      )
      || !contained(policy.userHome, context.hostProjectRoot)
      || !contained(context.hostProjectRoot, context.hostProjectCwd)
    ) {
      throw new Error("Prepared proposal context differs from fixed policy");
    }
    await Promise.all([
      assertRealStorageDirectory(context.hostProjectRoot, policy),
      assertRealStorageDirectory(context.hostProjectCwd, policy),
      assertRealStorageDirectory(context.evidenceRoot, policy),
      assertControlledProposalDatabase(context.databasePath, policy),
    ]);
    invocation = reviewedInvocation;
    proposalContext = context;
  } catch (error) {
    throw new WorkflowPrivilegedRunBindingError(
      "run-invalid",
      `Privileged workflow run ${runId} failed context validation`,
      { cause: error },
    );
  }
  options.onStage?.("proposal-context");
  const bindingPath = workflowPrivilegedRunBindingPath(
    policy.bindingRoot,
    runId,
  );
  const semantic = {
    format: "pi-workflow-privileged-run-binding" as const,
    formatVersion: 2 as const,
    productionAdmission: false as const,
    testAdmission: policy.admission,
    runId,
    workflowId: run.workflow.id,
    proposalAuthority: invocation.proposalAuthority,
    runDirectory,
    databaseDevice: String(databaseStatus.dev),
    databaseInode: String(databaseStatus.ino),
    invocationSnapshotHash: run.workflow.snapshotHash,
    projectBindingHash: run.projectBindingHash,
    proposalContextHash: proposalContext.contextHash,
    releaseHash: release.manifest.releaseHash,
  };
  const existing = await readOptionalBinding(
    bindingPath,
    requireRootOwnership,
  );
  if (existing) {
    const normalized = normalizeWorkflowPrivilegedRunBinding(existing);
    const {
      boundAt: _boundAt,
      bindingHash: _bindingHash,
      ...existingSemantic
    } = normalized;
    if (stableJson(existingSemantic) !== stableJson(semantic)) {
      throw new WorkflowPrivilegedRunBindingError(
        "run-invalid",
        "Durable privileged run binding changed identity",
      );
    }
    options.onStage?.("durable-binding");
    return {
      policy,
      release,
      run,
      runDirectory,
      proposalContext,
      projectBinding,
      binding: normalized,
      existing: true,
    };
  }
  const boundAt = (options.now?.() ?? new Date()).toISOString();
  const body = { ...semantic, boundAt };
  const binding = normalizeWorkflowPrivilegedRunBinding({
    ...body,
    bindingHash: stableHash(body),
  });
  await writeExclusiveBinding(bindingPath, binding);
  options.onStage?.("durable-binding");
  return {
    policy,
    release,
    run,
    runDirectory,
    proposalContext,
    projectBinding,
    binding,
    existing: false,
  };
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

export async function assertCurrentWorkflowPrivilegedRunBinding(
  runDirectoryInput: string,
  run: WorkflowRunRecord,
): Promise<WorkflowPrivilegedRunBinding> {
  return await assertWorkflowPrivilegedRunBinding(
    runDirectoryInput,
    run,
    "semantic",
  );
}

export async function assertWorkflowPrivilegedRunBindingForCleanup(
  runDirectoryInput: string,
  run: WorkflowRunRecord,
): Promise<WorkflowPrivilegedRunBinding> {
  return await assertWorkflowPrivilegedRunBinding(
    runDirectoryInput,
    run,
    "cleanup",
  );
}

async function assertWorkflowPrivilegedRunBinding(
  runDirectoryInput: string,
  run: WorkflowRunRecord,
  role: "semantic" | "cleanup",
): Promise<WorkflowPrivilegedRunBinding> {
  if (role === "cleanup") {
    if ((process.geteuid?.() ?? -1) !== 0) {
      throw new Error("Proposal cleanup is not running as root");
    }
  } else {
    if ((process.geteuid?.() ?? -1) !== STORAGE_UID
      || (process.getegid?.() ?? -1) !== STORAGE_GID) {
      throw new Error(
        "Proposal coordinator is not running as the semantic storage identity",
      );
    }
    await assertSemanticCoordinatorCredentials();
  }
  const proposalAuthority = workflowProposalAuthority(run.capabilities);
  if (proposalAuthority === "ordinary") {
    throw new Error(
      "Proposal boundary received a workflow without workspace authority",
    );
  }
  const policy = workflowPrivilegedLaunchPolicyFromEnvironment();
  const runDirectory = path.resolve(runDirectoryInput);
  if (runDirectory !== path.join(policy.runRoot, run.runId)) {
    throw new Error("Proposal coordinator run path differs from fixed policy");
  }
  const bindingInput = await readOptionalBinding(
    workflowPrivilegedRunBindingPath(policy.bindingRoot, run.runId),
    true,
  );
  if (!bindingInput) {
    throw new Error("Proposal coordinator lacks a durable root binding");
  }
  const binding = normalizeWorkflowPrivilegedRunBinding(bindingInput);
  const databaseStatus = await fs.promises.lstat(
    path.join(runDirectory, "run.sqlite"),
  );
  if (
    binding.runDirectory !== runDirectory
    || binding.workflowId !== run.workflow.id
    || binding.proposalAuthority !== proposalAuthority
    || binding.invocationSnapshotHash !== run.workflow.snapshotHash
    || binding.projectBindingHash !== run.projectBindingHash
    || !workflowPrivilegedBindingReleaseIsAdmitted(
      role,
      binding.releaseHash,
      policy.releaseHash,
    )
    || binding.testAdmission !== policy.admission
    || binding.databaseDevice !== String(databaseStatus.dev)
    || binding.databaseInode !== String(databaseStatus.ino)
  ) {
    throw new Error("Proposal coordinator run changed after privileged binding");
  }
  return binding;
}

export function workflowPrivilegedBindingReleaseIsAdmitted(
  role: "semantic" | "cleanup",
  bindingReleaseHash: string,
  activeReleaseHash: string,
): boolean {
  return role === "cleanup"
    || bindingReleaseHash === activeReleaseHash;
}

async function assertSemanticCoordinatorCredentials(): Promise<void> {
  const status = await fs.promises.readFile("/proc/self/status", "utf8");
  const fields = new Map(status.split("\n").flatMap(line => {
    const at = line.indexOf(":");
    return at > 0 ? [[line.slice(0, at), line.slice(at + 1).trim()]] : [];
  }));
  if (
    fields.get("Uid") !== "1000\t1000\t1000\t1000"
    || fields.get("Gid") !== "1000\t1000\t1000\t1000"
    || fields.get("NoNewPrivs") !== "1"
    || ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].some(
      name => !/^0+$/u.test(fields.get(name) ?? ""),
    )
  ) {
    throw new Error(
      "Proposal coordinator retained privileged process credentials",
    );
  }
}

export function workflowPrivilegedRunBindingPath(
  bindingRoot: string,
  runId: string,
): string {
  assertExactWorkflowRunId(runId);
  return path.join(path.resolve(bindingRoot), `${runId}.json`);
}

export function normalizeWorkflowPrivilegedRunBinding(
  input: unknown,
): WorkflowPrivilegedRunBinding {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Privileged run binding is invalid");
  }
  const value = input as Record<string, unknown>;
  const keys = [
    "bindingHash",
    "boundAt",
    "databaseDevice",
    "databaseInode",
    "format",
    "formatVersion",
    "invocationSnapshotHash",
    "productionAdmission",
    "proposalAuthority",
    "projectBindingHash",
    "proposalContextHash",
    "releaseHash",
    "runDirectory",
    "runId",
    "testAdmission",
    "workflowId",
  ];
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-privileged-run-binding"
    || value.formatVersion !== 2
    || value.productionAdmission !== false
    || (value.testAdmission !== "guest"
      && value.testAdmission !== "disposable-host")
    || typeof value.runId !== "string"
    || typeof value.workflowId !== "string"
    || !/^(?:builtin|user|project):[a-z][a-z0-9_-]{0,63}$/u.test(
      value.workflowId,
    )
    || (
      value.proposalAuthority !== "workspace"
      && value.proposalAuthority !== "settlement"
    )
    || typeof value.runDirectory !== "string"
    || path.basename(value.runDirectory) !== value.runId
    || !/^(?:0|[1-9][0-9]*)$/u.test(String(value.databaseDevice))
    || !/^[1-9][0-9]*$/u.test(String(value.databaseInode))
    || ![
      value.invocationSnapshotHash,
      value.projectBindingHash,
      value.proposalContextHash,
      value.releaseHash,
      value.bindingHash,
    ].every(item => typeof item === "string" && HASH.test(item))
    || typeof value.boundAt !== "string"
    || new Date(value.boundAt).toISOString() !== value.boundAt
  ) {
    throw new TypeError("Privileged run binding changed authority");
  }
  assertExactWorkflowRunId(value.runId);
  const body = {
    format: value.format,
    formatVersion: value.formatVersion,
    productionAdmission: value.productionAdmission,
    testAdmission: value.testAdmission,
    runId: value.runId,
    workflowId: value.workflowId,
    proposalAuthority: value.proposalAuthority,
    runDirectory: path.resolve(value.runDirectory),
    databaseDevice: value.databaseDevice as string,
    databaseInode: value.databaseInode as string,
    invocationSnapshotHash: value.invocationSnapshotHash as string,
    projectBindingHash: value.projectBindingHash as string,
    proposalContextHash: value.proposalContextHash as string,
    releaseHash: value.releaseHash as string,
    boundAt: value.boundAt,
  };
  if (
    body.runDirectory !== value.runDirectory
    || stableHash(body) !== value.bindingHash
  ) {
    throw new TypeError("Privileged run binding hash is invalid");
  }
  return structuredClone({
    ...body,
    bindingHash: value.bindingHash,
  }) as WorkflowPrivilegedRunBinding;
}

function normalizePolicy(
  input: WorkflowPrivilegedLaunchPolicy,
): WorkflowPrivilegedLaunchPolicy {
  if (
    input.storageUid !== STORAGE_UID
    || input.storageGid !== STORAGE_GID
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

async function readCanonicalProposalContext(
  runDirectory: string,
): Promise<WorkflowProposalRunContext> {
  const target = path.join(runDirectory, "context", "proposal-project.json");
  const status = await fs.promises.lstat(target);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || status.size < 2
    || status.size > 256 * 1024
  ) {
    throw new Error("Proposal run context is not a bounded regular file");
  }
  const source = await fs.promises.readFile(target, "utf8");
  const parsed = JSON.parse(source);
  if (`${stableJson(parsed)}\n` !== source) {
    throw new Error("Proposal run context is not canonical");
  }
  return normalizeWorkflowProposalRunContext(parsed);
}

async function assertRealStorageDirectory(
  target: string,
  policy: WorkflowPrivilegedLaunchPolicy,
): Promise<void> {
  const [status, real] = await Promise.all([
    fs.promises.lstat(target),
    fs.promises.realpath(target),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== target
    || !ownedByStorageOrRoot(status, policy)
    || (status.mode & 0o002) !== 0
  ) {
    throw new Error(`Unsafe privileged proposal directory: ${target}`);
  }
}

async function assertControlledProposalDatabase(
  target: string,
  policy: WorkflowPrivilegedLaunchPolicy,
): Promise<void> {
  const status = await fs.promises.lstat(target);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || !ownedByStorageOrRoot(status, policy)
    || (status.mode & 0o027) !== 0
  ) {
    throw new Error("Unsafe proposal database");
  }
}

async function readOptionalBinding(
  target: string,
  requireRootOwnership: boolean,
): Promise<unknown | undefined> {
  try {
    const status = await fs.promises.lstat(target);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.nlink !== 1
      || (requireRootOwnership && status.uid !== 0)
      || (requireRootOwnership && status.gid !== 0)
      || (status.mode & 0o022) !== 0
      || status.size < 2
      || status.size > 64 * 1024
    ) {
      throw new Error("Privileged run binding file is unsafe");
    }
    return JSON.parse(await fs.promises.readFile(target, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeExclusiveBinding(
  target: string,
  binding: WorkflowPrivilegedRunBinding,
): Promise<void> {
  const handle = await fs.promises.open(
    target,
    fs.constants.O_WRONLY
      | fs.constants.O_CREAT
      | fs.constants.O_EXCL
      | fs.constants.O_NOFOLLOW,
    0o644,
  );
  try {
    await handle.chmod(0o644);
    await handle.writeFile(`${stableJson(binding)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  const directory = await fs.promises.open(path.dirname(target), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function snapshotRunDatabaseForValidation(
  databasePath: string,
  bindingRoot: string,
  runId: string,
): Promise<string> {
  const wal = await optionalDatabaseSidecar(`${databasePath}-wal`);
  const shared = await optionalDatabaseSidecar(`${databasePath}-shm`);
  if (
    (wal && wal.size !== 0)
    || (shared && shared.size > 1024 * 1024)
  ) {
    throw new Error("Privileged launch found an active run database");
  }
  const before = await fs.promises.lstat(databasePath);
  const target = path.join(
    bindingRoot,
    `.validate-${runId}-${process.pid}-${Date.now()}.sqlite`,
  );
  await fs.promises.copyFile(
    databasePath,
    target,
    fs.constants.COPYFILE_EXCL,
  );
  await fs.promises.chmod(target, 0o600);
  const after = await fs.promises.lstat(databasePath);
  if (
    before.dev !== after.dev
    || before.ino !== after.ino
    || before.size !== after.size
    || before.mtimeMs !== after.mtimeMs
  ) {
    await removeValidationDatabase(target);
    throw new Error("Run database changed while creating validation snapshot");
  }
  return target;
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
        (status.uid === STORAGE_UID && status.gid === STORAGE_GID)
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
