import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Ajv } from "ajv";
import { canonicalJsonValue, deepFreezeJson } from "../definition/canonical-json.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import { WORKFLOW_RUNTIME_API_HASH } from "../definition/workflow-language.js";
import type { WorkflowInvocationSnapshot } from "./workflow-invocation.js";
import {
  assertAdmittedWorkflowInvocationSnapshot,
} from "./admitted-workflow-invocation.js";
import type { JsonObject, JsonSchema, JsonValue } from "../types.js";
import type {
  AgentProgress,
  SafetyConfiguration,
  UsageMeasurement,
} from "../runtime/durable-types.js";
import {
  AGENT_PROGRESS_LIMITS,
  AGENT_TELEMETRY_LIMITS,
} from "../runtime/agent-progress-limits.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { isAgentToolCallId } from "../agents/tool-call-id.js";
import { stableJson } from "../utils/stable-json.js";
import {
  assertWorkflowPresentationState,
  registerWorkflowPresentationGroup,
  settleWorkflowPresentationGroup,
  settleWorkflowPresentationItem,
  startWorkflowPresentationItem,
  WORKFLOW_PRESENTATION_LIMITS,
  type WorkflowPresentationGroupState,
  type WorkflowPresentationItemDefinition,
  type WorkflowPresentationItemStatus,
} from "../runtime/presentation-contract.js";
import {
  assertWorkflowLaunchOrigin,
  normalizeWorkflowLaunchOrigin,
  type WorkflowInteractiveLaunchAuthority,
  type WorkflowLaunchOrigin,
} from "./workflow-launch-origin.js";
import type {
  WorkflowScheduleId,
  WorkflowScheduleOccurrenceId,
} from "../schedules/types.js";
import {
  applyMetricCohortDeltaToSnapshot,
  applyMetricDispositionToSnapshot,
  normalizeMetricCohortDelta,
  type PersistedMetricState,
} from "../measurements/metrics.js";
import { normalizeMeasurementProfile } from "../measurements/profiles.js";
import {
  WORKFLOW_ROOT_SCOPE_SEED,
  workflowFreshCallKey,
  workflowLaneSeed,
  workflowOperationIdentity,
  workflowStructuralJoinKey,
} from "../runtime/causal-identity.js";
import {
  assertHash,
  assertIdentifier,
  assertIsoDate,
  assertNonNegativeInteger,
  assertPositiveInteger,
  assertSafety,
  assertText,
  optionalString,
  requiredNumber,
  requiredString,
  type SqlRow,
} from "./run-database-codec.js";
import { DatabaseSync } from "./sqlite.js";
import {
  WORKFLOW_PROPOSAL_DATABASE_FORMAT,
  WORKFLOW_PROPOSAL_DATABASE_FORMAT_VERSION,
  WORKFLOW_PROPOSAL_DATABASE_SQL,
  WORKFLOW_RUN_DATABASE_BUSY_TIMEOUT_MS,
  WORKFLOW_RUN_DATABASE_SQL,
} from "./run-database-schema.js";
import {
  PROPOSAL_HANDOFF_LIMITS,
  PROPOSAL_HANDOFF_POLICY_HASH,
  assertProposalPath,
  normalizeProposalCommandAttempt,
  normalizeProposalMessage,
  normalizeProposalMessageDelivery,
  normalizeProposalObservedInventory,
  normalizeProposalProtectedSet,
  normalizeProposalRecoveryRecord,
  normalizeProposalTransitionReservation,
} from "../proposals/handoff-contract.js";
import {
  PROPOSAL_CURATION_LIMITS,
  PROPOSAL_CURATION_POLICY_HASH,
  createProposalCurationBinding,
  createProposalCurationToolReceipt,
  normalizeProposalCurationDecision,
  normalizeProposalCurationToolReceipt,
  proposalCurationToolRequestHash,
  type ProposalCurationToolReceipt,
} from "../proposals/curation-contract.js";
import type { ProposalPublishedArtifacts } from "../proposals/projection.js";
import {
  createWorkflowProposalAcceptedObjectRecovery,
  createWorkflowProposalWorkflowSettlement,
  normalizePublishedArtifactsForSettlement,
  normalizeWorkflowProposalAcceptedObjectObservation,
  normalizeWorkflowProposalAcceptedObjectRecovery,
  normalizeWorkflowProposalPhysicalAccounting,
  normalizeWorkflowProposalStorageObservation,
  normalizeWorkflowProposalWorkflowSettlement,
  type WorkflowProposalAcceptedObjectObservation,
  type WorkflowProposalAcceptedObjectRecovery,
  type WorkflowProposalPhysicalAccounting,
  type WorkflowProposalStorageObservation,
  type WorkflowProposalWorkflowSettlementRecord,
} from "../proposals/settlement.js";
import {
  PROPOSAL_SETTLEMENT_POLICY_HASH,
} from "../proposals/settlement-policy.js";
import {
  PROPOSAL_LIVE_APPLY_POLICY_HASH,
  advanceProposalLiveApplication,
  createProposalLiveApplication,
  normalizeProposalLiveApplication,
  resumeProposalLiveApplication,
  type WorkflowProposalLiveApplicationRecord,
} from "../proposals/live-apply.js";
import {
  classifyProposalRecovery,
  createProposalTransitionState,
  normalizeProposalTransitionState,
  reduceProposalTransition,
} from "../proposals/handoff-state-machine.js";
import type {
  AnyProposalMessageRecord,
  ProposalCommandAttempt,
  ProposalCommandAttemptResult,
  ProposalMessageDelivery,
  ProposalObservedInventory,
  ProposalPhysicalObjectBinding,
  ProposalPhysicalObservation,
  ProposalProtectedSet,
  ProposalRecoveryRecord,
  ProposalTransitionReservation,
  ProposalTransitionState,
} from "../proposals/handoff-types.js";
import type {
  ClaimWorkflowOperationInput,
  CompleteWorkflowCallInput,
  CompleteWorkflowStructuralFailureInput,
  CompleteWorkflowStructuralJoinInput,
  CreateWorkflowChildScopeSpec,
  SettleWorkflowEffectInput,
  WorkflowAgentActivityRecord,
  WorkflowAgentHandoffRecord,
  WorkflowAgentTelemetryRecord,
  WorkflowArtifactRecord,
  WorkflowAttemptRecord,
  WorkflowCandidateApplyRecord,
  WorkflowCandidateDispositionRecord,
  WorkflowCandidateMeasurementRecord,
  WorkflowCandidateRecord,
  WorkflowCandidateVerificationRecord,
  WorkflowCandidateWorkspaceRecord,
  WorkflowEffectSettlementRecord,
  WorkflowControlRequestRecord,
  WorkflowCoordinatorTelemetryRecord,
  WorkflowHumanInteractionRecord,
  WorkflowInvocationResourceRecord,
  WorkflowExperimentRecord,
  WorkflowMeasurementRecord,
  WorkflowMeasurementSampleRecord,
  WorkflowMetricSetRecord,
  WorkflowOperationKind,
  WorkflowOperationArtifactRecord,
  WorkflowOperationRecord,
  WorkflowOperationStatus,
  WorkflowPresentationGroupRecord,
  WorkflowPresentationItemRecord,
  WorkflowProjectBindingRecord,
  WorkflowProjectGitPointerRecord,
  WorkflowRunEvent,
  WorkflowRunRecord,
  WorkflowRunStatus,
  WorkflowScopeCallRecord,
  WorkflowScopeRecord,
  WorkflowScopeWorkspaceRecord,
  WorkflowStructuralJoinLaneRecord,
  WorkflowStructuralJoinRecord,
  WorkflowBtrfsPhysicalAuthorityRecord,
  WorkflowBtrfsSubvolumeInspectionRecord,
  WorkflowSubvolumeActionOwnerKind,
  WorkflowSubvolumeActionRecord,
  WorkflowSubvolumeObjectLifecycle,
  WorkflowSubvolumeObjectRecord,
  WorkflowSubvolumeObjectRole,
  WorkflowCandidatePathStateRecord,
  WorkflowWorkspaceEpochRecord,
  WorkflowWorkspaceMutationRecord,
  WorkflowWorkspaceCheckpointRecord,
  WorkflowPhysicalWorkspaceCheckpointRecord,
  WorkflowPhysicalWorkspaceCheckpointRootRecord,
  WorkflowWorkspaceEdgeRecord,
} from "./run-database-types.js";
import type {
  WorkflowAcceptedLineageRecord,
  WorkflowManagedProjectRecord,
  WorkflowProposalArtifactRecord,
  WorkflowProposalArtifactOrphanRecord,
  WorkflowProposalCommandApplication,
  WorkflowProposalCommandInput,
  WorkflowProposalCurationToolApplication,
  WorkflowProposalCurationToolInput,
  WorkflowProposalDatabaseSnapshot,
  WorkflowProposalInventoryArtifactInput,
  WorkflowProposalInventoryArtifacts,
  WorkflowProposalInventoryPage,
  WorkflowProposalMessageDeliveryRecord,
  WorkflowProposalRetentionRecord,
  WorkflowProposalSelectionDecisionIndexRecord,
  WorkflowProposalSettlementApplication,
  WorkflowProposalSettlementInput,
  WorkflowProposalStartupObservation,
  WorkflowProposalStartupReconciliation,
  WorkflowProposalTransitionSummary,
  WorkflowProposalLiveApplicationInput,
  WorkflowProposalLiveApplicationUpdate,
} from "./run-database-types.js";

export type * from "./run-database-types.js";

export { WORKFLOW_ROOT_SCOPE_SEED } from "../runtime/causal-identity.js";

const SOURCE_SITE = /^[a-z][a-z0-9-]{0,127}$/u;
const LANE_KEY = /^[a-z][a-z0-9_-]{0,63}$/u;
const BTRFS_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const BTRFS_UNSIGNED = /^(?:0|[1-9][0-9]*)$/u;
const BTRFS_OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const BTRFS_ACTION_ID = /^subvol_action_[a-f0-9]{32}$/u;
const BTRFS_PROJECT_ID = /^project_[a-f0-9]{32}$/u;
const WORKSPACE_MUTATION_ID = /^mutation_[a-f0-9]{32}$/u;
const ZERO_BTRFS_UUID = "00000000-0000-0000-0000-000000000000";
const BTRFS_PROJECT_BOOTSTRAP_FORMAT = "pi-workflow-btrfs-project";
const BTRFS_PROPOSAL_SOURCE_FORMAT = "pi-workflow-proposal-source";
const BTRFS_ANCESTOR_SOURCE_FORMAT = "pi-workflow-ancestor-source";
const MAX_GIT_POINTER_BYTES = 8 * 1024;
const SUBVOLUME_OBJECT_LIMIT = 4_096;
const SUBVOLUME_ACTION_LIMIT = SUBVOLUME_OBJECT_LIMIT * 2;
const SUBVOLUME_ROLES = new Set<WorkflowSubvolumeObjectRole>([
  "launch",
  "workspace",
  "checkpoint",
  "candidate",
  "pre-apply",
  "replay",
]);
const SUBVOLUME_OWNER_KINDS = new Set<WorkflowSubvolumeActionOwnerKind>([
  "launch",
  "operation",
  "workspace-epoch",
  "checkpoint",
  "candidate",
  "apply",
  "run-deletion",
]);
const SUBVOLUME_LIFECYCLES = new Set<WorkflowSubvolumeObjectLifecycle>([
  "active",
  "retained",
  "delete-pending",
  "deleted",
  "quarantined",
]);
const TERMINAL_RUN_STATUSES = new Set<WorkflowRunStatus>(["completed", "failed", "stopped"]);
const STRUCTURAL_KINDS = new Set<WorkflowOperationKind>(["parallel", "map", "candidate"]);

interface WorkflowHumanInteractionRequest {
  expectedRevision: number;
  interactionId: string;
  operationId: string;
  kind: "ask" | "apply";
  challengeHash: string;
  request: JsonObject;
  at: string;
}

export interface WorkflowRunDatabaseOpenOptions {
  busyTimeoutMs?: number;
}

export interface CreateWorkflowRunDatabaseOptions {
  runId: string;
  snapshot: WorkflowInvocationSnapshot;
  projectBinding: RegisterWorkflowProjectBindingInput;
  routeSnapshotHash: string;
  /** Exact reviewed descriptor/profile authority. */
  staticResourcesHash: string;
  contextIdentityHash: string;
  origin: WorkflowLaunchOrigin;
  safety: SafetyConfiguration;
  createdAt: string;
  /** The unpublished caller will checkpoint and publish this database. */
  deferredDurability?: boolean;
}

export interface TransitionWorkflowRunInput {
  status: WorkflowRunStatus;
  reason?: JsonObject;
  currentOperationId?: string | null;
  rootTerminalKey?: string;
  result?: JsonValue;
  at: string;
}

export interface RegisterWorkflowPresentationInput {
  expectedRevision: number;
  sourceSite: string;
  occurrence: number;
  title?: string;
  items: readonly WorkflowPresentationItemDefinition[];
  at: string;
}

export interface StartWorkflowPresentationItemInput {
  expectedRevision: number;
  groupId: string;
  key: string;
  at: string;
}

export interface SettleWorkflowPresentationItemInput
  extends StartWorkflowPresentationItemInput {
  status: Extract<WorkflowPresentationItemStatus, "completed" | "failed">;
}

export interface SettleWorkflowPresentationGroupInput {
  expectedRevision: number;
  groupId: string;
  status: "completed" | "failed";
  at: string;
}

export interface CompleteWorkflowScopeInput {
  expectedRevision: number;
  scopeId: string;
  status: "completed" | "failed" | "cancelled";
  terminalKey: string;
  failure?: JsonObject;
  at: string;
}

export interface CancelWorkflowScopeTreeInput {
  expectedRevision: number;
  scopeId: string;
  failure: JsonObject;
  at: string;
}

export interface CreateCandidateWorkspaceInput {
  expectedRevision: number;
  workspaceId: string;
  candidateOperationId: string;
  bodyScopeId: string;
  parentCandidateId?: string;
  baseObjectId: string;
  baseLineageHash: string;
  inheritedMutationHead: string;
  writeScope: JsonValue;
  writeScopeHash: string;
  initialActionId: string;
  initialObjectId: string;
  at: string;
}

export interface BeginWorkflowSubvolumeSnapshotActionInput {
  actionId: string;
  runId: string;
  objectId: string;
  sourceObjectId?: string;
  sourceAuthority: WorkflowBtrfsPhysicalAuthorityRecord;
  targetRole: WorkflowSubvolumeObjectRole;
  targetLifecycle: Extract<WorkflowSubvolumeObjectLifecycle, "active" | "retained">;
  targetName: string;
  requestedReadOnly: boolean;
  ownerKind: WorkflowSubvolumeActionOwnerKind;
  ownerId: string;
  intentAt: string;
}

export interface CommitWorkflowSubvolumeSnapshotActionInput {
  actionId: string;
  inspection: WorkflowBtrfsSubvolumeInspectionRecord;
  snapshotIoctlErrno: number;
  committedAt: string;
}

export interface RegisterWorkflowProjectBindingInput {
  runId: string;
  projectId: string;
  canonicalRoot: string;
  cwdRelative: string;
  liveAuthority: WorkflowBtrfsPhysicalAuthorityRecord;
  gitPointer?: WorkflowProjectGitPointerRecord;
  storageFilesystemUuid: string;
  storageMetadataUuid: string;
  bootstrapFormat:
    | "pi-workflow-btrfs-project"
    | "pi-workflow-proposal-source"
    | "pi-workflow-ancestor-source";
  launchActionId: string;
  launchObjectId: string;
  admittedAt: string;
}

export interface FreezeCandidateInput {
  expectedRevision: number;
  workspaceId: string;
  bodyTerminalKey: string;
  finalObjectId: string;
  mutationHead: string;
  lineageHash: string;
  output: JsonValue;
  pathStates: WorkflowCandidatePathStateRecord[];
  authorityArtifactDigest: string;
  changesArtifactDigest: string;
  at: string;
}

export interface ActivateWorkflowWorkspaceEpochInput {
  workspaceId: string;
  epoch: number;
  objectId: string;
  at: string;
}

export interface BeginWorkflowWorkspaceMutationInput {
  mutationId: string;
  workspaceId: string;
  epoch: number;
  executionId: string;
  attemptId: string;
  toolCallId: string;
  toolName: WorkflowWorkspaceMutationRecord["toolName"];
  requestHash: string;
  parentHead: string;
  resultHead: string;
  path: string;
  steps: JsonValue;
  beforeFingerprint: JsonObject;
  afterFingerprint: JsonObject;
  postimagePath?: string;
  response: JsonValue;
  intentAt: string;
}

export interface AdvanceWorkflowWorkspaceEpochInput {
  workspaceId: string;
  expectedEpoch: number;
  expectedObjectId: string;
  expectedMutationHead: string;
  epoch: number;
  objectId: string;
  baseObjectId: string;
  inheritedMutationHead: string;
  currentMutationHead: string;
  pathStates: WorkflowCandidatePathStateRecord[];
  at: string;
}

export type DisposeCandidateInput = {
  expectedRevision: number;
  candidateId: string;
  operationId?: string;
  measurementId?: string;
  at: string;
} & (
  | { disposition: "accepted"; verificationId: string }
  | { disposition: "rejected"; verificationId?: string; reason: JsonObject }
  | { disposition: "discarded"; reason: JsonObject }
  | { disposition: "abandoned"; reason: JsonObject }
);

export interface WorkflowRunDatabaseConfiguration {
  journalMode: string;
  foreignKeys: boolean;
  synchronous: number;
  busyTimeoutMs: number;
}

export interface CompleteWorkflowAttemptInput {
  expectedRevision: number;
  attemptId: string;
  status: "completed" | "failed" | "stopped" | "cancelled";
  usage: JsonObject;
  resources?: JsonObject;
  at: string;
}

export interface WriteWorkflowAgentTelemetryInput {
  state: WorkflowAgentTelemetryRecord;
  activity?: WorkflowAgentActivityRecord;
  limits?: {
    retainedActivities?: number;
    activityBytes?: number;
    activityPayloadBytes?: number;
  };
}

export interface StartWorkflowCoordinatorTelemetryInput {
  unit: string;
  pid: number;
  at: string;
}

export class WorkflowRunDatabaseRevisionConflictError extends Error {
  constructor(readonly expected: number, readonly actual: number) {
    super(`Workflow run revision changed: expected ${expected}, found ${actual}`);
    this.name = "WorkflowRunDatabaseRevisionConflictError";
  }
}

export class WorkflowRunDatabaseAdmissionError extends Error {
  constructor(
    readonly limit: "operations" | "agents",
    message: string,
  ) {
    super(message);
    this.name = "WorkflowRunDatabaseAdmissionError";
  }
}

export class WorkflowRunDatabaseStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowRunDatabaseStateError";
  }
}

export class WorkflowRunDatabaseCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowRunDatabaseCorruptionError";
  }
}

export function workflowScopeId(runId: string, scopePath: string): string {
  assertIdentifier(runId, "workflow run id");
  assertScopePath(scopePath);
  return `scope_${stableHash({ runId, scopePath }).slice(7, 39)}`;
}

export function workflowOperationId(runId: string, operationPath: string): string {
  assertIdentifier(runId, "workflow run id");
  assertOperationPath(operationPath);
  return `operation_${stableHash({ runId, operationPath }).slice(7, 39)}`;
}

export function workflowResourceId(inputPath: string, bindingHash: string): string {
  assertJsonPointer(inputPath, "workflow resource input path");
  assertHash(bindingHash, "workflow resource binding hash");
  return `resource_${stableHash({ inputPath, bindingHash }).slice(7, 39)}`;
}

export function workflowSubvolumeObjectBindingHash(input: {
  runId: string;
  objectId: string;
  role: WorkflowSubvolumeObjectRole;
  creationActionId: string;
  sourceObjectId?: string;
  authorityHash: string;
  storageName: string;
}): string {
  assertIdentifier(input.runId, "Btrfs object run id");
  assertSubvolumeObjectId(input.objectId);
  assertSubvolumeRole(input.role);
  assertSubvolumeActionId(input.creationActionId);
  if (input.sourceObjectId) assertSubvolumeObjectId(input.sourceObjectId);
  assertHash(input.authorityHash, "Btrfs object authority hash");
  assertSubvolumeObjectId(input.storageName);
  return stableHash({
    format: "pi-workflow-subvolume-object-binding",
    runId: input.runId,
    objectId: input.objectId,
    role: input.role,
    creationActionId: input.creationActionId,
    sourceObjectId: input.sourceObjectId ?? null,
    authorityHash: input.authorityHash,
    storageName: input.storageName,
  });
}

export function workflowHostProjectId(input: {
  canonicalRoot: string;
  liveAuthority: WorkflowBtrfsPhysicalAuthorityRecord;
}): string {
  assertCanonicalAbsolutePath(input.canonicalRoot, "Btrfs project root");
  assertBtrfsPhysicalAuthority(input.liveAuthority);
  return `project_${stableHash({
    format: "pi-workflow-host-project",
    canonicalRoot: input.canonicalRoot,
    filesystemUuid: input.liveAuthority.filesystemUuid,
    metadataUuid: input.liveAuthority.metadataUuid,
    subvolumeUuid: input.liveAuthority.subvolumeUuid,
  }).slice(7, 39)}`;
}

export function workflowProjectBindingHash(input: {
  runId: string;
  projectId: string;
  canonicalRoot: string;
  cwdRelative: string;
  liveAuthorityHash: string;
  gitPointer?: WorkflowProjectGitPointerRecord;
  storageFilesystemUuid: string;
  storageMetadataUuid: string;
  bootstrapFormat:
    | "pi-workflow-btrfs-project"
    | "pi-workflow-proposal-source"
    | "pi-workflow-ancestor-source";
  launchActionId: string;
  launchObjectId: string;
}): string {
  assertIdentifier(input.runId, "Btrfs project run id");
  assertProjectId(input.projectId);
  assertCanonicalAbsolutePath(input.canonicalRoot, "Btrfs project root");
  assertProjectCwd(input.cwdRelative);
  assertHash(input.liveAuthorityHash, "Btrfs project live authority hash");
  if (input.gitPointer) assertProjectGitPointer(input.gitPointer, input.canonicalRoot);
  assertBtrfsUuid(input.storageFilesystemUuid, "Btrfs project storage filesystem UUID", false);
  assertBtrfsUuid(input.storageMetadataUuid, "Btrfs project storage metadata UUID", false);
  if (
    input.bootstrapFormat !== BTRFS_PROJECT_BOOTSTRAP_FORMAT
    && input.bootstrapFormat !== BTRFS_PROPOSAL_SOURCE_FORMAT
    && input.bootstrapFormat !== BTRFS_ANCESTOR_SOURCE_FORMAT
  ) {
    throw new TypeError("Invalid Btrfs project bootstrap format");
  }
  assertSubvolumeActionId(input.launchActionId);
  assertSubvolumeObjectId(input.launchObjectId);
  return stableHash({
    format: "pi-workflow-project-binding",
    runId: input.runId,
    projectId: input.projectId,
    canonicalRoot: input.canonicalRoot,
    cwdRelative: input.cwdRelative,
    liveAuthorityHash: input.liveAuthorityHash,
    gitPointer: input.gitPointer ?? null,
    storageFilesystemUuid: input.storageFilesystemUuid,
    storageMetadataUuid: input.storageMetadataUuid,
    bootstrapFormat: input.bootstrapFormat,
    launchActionId: input.launchActionId,
    launchObjectId: input.launchObjectId,
  });
}

export function workflowWorkspaceMutationHead(input: {
  mutationId: string;
  parentHead: string;
  requestHash: string;
  beforeFingerprintHash: string;
  afterFingerprintHash: string;
}): string {
  assertWorkspaceMutationId(input.mutationId);
  assertHash(input.parentHead, "workflow mutation parent head");
  assertHash(input.requestHash, "workflow mutation request hash");
  assertHash(input.beforeFingerprintHash, "workflow mutation before fingerprint");
  assertHash(input.afterFingerprintHash, "workflow mutation after fingerprint");
  return stableHash({
    format: "pi-workflow-mutation-head",
    mutationId: input.mutationId,
    parentHead: input.parentHead,
    requestHash: input.requestHash,
    beforeFingerprintHash: input.beforeFingerprintHash,
    afterFingerprintHash: input.afterFingerprintHash,
  });
}

export function workflowInvocationIdentityHash(snapshot: WorkflowInvocationSnapshot): string {
  assertAdmittedWorkflowInvocationSnapshot(snapshot);
  return stableHash({
    workflowId: snapshot.workflowId,
    definitionHash: snapshot.definitionHash,
    inputHash: snapshot.inputHash,
    resourcesHash: snapshot.resourcesHash,
    runtimeApiHash: snapshot.runtimeApiHash,
  });
}

export class WorkflowRunDatabaseReader implements Disposable {
  protected closed = false;

  protected constructor(
    protected readonly database: DatabaseSync,
    readonly databasePath: string,
  ) {}

  static open(
    databasePathInput: string,
    options: WorkflowRunDatabaseOpenOptions = {},
  ): WorkflowRunDatabaseReader {
    const databasePath = path.resolve(databasePathInput);
    const database = openConnection(databasePath, true, options);
    const reader = new WorkflowRunDatabaseReader(database, databasePath);
    try {
      reader.assertBasicIdentity();
      return reader;
    } catch (error) {
      reader.close();
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }

  [Symbol.dispose](): void { this.close(); }

  configuration(): WorkflowRunDatabaseConfiguration {
    this.assertOpen();
    return {
      journalMode: pragmaText(this.database, "journal_mode"),
      foreignKeys: pragmaNumber(this.database, "foreign_keys") === 1,
      synchronous: pragmaNumber(this.database, "synchronous"),
      busyTimeoutMs: pragmaNumber(this.database, "busy_timeout"),
    };
  }

  dataVersion(): number {
    this.assertOpen();
    return pragmaNumber(this.database, "data_version");
  }

  readSnapshot<T>(read: (reader: this) => T): T {
    this.assertOpen();
    this.database.exec("BEGIN");
    try {
      const value = read(this);
      this.database.exec("COMMIT");
      return value;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw error;
    }
  }

  readRun(): WorkflowRunRecord {
    this.assertOpen();
    const row = this.database.prepare("SELECT * FROM runs WHERE singleton = 1").get() as SqlRow | undefined;
    if (!row) throw corrupt("Workflow database has no run row");
    const runId = requiredString(row, "run_id");
    const capabilities = (this.database.prepare(
      "SELECT capability FROM run_capabilities WHERE run_id = ? ORDER BY ordinal",
    ).all(runId) as SqlRow[]).map((entry) => requiredString(entry, "capability"));
    const reason = jsonColumn<JsonObject>(row, "reason_json");
    const run: WorkflowRunRecord = {
      runId,
      revision: requiredNumber(row, "revision"),
      workflow: {
        id: requiredString(row, "workflow_id") as WorkflowRunRecord["workflow"]["id"],
        name: requiredString(row, "workflow_name"),
        sourceHash: requiredString(row, "workflow_source_hash"),
        definitionHash: requiredString(row, "workflow_definition_hash"),
        snapshotHash: requiredString(row, "invocation_snapshot_hash"),
        runtimeApiHash: requiredString(row, "runtime_api_hash"),
      },
      invocationHash: requiredString(row, "invocation_hash"),
      resourcesHash: requiredString(row, "resources_hash"),
      projectBindingHash: requiredString(row, "project_binding_hash"),
      routeSnapshotHash: requiredString(row, "route_snapshot_hash"),
      staticResourcesHash: requiredString(row, "static_resources_hash"),
      contextIdentityHash: requiredString(row, "context_identity_hash"),
      launch: {
        authority: requiredString(row, "launch_authority") as WorkflowRunRecord["launch"]["authority"],
        exposure: requiredString(row, "exposure") as WorkflowRunRecord["launch"]["exposure"],
        policyHash: requiredString(row, "policy_hash"),
        projectTrusted: requiredNumber(row, "project_trusted") === 1,
      },
      origin: launchOriginFromRow(row),
      capabilities,
      safety: safetyFromRow(row),
      status: requiredString(row, "status") as WorkflowRunStatus,
      ...(reason ? { reason } : {}),
      rootScopeId: requiredString(row, "root_scope_id"),
      ...(optionalString(row, "current_operation_id") ? {
        currentOperationId: optionalString(row, "current_operation_id")!,
      } : {}),
      ...(optionalString(row, "root_terminal_key") ? {
        rootTerminalKey: optionalString(row, "root_terminal_key")!,
      } : {}),
      ...(requiredNumber(row, "result_present") === 1 ? {
        result: jsonColumnRequired<JsonValue>(row, "result_json"),
      } : {}),
      createdAt: requiredString(row, "created_at"),
      ...(optionalString(row, "started_at") ? { startedAt: optionalString(row, "started_at")! } : {}),
      updatedAt: requiredString(row, "updated_at"),
      ...(optionalString(row, "ended_at") ? { endedAt: optionalString(row, "ended_at")! } : {}),
    };
    assertRunRecord(run);
    return run;
  }

  listInvocationResources(): WorkflowInvocationResourceRecord[] {
    this.assertOpen();
    return (this.database.prepare(
      "SELECT * FROM invocation_resources ORDER BY input_path",
    ).all() as SqlRow[]).map(resourceFromRow);
  }

  listEvents(options: { afterSequence?: number; limit?: number } = {}): WorkflowRunEvent[] {
    this.assertOpen();
    const after = options.afterSequence ?? 0;
    const limit = pageLimit(options.limit);
    assertNonNegativeInteger(after, "workflow event cursor");
    return (this.database.prepare(
      "SELECT * FROM events WHERE sequence > ? ORDER BY sequence LIMIT ?",
    ).all(after, limit) as SqlRow[]).map(eventFromRow);
  }

  latestEventSequence(): number {
    this.assertOpen();
    return requiredNumber(
      this.database.prepare("SELECT coalesce(max(sequence), 0) AS value FROM events").get() as SqlRow,
      "value",
    );
  }

  readPresentationGroup(
    groupId: string,
  ): WorkflowPresentationGroupRecord | undefined {
    this.assertOpen();
    assertIdentifier(groupId, "workflow presentation group id");
    const row = this.database.prepare(
      "SELECT * FROM presentation_groups WHERE group_id = ?",
    ).get(groupId) as SqlRow | undefined;
    return row ? presentationGroupFromRow(row) : undefined;
  }

  readPresentationGroupBySite(
    sourceSite: string,
    occurrence: number,
  ): WorkflowPresentationGroupRecord | undefined {
    this.assertOpen();
    assertSourceSite(sourceSite);
    assertNonNegativeInteger(
      occurrence,
      "workflow presentation group occurrence",
    );
    const row = this.database.prepare(`
      SELECT * FROM presentation_groups
      WHERE run_id = ? AND source_site = ? AND occurrence = ?
    `).get(
      this.readRun().runId,
      sourceSite,
      occurrence,
    ) as SqlRow | undefined;
    return row ? presentationGroupFromRow(row) : undefined;
  }

  listPresentationGroups(): WorkflowPresentationGroupRecord[] {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT * FROM presentation_groups
      ORDER BY created_at, source_site, occurrence
    `).all() as SqlRow[]).map(presentationGroupFromRow);
  }

  listPresentationItems(groupId: string): WorkflowPresentationItemRecord[] {
    this.assertOpen();
    assertIdentifier(groupId, "workflow presentation group id");
    return (this.database.prepare(`
      SELECT * FROM presentation_items
      WHERE group_id = ? ORDER BY ordinal
    `).all(groupId) as SqlRow[]).map(presentationItemFromRow);
  }

  readPresentationState(
    groupId: string,
  ): WorkflowPresentationGroupState | undefined {
    const group = this.readPresentationGroup(groupId);
    if (!group) return undefined;
    return presentationState(group, this.listPresentationItems(groupId));
  }

  readHumanInteraction(interactionId: string): WorkflowHumanInteractionRecord | undefined {
    this.assertOpen();
    assertIdentifier(interactionId, "workflow human interaction id");
    const row = this.database.prepare(
      "SELECT * FROM human_interactions WHERE interaction_id = ?",
    ).get(interactionId) as SqlRow | undefined;
    return row ? humanInteractionFromRow(row) : undefined;
  }

  readHumanInteractionByOperation(operationId: string): WorkflowHumanInteractionRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow human operation id");
    const row = this.database.prepare(
      "SELECT * FROM human_interactions WHERE operation_id = ?",
    ).get(operationId) as SqlRow | undefined;
    return row ? humanInteractionFromRow(row) : undefined;
  }

  listWaitingHumanInteractions(): WorkflowHumanInteractionRecord[] {
    this.assertOpen();
    return (this.database.prepare(
      "SELECT * FROM human_interactions WHERE status = 'waiting' ORDER BY requested_at, interaction_id",
    ).all() as SqlRow[]).map(humanInteractionFromRow);
  }

  readControlRequest(requestId: string): WorkflowControlRequestRecord | undefined {
    this.assertOpen();
    assertIdentifier(requestId, "workflow control request id");
    const row = this.database.prepare(
      "SELECT * FROM control_requests WHERE request_id = ?",
    ).get(requestId) as SqlRow | undefined;
    return row ? controlRequestFromRow(row) : undefined;
  }

  listPendingControlRequests(limit = 64): WorkflowControlRequestRecord[] {
    this.assertOpen();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) {
      throw new TypeError("Workflow control request limit is invalid");
    }
    return (this.database.prepare(
      "SELECT * FROM control_requests WHERE status = 'pending' ORDER BY requested_at, request_id LIMIT ?",
    ).all(limit) as SqlRow[]).map(controlRequestFromRow);
  }

  readScope(scopeId: string): WorkflowScopeRecord | undefined {
    this.assertOpen();
    assertIdentifier(scopeId, "workflow scope id");
    const row = this.database.prepare("SELECT * FROM scopes WHERE scope_id = ?").get(scopeId) as SqlRow | undefined;
    return row ? scopeFromRow(row) : undefined;
  }

  readScopeByPath(scopePath: string): WorkflowScopeRecord | undefined {
    this.assertOpen();
    assertScopePath(scopePath);
    const row = this.database.prepare("SELECT * FROM scopes WHERE path = ?").get(scopePath) as SqlRow | undefined;
    return row ? scopeFromRow(row) : undefined;
  }

  listScopes(): WorkflowScopeRecord[] {
    this.assertOpen();
    return (this.database.prepare("SELECT * FROM scopes ORDER BY path").all() as SqlRow[]).map(scopeFromRow);
  }

  listChildScopes(ownerOperationId: string): WorkflowScopeRecord[] {
    this.assertOpen();
    assertIdentifier(ownerOperationId, "workflow owner operation id");
    return (this.database.prepare(
      "SELECT * FROM scopes WHERE owner_operation_id = ? ORDER BY sibling_ordinal",
    ).all(ownerOperationId) as SqlRow[]).map(scopeFromRow);
  }

  readOperation(operationId: string): WorkflowOperationRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow operation id");
    const row = this.database.prepare("SELECT * FROM operations WHERE operation_id = ?").get(operationId) as SqlRow | undefined;
    return row ? operationFromRow(row) : undefined;
  }

  readOperationAt(scopeId: string, cursor: number): WorkflowOperationRecord | undefined {
    this.assertOpen();
    assertIdentifier(scopeId, "workflow scope id");
    assertNonNegativeInteger(cursor, "workflow scope cursor");
    const row = this.database.prepare(
      "SELECT * FROM operations WHERE scope_id = ? AND cursor = ?",
    ).get(scopeId, cursor) as SqlRow | undefined;
    return row ? operationFromRow(row) : undefined;
  }

  listOperations(options: { afterOrdinal?: number; limit?: number } = {}): WorkflowOperationRecord[] {
    this.assertOpen();
    const after = options.afterOrdinal ?? -1;
    const limit = pageLimit(options.limit);
    if (!Number.isSafeInteger(after) || after < -1) throw new TypeError("Invalid workflow operation cursor");
    return (this.database.prepare(
      "SELECT * FROM operations WHERE ordinal > ? ORDER BY ordinal LIMIT ?",
    ).all(after, limit) as SqlRow[]).map(operationFromRow);
  }

  countOperations(): number {
    this.assertOpen();
    return requiredNumber(this.database.prepare("SELECT count(*) AS value FROM operations").get() as SqlRow, "value");
  }

  readOperationCounts(): Partial<Record<WorkflowOperationStatus, number>> {
    this.assertOpen();
    const result: Partial<Record<WorkflowOperationStatus, number>> = {};
    for (const row of this.database.prepare(
      "SELECT status, count(*) AS value FROM operations GROUP BY status ORDER BY status",
    ).all() as SqlRow[]) {
      result[requiredString(row, "status") as WorkflowOperationStatus] = requiredNumber(row, "value");
    }
    return result;
  }

  readScopeCall(operationId: string): WorkflowScopeCallRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow operation id");
    const row = this.database.prepare("SELECT * FROM scope_calls WHERE operation_id = ?").get(operationId) as SqlRow | undefined;
    return row ? scopeCallFromRow(row) : undefined;
  }

  readEffectSettlement(operationId: string): WorkflowEffectSettlementRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow operation id");
    const row = this.database.prepare(
      "SELECT * FROM effect_settlements WHERE operation_id = ?",
    ).get(operationId) as SqlRow | undefined;
    return row ? effectSettlementFromRow(row) : undefined;
  }

  listScopeCalls(scopeId: string): WorkflowScopeCallRecord[] {
    this.assertOpen();
    assertIdentifier(scopeId, "workflow scope id");
    return (this.database.prepare(
      "SELECT * FROM scope_calls WHERE scope_id = ? ORDER BY cursor",
    ).all(scopeId) as SqlRow[]).map(scopeCallFromRow);
  }

  readStructuralJoin(operationId: string): WorkflowStructuralJoinRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow operation id");
    const row = this.database.prepare("SELECT * FROM structural_joins WHERE operation_id = ?").get(operationId) as SqlRow | undefined;
    if (!row) return undefined;
    const lanes = (this.database.prepare(
      "SELECT * FROM structural_join_lanes WHERE operation_id = ? ORDER BY ordinal",
    ).all(operationId) as SqlRow[]).map(joinLaneFromRow);
    return structuralJoinFromRow(row, lanes);
  }

  readArtifact(digest: string): WorkflowArtifactRecord | undefined {
    this.assertOpen();
    assertHash(digest, "workflow artifact digest");
    const row = this.database.prepare("SELECT * FROM artifacts WHERE digest = ?").get(digest) as SqlRow | undefined;
    return row ? artifactFromRow(row) : undefined;
  }

  listArtifacts(options: {
    after?: { createdAt: string; digest: string };
    limit?: number;
  } = {}): WorkflowArtifactRecord[] {
    this.assertOpen();
    const limit = pageLimit(options.limit);
    if (!options.after) {
      return (this.database.prepare(
        "SELECT * FROM artifacts ORDER BY created_at, digest LIMIT ?",
      ).all(limit) as SqlRow[]).map(artifactFromRow);
    }
    assertIsoDate(options.after.createdAt, "workflow artifact cursor time");
    assertHash(options.after.digest, "workflow artifact cursor digest");
    return (this.database.prepare(`
      SELECT * FROM artifacts
      WHERE created_at > ? OR (created_at = ? AND digest > ?)
      ORDER BY created_at, digest LIMIT ?
    `).all(options.after.createdAt, options.after.createdAt, options.after.digest, limit) as SqlRow[])
      .map(artifactFromRow);
  }

  listOperationArtifacts(operationId: string): WorkflowOperationArtifactRecord[] {
    this.assertOpen();
    assertIdentifier(operationId, "workflow operation id");
    return (this.database.prepare(`
      SELECT link.operation_id, link.role, link.name, link.ordinal, artifact.*
      FROM operation_artifacts link
      JOIN artifacts artifact ON artifact.digest = link.artifact_digest
      WHERE link.operation_id = ?
      ORDER BY link.role, link.ordinal
    `).all(operationId) as SqlRow[]).map((row) => ({
      operationId: requiredString(row, "operation_id"),
      role: requiredString(row, "role") as WorkflowOperationArtifactRecord["role"],
      ...(optionalString(row, "name") ? { name: optionalString(row, "name")! } : {}),
      ordinal: requiredNumber(row, "ordinal"),
      artifact: artifactFromRow(row),
    }));
  }

  readSubvolumeAction(actionId: string): WorkflowSubvolumeActionRecord | undefined {
    this.assertOpen();
    assertSubvolumeActionId(actionId);
    const row = this.database.prepare(
      "SELECT * FROM subvolume_actions WHERE action_id = ?",
    ).get(actionId) as SqlRow | undefined;
    return row ? subvolumeActionFromRow(row) : undefined;
  }

  readProjectBinding(): WorkflowProjectBindingRecord | undefined {
    this.assertOpen();
    const row = this.database.prepare(
      "SELECT * FROM project_bindings WHERE singleton = 1",
    ).get() as SqlRow | undefined;
    return row ? projectBindingFromRow(row) : undefined;
  }

  readSubvolumeObject(objectId: string): WorkflowSubvolumeObjectRecord | undefined {
    this.assertOpen();
    assertSubvolumeObjectId(objectId);
    const row = this.database.prepare(
      "SELECT * FROM subvolume_objects WHERE object_id = ?",
    ).get(objectId) as SqlRow | undefined;
    return row ? subvolumeObjectFromRow(row) : undefined;
  }

  listPendingSubvolumeActions(): WorkflowSubvolumeActionRecord[] {
    this.assertOpen();
    const rows = this.database.prepare(`
      SELECT * FROM subvolume_actions
      WHERE state = 'pending'
      ORDER BY intent_at, action_id
      LIMIT ?
    `).all(SUBVOLUME_ACTION_LIMIT + 1) as SqlRow[];
    if (rows.length > SUBVOLUME_ACTION_LIMIT) {
      throw corrupt("Workflow database has too many pending subvolume actions");
    }
    return rows.map(subvolumeActionFromRow);
  }

  listSubvolumeActions(): WorkflowSubvolumeActionRecord[] {
    this.assertOpen();
    const rows = this.database.prepare(`
      SELECT * FROM subvolume_actions
      ORDER BY intent_at, action_id
      LIMIT ?
    `).all(SUBVOLUME_ACTION_LIMIT + 1) as SqlRow[];
    if (rows.length > SUBVOLUME_ACTION_LIMIT) {
      throw corrupt("Workflow database has too many subvolume actions");
    }
    return rows.map(subvolumeActionFromRow);
  }

  listSubvolumeObjects(): WorkflowSubvolumeObjectRecord[] {
    this.assertOpen();
    const rows = this.database.prepare(`
      SELECT * FROM subvolume_objects
      ORDER BY created_at, object_id
      LIMIT ?
    `).all(SUBVOLUME_OBJECT_LIMIT + 1) as SqlRow[];
    if (rows.length > SUBVOLUME_OBJECT_LIMIT) {
      throw corrupt("Workflow database has too many subvolume objects");
    }
    return rows.map(subvolumeObjectFromRow);
  }

  readWorkspaceCheckpoint(checkpointId: string): WorkflowWorkspaceCheckpointRecord | undefined {
    this.assertOpen();
    assertIdentifier(checkpointId, "workflow checkpoint id");
    const row = this.database.prepare(
      "SELECT * FROM workspace_checkpoints WHERE checkpoint_id = ?",
    ).get(checkpointId) as SqlRow | undefined;
    return row ? workspaceCheckpointFromRow(row) : undefined;
  }

  listWorkspaceCheckpointPathStates(
    checkpointId: string,
  ): WorkflowCandidatePathStateRecord[] {
    this.assertOpen();
    assertIdentifier(checkpointId, "workflow checkpoint id");
    return (this.database.prepare(`
      SELECT * FROM workspace_checkpoint_path_states
      WHERE checkpoint_id = ? ORDER BY ordinal
    `).all(checkpointId) as SqlRow[]).map(candidatePathStateFromRow);
  }

  readAttempt(attemptId: string): WorkflowAttemptRecord | undefined {
    this.assertOpen();
    assertIdentifier(attemptId, "workflow attempt id");
    const row = this.database.prepare("SELECT * FROM attempts WHERE attempt_id = ?").get(attemptId) as SqlRow | undefined;
    return row ? attemptFromRow(row) : undefined;
  }

  listAttempts(options: {
    after?: { createdAt: string; attemptId: string };
    limit?: number;
  } = {}): WorkflowAttemptRecord[] {
    this.assertOpen();
    const limit = pageLimit(options.limit);
    if (!options.after) {
      return (this.database.prepare(
        "SELECT * FROM attempts ORDER BY created_at, attempt_id LIMIT ?",
      ).all(limit) as SqlRow[]).map(attemptFromRow);
    }
    assertIsoDate(options.after.createdAt, "workflow attempt cursor time");
    assertIdentifier(options.after.attemptId, "workflow attempt cursor id");
    return (this.database.prepare(`
      SELECT * FROM attempts
      WHERE created_at > ? OR (created_at = ? AND attempt_id > ?)
      ORDER BY created_at, attempt_id LIMIT ?
    `).all(options.after.createdAt, options.after.createdAt, options.after.attemptId, limit) as SqlRow[])
      .map(attemptFromRow);
  }

  listOverviewAttempts(limit = 64): WorkflowAttemptRecord[] {
    this.assertOpen();
    const bounded = pageLimit(limit);
    return (this.database.prepare(`
      SELECT * FROM attempts
      ORDER BY
        CASE WHEN status IN ('running', 'waiting') THEN 0 ELSE 1 END,
        updated_at DESC,
        attempt_id DESC
      LIMIT ?
    `).all(bounded) as SqlRow[]).map(attemptFromRow);
  }

  countAttempts(): number {
    this.assertOpen();
    return requiredNumber(
      this.database.prepare("SELECT count(*) AS value FROM attempts").get() as SqlRow,
      "value",
    );
  }

  readAgentTelemetry(attemptId: string): WorkflowAgentTelemetryRecord | undefined {
    this.assertOpen();
    assertIdentifier(attemptId, "workflow agent telemetry attempt id");
    const row = this.database.prepare(
      "SELECT * FROM agent_telemetry WHERE attempt_id = ?",
    ).get(attemptId) as SqlRow | undefined;
    return row ? agentTelemetryFromRow(row) : undefined;
  }

  readAgentHandoff(
    operationId: string,
  ): WorkflowAgentHandoffRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "agent handoff operation id");
    const row = this.database.prepare(
      "SELECT * FROM agent_handoffs WHERE operation_id = ?",
    ).get(operationId) as SqlRow | undefined;
    return row ? agentHandoffFromRow(row) : undefined;
  }

  listRecentAgentActivities(
    attemptId: string,
    limit: number = AGENT_TELEMETRY_LIMITS.overviewActivities,
  ): WorkflowAgentActivityRecord[] {
    this.assertOpen();
    assertIdentifier(attemptId, "workflow agent activity attempt id");
    const bounded = Math.min(
      pageLimit(limit),
      AGENT_TELEMETRY_LIMITS.retainedActivities,
    );
    return (this.database.prepare(`
      SELECT * FROM (
        SELECT * FROM agent_activities
        WHERE attempt_id = ?
        ORDER BY ordinal DESC
        LIMIT ?
      ) ORDER BY ordinal
    `).all(attemptId, bounded) as SqlRow[]).map(agentActivityFromRow);
  }

  readCoordinatorTelemetry(): WorkflowCoordinatorTelemetryRecord | undefined {
    this.assertOpen();
    const row = this.database.prepare(
      "SELECT * FROM coordinator_telemetry WHERE singleton = 1",
    ).get() as SqlRow | undefined;
    return row ? coordinatorTelemetryFromRow(row) : undefined;
  }

  listWorkspaceCheckpoints(options: {
    after?: { createdAt: string; checkpointId: string };
    limit?: number;
  } = {}): WorkflowWorkspaceCheckpointRecord[] {
    this.assertOpen();
    const limit = pageLimit(options.limit);
    if (!options.after) {
      return (this.database.prepare(
        "SELECT * FROM workspace_checkpoints ORDER BY created_at, checkpoint_id LIMIT ?",
      ).all(limit) as SqlRow[]).map(workspaceCheckpointFromRow);
    }
    assertIsoDate(options.after.createdAt, "workflow checkpoint cursor time");
    assertIdentifier(options.after.checkpointId, "workflow checkpoint cursor id");
    return (this.database.prepare(`
      SELECT * FROM workspace_checkpoints
      WHERE created_at > ? OR (created_at = ? AND checkpoint_id > ?)
      ORDER BY created_at, checkpoint_id LIMIT ?
    `).all(options.after.createdAt, options.after.createdAt, options.after.checkpointId, limit) as SqlRow[])
      .map(workspaceCheckpointFromRow);
  }

  readCandidateWorkspace(workspaceId: string): WorkflowCandidateWorkspaceRecord | undefined {
    this.assertOpen();
    assertIdentifier(workspaceId, "workflow candidate workspace id");
    const row = this.database.prepare(
      "SELECT * FROM candidate_workspaces WHERE workspace_id = ?",
    ).get(workspaceId) as SqlRow | undefined;
    return row ? candidateWorkspaceFromRow(row) : undefined;
  }

  readCandidateWorkspaceByOperation(operationId: string): WorkflowCandidateWorkspaceRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow candidate operation id");
    const row = this.database.prepare(
      "SELECT * FROM candidate_workspaces WHERE candidate_operation_id = ?",
    ).get(operationId) as SqlRow | undefined;
    return row ? candidateWorkspaceFromRow(row) : undefined;
  }

  readWorkspaceEpoch(
    workspaceId: string,
    epoch: number,
  ): WorkflowWorkspaceEpochRecord | undefined {
    this.assertOpen();
    assertIdentifier(workspaceId, "workflow candidate workspace id");
    assertPositiveInteger(epoch, "workflow workspace epoch");
    const row = this.database.prepare(`
      SELECT * FROM workspace_epochs WHERE workspace_id = ? AND epoch = ?
    `).get(workspaceId, epoch) as SqlRow | undefined;
    return row ? workspaceEpochFromRow(row) : undefined;
  }

  readActiveWorkspaceEpoch(
    workspaceId: string,
  ): WorkflowWorkspaceEpochRecord | undefined {
    this.assertOpen();
    assertIdentifier(workspaceId, "workflow candidate workspace id");
    const row = this.database.prepare(`
      SELECT * FROM workspace_epochs
      WHERE workspace_id = ? AND state = 'active'
    `).get(workspaceId) as SqlRow | undefined;
    return row ? workspaceEpochFromRow(row) : undefined;
  }

  readLatestWorkspaceEpoch(
    workspaceId: string,
  ): WorkflowWorkspaceEpochRecord | undefined {
    this.assertOpen();
    assertIdentifier(workspaceId, "workflow candidate workspace id");
    const row = this.database.prepare(`
      SELECT * FROM workspace_epochs
      WHERE workspace_id = ? ORDER BY epoch DESC LIMIT 1
    `).get(workspaceId) as SqlRow | undefined;
    return row ? workspaceEpochFromRow(row) : undefined;
  }

  readWorkspaceMutation(
    mutationId: string,
  ): WorkflowWorkspaceMutationRecord | undefined {
    this.assertOpen();
    assertWorkspaceMutationId(mutationId);
    const row = this.database.prepare(`
      SELECT * FROM workspace_mutations WHERE mutation_id = ?
    `).get(mutationId) as SqlRow | undefined;
    return row ? workspaceMutationFromRow(row) : undefined;
  }

  readWorkspaceMutationByToolCall(
    executionId: string,
    toolCallId: string,
  ): WorkflowWorkspaceMutationRecord | undefined {
    this.assertOpen();
    assertIdentifier(executionId, "workflow mutation execution id");
    if (!isAgentToolCallId(toolCallId)) {
      throw new TypeError("Invalid workflow mutation tool call id");
    }
    const row = this.database.prepare(`
      SELECT * FROM workspace_mutations
      WHERE run_id = ? AND execution_id = ? AND tool_call_id = ?
    `).get(
      this.readRun().runId,
      executionId,
      toolCallId,
    ) as SqlRow | undefined;
    return row ? workspaceMutationFromRow(row) : undefined;
  }

  listPendingWorkspaceMutations(): WorkflowWorkspaceMutationRecord[] {
    this.assertOpen();
    const rows = this.database.prepare(`
      SELECT * FROM workspace_mutations
      WHERE state = 'pending' ORDER BY intent_at, mutation_id LIMIT 4097
    `).all() as SqlRow[];
    if (rows.length > 4_096) {
      throw corrupt("Workflow database has too many pending workspace mutations");
    }
    return rows.map(workspaceMutationFromRow);
  }

  listWorkspacePathStates(
    workspaceId: string,
  ): WorkflowCandidatePathStateRecord[] {
    this.assertOpen();
    assertIdentifier(workspaceId, "workflow candidate workspace id");
    return (this.database.prepare(`
      SELECT * FROM workspace_path_states
      WHERE workspace_id = ? ORDER BY path
    `).all(workspaceId) as SqlRow[]).map((row, ordinal) => ({
      ordinal,
      path: requiredString(row, "path"),
      launchFingerprint: jsonColumnRequired<JsonObject>(
        row,
        "launch_fingerprint_json",
      ),
      launchFingerprintHash: requiredString(
        row,
        "launch_fingerprint_hash",
      ),
      finalFingerprint: jsonColumnRequired<JsonObject>(
        row,
        "final_fingerprint_json",
      ),
      finalFingerprintHash: requiredString(row, "final_fingerprint_hash"),
      lastMutationId: requiredString(row, "last_mutation_id"),
    }));
  }

  readCandidate(candidateId: string): WorkflowCandidateRecord | undefined {
    this.assertOpen();
    assertIdentifier(candidateId, "workflow candidate id");
    const row = this.database.prepare("SELECT * FROM candidates WHERE candidate_id = ?").get(candidateId) as SqlRow | undefined;
    return row ? this.candidateFromRow(row) : undefined;
  }

  readCandidateByOperation(operationId: string): WorkflowCandidateRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow candidate operation id");
    const row = this.database.prepare(
      "SELECT * FROM candidates WHERE operation_id = ?",
    ).get(operationId) as SqlRow | undefined;
    return row ? this.candidateFromRow(row) : undefined;
  }

  readCandidateVerification(verificationId: string): WorkflowCandidateVerificationRecord | undefined {
    this.assertOpen();
    assertIdentifier(verificationId, "workflow verification id");
    const row = this.database.prepare(
      "SELECT * FROM candidate_verifications WHERE verification_id = ?",
    ).get(verificationId) as SqlRow | undefined;
    return row ? candidateVerificationFromRow(row) : undefined;
  }

  readCandidateVerificationByOperation(operationId: string): WorkflowCandidateVerificationRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow verification operation id");
    const row = this.database.prepare(
      "SELECT * FROM candidate_verifications WHERE operation_id = ?",
    ).get(operationId) as SqlRow | undefined;
    return row ? candidateVerificationFromRow(row) : undefined;
  }

  listCandidateVerifications(candidateId?: string): WorkflowCandidateVerificationRecord[] {
    this.assertOpen();
    if (candidateId !== undefined) {
      assertIdentifier(candidateId, "workflow verification candidate id");
      return (this.database.prepare(
        "SELECT * FROM candidate_verifications WHERE candidate_id = ? ORDER BY created_at, verification_id",
      ).all(candidateId) as SqlRow[]).map(candidateVerificationFromRow);
    }
    return (this.database.prepare(
      "SELECT * FROM candidate_verifications ORDER BY created_at, verification_id",
    ).all() as SqlRow[]).map(candidateVerificationFromRow);
  }

  readCandidateApply(candidateId: string): WorkflowCandidateApplyRecord | undefined {
    this.assertOpen();
    assertIdentifier(candidateId, "workflow candidate id");
    const row = this.database.prepare(
      "SELECT * FROM candidate_applies WHERE candidate_id = ?",
    ).get(candidateId) as SqlRow | undefined;
    return row ? candidateApplyFromRow(row) : undefined;
  }

  listCandidates(): WorkflowCandidateRecord[] {
    this.assertOpen();
    return (this.database.prepare("SELECT * FROM candidates ORDER BY frozen_at, candidate_id").all() as SqlRow[])
      .map((row) => this.candidateFromRow(row));
  }

  listCandidatesPage(options: {
    after?: { frozenAt: string; candidateId: string };
    limit?: number;
  } = {}): WorkflowCandidateRecord[] {
    this.assertOpen();
    const limit = pageLimit(options.limit);
    if (!options.after) {
      return (this.database.prepare(
        "SELECT * FROM candidates ORDER BY frozen_at, candidate_id LIMIT ?",
      ).all(limit) as SqlRow[]).map(row => this.candidateFromRow(row));
    }
    assertIsoDate(options.after.frozenAt, "workflow candidate cursor time");
    assertIdentifier(options.after.candidateId, "workflow candidate cursor id");
    return (this.database.prepare(`
      SELECT * FROM candidates
      WHERE frozen_at > ? OR (frozen_at = ? AND candidate_id > ?)
      ORDER BY frozen_at, candidate_id LIMIT ?
    `).all(options.after.frozenAt, options.after.frozenAt, options.after.candidateId, limit) as SqlRow[])
      .map(row => this.candidateFromRow(row));
  }

  validateIntegrity(): void {
    this.assertOpen();
    const quick = this.database.prepare("PRAGMA quick_check").get() as SqlRow | undefined;
    if (!quick || Object.values(quick)[0] !== "ok") throw corrupt("Workflow SQLite quick_check failed");
    const foreign = this.database.prepare("PRAGMA foreign_key_check").all();
    if (foreign.length > 0) throw corrupt("Workflow database has broken foreign keys");
    const run = this.readRun();
    const created = this.listEvents({ limit: 1 })[0];
    if (!created || created.runId !== run.runId || created.sequence !== 1
      || created.revision !== 1 || created.type !== "run-created"
      || created.scopeId !== run.rootScopeId || created.at !== run.createdAt
      || stableHash(created.payload) !== stableHash({
        workflowId: run.workflow.id,
        snapshotHash: run.workflow.snapshotHash,
        origin: run.origin,
      })) {
      throw corrupt("Workflow database has an invalid run-created event");
    }
    const scopes = this.listScopes();
    const root = scopes.filter((scope) => scope.kind === "root");
    if (root.length !== 1 || root[0]!.scopeId !== run.rootScopeId || root[0]!.path !== "run"
      || root[0]!.seedKey !== WORKFLOW_ROOT_SCOPE_SEED) {
      throw corrupt("Workflow database has an invalid root scope");
    }
    const resources = this.listInvocationResources();
    if (stableHash(resources.map((resource) => resource.resource)) !== run.resourcesHash) {
      throw corrupt("Workflow invocation resources differ from the run identity");
    }
    for (const resource of resources) assertResourceRecord(resource, run.runId);
    for (const scope of scopes) this.assertScopeIntegrity(scope, run.runId);
    const presentationGroups = this.listPresentationGroups();
    if (presentationGroups.length > WORKFLOW_PRESENTATION_LIMITS.groupsPerRun) {
      throw corrupt("Workflow database has too many presentation groups");
    }
    for (const group of presentationGroups) {
      const presentation = presentationState(
        group,
        this.listPresentationItems(group.groupId),
      );
      try {
        assertWorkflowPresentationState(presentation);
      } catch (error) {
        throw corrupt(
          `Workflow presentation group ${group.groupId} is corrupt: ${errorMessage(error)}`,
        );
      }
      if (group.runId !== run.runId) {
        throw corrupt(
          `Workflow presentation group ${group.groupId} belongs to another run`,
        );
      }
    }
    const projectBinding = this.readProjectBinding();
    if (!projectBinding) {
      throw corrupt("Btrfs project binding is missing");
    }
    try {
      assertProjectBindingRecord(projectBinding);
    } catch (error) {
      throw corrupt(`Btrfs project binding is corrupt: ${errorMessage(error)}`);
    }
    if (projectBinding.runId !== run.runId
      || projectBinding.bindingHash !== run.projectBindingHash) {
      throw corrupt("Btrfs project binding differs from its run");
    }
    const subvolumeActions = this.listSubvolumeActions();
    const subvolumeObjects = this.listSubvolumeObjects();
    const objectById = new Map(subvolumeObjects.map(object => [object.objectId, object]));
    const actionById = new Map(subvolumeActions.map(action => [action.actionId, action]));
    for (const action of subvolumeActions) {
      try {
        assertSubvolumeActionRecord(action);
      } catch (error) {
        throw corrupt(
          `Btrfs subvolume action ${action.actionId} is corrupt: ${errorMessage(error)}`,
        );
      }
      if (action.runId !== run.runId) {
        throw corrupt(`Btrfs subvolume action ${action.actionId} belongs to another run`);
      }
      if (action.targetRole === "launch") {
        if (!projectBinding
          || action.actionId !== projectBinding.launchActionId
          || action.objectId !== projectBinding.launchObjectId
          || action.sourceObjectId !== undefined
          || action.ownerKind !== "launch"
          || action.ownerId !== run.runId
          || stableJson(action.sourceAuthority) !== stableJson(projectBinding.liveAuthority)) {
          throw corrupt(`Btrfs launch action ${action.actionId} has invalid project evidence`);
        }
      } else if (action.ownerKind === "launch") {
        throw corrupt(`Btrfs subvolume action ${action.actionId} has an invalid launch owner`);
      }
      const target = objectById.get(action.objectId);
      if (action.kind === "snapshot"
        && ((action.state === "committed")
          !== Boolean(target && target.creationActionId === action.actionId))) {
        throw corrupt(`Btrfs snapshot action ${action.actionId} has inconsistent object evidence`);
      }
      if (action.sourceObjectId) {
        const source = objectById.get(action.sourceObjectId);
        if (!source || source.runId !== run.runId
          || source.authorityHash !== action.sourceAuthorityHash
          || stableJson(source.authority) !== stableJson(action.sourceAuthority)) {
          throw corrupt(`Btrfs subvolume action ${action.actionId} has invalid source evidence`);
        }
      }
    }
    for (const object of subvolumeObjects) {
      try {
        assertSubvolumeObjectRecord(object);
      } catch (error) {
        throw corrupt(`Btrfs object ${object.objectId} is corrupt: ${errorMessage(error)}`);
      }
      const action = actionById.get(object.creationActionId);
      if (object.runId !== run.runId || !action || action.kind !== "snapshot"
        || action.state !== "committed" || action.objectId !== object.objectId
        || action.targetRole !== object.role || action.targetLifecycle !== object.lifecycle
        || action.targetName !== object.storageName
        || action.sourceObjectId !== object.sourceObjectId
        || object.authority.parentUuid !== action.sourceAuthority.subvolumeUuid
        || object.authority.filesystemUuid !== action.sourceAuthority.filesystemUuid
        || object.authority.metadataUuid !== action.sourceAuthority.metadataUuid
        || object.authority.readOnly !== action.requestedReadOnly) {
        throw corrupt(`Btrfs object ${object.objectId} has invalid creation evidence`);
      }
      if (object.role === "launch"
        && (!projectBinding
          || object.objectId !== projectBinding.launchObjectId
          || object.creationActionId !== projectBinding.launchActionId)) {
        throw corrupt(`Btrfs launch object ${object.objectId} has invalid project evidence`);
      }
    }
    for (const candidate of this.listCandidates()) this.assertCandidateIntegrity(candidate);
    for (const metricSet of this.listMetricSets()) this.assertMetricSetIntegrity(metricSet, run.runId);
    for (const measurement of this.listMeasurements()) this.assertMeasurementIntegrity(measurement, run.runId);
    for (const experiment of this.listExperiments()) this.assertExperimentIntegrity(experiment, run.runId);
    const interactions = (this.database.prepare(
      "SELECT * FROM human_interactions ORDER BY requested_at, interaction_id",
    ).all() as SqlRow[]).map(humanInteractionFromRow);
    for (const interaction of interactions) {
      const operation = this.readOperation(interaction.operationId);
      if (interaction.runId !== run.runId || !operation || operation.kind !== interaction.kind
        || interaction.challengeHash !== stableHash(interaction.request)) {
        throw corrupt(`Workflow human interaction ${interaction.interactionId} is corrupt`);
      }
      if (interaction.status === "waiting" && (run.status !== "waiting" || operation.status !== "waiting")) {
        throw corrupt(`Workflow waiting interaction ${interaction.interactionId} differs from run state`);
      }
    }
    const controls = (this.database.prepare(
      "SELECT * FROM control_requests ORDER BY requested_at, request_id",
    ).all() as SqlRow[]).map(controlRequestFromRow);
    for (const control of controls) {
      assertControlRequestRecord(control);
      if (control.runId !== run.runId) throw corrupt(`Workflow control request ${control.requestId} belongs to another run`);
    }
    for (const attempt of this.listOverviewAttempts(256)) {
      const telemetry = this.readAgentTelemetry(attempt.attemptId);
      if (!telemetry) continue;
      assertAgentTelemetryRecord(telemetry);
      if (attempt.effect !== "agent"
        || telemetry.runId !== run.runId
        || telemetry.operationId !== attempt.operationId
        || telemetry.executionId !== attempt.executionId) {
        throw corrupt(`Workflow agent telemetry ${telemetry.attemptId} is corrupt`);
      }
      for (const activity of this.listRecentAgentActivities(
        attempt.attemptId,
        AGENT_TELEMETRY_LIMITS.retainedActivities,
      )) {
        assertAgentActivityRecord(activity);
        if (activity.attemptId !== telemetry.attemptId
          || activity.ordinal > telemetry.activityCount) {
          throw corrupt(`Workflow agent activity ${activity.ordinal} is corrupt`);
        }
      }
    }
    const coordinator = this.readCoordinatorTelemetry();
    if (coordinator && coordinator.runId !== run.runId) {
      throw corrupt("Workflow coordinator telemetry belongs to another run");
    }
    if (run.status === "completed") {
      const rootScope = this.readScope(run.rootScopeId)!;
      if (rootScope.status !== "completed" || rootScope.terminalKey !== run.rootTerminalKey) {
        throw corrupt("Completed workflow run differs from its root scope terminal key");
      }
      const pending = this.listCandidates().filter((candidate) => candidate.state === "pending");
      if (pending.length > 0) throw corrupt("Completed workflow run has pending candidates");
      const interrupted = requiredNumber(this.database.prepare(`
        SELECT
          (SELECT count(*) FROM operations operation
            JOIN scopes scope ON scope.scope_id = operation.scope_id
            WHERE operation.status IN ('running', 'waiting', 'stopped')
              OR (operation.status = 'cancelled' AND scope.status <> 'cancelled'))
          + (SELECT count(*) FROM attempts WHERE status IN ('running', 'waiting')) AS value
      `).get() as SqlRow, "value");
      if (interrupted !== 0) throw corrupt("Completed workflow run has interrupted execution records");
    } else if (run.status === "failed" || run.status === "stopped") {
      const live = requiredNumber(this.database.prepare(`
        SELECT
          (SELECT count(*) FROM operations WHERE status IN ('running', 'waiting'))
          + (SELECT count(*) FROM attempts WHERE status IN ('running', 'waiting'))
          + (SELECT count(*) FROM scopes WHERE status = 'active') AS value
      `).get() as SqlRow, "value");
      if (live !== 0) throw corrupt("Terminal workflow run has live execution records");
    }
  }

  protected assertOpen(): void {
    if (this.closed) throw new Error("Workflow run database connection is closed");
  }

  protected expectedPreviousCallKey(scope: WorkflowScopeRecord, cursor?: number): string {
    const target = cursor ?? requiredNumber(this.database.prepare(
      "SELECT coalesce(max(cursor), -1) + 1 AS value FROM scope_calls WHERE scope_id = ?",
    ).get(scope.scopeId) as SqlRow, "value");
    if (target === 0) return scope.seedKey;
    const row = this.database.prepare(
      "SELECT call_key FROM scope_calls WHERE scope_id = ? AND cursor = ?",
    ).get(scope.scopeId, target - 1) as SqlRow | undefined;
    if (!row) throw state(`Scope ${scope.path} is missing call cursor ${target - 1}`);
    return requiredString(row, "call_key");
  }

  private assertBasicIdentity(): void {
    const run = this.readRun();
    const root = this.readScope(run.rootScopeId);
    if (!root || root.kind !== "root" || root.path !== "run" || root.runId !== run.runId) {
      throw corrupt("Workflow database root identity is corrupt");
    }
  }

  private assertScopeIntegrity(scope: WorkflowScopeRecord, runId: string): void {
    if (scope.runId !== runId || scope.scopeId !== workflowScopeId(runId, scope.path)) {
      throw corrupt(`Workflow scope ${scope.path} identity is corrupt`);
    }
    if (scope.kind !== "root") {
      const owner = scope.ownerOperationId ? this.readOperation(scope.ownerOperationId) : undefined;
      const parent = scope.parentScopeId ? this.readScope(scope.parentScopeId) : undefined;
      if (!owner || !parent || owner.scopeId !== parent.scopeId
        || (owner.kind !== "parallel" && owner.kind !== "map" && owner.kind !== "candidate")) {
        throw corrupt(`Workflow scope ${scope.path} owner identity is corrupt`);
      }
      const expectedSeed = workflowLaneSeed({
        parentPreviousCallKey: this.expectedPreviousCallKey(parent, owner.cursor),
        ownerOperationPath: owner.path,
        ownerKind: owner.kind,
        childKind: scope.kind,
        ...(scope.laneKey !== undefined ? { laneKey: scope.laneKey } : {}),
      });
      if (scope.seedKey !== expectedSeed) {
        throw corrupt(`Workflow scope ${scope.path} causal seed is corrupt`);
      }
    }
    const operations = (this.database.prepare(
      "SELECT * FROM operations WHERE scope_id = ? ORDER BY cursor",
    ).all(scope.scopeId) as SqlRow[]).map(operationFromRow);
    let previous = scope.seedKey;
    for (let index = 0; index < operations.length; index++) {
      const operation = operations[index]!;
      if (operation.cursor !== index || operation.path !== operationPath(scope.path, index)
        || operation.operationId !== workflowOperationId(runId, operation.path)) {
        throw corrupt(`Workflow scope ${scope.path} has a cursor or operation identity gap`);
      }
      assertHash(operation.semanticInputHash, `workflow operation ${operation.path} semantic input hash`);
      assertSourceSite(operation.sourceSite);
      if (operation.descriptorSourceSite) assertSourceSite(operation.descriptorSourceSite);
      const settlement = this.readEffectSettlement(operation.operationId);
      if (settlement) {
        if (settlement.runId !== runId || STRUCTURAL_KINDS.has(operation.kind)) {
          throw corrupt(`Workflow operation ${operation.path} has an invalid effect settlement`);
        }
        assertHash(settlement.semanticKey, `workflow operation ${operation.path} settlement semantic key`);
        const settledTerminal = settlement.outcome === "success" ? settlement.result : settlement.failure;
        if (settledTerminal === undefined || (settlement.outcome === "failure" && settlement.replayPolicy !== "never")) {
          throw corrupt(`Workflow operation ${operation.path} settlement outcome is corrupt`);
        }
        const settlementCheckpoint = settlement.postWorkspaceCheckpointId
          ? this.readWorkspaceCheckpoint(settlement.postWorkspaceCheckpointId)
          : undefined;
        if ((settlement.replayPolicy === "workspace") !== Boolean(settlementCheckpoint)
          || (settlementCheckpoint && settlementCheckpoint.operationId !== operation.operationId)) {
          throw corrupt(`Workflow operation ${operation.path} settlement checkpoint is corrupt`);
        }
      }
      const call = this.readScopeCall(operation.operationId);
      if (call) {
        if (call.scopeId !== scope.scopeId || call.cursor !== index || call.previousCallKey !== previous
          || call.callKey !== operation.callKey
          || (call.outcome === "success") !== (operation.status === "completed")) {
          throw corrupt(`Workflow scope ${scope.path} call chain is corrupt at cursor ${index}`);
        }
        for (const [label, value] of [
          ["previous", call.previousCallKey], ["semantic", call.semanticKey],
          ["call", call.callKey], ["result", call.resultHash],
        ] as const) assertHash(value, `workflow ${label} call hash`);
        const terminal = call.outcome === "success" ? operation.result : operation.failure;
        if (terminal === undefined || stableHash(terminal) !== call.resultHash) {
          throw corrupt(`Workflow scope ${scope.path} call result hash is corrupt at cursor ${index}`);
        }
        if (call.replay && (call.replay.sourceRunId === runId
          || call.replay.sourceCallKey !== call.callKey || call.replayPolicy === "never")) {
          throw corrupt(`Workflow scope ${scope.path} has invalid replay evidence at cursor ${index}`);
        }
        if ((call.replayPolicy === "workspace") !== Boolean(call.postWorkspaceCheckpointId)) {
          throw corrupt(`Workflow scope ${scope.path} has invalid workspace replay evidence at cursor ${index}`);
        }
        if (call.postWorkspaceCheckpointId) {
          const checkpoint = this.readWorkspaceCheckpoint(call.postWorkspaceCheckpointId);
          if (!checkpoint || checkpoint.operationId !== operation.operationId
            || checkpoint.runId !== runId) {
            throw corrupt(`Workflow scope ${scope.path} checkpoint is corrupt at cursor ${index}`);
          }
        }
        if (!call.replay && call.completionAuthority !== "structural-join") {
          const expectedCallKey = workflowFreshCallKey({
            runId,
            previousCallKey: call.previousCallKey,
            operation: workflowOperationIdentity(operation),
            semanticKey: call.semanticKey,
            outcome: call.outcome,
            completionAuthority: call.completionAuthority,
            replayPolicy: call.replayPolicy,
            result: terminal,
          });
          if (call.callKey !== expectedCallKey) {
            throw corrupt(`Workflow scope ${scope.path} causal call key is corrupt at cursor ${index}`);
          }
        }
        if (settlement && (
          call.replay !== undefined
          || call.semanticKey !== settlement.semanticKey
          || call.outcome !== settlement.outcome
          || call.completionAuthority !== settlement.completionAuthority
          || call.replayPolicy !== settlement.replayPolicy
          || stableHash(settlement.outcome === "success" ? settlement.result! : settlement.failure!)
            !== call.resultHash
        )) {
          throw corrupt(`Workflow scope ${scope.path} call differs from its effect settlement at cursor ${index}`);
        }
        for (const link of this.listOperationArtifacts(operation.operationId)) {
          if (link.operationId !== operation.operationId || link.artifact.runId !== runId) {
            throw corrupt(`Workflow operation ${operation.path} artifact evidence is corrupt`);
          }
        }
        previous = call.callKey;
      } else if (index !== operations.length - 1 || !["running", "waiting", "stopped", "cancelled"].includes(operation.status)) {
        throw corrupt(`Workflow scope ${scope.path} has an uncommitted operation before its tail`);
      }
      const join = this.readStructuralJoin(operation.operationId);
      if (join) this.assertJoinIntegrity(join, operation);
    }
    if (scope.status === "completed" && scope.terminalKey !== previous) {
      throw corrupt(`Workflow scope ${scope.path} terminal key differs from its local call chain`);
    }
  }

  private assertJoinIntegrity(
    join: WorkflowStructuralJoinRecord,
    operation: WorkflowOperationRecord,
  ): void {
    const call = this.readScopeCall(operation.operationId);
    if (!call || call.completionAuthority !== "structural-join" || call.callKey !== join.joinKey
      || join.kind !== operation.kind || join.previousCallKey !== call.previousCallKey) {
      throw corrupt(`Workflow structural join ${operation.path} differs from its scope call`);
    }
    const expectedJoinKey = workflowStructuralJoinKey({
      previousCallKey: join.previousCallKey,
      operation: workflowOperationIdentity(operation),
      semanticKey: call.semanticKey,
      policyHash: join.policyHash,
      outputOrder: join.outputOrder,
      lanes: join.lanes,
      ...(call.outcome === "success"
        ? { outcome: "success" as const, result: operation.result! }
        : { outcome: "failure" as const, failure: operation.failure! }),
    });
    if (join.joinKey !== expectedJoinKey) {
      throw corrupt(`Workflow structural join ${operation.path} causal key is corrupt`);
    }
    const children = this.listChildScopes(operation.operationId);
    if (children.length !== join.lanes.length) {
      throw corrupt(`Workflow structural join ${operation.path} omits child scopes`);
    }
    const childIds = new Set(children.map((child) => child.scopeId));
    for (const lane of join.lanes) {
      const child = this.readScope(lane.scopeId);
      if (!child || !childIds.has(child.scopeId) || child.terminalKey !== lane.terminalKey
        || laneOutcome(child.status) !== lane.outcome) {
        throw corrupt(`Workflow structural join ${operation.path} has invalid lane ${lane.laneKey}`);
      }
    }
    if (join.kind === "candidate" && call.outcome === "success") {
      const row = this.database.prepare(
        "SELECT body_scope_id FROM candidates WHERE operation_id = ?",
      ).get(operation.operationId) as SqlRow | undefined;
      if (!row || join.lanes.length !== 1
        || requiredString(row, "body_scope_id") !== join.lanes[0]!.scopeId) {
        throw corrupt(`Workflow candidate join ${operation.path} lacks exact frozen candidate authority`);
      }
    }
  }

  private assertCandidateIntegrity(candidate: WorkflowCandidateRecord): void {
    const workspace = this.readCandidateWorkspace(candidate.workspaceId);
    const epochRow = this.database.prepare(`
      SELECT * FROM workspace_epochs
      WHERE workspace_id = ? ORDER BY epoch DESC LIMIT 1
    `).get(candidate.workspaceId) as SqlRow | undefined;
    const epoch = epochRow ? workspaceEpochFromRow(epochRow) : undefined;
    const finalObject = this.readSubvolumeObject(candidate.finalObjectId);
    if (!workspace || workspace.state !== "frozen" || workspace.bodyScopeId !== candidate.bodyScopeId
      || workspace.candidateOperationId !== candidate.operationId
      || workspace.writeScopeHash !== candidate.writeScopeHash
      || stableHash(candidate.output) !== candidate.outputHash
      || !epoch || epoch.state !== "frozen"
      || epoch.currentMutationHead !== candidate.mutationHead
      || !finalObject || finalObject.role !== "candidate"
      || finalObject.lifecycle !== "retained"
      || !finalObject.authority.readOnly
      || finalObject.sourceObjectId !== epoch.objectId
      || !this.readArtifact(candidate.authorityArtifactDigest)
      || !this.readArtifact(candidate.changesArtifactDigest)) {
      throw corrupt(`Workflow candidate ${candidate.candidateId} authority is corrupt`);
    }
    const sorted = [...candidate.changedPaths].sort();
    if (sorted.some((entry, index) => entry !== candidate.changedPaths[index])
      || candidate.pathStates.length !== candidate.changedPaths.length) {
      throw corrupt(`Workflow candidate ${candidate.candidateId} changed paths are not canonical`);
    }
    for (let ordinal = 0; ordinal < candidate.pathStates.length; ordinal++) {
      const pathState = candidate.pathStates[ordinal]!;
      if (pathState.ordinal !== ordinal
        || pathState.path !== candidate.changedPaths[ordinal]
        || pathState.launchFingerprintHash
          !== stableHash(pathState.launchFingerprint)
        || pathState.finalFingerprintHash !== stableHash(pathState.finalFingerprint)) {
        throw corrupt(`Workflow candidate ${candidate.candidateId} path evidence is corrupt`);
      }
    }
    const measurement = this.readCandidateMeasurement(candidate.candidateId);
    if (candidate.state === "pending" && measurement && measurement.status !== "pending") {
      throw corrupt(`Pending workflow candidate ${candidate.candidateId} has finalized measurement state`);
    }
    if (candidate.state !== "pending" && measurement?.status === "pending") {
      throw corrupt(`Disposed workflow candidate ${candidate.candidateId} has pending measurement state`);
    }
    const disposition = candidate.disposition;
    if (disposition) {
      let verification: WorkflowCandidateVerificationRecord | undefined;
      if (disposition.verificationId) {
        const row = this.database.prepare(
          "SELECT * FROM candidate_verifications WHERE verification_id = ?",
        ).get(disposition.verificationId) as SqlRow | undefined;
        if (!row) throw corrupt(`Workflow candidate ${candidate.candidateId} is missing disposition verification`);
        verification = candidateVerificationFromRow(row);
      }
      if (verification && verification.candidateId !== candidate.candidateId) {
        throw corrupt(`Workflow candidate ${candidate.candidateId} verification belongs elsewhere`);
      }
      if (disposition.disposition === "accepted" && verification?.status !== "passed") {
        throw corrupt(`Workflow candidate ${candidate.candidateId} acceptance lacks passed verification`);
      }
      if (Boolean(measurement) !== Boolean(disposition.measurementId)
        || (measurement && disposition.measurementId !== measurement.measurementId)
        || (measurement && measurement.status !== (disposition.disposition === "accepted" ? "accepted" : "rejected"))) {
        throw corrupt(`Workflow candidate ${candidate.candidateId} measurement disposition is inconsistent`);
      }
      const expectedAuthority = stableHash(candidateDispositionSemantic(
        candidate,
        disposition.disposition,
        disposition.reason,
        verification,
        measurement,
      ));
      if (disposition.authorityHash !== expectedAuthority) {
        throw corrupt(`Workflow candidate ${candidate.candidateId} disposition authority is corrupt`);
      }
      if (candidate.state === "applied" && disposition.disposition !== "accepted") {
        throw corrupt(`Workflow applied candidate ${candidate.candidateId} was not accepted`);
      }
    }
    const apply = this.readCandidateApply(candidate.candidateId);
    if ((candidate.state === "applied") !== Boolean(apply)) {
      throw corrupt(`Workflow candidate ${candidate.candidateId} apply state is inconsistent`);
    }
    if (apply && apply.authorityHash !== candidateApplyAuthority(candidate, apply)) {
      throw corrupt(`Workflow candidate ${candidate.candidateId} apply authority is corrupt`);
    }
  }

  private assertMetricSetIntegrity(metricSet: WorkflowMetricSetRecord, runId: string): void {
    if (metricSet.runId !== runId || stableHash(metricSet.policy) !== metricSet.policyHash
      || stableHash(metricSet.sampling) !== metricSet.samplingHash
      || stableHash(metricSet.states) !== metricSet.stateHash) {
      throw corrupt(`Workflow metric set ${metricSet.metricSetId} identity is corrupt`);
    }
    let states: PersistedMetricState[] = [];
    const measurements = this.listMeasurements().filter(value => value.metricSetId === metricSet.metricSetId);
    for (const measurement of measurements) {
      states = applyMetricCohortDeltaToSnapshot(states, measurement.delta);
      if (measurement.candidateId) {
        const disposition = this.readCandidateMeasurement(measurement.candidateId);
        if (!disposition || disposition.measurementId !== measurement.measurementId) {
          throw corrupt(`Workflow candidate measurement ${measurement.measurementId} lacks disposition state`);
        }
        if (disposition.status !== "pending") {
          states = applyMetricDispositionToSnapshot(states, measurement.delta, disposition.status);
        }
      }
    }
    if (stableJson(states) !== stableJson(metricSet.states)) {
      throw corrupt(`Workflow metric set ${metricSet.metricSetId} state is not reconstructable`);
    }
  }

  private assertMeasurementIntegrity(measurement: WorkflowMeasurementRecord, runId: string): void {
    if (measurement.runId !== runId) throw corrupt(`Workflow measurement ${measurement.measurementId} belongs elsewhere`);
    try { assertWorkflowMeasurement(measurement); }
    catch (error) { throw corrupt(`Workflow measurement ${measurement.measurementId} is corrupt: ${errorMessage(error)}`); }
    const operation = this.readOperation(measurement.operationId);
    const metricSet = this.readMetricSet(measurement.metricSetId);
    if (!operation || operation.kind !== "measure" || !metricSet
      || !this.readArtifact(measurement.artifactDigest)
      || (measurement.diagnosticsArtifactDigest && !this.readArtifact(measurement.diagnosticsArtifactDigest))) {
      throw corrupt(`Workflow measurement ${measurement.measurementId} evidence is incomplete`);
    }
    if (measurement.candidateId) {
      const candidate = this.readCandidate(measurement.candidateId);
      const pending = this.readCandidateMeasurement(measurement.candidateId);
      if (!candidate || !pending || pending.measurementId !== measurement.measurementId
        || pending.bindingHash !== measurement.bindingHash) {
        throw corrupt(`Workflow measurement ${measurement.measurementId} candidate binding is corrupt`);
      }
    }
  }

  private assertExperimentIntegrity(experiment: WorkflowExperimentRecord, runId: string): void {
    if (experiment.runId !== runId) throw corrupt(`Workflow experiment ${experiment.experimentId} belongs elsewhere`);
    try { assertWorkflowExperiment(experiment); }
    catch (error) { throw corrupt(`Workflow experiment ${experiment.experimentId} is corrupt: ${errorMessage(error)}`); }
    const candidate = this.readCandidate(experiment.candidateId);
    const measurement = this.readMeasurement(experiment.measurementId);
    const operation = this.readOperation(experiment.operationId);
    if (!candidate?.disposition || !measurement || operation?.kind !== "record-experiment"
      || candidate.disposition.disposition !== experiment.disposition
      || candidate.disposition.measurementId !== measurement.measurementId
      || !this.readArtifact(experiment.artifactDigest)) {
      throw corrupt(`Workflow experiment ${experiment.experimentId} evidence is incomplete`);
    }
  }

  private candidateFromRow(row: SqlRow): WorkflowCandidateRecord {
    const candidateId = requiredString(row, "candidate_id");
    const pathStates = (this.database.prepare(
      "SELECT * FROM candidate_path_states WHERE candidate_id = ? ORDER BY ordinal",
    ).all(candidateId) as SqlRow[]).map(candidatePathStateFromRow);
    const paths = pathStates.map(state => state.path);
    const dispositionRow = this.database.prepare(
      "SELECT * FROM candidate_dispositions WHERE candidate_id = ?",
    ).get(candidateId) as SqlRow | undefined;
    const disposition = dispositionRow ? candidateDispositionFromRow(dispositionRow) : undefined;
    const applyRow = this.database.prepare(
      "SELECT receipt_id FROM candidate_applies WHERE candidate_id = ?",
    ).get(candidateId) as SqlRow | undefined;
    const state = applyRow
      ? "applied"
      : disposition?.disposition ?? "pending";
    return {
      candidateId,
      runId: requiredString(row, "run_id"),
      operationId: requiredString(row, "operation_id"),
      workspaceId: requiredString(row, "workspace_id"),
      bodyScopeId: requiredString(row, "body_scope_id"),
      ...(optionalString(row, "parent_candidate_id") ? { parentCandidateId: optionalString(row, "parent_candidate_id")! } : {}),
      finalObjectId: requiredString(row, "final_object_id"),
      mutationHead: requiredString(row, "mutation_head"),
      lineageHash: requiredString(row, "lineage_hash"),
      writeScopeHash: requiredString(row, "write_scope_hash"),
      output: jsonColumnRequired<JsonValue>(row, "output_json"),
      outputHash: requiredString(row, "output_hash"),
      changedPaths: paths,
      pathStates,
      authorityArtifactDigest: requiredString(row, "authority_artifact_digest"),
      changesArtifactDigest: requiredString(row, "changes_artifact_digest"),
      state,
      ...(disposition ? { disposition } : {}),
      ...(applyRow ? { appliedReceiptId: requiredString(applyRow, "receipt_id") } : {}),
      frozenAt: requiredString(row, "frozen_at"),
    };
  }

  readCandidateMeasurement(candidateId: string): WorkflowCandidateMeasurementRecord | undefined {
    this.assertOpen();
    assertIdentifier(candidateId, "workflow candidate id");
    const row = this.database.prepare(
      "SELECT * FROM candidate_measurements WHERE candidate_id = ?",
    ).get(candidateId) as SqlRow | undefined;
    return row ? candidateMeasurementFromRow(row) : undefined;
  }

  readMetricSet(metricSetId: string): WorkflowMetricSetRecord | undefined {
    this.assertOpen();
    assertIdentifier(metricSetId, "workflow metric-set id");
    const row = this.database.prepare("SELECT * FROM metric_sets WHERE metric_set_id = ?")
      .get(metricSetId) as SqlRow | undefined;
    return row ? metricSetFromRow(row) : undefined;
  }

  readMetricSetBySite(sourceSite: string, occurrence: number): WorkflowMetricSetRecord | undefined {
    this.assertOpen();
    assertSourceSite(sourceSite);
    assertNonNegativeInteger(occurrence, "workflow metric-set occurrence");
    const row = this.database.prepare(
      "SELECT * FROM metric_sets WHERE run_id = ? AND source_site = ? AND occurrence = ?",
    ).get(this.readRun().runId, sourceSite, occurrence) as SqlRow | undefined;
    return row ? metricSetFromRow(row) : undefined;
  }

  listMetricSets(): WorkflowMetricSetRecord[] {
    this.assertOpen();
    return (this.database.prepare(
      "SELECT * FROM metric_sets ORDER BY source_site, occurrence",
    ).all() as SqlRow[]).map(metricSetFromRow);
  }

  readMeasurement(measurementId: string): WorkflowMeasurementRecord | undefined {
    this.assertOpen();
    assertIdentifier(measurementId, "workflow measurement id");
    const row = this.database.prepare(
      "SELECT * FROM workflow_measurements WHERE measurement_id = ?",
    ).get(measurementId) as SqlRow | undefined;
    return row ? measurementFromRow(row) : undefined;
  }

  readMeasurementByOperation(operationId: string): WorkflowMeasurementRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow measurement operation id");
    const row = this.database.prepare(
      "SELECT * FROM workflow_measurements WHERE operation_id = ?",
    ).get(operationId) as SqlRow | undefined;
    return row ? measurementFromRow(row) : undefined;
  }

  listMeasurements(): WorkflowMeasurementRecord[] {
    this.assertOpen();
    return (this.database.prepare(
      `SELECT measurement.* FROM workflow_measurements measurement
       JOIN operations operation ON operation.operation_id = measurement.operation_id
       ORDER BY operation.ordinal, measurement.measurement_id`,
    ).all() as SqlRow[]).map(measurementFromRow);
  }

  listMeasurementsPage(options: {
    after?: { createdAt: string; measurementId: string };
    limit?: number;
  } = {}): WorkflowMeasurementRecord[] {
    this.assertOpen();
    const limit = pageLimit(options.limit);
    if (!options.after) {
      return (this.database.prepare(
        "SELECT * FROM workflow_measurements ORDER BY created_at, measurement_id LIMIT ?",
      ).all(limit) as SqlRow[]).map(measurementFromRow);
    }
    assertIsoDate(options.after.createdAt, "workflow measurement cursor time");
    assertIdentifier(options.after.measurementId, "workflow measurement cursor id");
    return (this.database.prepare(`
      SELECT * FROM workflow_measurements
      WHERE created_at > ? OR (created_at = ? AND measurement_id > ?)
      ORDER BY created_at, measurement_id LIMIT ?
    `).all(options.after.createdAt, options.after.createdAt, options.after.measurementId, limit) as SqlRow[])
      .map(measurementFromRow);
  }

  readExperiment(experimentId: string): WorkflowExperimentRecord | undefined {
    this.assertOpen();
    assertIdentifier(experimentId, "workflow experiment id");
    const row = this.database.prepare(
      "SELECT * FROM workflow_experiments WHERE experiment_id = ?",
    ).get(experimentId) as SqlRow | undefined;
    return row ? experimentFromRow(row) : undefined;
  }

  readExperimentByOperation(operationId: string): WorkflowExperimentRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow experiment operation id");
    const row = this.database.prepare(
      "SELECT * FROM workflow_experiments WHERE operation_id = ?",
    ).get(operationId) as SqlRow | undefined;
    return row ? experimentFromRow(row) : undefined;
  }

  listExperiments(): WorkflowExperimentRecord[] {
    this.assertOpen();
    return (this.database.prepare(
      `SELECT experiment.* FROM workflow_experiments experiment
       JOIN operations operation ON operation.operation_id = experiment.operation_id
       ORDER BY operation.ordinal, experiment.experiment_id`,
    ).all() as SqlRow[]).map(experimentFromRow);
  }

  listExperimentsPage(options: {
    after?: { createdAt: string; experimentId: string };
    limit?: number;
  } = {}): WorkflowExperimentRecord[] {
    this.assertOpen();
    const limit = pageLimit(options.limit);
    if (!options.after) {
      return (this.database.prepare(
        "SELECT * FROM workflow_experiments ORDER BY created_at, experiment_id LIMIT ?",
      ).all(limit) as SqlRow[]).map(experimentFromRow);
    }
    assertIsoDate(options.after.createdAt, "workflow experiment cursor time");
    assertIdentifier(options.after.experimentId, "workflow experiment cursor id");
    return (this.database.prepare(`
      SELECT * FROM workflow_experiments
      WHERE created_at > ? OR (created_at = ? AND experiment_id > ?)
      ORDER BY created_at, experiment_id LIMIT ?
    `).all(options.after.createdAt, options.after.createdAt, options.after.experimentId, limit) as SqlRow[])
      .map(experimentFromRow);
  }
}

export class WorkflowRunDatabase extends WorkflowRunDatabaseReader {
  private constructor(database: DatabaseSync, databasePath: string) {
    super(database, databasePath);
  }

  recordAgentHandoff(input: Omit<
    WorkflowAgentHandoffRecord,
    | "runId"
    | "outputHash"
    | "handoffHash"
    | "recordHash"
  >): WorkflowAgentHandoffRecord {
    this.assertOpen();
    assertIdentifier(input.operationId, "agent handoff operation id");
    assertIdentifier(input.attemptId, "agent handoff attempt id");
    assertIdentifier(input.executionId, "agent handoff execution id");
    if (!isAgentToolCallId(input.toolCallId)) {
      throw new TypeError("Agent handoff tool call id is invalid");
    }
    for (const [value, label] of [
      [input.instructionHash, "instruction hash"],
      [input.outputSchemaHash, "output schema hash"],
      [input.finishSchemaHash, "finish schema hash"],
    ] as const) {
      assertHash(value, `agent handoff ${label}`);
    }
    canonicalJsonValue(input.output, jsonLimits());
    assertText(input.handoff, "agent handoff", 8_192);
    assertIsoDate(input.committedAt, "agent handoff commit time");
    const run = this.readRun();
    const outputHash = stableHash(input.output);
    const handoffHash = stableHash({
      format: "pi-workflow-agent-handoff-text",
      handoff: input.handoff,
    });
    const body = {
      operationId: input.operationId,
      runId: run.runId,
      attemptId: input.attemptId,
      executionId: input.executionId,
      toolCallId: input.toolCallId,
      instructionHash: input.instructionHash,
      outputSchemaHash: input.outputSchemaHash,
      finishSchemaHash: input.finishSchemaHash,
      output: structuredClone(input.output),
      outputHash,
      handoff: input.handoff,
      handoffHash,
      committedAt: input.committedAt,
    };
    const record: WorkflowAgentHandoffRecord = {
      ...body,
      recordHash: stableHash({
        format: "pi-workflow-agent-handoff",
        ...body,
      }),
    };
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const operation = this.requireOperation(input.operationId);
      const attempt = this.readAttempt(input.attemptId);
      if (
        operation.runId !== run.runId
        || operation.kind !== "agent"
        || !attempt
        || attempt.runId !== run.runId
        || attempt.operationId !== operation.operationId
        || attempt.executionId !== input.executionId
      ) {
        throw state("Agent handoff differs from its operation attempt");
      }
      const existing = this.database.prepare(
        "SELECT * FROM agent_handoffs WHERE operation_id = ?",
      ).get(input.operationId) as SqlRow | undefined;
      if (existing) {
        const current = agentHandoffFromRow(existing);
        if (stableJson(current) !== stableJson(record)) {
          throw state("Agent handoff changed durable identity");
        }
      } else {
        this.database.prepare(`
          INSERT INTO agent_handoffs(
            operation_id, run_id, attempt_id, execution_id, tool_call_id,
            instruction_hash, output_schema_hash, finish_schema_hash,
            output_json, output_hash, handoff, handoff_hash, committed_at,
            record_hash
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          record.operationId,
          record.runId,
          record.attemptId,
          record.executionId,
          record.toolCallId,
          record.instructionHash,
          record.outputSchemaHash,
          record.finishSchemaHash,
          json(record.output),
          record.outputHash,
          record.handoff,
          record.handoffHash,
          record.committedAt,
          record.recordHash,
        );
      }
      this.database.exec("COMMIT");
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw normalizeConstraint(error);
    }
    return record;
  }

  recordScopeWorkspace(input: Omit<
    WorkflowScopeWorkspaceRecord,
    "runId" | "recordHash"
  >): WorkflowScopeWorkspaceRecord {
    this.assertOpen();
    assertIdentifier(input.scopeId, "scope workspace scope id");
    assertIdentifier(input.objectId, "scope workspace object id");
    if (input.forkCheckpointId) {
      assertIdentifier(
        input.forkCheckpointId,
        "scope workspace fork checkpoint id",
      );
    }
    assertHash(input.authorityHash, "scope workspace authority hash");
    assertIsoDate(input.createdAt, "scope workspace creation time");
    assertIsoDate(input.updatedAt, "scope workspace update time");
    if (!["mutable", "dormant", "retired"].includes(input.state)) {
      throw new TypeError("Scope workspace state is invalid");
    }
    const run = this.readRun();
    const body = { ...input, runId: run.runId };
    const record: WorkflowScopeWorkspaceRecord = {
      ...body,
      recordHash: stableHash({
        format: "pi-workflow-scope-workspace",
        ...body,
      }),
    };
    const scope = this.readScope(input.scopeId);
    if (!scope || scope.runId !== run.runId) {
      throw state("Scope workspace names another run");
    }
    const existing = this.database.prepare(
      "SELECT * FROM scope_workspaces WHERE scope_id = ?",
    ).get(input.scopeId) as SqlRow | undefined;
    if (existing) {
      const current = scopeWorkspaceFromRow(existing);
      if (
        current.scopeId !== record.scopeId
        || current.runId !== record.runId
        || current.objectId !== record.objectId
        || current.forkCheckpointId !== record.forkCheckpointId
        || current.authorityHash !== record.authorityHash
        || current.createdAt !== record.createdAt
      ) {
        throw state("Scope workspace changed durable identity");
      }
      return current;
    }
    this.database.prepare(`
      INSERT INTO scope_workspaces(
        scope_id, run_id, object_id, fork_checkpoint_id, state,
        authority_hash, created_at, updated_at, record_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.scopeId,
      record.runId,
      record.objectId,
      record.forkCheckpointId ?? null,
      record.state,
      record.authorityHash,
      record.createdAt,
      record.updatedAt,
      record.recordHash,
    );
    return record;
  }

  updateScopeWorkspaceState(input: {
    scopeId: string;
    state: WorkflowScopeWorkspaceRecord["state"];
    at: string;
  }): WorkflowScopeWorkspaceRecord {
    this.assertOpen();
    assertIdentifier(input.scopeId, "scope workspace scope id");
    assertIsoDate(input.at, "scope workspace state time");
    const row = this.database.prepare(
      "SELECT * FROM scope_workspaces WHERE scope_id = ?",
    ).get(input.scopeId) as SqlRow | undefined;
    if (!row) throw state("Scope workspace state lacks a workspace");
    const current = scopeWorkspaceFromRow(row);
    if (current.state === input.state) return current;
    const allowed = current.state === "mutable"
      ? input.state === "dormant" || input.state === "retired"
      : current.state === "dormant"
      ? input.state === "mutable" || input.state === "retired"
      : false;
    if (!allowed) {
      throw state(
        `Scope workspace cannot transition ${current.state} → ${input.state}`,
      );
    }
    const body = {
      scopeId: current.scopeId,
      runId: current.runId,
      objectId: current.objectId,
      ...(current.forkCheckpointId
        ? { forkCheckpointId: current.forkCheckpointId }
        : {}),
      state: input.state,
      authorityHash: current.authorityHash,
      createdAt: current.createdAt,
      updatedAt: input.at,
    };
    const updated: WorkflowScopeWorkspaceRecord = {
      ...body,
      recordHash: stableHash({
        format: "pi-workflow-scope-workspace",
        ...body,
      }),
    };
    assertOneChange(this.database.prepare(`
      UPDATE scope_workspaces
      SET state = ?, updated_at = ?, record_hash = ?
      WHERE scope_id = ? AND record_hash = ?
    `).run(
      updated.state,
      updated.updatedAt,
      updated.recordHash,
      updated.scopeId,
      current.recordHash,
    ), "scope workspace state transition");
    return updated;
  }

  recordPhysicalWorkspaceCheckpoint(input: Omit<
    WorkflowPhysicalWorkspaceCheckpointRecord,
    "runId" | "roots"
  > & {
    roots: Array<Omit<
      WorkflowPhysicalWorkspaceCheckpointRootRecord,
      "checkpointId" | "ordinal" | "rootHash"
    >>;
  }): WorkflowPhysicalWorkspaceCheckpointRecord {
    this.assertOpen();
    for (const [value, label] of [
      [input.checkpointId, "checkpoint id"],
      [input.ownerOperationId, "owner operation id"],
      [input.operationId, "operation id"],
      [input.scopeId, "scope id"],
      [input.objectId, "object id"],
      [input.transitionId, "transition id"],
    ] as const) {
      assertIdentifier(value, `physical workspace ${label}`);
    }
    for (const [value, label] of [
      [input.stateHash, "state hash"],
      [input.inventoryHash, "inventory hash"],
      [input.checkpointHash, "checkpoint hash"],
    ] as const) {
      assertHash(value, `physical workspace ${label}`);
    }
    assertIsoDate(input.createdAt, "physical workspace checkpoint time");
    if (
      input.changedPaths.length > 10_000
      || input.roots.length < 1
      || input.roots.length > 64
    ) {
      throw new TypeError("Physical workspace checkpoint exceeds its bounds");
    }
    const run = this.readRun();
    const operation = this.readOperation(input.ownerOperationId);
    const scope = this.readScope(input.scopeId);
    if (
      !operation
      || !scope
      || operation.runId !== run.runId
      || operation.scopeId !== scope.scopeId
      || scope.runId !== run.runId
    ) {
      throw state("Physical workspace checkpoint changed semantic scope");
    }
    const roots = input.roots.map((root, ordinal) => {
      assertText(root.semanticPath, "checkpoint semantic path", 4_096);
      assertText(root.projectRelative, "checkpoint project path", 4_096);
      for (const [value, label] of [
        [root.authorityHash, "authority hash"],
        [root.receiptHash, "receipt hash"],
      ] as const) {
        assertHash(value, `checkpoint root ${label}`);
      }
      if (
        !path.isAbsolute(root.objectParent)
        || path.resolve(root.objectParent) !== root.objectParent
        || !path.isAbsolute(root.objectPath)
        || path.resolve(root.objectPath) !== root.objectPath
        || path.dirname(root.objectPath) !== root.objectParent
        || path.basename(root.objectPath) !== input.objectId
      ) {
        throw new TypeError("Checkpoint root path changed authority");
      }
      canonicalJsonValue(root.inspection, jsonLimits());
      const body = {
        checkpointId: input.checkpointId,
        ordinal,
        ...root,
      };
      return {
        ...body,
        rootHash: stableHash({
          format: "pi-workflow-workspace-checkpoint-root",
          ...body,
        }),
      };
    });
    const record: WorkflowPhysicalWorkspaceCheckpointRecord = {
      ...input,
      runId: run.runId,
      changedPaths: [...input.changedPaths],
      roots,
    };
    const existing = this.database.prepare(
      "SELECT * FROM physical_workspace_checkpoints WHERE checkpoint_id = ?",
    ).get(input.checkpointId) as SqlRow | undefined;
    if (existing) {
      const current = physicalWorkspaceCheckpointFromRow(
        this.database,
        existing,
      );
      if (stableJson(current) !== stableJson(record)) {
        throw state("Physical workspace checkpoint changed durable identity");
      }
      return current;
    }
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.database.prepare(`
        INSERT INTO physical_workspace_checkpoints(
          checkpoint_id, run_id, owner_operation_id,
          checkpoint_operation_id, scope_id, object_id,
          transition_id, state_hash, inventory_hash, changed_paths_json,
          created_at, checkpoint_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.checkpointId,
        record.runId,
        record.ownerOperationId,
        record.operationId,
        record.scopeId,
        record.objectId,
        record.transitionId,
        record.stateHash,
        record.inventoryHash,
        json(record.changedPaths),
        record.createdAt,
        record.checkpointHash,
      );
      const insertRoot = this.database.prepare(`
        INSERT INTO workspace_checkpoint_roots(
          checkpoint_id, ordinal, semantic_path, object_parent,
          project_relative, object_path, inspection_json, authority_hash,
          receipt_hash, root_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const root of roots) {
        insertRoot.run(
          root.checkpointId,
          root.ordinal,
          root.semanticPath,
          root.objectParent,
          root.projectRelative,
          root.objectPath,
          json(root.inspection),
          root.authorityHash,
          root.receiptHash,
          root.rootHash,
        );
      }
      this.database.exec("COMMIT");
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw normalizeConstraint(error);
    }
    return record;
  }

  recordWorkspaceEdge(input: Omit<
    WorkflowWorkspaceEdgeRecord,
    "runId" | "edgeHash"
  >): WorkflowWorkspaceEdgeRecord {
    this.assertOpen();
    for (const [value, label] of [
      [input.edgeId, "edge id"],
      [input.operationId, "operation id"],
      [input.parentScopeId, "parent scope id"],
    ] as const) {
      assertIdentifier(value, `workspace ${label}`);
    }
    for (const value of [
      input.childScopeId,
      input.sourceCheckpointId,
      input.targetCheckpointId,
    ]) {
      if (value) assertIdentifier(value, "workspace edge reference");
    }
    assertIsoDate(input.createdAt, "workspace edge time");
    const run = this.readRun();
    const body = { ...input, runId: run.runId };
    const record: WorkflowWorkspaceEdgeRecord = {
      ...body,
      edgeHash: stableHash({
        format: "pi-workflow-workspace-edge",
        ...body,
      }),
    };
    const existing = this.database.prepare(
      "SELECT * FROM workspace_edges WHERE edge_id = ?",
    ).get(input.edgeId) as SqlRow | undefined;
    if (existing) {
      const current = workspaceEdgeFromRow(existing);
      if (stableJson(current) !== stableJson(record)) {
        throw state("Workspace edge changed durable identity");
      }
      return current;
    }
    this.database.prepare(`
      INSERT INTO workspace_edges(
        edge_id, run_id, kind, operation_id, parent_scope_id,
        child_scope_id, source_checkpoint_id, target_checkpoint_id,
        created_at, edge_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.edgeId,
      record.runId,
      record.kind,
      record.operationId,
      record.parentScopeId,
      record.childScopeId ?? null,
      record.sourceCheckpointId ?? null,
      record.targetCheckpointId ?? null,
      record.createdAt,
      record.edgeHash,
    );
    return record;
  }

  static create(
    databasePathInput: string,
    options: CreateWorkflowRunDatabaseOptions,
  ): WorkflowRunDatabase {
    const databasePath = path.resolve(databasePathInput);
    const origin = normalizeWorkflowLaunchOrigin(options.origin);
    assertCreateOptions(options, origin);
    const rootScopeId = workflowScopeId(options.runId, "run");
    let placeholder: number | undefined;
    let database: DatabaseSync | undefined;
    let ownsPath = false;
    try {
      placeholder = fs.openSync(databasePath, "wx", 0o600);
      ownsPath = true;
      fs.closeSync(placeholder);
      placeholder = undefined;
      database = openConnection(databasePath, false, {}, true);
      configureNewConnection(
        database,
        options.deferredDurability ? "OFF" : "FULL",
      );
      database.exec("BEGIN IMMEDIATE");
      try {
        database.exec(WORKFLOW_RUN_DATABASE_SQL);
        insertInitialRun(database, options, origin, rootScopeId);
        insertProjectBinding(database, options.projectBinding);
        insertInitialRootScope(database, options, rootScopeId);
        insertInitialResources(database, options);
        insertEvent(database, {
          runId: options.runId,
          sequence: 1,
          revision: 1,
          type: "run-created",
          scopeId: rootScopeId,
          payload: {
            workflowId: options.snapshot.workflowId,
            snapshotHash: options.snapshot.snapshotHash,
            origin: origin as unknown as JsonObject,
          },
          at: options.createdAt,
        });
        database.exec("COMMIT");
      } catch (error) {
        try { database.exec("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      }
      const result = new WorkflowRunDatabase(database, databasePath);
      result.validateIntegrity();
      return result;
    } catch (error) {
      if (placeholder !== undefined) fs.closeSync(placeholder);
      database?.close();
      if (ownsPath) removeDatabaseFiles(databasePath);
      throw error;
    }
  }

  static open(
    databasePathInput: string,
    options: WorkflowRunDatabaseOpenOptions = {},
  ): WorkflowRunDatabase {
    const databasePath = path.resolve(databasePathInput);
    const database = openConnection(databasePath, false, options);
    const result = new WorkflowRunDatabase(database, databasePath);
    try {
      result.assertBasicWritableIdentity();
      return result;
    } catch (error) {
      result.close();
      throw error;
    }
  }

  checkpointForHandoff(): void {
    this.assertOpen();
    const result = this.database.prepare(
      "PRAGMA wal_checkpoint(TRUNCATE)",
    ).get() as SqlRow;
    if (
      requiredNumber(result, "busy") !== 0
      || requiredNumber(result, "log") !== 0
      || requiredNumber(result, "checkpointed") !== 0
    ) {
      throw new WorkflowRunDatabaseStateError(
        "Workflow run database could not checkpoint for handoff",
      );
    }
  }

  requestHumanInteraction(
    input: WorkflowHumanInteractionRequest,
  ): WorkflowHumanInteractionRecord {
    assertHumanInteractionRequest(input);
    const existing = this.readHumanInteraction(input.interactionId)
      ?? this.readHumanInteractionByOperation(input.operationId);
    if (existing) {
      assertHumanInteractionIdentity(existing, input);
      return existing;
    }
    this.mutate(input.expectedRevision, {
      type: `${input.kind}-waiting`,
      operationId: input.operationId,
      payload: { interactionId: input.interactionId, challengeHash: input.challengeHash },
      at: input.at,
    }, (run, nextRevision) => {
      if (run.status !== "running") throw state(`Workflow human interaction cannot start while run is ${run.status}`);
      const operation = this.requireOperation(input.operationId);
      if (operation.kind !== input.kind || operation.status !== "running") {
        throw state(`Workflow ${input.kind} operation is not running`);
      }
      this.database.prepare(`
        INSERT INTO human_interactions(
          interaction_id, run_id, operation_id, kind, status, challenge_hash,
          request_json, requested_at
        ) VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?)
      `).run(
        input.interactionId, run.runId, operation.operationId, input.kind,
        input.challengeHash, json(input.request), input.at,
      );
      assertOneChange(this.database.prepare(`
        UPDATE operations SET status = 'waiting', updated_at = ?
        WHERE operation_id = ? AND status = 'running'
      `).run(input.at, operation.operationId), "workflow waiting human operation");
      this.database.prepare(`
        UPDATE attempts SET status = 'waiting', updated_at = ?
        WHERE operation_id = ? AND status = 'running'
      `).run(input.at, operation.operationId);
      assertOneChange(this.database.prepare(`
        UPDATE runs SET status = 'waiting', reason_json = ?, current_operation_id = ?,
          revision = ?, updated_at = ? WHERE singleton = 1 AND revision = ?
      `).run(json({
        category: "human",
        code: `${input.kind}-waiting`,
        summary: input.kind === "ask" ? "Workflow is waiting for a human response" : "Workflow is waiting for apply approval",
        retryable: true,
        interactionId: input.interactionId,
      }), operation.operationId, nextRevision, input.at, run.revision), "workflow waiting run");
      return { interactionId: input.interactionId };
    });
    return this.readHumanInteraction(input.interactionId)!;
  }

  /**
   * Records host-policy approval without putting the run through a recoverable
   * waiting state. Interaction creation and approval are one SQLite commit, so
   * a coordinator crash cannot strand an auto-approved apply between them.
   */
  autoApproveApplyInteraction(
    input: Omit<WorkflowHumanInteractionRequest, "kind">,
  ): WorkflowHumanInteractionRecord {
    const request = { ...input, kind: "apply" as const };
    assertHumanInteractionRequest(request);
    if (request.request.approvalMode !== "auto-approve") {
      throw new TypeError("Workflow automatic apply interaction lacks auto-approve policy");
    }
    const existing = this.readHumanInteraction(request.interactionId)
      ?? this.readHumanInteractionByOperation(request.operationId);
    if (existing) {
      assertHumanInteractionIdentity(existing, request);
      return existing;
    }
    this.mutate(request.expectedRevision, {
      type: "apply-auto-approved",
      operationId: request.operationId,
      payload: {
        interactionId: request.interactionId,
        challengeHash: request.challengeHash,
        approvalMode: "auto-approve",
      },
      at: request.at,
    }, (run, nextRevision) => {
      if (run.status !== "running") {
        throw state(`Workflow apply cannot be auto-approved while run is ${run.status}`);
      }
      const operation = this.requireOperation(request.operationId);
      if (operation.kind !== "apply" || operation.status !== "running") {
        throw state("Workflow auto-approved apply operation is not running");
      }
      this.database.prepare(`
        INSERT INTO human_interactions(
          interaction_id, run_id, operation_id, kind, status, challenge_hash,
          request_json, requested_at, resolved_at
        ) VALUES (?, ?, ?, 'apply', 'approved', ?, ?, ?, ?)
      `).run(
        request.interactionId,
        run.runId,
        operation.operationId,
        request.challengeHash,
        json(request.request),
        request.at,
        request.at,
      );
      this.setRunRevisionOnly(run.revision, nextRevision, request.at);
      return {};
    });
    return this.readHumanInteraction(request.interactionId)!;
  }

  enqueueControlRequest(request: WorkflowControlRequestRecord): WorkflowControlRequestRecord {
    assertControlRequestRecord(request);
    const run = this.readRun();
    if (request.runId !== run.runId || request.status !== "pending" || request.processedAt !== undefined
      || request.reason !== undefined) {
      throw new TypeError("Workflow control request is not a pending request for this run");
    }
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.readControlRequest(request.requestId);
      if (existing) {
        if (stableJson(existing) !== stableJson(request)) throw state("Workflow control request changed identity");
        this.database.exec("COMMIT");
        return existing;
      }
      this.database.prepare(`
        INSERT INTO control_requests(
          request_id, run_id, kind, target_id, challenge_hash, value_json,
          actor, status, requested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(
        request.requestId, request.runId, request.kind, request.targetId ?? null,
        request.challengeHash ?? null, request.value === undefined ? null : json(request.value),
        request.actor, request.requestedAt,
      );
      this.database.exec("COMMIT");
      return this.readControlRequest(request.requestId)!;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
  }

  processControlRequest(requestId: string, at: string): WorkflowControlRequestRecord {
    assertIdentifier(requestId, "workflow control request id");
    assertIsoDate(at, "workflow control processing time");
    const selected = this.readControlRequest(requestId);
    if (!selected) throw state(`Unknown workflow control request ${requestId}`);
    if (selected.status !== "pending") return selected;
    this.mutate(this.readRun().revision, {
      type: `control-${selected.kind}`,
      payload: { requestId },
      at,
    }, (run, nextRevision) => {
      const request = this.readControlRequest(requestId);
      if (!request || request.status !== "pending") throw state("Workflow control request is no longer pending");
      let rejected: JsonObject | undefined;
      try {
        this.applyControlRequest(run, request, nextRevision, at);
      } catch (error) {
        rejected = {
          category: "control",
          code: "request-rejected",
          summary: error instanceof Error ? error.message : String(error),
          retryable: false,
        };
        this.setRunRevisionOnly(run.revision, nextRevision, at);
      }
      assertOneChange(this.database.prepare(`
        UPDATE control_requests SET status = ?, reason_json = ?, processed_at = ?
        WHERE request_id = ? AND status = 'pending'
      `).run(rejected ? "rejected" : "processed", rejected ? json(rejected) : null, at, requestId),
      "workflow control request settlement");
      return rejected ? { rejected } : {} as JsonObject;
    });
    return this.readControlRequest(requestId)!;
  }

  transitionRun(expectedRevision: number, input: TransitionWorkflowRunInput): WorkflowRunRecord {
    assertRunTransitionInput(input);
    this.mutate(expectedRevision, {
      type: `run-${input.status}`,
      payload: input.reason ? { reason: input.reason } : {},
      at: input.at,
    }, (run, nextRevision) => {
      assertRunTransition(run.status, input.status);
      let eventPayload: JsonObject = input.reason ? { reason: input.reason } : {};
      if (input.status === "completed") {
        const root = this.readScope(run.rootScopeId);
        if (!root || root.status !== "completed" || root.terminalKey !== input.rootTerminalKey) {
          throw state("Workflow completion requires the exact completed root-scope terminal key");
        }
        const discarded = this.finishSuccessfulCandidates(run.runId, input.at);
        const activeScopes = requiredNumber(this.database.prepare(
          "SELECT count(*) AS value FROM scopes WHERE status = 'active'",
        ).get() as SqlRow, "value");
        if (activeScopes !== 0) throw state("Workflow completion has active semantic scopes");
        const interruptedOperations = requiredNumber(this.database.prepare(`
          SELECT count(*) AS value FROM operations operation
          JOIN scopes scope ON scope.scope_id = operation.scope_id
          WHERE operation.status IN ('running', 'waiting', 'stopped')
            OR (operation.status = 'cancelled' AND scope.status <> 'cancelled')
        `).get() as SqlRow, "value");
        const liveAttempts = requiredNumber(this.database.prepare(`
          SELECT count(*) AS value FROM attempts WHERE status IN ('running', 'waiting')
        `).get() as SqlRow, "value");
        if (interruptedOperations !== 0 || liveAttempts !== 0) {
          throw state("Workflow completion has interrupted operations or attempts");
        }
        const activePresentations = requiredNumber(this.database.prepare(`
          SELECT count(*) AS value FROM presentation_groups
          WHERE run_id = ? AND status = 'active'
        `).get(run.runId) as SqlRow, "value");
        if (activePresentations !== 0) {
          throw state("Workflow completion has active presentation groups");
        }
        eventPayload = { ...eventPayload, discardedCandidates: discarded };
      } else if (input.status === "failed" || input.status === "stopped") {
        const abandoned = this.terminateCandidates(run.runId, input.status, input.reason ?? {
          category: "workflow",
          code: input.status,
          summary: `Workflow ${input.status}`,
          retryable: false,
        }, input.at);
        this.terminateActiveExecution(run.runId, input.status, input.reason, input.at);
        const settledPresentations = this.terminateActivePresentations(
          run.runId,
          input.at,
        );
        eventPayload = {
          ...eventPayload,
          abandonedCandidates: abandoned,
          settledPresentations,
        };
      }
      const terminal = TERMINAL_RUN_STATUSES.has(input.status);
      const currentOperationId = input.currentOperationId === undefined
        ? terminal ? null : run.currentOperationId ?? null
        : input.currentOperationId;
      if (currentOperationId !== null) this.requireOperation(currentOperationId);
      const changed = this.database.prepare(`
        UPDATE runs SET status = ?, reason_json = ?, current_operation_id = ?, root_terminal_key = ?,
          result_present = ?, result_json = ?,
          revision = ?, updated_at = ?,
          started_at = CASE WHEN ? = 'running' THEN coalesce(started_at, ?) ELSE started_at END,
          ended_at = CASE WHEN ? IN ('completed', 'failed', 'stopped') THEN ? ELSE NULL END
        WHERE singleton = 1 AND revision = ?
      `).run(
        input.status,
        input.reason ? json(input.reason) : null,
        currentOperationId,
        input.status === "completed" ? input.rootTerminalKey! : null,
        input.status === "completed" ? 1 : 0,
        input.status === "completed" ? json(input.result ?? null) : null,
        nextRevision,
        input.at,
        input.status,
        input.at,
        input.status,
        input.at,
        expectedRevision,
      );
      assertOneChange(changed, "workflow run transition");
      return eventPayload;
    });
    return this.readRun();
  }

  registerPresentationGroup(
    input: RegisterWorkflowPresentationInput,
  ): WorkflowPresentationGroupState {
    assertPositiveRevision(input.expectedRevision);
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      assertExpectedRevision(run.revision, input.expectedRevision);
      const existingRecord = this.readPresentationGroupBySite(
        input.sourceSite,
        input.occurrence,
      );
      const existing = existingRecord
        ? presentationState(
            existingRecord,
            this.listPresentationItems(existingRecord.groupId),
          )
        : undefined;
      const proposed = registerWorkflowPresentationGroup({
        runId: run.runId,
        sourceSite: input.sourceSite,
        occurrence: input.occurrence,
        ...(input.title !== undefined ? { title: input.title } : {}),
        items: input.items,
        at: input.at,
      }, existing);
      if (existing) {
        this.database.exec("COMMIT");
        return proposed;
      }
      if (run.status !== "running") {
        throw state(
          `Workflow presentation group cannot start while run is ${run.status}`,
        );
      }
      const groupCount = requiredNumber(this.database.prepare(
        "SELECT count(*) AS value FROM presentation_groups WHERE run_id = ?",
      ).get(run.runId) as SqlRow, "value");
      if (groupCount >= WORKFLOW_PRESENTATION_LIMITS.groupsPerRun) {
        throw state(
          `Workflow presentation group limit ${WORKFLOW_PRESENTATION_LIMITS.groupsPerRun} was reached`,
        );
      }
      this.database.prepare(`
        INSERT INTO presentation_groups(
          group_id, run_id, source_site, occurrence, manifest_hash, title,
          status, item_count, settled_count, active_ordinal, next_ordinal,
          created_at, updated_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        proposed.groupId,
        proposed.runId,
        proposed.sourceSite,
        proposed.occurrence,
        proposed.manifestHash,
        proposed.title ?? null,
        proposed.status,
        proposed.items.length,
        proposed.settledCount,
        proposed.activeOrdinal ?? null,
        proposed.nextOrdinal ?? null,
        proposed.createdAt,
        proposed.updatedAt,
        proposed.endedAt ?? null,
      );
      for (const item of proposed.items) {
        this.database.prepare(`
          INSERT INTO presentation_items(
            group_id, ordinal, item_key, label, status, updated_at, ended_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          proposed.groupId,
          item.ordinal,
          item.key,
          item.label,
          item.status,
          item.updatedAt,
          item.endedAt ?? null,
        );
      }
      const nextRevision = input.expectedRevision + 1;
      this.bumpRunRevision(
        input.expectedRevision,
        nextRevision,
        input.at,
        run.currentOperationId ?? null,
      );
      insertEvent(this.database, {
        runId: run.runId,
        sequence: nextRevision,
        revision: nextRevision,
        type: "presentation-group-registered",
        payload: {
          groupId: proposed.groupId,
          itemCount: proposed.items.length,
          ...(proposed.title !== undefined ? { title: proposed.title } : {}),
        },
        at: input.at,
      });
      this.database.exec("COMMIT");
      return proposed;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
  }

  startPresentationItem(
    input: StartWorkflowPresentationItemInput,
  ): WorkflowPresentationGroupState {
    return this.transitionPresentation(
      input.expectedRevision,
      input.groupId,
      input.at,
      current => startWorkflowPresentationItem(
        current,
        input.key,
        input.at,
      ),
      next => ({
        type: "presentation-item-active",
        payload: { groupId: next.groupId, key: input.key },
      }),
    );
  }

  settlePresentationItem(
    input: SettleWorkflowPresentationItemInput,
  ): WorkflowPresentationGroupState {
    return this.transitionPresentation(
      input.expectedRevision,
      input.groupId,
      input.at,
      current => settleWorkflowPresentationItem(
        current,
        input.key,
        input.status,
        input.at,
      ),
      next => ({
        type: `presentation-item-${input.status}`,
        payload: { groupId: next.groupId, key: input.key },
      }),
    );
  }

  settlePresentationGroup(
    input: SettleWorkflowPresentationGroupInput,
  ): WorkflowPresentationGroupState {
    return this.transitionPresentation(
      input.expectedRevision,
      input.groupId,
      input.at,
      current => settleWorkflowPresentationGroup(
        current,
        input.status,
        input.at,
      ),
      next => ({
        type: `presentation-group-${input.status}`,
        payload: {
          groupId: next.groupId,
          settledCount: next.settledCount,
        },
      }),
    );
  }

  claimOperation(input: ClaimWorkflowOperationInput): {
    operation: WorkflowOperationRecord;
    claimed: boolean;
  } {
    assertClaimInput(input);
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      assertExpectedRevision(run.revision, input.expectedRevision);
      const scope = this.requireScope(input.scopeId);
      const existing = this.readOperationAt(scope.scopeId, input.cursor);
      if (existing) {
        if (existing.kind !== input.kind || existing.semanticInputHash !== input.semanticInputHash) {
          throw state(`Semantic operation changed at ${existing.path}`);
        }
        this.database.exec("COMMIT");
        return { operation: existing, claimed: false };
      }
      if (scope.status !== "active") throw state(`Cannot claim a new operation in ${scope.status} scope ${scope.path}`);
      const nextCursor = requiredNumber(this.database.prepare(
        "SELECT coalesce(max(cursor), -1) + 1 AS value FROM operations WHERE scope_id = ?",
      ).get(scope.scopeId) as SqlRow, "value");
      if (input.cursor !== nextCursor) {
        throw state(`Scope ${scope.path} expected cursor ${nextCursor}, received ${input.cursor}`);
      }
      if (input.cursor > 0) {
        const previous = this.database.prepare(
          "SELECT call_key FROM scope_calls WHERE scope_id = ? AND cursor = ?",
        ).get(scope.scopeId, input.cursor - 1) as SqlRow | undefined;
        if (!previous) throw state(`Scope ${scope.path} cannot advance beyond an unsettled cursor`);
      }
      const operationCount = requiredNumber(this.database.prepare(
        "SELECT count(*) AS value FROM operations WHERE run_id = ?",
      ).get(run.runId) as SqlRow, "value");
      const maximumOperations = input.maximumOperations ?? DEFINITION_LIMITS.semanticOperations;
      const maximumAgentOperations = Math.min(
        input.maximumAgentOperations ?? run.safety.maximumAgentLaunches,
        run.safety.maximumAgentLaunches,
      );
      if (operationCount >= maximumOperations) {
        throw new WorkflowRunDatabaseAdmissionError(
          "operations",
          `Workflow operation admission limit ${maximumOperations} was reached`,
        );
      }
      if (input.kind === "agent") {
        const agentCount = requiredNumber(this.database.prepare(
          "SELECT count(*) AS value FROM operations WHERE run_id = ? AND kind = 'agent'",
        ).get(run.runId) as SqlRow, "value");
        if (agentCount >= maximumAgentOperations) {
          throw new WorkflowRunDatabaseAdmissionError(
            "agents",
            `Workflow agent admission limit ${maximumAgentOperations} was reached`,
          );
        }
      }
      const operationPathValue = operationPath(scope.path, input.cursor);
      const operationId = workflowOperationId(run.runId, operationPathValue);
      const ordinal = requiredNumber(this.database.prepare(
        "SELECT coalesce(max(ordinal), -1) + 1 AS value FROM operations",
      ).get() as SqlRow, "value");
      const nextRevision = input.expectedRevision + 1;
      this.database.prepare(`
        INSERT INTO operations(
          operation_id, run_id, scope_id, cursor, path, kind, ordinal, source_site,
          descriptor_source_site, title, semantic_input_hash, status, result_present,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 0, ?, ?)
      `).run(
        operationId, run.runId, scope.scopeId, input.cursor, operationPathValue, input.kind, ordinal,
        input.sourceSite, input.descriptorSourceSite ?? null, input.title ?? null,
        input.semanticInputHash, input.at, input.at,
      );
      this.bumpRunRevision(input.expectedRevision, nextRevision, input.at, operationId);
      insertEvent(this.database, {
        runId: run.runId,
        sequence: nextRevision,
        revision: nextRevision,
        type: "operation-claimed",
        operationId,
        scopeId: scope.scopeId,
        payload: { cursor: input.cursor, kind: input.kind },
        at: input.at,
      });
      this.database.exec("COMMIT");
      return { operation: this.readOperation(operationId)!, claimed: true };
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
  }

  createChildScopes(
    expectedRevision: number,
    ownerOperationId: string,
    specs: readonly CreateWorkflowChildScopeSpec[],
    at: string,
  ): { scopes: WorkflowScopeRecord[]; created: boolean } {
    assertPositiveRevision(expectedRevision);
    assertIdentifier(ownerOperationId, "workflow owner operation id");
    assertIsoDate(at, "workflow child scopes time");
    assertChildScopeSpecs(specs);
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      assertExpectedRevision(run.revision, expectedRevision);
      const owner = this.requireOperation(ownerOperationId);
      if (!STRUCTURAL_KINDS.has(owner.kind) || owner.status !== "running") {
        throw state(`Operation ${owner.path} cannot own child scopes`);
      }
      assertChildKinds(owner.kind, specs);
      const parent = this.requireScope(owner.scopeId);
      const parentPreviousCallKey = this.expectedPreviousCallKey(parent, owner.cursor);
      for (const spec of specs) {
        const expectedSeed = workflowLaneSeed({
          parentPreviousCallKey,
          ownerOperationPath: owner.path,
          ownerKind: owner.kind as "parallel" | "map" | "candidate",
          childKind: spec.kind,
          ...(spec.laneKey !== undefined ? { laneKey: spec.laneKey } : {}),
        });
        if (spec.seedKey !== expectedSeed) {
          throw state(`Child scope ${childScopePath(owner, spec)} has an invalid causal seed`);
        }
      }
      const existing = this.listChildScopes(owner.operationId);
      if (existing.length > 0) {
        assertExistingChildScopes(existing, owner, specs);
        this.database.exec("COMMIT");
        return { scopes: existing, created: false };
      }
      if (specs.length === 0) {
        this.database.exec("COMMIT");
        return { scopes: [], created: false };
      }
      const created: WorkflowScopeRecord[] = [];
      for (let ordinal = 0; ordinal < specs.length; ordinal++) {
        const spec = specs[ordinal]!;
        const scopePathValue = childScopePath(owner, spec);
        const scopeId = workflowScopeId(run.runId, scopePathValue);
        this.database.prepare(`
          INSERT INTO scopes(
            scope_id, run_id, parent_scope_id, owner_operation_id, path, kind,
            sibling_ordinal, lane_key, seed_key, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
        `).run(
          scopeId, run.runId, parent.scopeId, owner.operationId, scopePathValue, spec.kind,
          ordinal, spec.laneKey ?? null, spec.seedKey, at,
        );
        created.push(scopeFromRow(this.database.prepare("SELECT * FROM scopes WHERE scope_id = ?").get(scopeId) as SqlRow));
      }
      const nextRevision = expectedRevision + 1;
      this.bumpRunRevision(expectedRevision, nextRevision, at, owner.operationId);
      insertEvent(this.database, {
        runId: run.runId,
        sequence: nextRevision,
        revision: nextRevision,
        type: "child-scopes-created",
        operationId: owner.operationId,
        scopeId: owner.scopeId,
        payload: { count: created.length, keys: created.map((scope) => scope.laneKey ?? "candidate") },
        at,
      });
      this.database.exec("COMMIT");
      return { scopes: created, created: true };
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
  }

  settleEffect(input: SettleWorkflowEffectInput): WorkflowEffectSettlementRecord {
    assertSettleEffectInput(input);
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      assertExpectedRevision(run.revision, input.expectedRevision);
      const operation = this.requireOperation(input.operationId);
      if (STRUCTURAL_KINDS.has(operation.kind)) {
        throw state(`Operation ${operation.path} cannot have a host effect settlement`);
      }
      const existing = this.readEffectSettlement(operation.operationId);
      if (existing) {
        if (!sameEffectSettlement(existing, input)) {
          throw state(`Workflow effect settlement ${operation.path} changed identity`);
        }
        this.database.exec("COMMIT");
        return existing;
      }
      if (operation.status !== "running" && operation.status !== "waiting") {
        throw state(`Operation ${operation.path} is ${operation.status}`);
      }
      if (operation.kind === "apply" && input.replayPolicy !== "never") {
        throw state("Apply settlements must never be replayable");
      }
      if (input.postWorkspaceCheckpointId) {
        const checkpoint = this.readWorkspaceCheckpoint(input.postWorkspaceCheckpointId);
        if (!checkpoint || checkpoint.operationId !== operation.operationId || checkpoint.runId !== run.runId) {
          throw state("Effect settlement workspace checkpoint differs from its operation");
        }
      }
      this.database.prepare(`
        INSERT INTO effect_settlements(
          operation_id, run_id, semantic_key, outcome, completion_authority,
          replay_policy, result_json, failure_json, post_workspace_checkpoint_id, settled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        operation.operationId,
        run.runId,
        input.semanticKey,
        input.outcome,
        input.completionAuthority,
        input.replayPolicy,
        input.outcome === "success" ? json(input.result!) : null,
        input.outcome === "failure" ? json(input.failure!) : null,
        input.postWorkspaceCheckpointId ?? null,
        input.at,
      );
      const nextRevision = input.expectedRevision + 1;
      this.bumpRunRevision(input.expectedRevision, nextRevision, input.at, operation.operationId);
      insertEvent(this.database, {
        runId: run.runId,
        sequence: nextRevision,
        revision: nextRevision,
        type: "effect-settled",
        operationId: operation.operationId,
        scopeId: operation.scopeId,
        payload: { outcome: input.outcome, replayPolicy: input.replayPolicy },
        at: input.at,
      });
      this.database.exec("COMMIT");
      return this.readEffectSettlement(operation.operationId)!;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
  }

  completeScope(input: CompleteWorkflowScopeInput): WorkflowScopeRecord {
    assertPositiveRevision(input.expectedRevision);
    assertIdentifier(input.scopeId, "workflow scope id");
    assertHash(input.terminalKey, "workflow scope terminal key");
    assertIsoDate(input.at, "workflow scope completion time");
    if (input.status === "completed" ? input.failure !== undefined : input.failure === undefined) {
      throw new TypeError("Workflow failed/cancelled scope requires failure and completed scope forbids it");
    }
    this.mutate(input.expectedRevision, {
      type: `scope-${input.status}`,
      scopeId: input.scopeId,
      payload: {},
      at: input.at,
    }, (run, nextRevision) => {
      const scope = this.requireScope(input.scopeId);
      if (scope.status !== "active") throw state(`Scope ${scope.path} is already ${scope.status}`);
      const live = requiredNumber(this.database.prepare(`
        SELECT count(*) AS value FROM operations
        WHERE scope_id = ? AND status IN ('running', 'waiting')
      `).get(scope.scopeId) as SqlRow, "value");
      if (live !== 0) throw state(`Scope ${scope.path} has unsettled operations`);
      if (input.status === "completed" && input.terminalKey !== this.expectedPreviousCallKey(scope)) {
        throw state(`Scope ${scope.path} terminal key differs from its local call chain`);
      }
      const changed = this.database.prepare(`
        UPDATE scopes SET status = ?, terminal_key = ?, failure_json = ?, ended_at = ?
        WHERE scope_id = ? AND status = 'active'
      `).run(
        input.status, input.terminalKey, input.failure ? json(input.failure) : null, input.at, scope.scopeId,
      );
      assertOneChange(changed, "workflow scope completion");
      this.setRunRevisionOnly(run.revision, nextRevision, input.at);
      return {};
    });
    return this.readScope(input.scopeId)!;
  }

  cancelScopeTree(input: CancelWorkflowScopeTreeInput): WorkflowScopeRecord {
    assertPositiveRevision(input.expectedRevision);
    assertIdentifier(input.scopeId, "workflow cancelled scope id");
    canonicalJsonValue(input.failure, jsonLimits());
    assertIsoDate(input.at, "workflow scope cancellation time");
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      assertExpectedRevision(run.revision, input.expectedRevision);
      const root = this.requireScope(input.scopeId);
      if (root.status !== "active") {
        this.database.exec("COMMIT");
        return root;
      }
      const rows = this.database.prepare(`
        WITH RECURSIVE tree(scope_id) AS (
          SELECT scope_id FROM scopes WHERE scope_id = ?
          UNION ALL
          SELECT child.scope_id FROM scopes child JOIN tree ON child.parent_scope_id = tree.scope_id
        )
        SELECT scope.* FROM scopes scope JOIN tree ON tree.scope_id = scope.scope_id
        ORDER BY length(scope.path) DESC, scope.path DESC
      `).all(root.scopeId) as SqlRow[];
      const scopes = rows.map(scopeFromRow);
      const scopeIds = scopes.map((scope) => scope.scopeId);
      const placeholders = scopeIds.map(() => "?").join(", ");
      this.database.prepare(`
        UPDATE attempts SET status = 'cancelled', updated_at = ?, ended_at = ?
        WHERE operation_id IN (
          SELECT operation_id FROM operations WHERE scope_id IN (${placeholders})
        ) AND status IN ('running', 'waiting')
      `).run(input.at, input.at, ...scopeIds);
      this.database.prepare(`
        UPDATE operations SET status = 'cancelled', updated_at = ?, ended_at = ?
        WHERE scope_id IN (${placeholders}) AND status IN ('running', 'waiting')
      `).run(input.at, input.at, ...scopeIds);
      let cancelled = 0;
      for (const scope of scopes) {
        if (scope.status !== "active") continue;
        const previousCallKey = this.expectedPreviousCallKey(scope);
        const terminalKey = stableHash({
          kind: "workflow-scope-cancellation",
          previousCallKey,
          failure: input.failure,
        });
        this.database.prepare(`
          UPDATE scopes SET status = 'cancelled', terminal_key = ?, failure_json = ?, ended_at = ?
          WHERE scope_id = ? AND status = 'active'
        `).run(terminalKey, json(input.failure), input.at, scope.scopeId);
        cancelled++;
      }
      const nextRevision = input.expectedRevision + 1;
      this.bumpRunRevision(input.expectedRevision, nextRevision, input.at, null);
      insertEvent(this.database, {
        runId: run.runId,
        sequence: nextRevision,
        revision: nextRevision,
        type: "scope-tree-cancelled",
        scopeId: root.scopeId,
        payload: { scopes: cancelled, failure: input.failure },
        at: input.at,
      });
      this.database.exec("COMMIT");
      return this.readScope(root.scopeId)!;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
  }

  completeCall(input: CompleteWorkflowCallInput): WorkflowOperationRecord {
    assertCompleteCallInput(input);
    return this.commitCallTransaction(input, undefined);
  }

  completeStructuralJoin(input: CompleteWorkflowStructuralJoinInput): WorkflowOperationRecord {
    assertCompleteStructuralJoinInput(input);
    return this.commitCallTransaction({
      ...input,
      outcome: "success",
      completionAuthority: "structural-join",
      replayPolicy: "immutable",
    }, input);
  }

  completeStructuralFailure(input: CompleteWorkflowStructuralFailureInput): WorkflowOperationRecord {
    assertCompleteStructuralFailureInput(input);
    return this.commitCallTransaction({
      ...input,
      outcome: "failure",
      completionAuthority: "structural-join",
      replayPolicy: "never",
    }, input);
  }

  insertArtifact(expectedRevision: number, artifact: WorkflowArtifactRecord): WorkflowArtifactRecord {
    assertArtifactRecord(artifact);
    this.mutate(expectedRevision, {
      type: "artifact-stored",
      payload: { digest: artifact.digest, kind: artifact.kind },
      at: artifact.createdAt,
    }, (run, nextRevision) => {
      if (artifact.runId !== run.runId) throw new TypeError("Workflow artifact belongs to another run");
      const existing = this.readArtifact(artifact.digest);
      if (existing) {
        if (stableJson(existing) !== stableJson(artifact)) throw state(`Artifact ${artifact.digest} changed identity`);
        throw state(`Artifact ${artifact.digest} is already stored`);
      }
      this.database.prepare(`
        INSERT INTO artifacts(digest, run_id, kind, media_type, bytes, body_path, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        artifact.digest, artifact.runId, artifact.kind, artifact.mediaType, artifact.bytes,
        artifact.bodyPath, json(artifact.metadata), artifact.createdAt,
      );
      this.setRunRevisionOnly(run.revision, nextRevision, artifact.createdAt);
      return {};
    });
    return this.readArtifact(artifact.digest)!;
  }

  insertAttempt(expectedRevision: number, attempt: WorkflowAttemptRecord): WorkflowAttemptRecord {
    assertAttemptRecord(attempt);
    this.mutate(expectedRevision, {
      type: "attempt-started",
      operationId: attempt.operationId,
      payload: { attemptId: attempt.attemptId, effect: attempt.effect },
      at: attempt.createdAt,
    }, (run, nextRevision) => {
      if (attempt.runId !== run.runId) throw new TypeError("Workflow attempt belongs to another run");
      this.requireOperation(attempt.operationId);
      this.database.prepare(`
        INSERT INTO attempts(
          attempt_id, run_id, operation_id, number, effect, execution_id, status,
          usage_json, resources_json, created_at, updated_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        attempt.attemptId, attempt.runId, attempt.operationId, attempt.number, attempt.effect,
        attempt.executionId ?? null, attempt.status, json(attempt.usage),
        attempt.resources ? json(attempt.resources) : null, attempt.createdAt, attempt.updatedAt,
        attempt.endedAt ?? null,
      );
      this.setRunRevisionOnly(run.revision, nextRevision, attempt.createdAt);
      return {};
    });
    const row = this.database.prepare("SELECT * FROM attempts WHERE attempt_id = ?").get(attempt.attemptId) as SqlRow;
    return attemptFromRow(row);
  }

  completeAttempt(input: CompleteWorkflowAttemptInput): WorkflowAttemptRecord {
    assertPositiveRevision(input.expectedRevision);
    assertIdentifier(input.attemptId, "workflow attempt id");
    if (!new Set(["completed", "failed", "stopped", "cancelled"]).has(input.status)) {
      throw new TypeError("Invalid workflow attempt completion status");
    }
    canonicalJsonValue(input.usage, jsonLimits());
    if (input.resources) canonicalJsonValue(input.resources, jsonLimits());
    assertIsoDate(input.at, "workflow attempt completion time");
    this.mutate(input.expectedRevision, {
      type: `attempt-${input.status}`,
      payload: { attemptId: input.attemptId },
      at: input.at,
    }, (run, nextRevision) => {
      const attempt = this.readAttempt(input.attemptId);
      if (!attempt) throw state(`Missing workflow attempt ${input.attemptId}`);
      if (attempt.status !== "running" && attempt.status !== "waiting") {
        throw state(`Workflow attempt ${input.attemptId} is ${attempt.status}`);
      }
      this.database.prepare(`
        UPDATE attempts SET status = ?, usage_json = ?, resources_json = ?, updated_at = ?, ended_at = ?
        WHERE attempt_id = ? AND status IN ('running', 'waiting')
      `).run(
        input.status, json(input.usage), input.resources ? json(input.resources) : null,
        input.at, input.at, input.attemptId,
      );
      this.setRunRevisionOnly(run.revision, nextRevision, input.at);
      return {};
    });
    return this.readAttempt(input.attemptId)!;
  }

  /**
   * Observability is durable evidence, not workflow authority. These writes do
   * not advance the semantic run revision or alter run/operation state.
   */
  writeAgentTelemetry(
    input: WriteWorkflowAgentTelemetryInput,
  ): WorkflowAgentTelemetryRecord | undefined {
    this.assertOpen();
    assertAgentTelemetryRecord(input.state);
    if (input.activity) assertAgentActivityRecord(input.activity);
    const retainedActivities = loweredObservabilityLimit(
      input.limits?.retainedActivities,
      AGENT_TELEMETRY_LIMITS.retainedActivities,
      "retained agent activities",
    );
    const activityBytes = loweredObservabilityLimit(
      input.limits?.activityBytes,
      AGENT_TELEMETRY_LIMITS.activityBytes,
      "agent activity bytes",
    );
    const activityPayloadBytes = loweredObservabilityLimit(
      input.limits?.activityPayloadBytes,
      AGENT_TELEMETRY_LIMITS.activityPayloadBytes,
      "agent activity payload bytes",
    );
    if (input.activity && input.activity.payloadBytes > activityPayloadBytes) {
      throw new TypeError("Agent activity payload exceeds its storage bound");
    }

    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      const attempt = this.readAttempt(input.state.attemptId);
      const operation = this.readOperation(input.state.operationId);
      if (!attempt || !operation
        || input.state.runId !== run.runId
        || attempt.runId !== run.runId
        || attempt.operationId !== operation.operationId
        || attempt.effect !== "agent"
        || attempt.executionId !== input.state.executionId) {
        throw state("Agent telemetry differs from its exact operation attempt");
      }
      const previous = this.readAgentTelemetry(input.state.attemptId);
      if (previous) {
        const expectedActivityCount = previous.activityCount
          + (input.activity ? 1 : 0);
        if (input.state.createdAt !== previous.createdAt
          || input.state.activityCount !== expectedActivityCount
          || input.state.omittedActivityCount !== previous.omittedActivityCount) {
          throw state("Agent telemetry counters changed unexpectedly");
        }
      } else if (input.state.activityCount !== (input.activity ? 1 : 0)
        || input.state.omittedActivityCount !== 0) {
        throw state("Initial agent telemetry counters are invalid");
      }
      if (input.activity
        && (input.activity.attemptId !== input.state.attemptId
          || input.activity.ordinal !== input.state.activityCount)) {
        throw state("Agent activity differs from its telemetry state");
      }

      this.database.prepare(`
        INSERT INTO agent_telemetry(
          attempt_id, run_id, operation_id, execution_id, phase,
          agent_session_id, model, last_event_type, progress_json,
          activity_count, omitted_activity_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(attempt_id) DO UPDATE SET
          phase = excluded.phase,
          agent_session_id = excluded.agent_session_id,
          model = excluded.model,
          last_event_type = excluded.last_event_type,
          progress_json = excluded.progress_json,
          activity_count = excluded.activity_count,
          omitted_activity_count = excluded.omitted_activity_count,
          updated_at = excluded.updated_at
      `).run(
        input.state.attemptId,
        input.state.runId,
        input.state.operationId,
        input.state.executionId,
        input.state.phase,
        input.state.agentSessionId ?? null,
        input.state.model ?? null,
        input.state.lastEventType,
        json(input.state.progress as unknown as JsonValue),
        input.state.activityCount,
        input.state.omittedActivityCount,
        input.state.createdAt,
        input.state.updatedAt,
      );
      if (input.activity) {
        this.database.prepare(`
          INSERT INTO agent_activities(
            attempt_id, ordinal, source_sequence, type,
            payload_json, payload_bytes, at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          input.activity.attemptId,
          input.activity.ordinal,
          input.activity.sourceSequence,
          input.activity.type,
          json(input.activity.payload),
          input.activity.payloadBytes,
          input.activity.at,
        );
      }

      const before = requiredNumber(this.database.prepare(
        "SELECT count(*) AS value FROM agent_activities WHERE attempt_id = ?",
      ).get(input.state.attemptId) as SqlRow, "value");
      this.database.prepare(`
        DELETE FROM agent_activities
        WHERE attempt_id = ? AND ordinal IN (
          SELECT ordinal FROM agent_activities
          WHERE attempt_id = ?
          ORDER BY ordinal DESC
          LIMIT -1 OFFSET ?
        )
      `).run(input.state.attemptId, input.state.attemptId, retainedActivities);
      for (;;) {
        const total = requiredNumber(this.database.prepare(
          "SELECT coalesce(sum(payload_bytes), 0) AS value FROM agent_activities WHERE attempt_id = ?",
        ).get(input.state.attemptId) as SqlRow, "value");
        if (total <= activityBytes) break;
        this.database.prepare(`
          DELETE FROM agent_activities
          WHERE attempt_id = ? AND ordinal = (
            SELECT min(ordinal) FROM agent_activities WHERE attempt_id = ?
          )
        `).run(input.state.attemptId, input.state.attemptId);
      }
      const after = requiredNumber(this.database.prepare(
        "SELECT count(*) AS value FROM agent_activities WHERE attempt_id = ?",
      ).get(input.state.attemptId) as SqlRow, "value");
      const omitted = input.state.omittedActivityCount
        + Math.max(0, before - after);
      if (omitted !== input.state.omittedActivityCount) {
        this.database.prepare(`
          UPDATE agent_telemetry SET omitted_activity_count = ?
          WHERE attempt_id = ?
        `).run(omitted, input.state.attemptId);
      }
      this.database.exec("COMMIT");
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw error;
    }
    return this.readAgentTelemetry(input.state.attemptId);
  }

  startCoordinatorTelemetry(
    input: StartWorkflowCoordinatorTelemetryInput,
  ): WorkflowCoordinatorTelemetryRecord | undefined {
    this.assertOpen();
    assertText(input.unit, "workflow coordinator unit", 512);
    assertPositiveInteger(input.pid, "workflow coordinator pid");
    assertIsoDate(input.at, "workflow coordinator start time");
    const run = this.readRun();
    this.database.prepare(`
      INSERT INTO coordinator_telemetry(
        singleton, run_id, state, unit, pid, started_at, heartbeat_at, ended_at
      ) VALUES (1, ?, 'active', ?, ?, ?, ?, NULL)
      ON CONFLICT(singleton) DO UPDATE SET
        run_id = excluded.run_id,
        state = 'active',
        unit = excluded.unit,
        pid = excluded.pid,
        started_at = excluded.started_at,
        heartbeat_at = excluded.heartbeat_at,
        ended_at = NULL
    `).run(run.runId, input.unit, input.pid, input.at, input.at);
    return this.readCoordinatorTelemetry();
  }

  heartbeatCoordinatorTelemetry(
    input: StartWorkflowCoordinatorTelemetryInput,
  ): WorkflowCoordinatorTelemetryRecord | undefined {
    this.assertOpen();
    assertText(input.unit, "workflow coordinator unit", 512);
    assertPositiveInteger(input.pid, "workflow coordinator pid");
    assertIsoDate(input.at, "workflow coordinator heartbeat time");
    const changed = this.database.prepare(`
      UPDATE coordinator_telemetry SET heartbeat_at = ?
      WHERE singleton = 1 AND state = 'active' AND unit = ? AND pid = ?
    `).run(input.at, input.unit, input.pid).changes;
    if (changed !== 1) {
      throw state("Workflow coordinator heartbeat differs from its active observation");
    }
    return this.readCoordinatorTelemetry();
  }

  finishCoordinatorTelemetry(input: {
    unit: string;
    pid: number;
    state: "settled" | "exited";
    at: string;
  }): WorkflowCoordinatorTelemetryRecord | undefined {
    this.assertOpen();
    assertText(input.unit, "workflow coordinator unit", 512);
    assertPositiveInteger(input.pid, "workflow coordinator pid");
    assertIsoDate(input.at, "workflow coordinator finish time");
    const changed = this.database.prepare(`
      UPDATE coordinator_telemetry
      SET state = ?, heartbeat_at = ?, ended_at = ?
      WHERE singleton = 1 AND state = 'active' AND unit = ? AND pid = ?
    `).run(
      input.state,
      input.at,
      input.at,
      input.unit,
      input.pid,
    ).changes;
    if (changed !== 1) {
      throw state("Workflow coordinator finish differs from its active observation");
    }
    return this.readCoordinatorTelemetry();
  }

  registerProjectBinding(
    input: RegisterWorkflowProjectBindingInput,
  ): WorkflowProjectBindingRecord {
    assertRegisterProjectBindingInput(input);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      if (input.runId !== run.runId) {
        throw new TypeError("Btrfs project binding belongs to another run");
      }
      const existing = this.readProjectBinding();
      if (existing) {
        assertProjectBindingIdentity(existing, input);
        this.database.exec("COMMIT");
        return existing;
      }
      const objectCount = requiredNumber(
        this.database.prepare("SELECT count(*) AS value FROM subvolume_objects").get() as SqlRow,
        "value",
      );
      const actionCount = requiredNumber(
        this.database.prepare("SELECT count(*) AS value FROM subvolume_actions").get() as SqlRow,
        "value",
      );
      if (objectCount !== 0 || actionCount !== 0) {
        throw state("Btrfs project binding must precede subvolume actions");
      }
      insertProjectBinding(this.database, input);
      this.database.exec("COMMIT");
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
    return this.readProjectBinding()!;
  }

  beginSubvolumeSnapshotAction(
    input: BeginWorkflowSubvolumeSnapshotActionInput,
  ): WorkflowSubvolumeActionRecord {
    assertBeginSubvolumeSnapshotActionInput(input);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      if (input.runId !== run.runId) {
        throw new TypeError("Btrfs snapshot action belongs to another run");
      }
      if (input.targetRole === "launch") {
        const project = this.readProjectBinding();
        if (!project
          || input.actionId !== project.launchActionId
          || input.objectId !== project.launchObjectId
          || input.sourceObjectId !== undefined
          || input.ownerKind !== "launch"
          || input.ownerId !== run.runId
          || stableJson(input.sourceAuthority) !== stableJson(project.liveAuthority)) {
          throw state("Btrfs launch action differs from its project binding");
        }
      }
      const byAction = this.readSubvolumeAction(input.actionId);
      const byObjectRow = this.database.prepare(`
        SELECT * FROM subvolume_actions
        WHERE run_id = ? AND object_id = ? AND kind = 'snapshot'
      `).get(input.runId, input.objectId) as SqlRow | undefined;
      const byObject = byObjectRow ? subvolumeActionFromRow(byObjectRow) : undefined;
      const existing = byAction ?? byObject;
      if (existing) {
        assertSubvolumeActionIdentity(existing, input);
        this.database.exec("COMMIT");
        return existing;
      }
      if (this.readSubvolumeObject(input.objectId)) {
        throw state(`Btrfs object ${input.objectId} already exists`);
      }
      if (input.sourceObjectId) {
        const source = this.readSubvolumeObject(input.sourceObjectId);
        if (!source || source.runId !== run.runId
          || source.lifecycle === "deleted" || source.lifecycle === "quarantined"
          || stableJson(source.authority) !== stableJson(input.sourceAuthority)) {
          throw state("Btrfs snapshot source object is unavailable or changed");
        }
      }
      const sourceAuthorityHash = stableHash(input.sourceAuthority);
      this.database.prepare(`
        INSERT INTO subvolume_actions(
          action_id, run_id, object_id, kind, state, source_object_id,
          source_filesystem_uuid, source_metadata_uuid, source_subvolume_uuid,
          source_parent_uuid, source_received_uuid, source_read_only, source_authority_hash,
          target_role, target_lifecycle, target_name, requested_read_only,
          owner_kind, owner_id, intent_at
        ) VALUES (
          ?, ?, ?, 'snapshot', 'pending', ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?
        )
      `).run(
        input.actionId,
        input.runId,
        input.objectId,
        input.sourceObjectId ?? null,
        input.sourceAuthority.filesystemUuid,
        input.sourceAuthority.metadataUuid,
        input.sourceAuthority.subvolumeUuid,
        input.sourceAuthority.parentUuid,
        input.sourceAuthority.receivedUuid,
        input.sourceAuthority.readOnly ? 1 : 0,
        sourceAuthorityHash,
        input.targetRole,
        input.targetLifecycle,
        input.targetName,
        input.requestedReadOnly ? 1 : 0,
        input.ownerKind,
        input.ownerId,
        input.intentAt,
      );
      this.database.exec("COMMIT");
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
    return this.readSubvolumeAction(input.actionId)!;
  }

  commitSubvolumeSnapshotAction(
    input: CommitWorkflowSubvolumeSnapshotActionInput,
  ): WorkflowSubvolumeObjectRecord {
    assertCommitSubvolumeSnapshotActionInput(input);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const action = this.readSubvolumeAction(input.actionId);
      if (!action || action.kind !== "snapshot") {
        throw state(`Missing Btrfs snapshot action ${input.actionId}`);
      }
      if (action.state === "quarantined") {
        throw state(`Btrfs snapshot action ${input.actionId} is quarantined`);
      }
      const authority = physicalAuthorityFromInspection(input.inspection);
      assertSnapshotReceiptMatchesAction(action, authority);
      const authorityHash = stableHash(authority);
      const existing = this.readSubvolumeObject(action.objectId);
      if (action.state === "committed") {
        if (!existing) {
          throw state(`Committed Btrfs snapshot action ${input.actionId} lost its object`);
        }
        assertSubvolumeObjectReceipt(existing, action, input.inspection, authorityHash);
        this.database.exec("COMMIT");
        return existing;
      }
      if (existing) {
        throw state(`Pending Btrfs snapshot action ${input.actionId} already has an object receipt`);
      }
      if (action.sourceObjectId) {
        const source = this.readSubvolumeObject(action.sourceObjectId);
        if (!source || source.lifecycle === "deleted" || source.lifecycle === "quarantined"
          || source.authorityHash !== action.sourceAuthorityHash
          || stableJson(source.authority) !== stableJson(action.sourceAuthority)) {
          throw state(`Btrfs snapshot action ${input.actionId} lost its source authority`);
        }
      }
      const bindingHash = workflowSubvolumeObjectBindingHash({
        runId: action.runId,
        objectId: action.objectId,
        role: action.targetRole,
        creationActionId: action.actionId,
        ...(action.sourceObjectId ? { sourceObjectId: action.sourceObjectId } : {}),
        authorityHash,
        storageName: action.targetName,
      });
      this.database.prepare(`
        INSERT INTO subvolume_objects(
          object_id, run_id, role, lifecycle, creation_action_id, source_object_id,
          filesystem_uuid, metadata_uuid, subvolume_uuid, parent_uuid, received_uuid,
          read_only, authority_hash, binding_hash, storage_name,
          subvolume_id, generation, change_transaction, creation_transaction, root_item_flags,
          created_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?
        )
      `).run(
        action.objectId,
        action.runId,
        action.targetRole,
        action.targetLifecycle,
        action.actionId,
        action.sourceObjectId ?? null,
        authority.filesystemUuid,
        authority.metadataUuid,
        authority.subvolumeUuid,
        authority.parentUuid,
        authority.receivedUuid,
        authority.readOnly ? 1 : 0,
        authorityHash,
        bindingHash,
        action.targetName,
        input.inspection.subvolumeId,
        input.inspection.generation,
        input.inspection.changeTransaction,
        input.inspection.creationTransaction,
        input.inspection.rootItemFlags,
        input.committedAt,
      );
      assertOneChange(this.database.prepare(`
        UPDATE subvolume_actions
        SET state = 'committed', syscall_errno = ?, committed_at = ?
        WHERE action_id = ? AND state = 'pending'
      `).run(
        input.snapshotIoctlErrno,
        input.committedAt,
        action.actionId,
      ), "Btrfs snapshot action receipt");
      this.database.exec("COMMIT");
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
    return this.readSubvolumeObject(
      this.readSubvolumeAction(input.actionId)!.objectId,
    )!;
  }

  quarantineSubvolumeAction(input: {
    actionId: string;
    failure: JsonObject;
    at: string;
  }): WorkflowSubvolumeActionRecord {
    assertSubvolumeActionId(input.actionId);
    canonicalJsonValue(input.failure, jsonLimits());
    assertIsoDate(input.at, "Btrfs subvolume quarantine time");
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const action = this.readSubvolumeAction(input.actionId);
      if (!action) throw state(`Missing Btrfs subvolume action ${input.actionId}`);
      if (action.state === "committed") {
        throw state(`Committed Btrfs subvolume action ${input.actionId} cannot be quarantined`);
      }
      if (action.state === "pending") {
        assertOneChange(this.database.prepare(`
          UPDATE subvolume_actions
          SET state = 'quarantined', failure_json = ?, quarantined_at = ?
          WHERE action_id = ? AND state = 'pending'
        `).run(
          json(input.failure),
          input.at,
          input.actionId,
        ), "Btrfs subvolume action quarantine");
      }
      this.database.exec("COMMIT");
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
    return this.readSubvolumeAction(input.actionId)!;
  }

  insertWorkspaceCheckpoint(
    expectedRevision: number,
    checkpoint: WorkflowWorkspaceCheckpointRecord,
  ): WorkflowWorkspaceCheckpointRecord {
    assertWorkspaceCheckpoint(checkpoint);
    this.mutate(expectedRevision, {
      type: "workspace-checkpoint-stored",
      operationId: checkpoint.operationId,
      payload: {
        checkpointId: checkpoint.checkpointId,
        checkpointObjectId: checkpoint.checkpointObjectId,
        mutationHead: checkpoint.mutationHead,
      },
      at: checkpoint.createdAt,
    }, (run, nextRevision) => {
      if (checkpoint.runId !== run.runId) throw new TypeError("Workflow checkpoint belongs to another run");
      this.requireOperation(checkpoint.operationId);
      const workspace = this.requireCandidateWorkspace(checkpoint.workspaceId);
      const epoch = this.readWorkspaceEpoch(
        checkpoint.workspaceId,
        checkpoint.sourceEpoch,
      );
      const object = this.readSubvolumeObject(checkpoint.checkpointObjectId);
      if (workspace.runId !== run.runId
        || !epoch
        || epoch.objectId !== checkpoint.sourceObjectId
        || epoch.currentMutationHead !== checkpoint.mutationHead
        || !object
        || !["checkpoint", "replay"].includes(object.role)
        || object.lifecycle !== "retained"
        || !object.authority.readOnly
        || object.sourceObjectId !== checkpoint.sourceObjectId) {
        throw state("Workflow checkpoint lacks exact subvolume authority");
      }
      this.database.prepare(`
        INSERT INTO workspace_checkpoints(
          checkpoint_id, run_id, operation_id, workspace_id, source_epoch,
          source_object_id, mutation_head, checkpoint_object_id, lineage_hash,
          write_scope_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        checkpoint.checkpointId, checkpoint.runId, checkpoint.operationId, checkpoint.workspaceId,
        checkpoint.sourceEpoch, checkpoint.sourceObjectId, checkpoint.mutationHead,
        checkpoint.checkpointObjectId, checkpoint.lineageHash ?? null,
        checkpoint.writeScopeHash ?? null, checkpoint.createdAt,
      );
      insertCheckpointPathStates(
        this.database,
        checkpoint.checkpointId,
        this.listWorkspacePathStates(checkpoint.workspaceId),
      );
      this.setRunRevisionOnly(run.revision, nextRevision, checkpoint.createdAt);
      return {};
    });
    const row = this.database.prepare(
      "SELECT * FROM workspace_checkpoints WHERE checkpoint_id = ?",
    ).get(checkpoint.checkpointId) as SqlRow;
    return workspaceCheckpointFromRow(row);
  }

  createCandidateWorkspace(input: CreateCandidateWorkspaceInput): WorkflowCandidateWorkspaceRecord {
    assertCreateCandidateWorkspaceInput(input);
    this.mutate(input.expectedRevision, {
      type: "candidate-workspace-created",
      operationId: input.candidateOperationId,
      scopeId: input.bodyScopeId,
      payload: { workspaceId: input.workspaceId },
      at: input.at,
    }, (run, nextRevision) => {
      const operation = this.requireOperation(input.candidateOperationId);
      const body = this.requireScope(input.bodyScopeId);
      if (operation.kind !== "candidate" || operation.status !== "running"
        || body.kind !== "candidate-body" || body.ownerOperationId !== operation.operationId
        || body.status !== "active") {
        throw state("Candidate workspace requires its active candidate body scope");
      }
      if (input.parentCandidateId) {
        const parent = this.readCandidate(input.parentCandidateId);
        if (!parent || (parent.state !== "accepted" && parent.state !== "applied")
          || parent.finalObjectId !== input.baseObjectId
          || parent.mutationHead !== input.inheritedMutationHead) {
          throw state("Candidate workspace base must be an accepted candidate from this run");
        }
      } else {
        const project = this.readProjectBinding();
        if (!project || project.launchObjectId !== input.baseObjectId) {
          throw state("Candidate workspace base must be the exact launch object");
        }
      }
      const base = this.readSubvolumeObject(input.baseObjectId);
      if (!base || base.runId !== run.runId || !base.authority.readOnly
        || !["launch", "candidate"].includes(base.role)
        || base.lifecycle !== "retained") {
        throw state("Candidate workspace immutable base object is unavailable");
      }
      this.database.prepare(`
        INSERT INTO candidate_workspaces(
          workspace_id, run_id, candidate_operation_id, body_scope_id, parent_candidate_id,
          state, base_object_id, base_lineage_hash, inherited_mutation_head,
          write_scope_json, write_scope_hash, initial_action_id, initial_object_id,
          created_at
        ) VALUES (?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.workspaceId, run.runId, operation.operationId, body.scopeId, input.parentCandidateId ?? null,
        input.baseObjectId, input.baseLineageHash, input.inheritedMutationHead,
        json(input.writeScope), input.writeScopeHash, input.initialActionId,
        input.initialObjectId, input.at,
      );
      if (input.parentCandidateId) {
        const parent = this.readCandidate(input.parentCandidateId)!;
        for (const pathState of parent.pathStates) {
          this.database.prepare(`
            INSERT INTO workspace_path_states(
              workspace_id, path, launch_fingerprint_json,
              launch_fingerprint_hash, final_fingerprint_json,
              final_fingerprint_hash, last_mutation_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(
            input.workspaceId,
            pathState.path,
            json(pathState.launchFingerprint),
            pathState.launchFingerprintHash,
            json(pathState.finalFingerprint),
            pathState.finalFingerprintHash,
            pathState.lastMutationId,
          );
        }
      }
      this.setRunRevisionOnly(run.revision, nextRevision, input.at);
      return {};
    });
    return this.readCandidateWorkspace(input.workspaceId)!;
  }

  activateWorkspaceEpoch(
    input: ActivateWorkflowWorkspaceEpochInput,
  ): WorkflowWorkspaceEpochRecord {
    assertIdentifier(input.workspaceId, "workflow candidate workspace id");
    assertPositiveInteger(input.epoch, "workflow workspace epoch");
    assertSubvolumeObjectId(input.objectId);
    assertIsoDate(input.at, "workflow workspace epoch activation time");
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const workspace = this.requireCandidateWorkspace(input.workspaceId);
      const existing = this.readWorkspaceEpoch(input.workspaceId, input.epoch);
      if (existing) {
        if (existing.objectId !== input.objectId
          || existing.baseObjectId !== workspace.baseObjectId
          || existing.inheritedMutationHead !== workspace.inheritedMutationHead) {
          throw state("Workflow workspace epoch changed identity");
        }
        this.database.exec("COMMIT");
        return existing;
      }
      if (input.epoch !== 1
        || workspace.state !== "planned"
        || workspace.initialObjectId !== input.objectId) {
        throw state("Workflow workspace epoch activation differs from its plan");
      }
      const object = this.readSubvolumeObject(input.objectId);
      if (!object || object.runId !== workspace.runId
        || object.role !== "workspace" || object.lifecycle !== "active"
        || object.authority.readOnly
        || object.sourceObjectId !== workspace.baseObjectId
        || object.creationActionId !== workspace.initialActionId) {
        throw state("Workflow workspace epoch object is unavailable");
      }
      this.database.prepare(`
        INSERT INTO workspace_epochs(
          workspace_id, epoch, run_id, object_id, base_object_id,
          inherited_mutation_head, current_mutation_head, state, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
      `).run(
        workspace.workspaceId,
        input.epoch,
        workspace.runId,
        input.objectId,
        workspace.baseObjectId,
        workspace.inheritedMutationHead,
        workspace.inheritedMutationHead,
        input.at,
      );
      assertOneChange(this.database.prepare(`
        UPDATE candidate_workspaces SET state = 'mutable'
        WHERE workspace_id = ? AND state = 'planned'
      `).run(workspace.workspaceId), "workflow workspace activation");
      this.database.exec("COMMIT");
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
    return this.readWorkspaceEpoch(input.workspaceId, input.epoch)!;
  }

  advanceWorkspaceEpoch(
    input: AdvanceWorkflowWorkspaceEpochInput,
  ): WorkflowWorkspaceEpochRecord {
    assertIdentifier(input.workspaceId, "workflow candidate workspace id");
    assertPositiveInteger(input.expectedEpoch, "workflow expected workspace epoch");
    assertSubvolumeObjectId(input.expectedObjectId);
    assertHash(input.expectedMutationHead, "workflow expected mutation head");
    assertPositiveInteger(input.epoch, "workflow next workspace epoch");
    assertSubvolumeObjectId(input.objectId);
    assertSubvolumeObjectId(input.baseObjectId);
    assertHash(input.inheritedMutationHead, "workflow inherited mutation head");
    assertHash(input.currentMutationHead, "workflow current mutation head");
    assertCandidatePathStates(input.pathStates);
    assertIsoDate(input.at, "workflow workspace epoch advance time");
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const workspace = this.requireCandidateWorkspace(input.workspaceId);
      const current = this.readActiveWorkspaceEpoch(input.workspaceId);
      const existing = this.readWorkspaceEpoch(input.workspaceId, input.epoch);
      if (existing) {
        if (existing.objectId !== input.objectId
          || existing.baseObjectId !== input.baseObjectId
          || existing.inheritedMutationHead !== input.inheritedMutationHead
          || existing.currentMutationHead !== input.currentMutationHead) {
          throw state("Workflow restored workspace epoch changed identity");
        }
        this.database.exec("COMMIT");
        return existing;
      }
      if (workspace.state !== "mutable" || !current
        || current.epoch !== input.expectedEpoch
        || current.objectId !== input.expectedObjectId
        || current.currentMutationHead !== input.expectedMutationHead
        || input.epoch !== current.epoch + 1) {
        throw state("Workflow workspace epoch changed before restore");
      }
      const object = this.readSubvolumeObject(input.objectId);
      if (!object || object.runId !== workspace.runId
        || object.role !== "workspace" || object.lifecycle !== "active"
        || object.authority.readOnly
        || object.sourceObjectId !== input.baseObjectId) {
        throw state("Workflow restored workspace object is unavailable");
      }
      assertOneChange(this.database.prepare(`
        UPDATE workspace_epochs SET state = 'retired', ended_at = ?
        WHERE workspace_id = ? AND epoch = ? AND state = 'active'
      `).run(
        input.at,
        input.workspaceId,
        current.epoch,
      ), "workflow workspace epoch retirement");
      this.database.prepare(`
        INSERT INTO workspace_epochs(
          workspace_id, epoch, run_id, object_id, base_object_id,
          inherited_mutation_head, current_mutation_head, state, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
      `).run(
        input.workspaceId,
        input.epoch,
        workspace.runId,
        input.objectId,
        input.baseObjectId,
        input.inheritedMutationHead,
        input.currentMutationHead,
        input.at,
      );
      this.database.prepare(
        "DELETE FROM workspace_path_states WHERE workspace_id = ?",
      ).run(input.workspaceId);
      for (const pathState of input.pathStates) {
        this.database.prepare(`
          INSERT INTO workspace_path_states(
            workspace_id, path, launch_fingerprint_json,
            launch_fingerprint_hash, final_fingerprint_json,
            final_fingerprint_hash, last_mutation_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          input.workspaceId,
          pathState.path,
          json(pathState.launchFingerprint),
          pathState.launchFingerprintHash,
          json(pathState.finalFingerprint),
          pathState.finalFingerprintHash,
          pathState.lastMutationId,
        );
      }
      this.database.exec("COMMIT");
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
    return this.readWorkspaceEpoch(input.workspaceId, input.epoch)!;
  }

  beginWorkspaceMutation(
    input: BeginWorkflowWorkspaceMutationInput,
  ): WorkflowWorkspaceMutationRecord {
    assertBeginWorkspaceMutation(input);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      const existing = this.readWorkspaceMutationByToolCall(
        input.executionId,
        input.toolCallId,
      );
      if (existing) {
        assertWorkspaceMutationIdentity(existing, input);
        this.database.exec("COMMIT");
        return existing;
      }
      const workspace = this.requireCandidateWorkspace(input.workspaceId);
      const epoch = this.readWorkspaceEpoch(input.workspaceId, input.epoch);
      const attempt = this.readAttempt(input.attemptId);
      const attemptOperation = attempt
        ? this.readOperation(attempt.operationId)
        : undefined;
      let scope = attemptOperation
        ? this.readScope(attemptOperation.scopeId)
        : undefined;
      let insideWorkspace = false;
      while (scope) {
        if (scope.scopeId === workspace.bodyScopeId) {
          insideWorkspace = true;
          break;
        }
        scope = scope.parentScopeId
          ? this.readScope(scope.parentScopeId)
          : undefined;
      }
      if (workspace.runId !== run.runId || workspace.state !== "mutable"
        || !epoch || epoch.state !== "active"
        || epoch.currentMutationHead !== input.parentHead
        || !attempt || attempt.runId !== run.runId
        || attempt.executionId !== input.executionId
        || !["running", "waiting"].includes(attempt.status)
        || !insideWorkspace) {
        throw state("Workflow workspace mutation authority is stale");
      }
      this.database.prepare(`
        INSERT INTO workspace_mutations(
          mutation_id, run_id, workspace_id, epoch, execution_id, attempt_id,
          tool_call_id, tool_name, request_hash, parent_head, result_head, path,
          steps_json, before_fingerprint_json, before_fingerprint_hash,
          after_fingerprint_json, after_fingerprint_hash, postimage_path,
          response_json, response_hash, state, intent_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, 'pending', ?
        )
      `).run(
        input.mutationId,
        run.runId,
        input.workspaceId,
        input.epoch,
        input.executionId,
        input.attemptId,
        input.toolCallId,
        input.toolName,
        input.requestHash,
        input.parentHead,
        input.resultHead,
        input.path,
        json(input.steps),
        json(input.beforeFingerprint),
        stableHash(input.beforeFingerprint),
        json(input.afterFingerprint),
        stableHash(input.afterFingerprint),
        input.postimagePath ?? null,
        json(input.response),
        stableHash(input.response),
        input.intentAt,
      );
      this.database.exec("COMMIT");
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
    return this.readWorkspaceMutation(input.mutationId)!;
  }

  commitWorkspaceMutation(
    mutationId: string,
    at: string,
  ): WorkflowWorkspaceMutationRecord {
    assertWorkspaceMutationId(mutationId);
    assertIsoDate(at, "workflow mutation commit time");
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const mutation = this.readWorkspaceMutation(mutationId);
      if (!mutation) throw state(`Missing workspace mutation ${mutationId}`);
      if (mutation.state === "quarantined") {
        throw state(`Workspace mutation ${mutationId} is quarantined`);
      }
      if (mutation.state === "committed") {
        this.database.exec("COMMIT");
        return mutation;
      }
      const epoch = this.readWorkspaceEpoch(
        mutation.workspaceId,
        mutation.epoch,
      );
      if (!epoch || epoch.state !== "active"
        || epoch.currentMutationHead !== mutation.parentHead) {
        throw state(`Workspace mutation ${mutationId} lost its ledger head`);
      }
      const existing = this.database.prepare(`
        SELECT * FROM workspace_path_states
        WHERE workspace_id = ? AND path = ?
      `).get(mutation.workspaceId, mutation.path) as SqlRow | undefined;
      const launchFingerprint = existing
        ? jsonColumnRequired<JsonObject>(
            existing,
            "launch_fingerprint_json",
          )
        : mutation.beforeFingerprint;
      const launchFingerprintHash = existing
        ? requiredString(existing, "launch_fingerprint_hash")
        : mutation.beforeFingerprintHash;
      if (mutation.afterFingerprintHash === launchFingerprintHash
        && stableJson(mutation.afterFingerprint)
          === stableJson(launchFingerprint)) {
        this.database.prepare(`
          DELETE FROM workspace_path_states
          WHERE workspace_id = ? AND path = ?
        `).run(mutation.workspaceId, mutation.path);
      } else {
        this.database.prepare(`
          INSERT INTO workspace_path_states(
            workspace_id, path, launch_fingerprint_json,
            launch_fingerprint_hash, final_fingerprint_json,
            final_fingerprint_hash, last_mutation_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(workspace_id, path) DO UPDATE SET
            final_fingerprint_json = excluded.final_fingerprint_json,
            final_fingerprint_hash = excluded.final_fingerprint_hash,
            last_mutation_id = excluded.last_mutation_id
        `).run(
          mutation.workspaceId,
          mutation.path,
          json(launchFingerprint),
          launchFingerprintHash,
          json(mutation.afterFingerprint),
          mutation.afterFingerprintHash,
          mutation.mutationId,
        );
      }
      assertOneChange(this.database.prepare(`
        UPDATE workspace_epochs SET current_mutation_head = ?
        WHERE workspace_id = ? AND epoch = ? AND state = 'active'
          AND current_mutation_head = ?
      `).run(
        mutation.resultHead,
        mutation.workspaceId,
        mutation.epoch,
        mutation.parentHead,
      ), "workflow workspace mutation head");
      assertOneChange(this.database.prepare(`
        UPDATE workspace_mutations
        SET state = 'committed', committed_at = ?
        WHERE mutation_id = ? AND state = 'pending'
      `).run(at, mutationId), "workflow workspace mutation receipt");
      this.database.exec("COMMIT");
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
    return this.readWorkspaceMutation(mutationId)!;
  }

  quarantineWorkspaceMutation(
    mutationId: string,
    failure: JsonObject,
    at: string,
  ): WorkflowWorkspaceMutationRecord {
    assertWorkspaceMutationId(mutationId);
    canonicalJsonValue(failure, jsonLimits());
    assertIsoDate(at, "workflow mutation quarantine time");
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const mutation = this.readWorkspaceMutation(mutationId);
      if (!mutation) throw state(`Missing workspace mutation ${mutationId}`);
      if (mutation.state === "committed") {
        throw state(`Committed workspace mutation ${mutationId} cannot be quarantined`);
      }
      if (mutation.state === "pending") {
        assertOneChange(this.database.prepare(`
          UPDATE workspace_mutations
          SET state = 'quarantined', failure_json = ?, quarantined_at = ?
          WHERE mutation_id = ? AND state = 'pending'
        `).run(
          json(failure),
          at,
          mutationId,
        ), "workflow workspace mutation quarantine");
      }
      this.database.exec("COMMIT");
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
    return this.readWorkspaceMutation(mutationId)!;
  }

  bindCandidateWorkspaceLane(
    expectedRevision: number,
    input: { workspaceId: string; groupOperationId: string; laneKey: string; at: string },
  ): WorkflowCandidateWorkspaceRecord {
    assertPositiveRevision(expectedRevision);
    assertIdentifier(input.workspaceId, "workflow candidate workspace id");
    assertIdentifier(input.groupOperationId, "workflow concurrency group operation id");
    assertLaneKey(input.laneKey);
    assertIsoDate(input.at, "workflow workspace lane binding time");
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      assertExpectedRevision(run.revision, expectedRevision);
      const workspace = this.requireCandidateWorkspace(input.workspaceId);
      if (workspace.state !== "mutable") throw state(`Candidate workspace ${input.workspaceId} is ${workspace.state}`);
      const group = this.requireOperation(input.groupOperationId);
      if (group.kind !== "parallel" && group.kind !== "map") throw state("Workspace lane owner is not a concurrency group");
      const existing = this.database.prepare(`
        SELECT lane_key FROM candidate_workspace_lanes
        WHERE workspace_id = ? AND group_operation_id = ?
      `).get(input.workspaceId, input.groupOperationId) as SqlRow | undefined;
      if (existing) {
        const owner = requiredString(existing, "lane_key");
        if (owner !== input.laneKey) {
          throw state(`Candidate workspace ${input.workspaceId} is shared by sibling lanes ${owner} and ${input.laneKey}`);
        }
        this.database.exec("COMMIT");
        return workspace;
      }
      this.database.prepare(`
        INSERT INTO candidate_workspace_lanes(workspace_id, group_operation_id, lane_key, bound_at)
        VALUES (?, ?, ?, ?)
      `).run(input.workspaceId, input.groupOperationId, input.laneKey, input.at);
      const nextRevision = expectedRevision + 1;
      this.bumpRunRevision(expectedRevision, nextRevision, input.at, run.currentOperationId ?? null);
      insertEvent(this.database, {
        runId: run.runId,
        sequence: nextRevision,
        revision: nextRevision,
        type: "candidate-workspace-lane-bound",
        operationId: input.groupOperationId,
        payload: { workspaceId: input.workspaceId, laneKey: input.laneKey },
        at: input.at,
      });
      this.database.exec("COMMIT");
      return this.readCandidateWorkspace(input.workspaceId)!;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
  }

  abandonCandidateWorkspace(
    expectedRevision: number,
    workspaceId: string,
    reason: JsonObject,
    at: string,
  ): WorkflowCandidateWorkspaceRecord {
    assertIdentifier(workspaceId, "workflow candidate workspace id");
    assertIsoDate(at, "workflow workspace abandonment time");
    this.mutate(expectedRevision, {
      type: "candidate-workspace-abandoned",
      payload: { workspaceId, reason },
      at,
    }, (run, nextRevision) => {
      const workspace = this.requireCandidateWorkspace(workspaceId);
      if (workspace.state !== "planned" && workspace.state !== "mutable") {
        throw state(`Candidate workspace ${workspaceId} is ${workspace.state}`);
      }
      this.database.prepare(`
        UPDATE candidate_workspaces SET state = 'abandoned', failure_json = ?, ended_at = ?
        WHERE workspace_id = ? AND state IN ('planned', 'mutable')
      `).run(json(reason), at, workspaceId);
      this.database.prepare(`
        UPDATE workspace_epochs
        SET state = 'abandoned', failure_json = ?, ended_at = ?
        WHERE workspace_id = ? AND state = 'active'
      `).run(json(reason), at, workspaceId);
      this.setRunRevisionOnly(run.revision, nextRevision, at);
      return {};
    });
    return this.readCandidateWorkspace(workspaceId)!;
  }

  freezeCandidate(input: FreezeCandidateInput): WorkflowCandidateRecord {
    assertFreezeCandidateInput(input);
    let candidateId = "";
    this.mutate(input.expectedRevision, {
      type: "candidate-frozen",
      payload: {
        workspaceId: input.workspaceId,
        finalObjectId: input.finalObjectId,
        mutationHead: input.mutationHead,
      },
      at: input.at,
    }, (run, nextRevision) => {
      const workspace = this.requireCandidateWorkspace(input.workspaceId);
      const operation = this.requireOperation(workspace.candidateOperationId);
      const body = this.requireScope(workspace.bodyScopeId);
      if (workspace.state !== "mutable" || operation.kind !== "candidate" || operation.status !== "running"
        || (body.status !== "active" && body.status !== "completed")) {
        throw state("Candidate freeze requires an active candidate operation and mutable workspace");
      }
      const live = requiredNumber(this.database.prepare(`
        SELECT count(*) AS value FROM operations
        WHERE scope_id = ? AND status IN ('running', 'waiting')
      `).get(body.scopeId) as SqlRow, "value");
      if (live !== 0) throw state(`Scope ${body.path} has unsettled operations`);
      if (input.bodyTerminalKey !== this.expectedPreviousCallKey(body)
        || (body.status === "completed" && body.terminalKey !== input.bodyTerminalKey)) {
        throw state("Candidate body terminal key differs from its local call chain");
      }
      const epoch = this.readActiveWorkspaceEpoch(workspace.workspaceId);
      const finalObject = this.readSubvolumeObject(input.finalObjectId);
      if (!epoch || epoch.currentMutationHead !== input.mutationHead
        || !finalObject || finalObject.runId !== run.runId
        || finalObject.role !== "candidate"
        || finalObject.lifecycle !== "retained"
        || !finalObject.authority.readOnly
        || finalObject.sourceObjectId !== epoch.objectId) {
        throw state("Candidate freeze lacks exact immutable object authority");
      }
      this.requireArtifact(input.authorityArtifactDigest);
      this.requireArtifact(input.changesArtifactDigest);
      const outputHash = stableHash(input.output);
      candidateId = `candidate_${stableHash({
        runId: run.runId,
        operationId: operation.operationId,
        finalObjectId: input.finalObjectId,
        mutationHead: input.mutationHead,
        lineageHash: input.lineageHash,
        outputHash,
      }).slice(7, 39)}`;
      this.database.prepare(`
        INSERT INTO candidates(
          candidate_id, run_id, operation_id, workspace_id, body_scope_id, parent_candidate_id,
          final_object_id, mutation_head, lineage_hash, write_scope_hash,
          output_json, output_hash, authority_artifact_digest,
          changes_artifact_digest, frozen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        candidateId, run.runId, operation.operationId, workspace.workspaceId, body.scopeId,
        workspace.parentCandidateId ?? null, input.finalObjectId,
        input.mutationHead, input.lineageHash, workspace.writeScopeHash,
        json(input.output), outputHash, input.authorityArtifactDigest,
        input.changesArtifactDigest, input.at,
      );
      for (let ordinal = 0; ordinal < input.pathStates.length; ordinal++) {
        const pathState = input.pathStates[ordinal]!;
        this.database.prepare(`
          INSERT INTO candidate_path_states(
            candidate_id, ordinal, path, launch_fingerprint_json,
            launch_fingerprint_hash, final_fingerprint_json,
            final_fingerprint_hash, last_mutation_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          candidateId,
          ordinal,
          pathState.path,
          json(pathState.launchFingerprint),
          pathState.launchFingerprintHash,
          json(pathState.finalFingerprint),
          pathState.finalFingerprintHash,
          pathState.lastMutationId,
        );
      }
      this.database.prepare(`
        UPDATE candidate_workspaces SET state = 'frozen', ended_at = ? WHERE workspace_id = ? AND state = 'mutable'
      `).run(input.at, workspace.workspaceId);
      assertOneChange(this.database.prepare(`
        UPDATE workspace_epochs
        SET state = 'frozen', ended_at = ?
        WHERE workspace_id = ? AND epoch = ? AND state = 'active'
      `).run(
        input.at,
        workspace.workspaceId,
        epoch.epoch,
      ), "workflow workspace epoch freeze");
      if (body.status === "active") {
        this.database.prepare(`
          UPDATE scopes SET status = 'completed', terminal_key = ?, failure_json = NULL, ended_at = ?
          WHERE scope_id = ? AND status = 'active'
        `).run(input.bodyTerminalKey, input.at, body.scopeId);
      }
      this.setRunRevisionOnly(run.revision, nextRevision, input.at);
      return { candidateId };
    });
    return this.readCandidate(candidateId)!;
  }

  registerCandidateMeasurement(
    expectedRevision: number,
    measurement: Omit<WorkflowCandidateMeasurementRecord, "runId" | "status" | "finalizedAt">,
  ): WorkflowCandidateMeasurementRecord {
    assertIdentifier(measurement.measurementId, "workflow measurement id");
    assertIdentifier(measurement.candidateId, "workflow candidate id");
    assertIdentifier(measurement.operationId, "workflow measurement operation id");
    assertHash(measurement.bindingHash, "workflow measurement binding hash");
    assertIsoDate(measurement.createdAt, "workflow measurement time");
    const existing = this.readCandidateMeasurement(measurement.candidateId);
    if (existing) {
      if (existing.measurementId !== measurement.measurementId
        || existing.operationId !== measurement.operationId
        || existing.bindingHash !== measurement.bindingHash) {
        throw state(`Candidate ${measurement.candidateId} measurement changed identity`);
      }
      return existing;
    }
    this.mutate(expectedRevision, {
      type: "candidate-measurement-pending",
      operationId: measurement.operationId,
      candidateId: measurement.candidateId,
      payload: { measurementId: measurement.measurementId },
      at: measurement.createdAt,
    }, (run, nextRevision) => {
      const candidate = this.requirePendingCandidate(measurement.candidateId);
      const operation = this.requireOperation(measurement.operationId);
      if (operation.kind !== "measure" || operation.status !== "completed") {
        throw state("Candidate measurement evidence requires a completed measure operation");
      }
      if (candidate.runId !== run.runId) throw state("Candidate belongs to another workflow run");
      const full = this.readMeasurement(measurement.measurementId);
      if (full && (full.operationId !== operation.operationId
        || full.candidateId !== candidate.candidateId
        || full.bindingHash !== measurement.bindingHash)) {
        throw state("Candidate measurement differs from its full cohort evidence");
      }
      this.database.prepare(`
        INSERT INTO candidate_measurements(
          measurement_id, run_id, candidate_id, operation_id, binding_hash, status, created_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?)
      `).run(
        measurement.measurementId, run.runId, candidate.candidateId, operation.operationId,
        measurement.bindingHash, measurement.createdAt,
      );
      this.setRunRevisionOnly(run.revision, nextRevision, measurement.createdAt);
      return {};
    });
    return this.readCandidateMeasurement(measurement.candidateId)!;
  }

  registerMetricSet(
    expectedRevision: number,
    input: Omit<WorkflowMetricSetRecord, "runId" | "states" | "stateHash" | "updatedAt">,
  ): WorkflowMetricSetRecord {
    assertIdentifier(input.metricSetId, "workflow metric-set id");
    assertIdentifier(input.authorityId, "workflow metric-set authority id");
    assertSourceSite(input.sourceSite);
    assertNonNegativeInteger(input.occurrence, "workflow metric-set occurrence");
    const policy = canonicalJsonValue(input.policy, jsonLimits()) as JsonObject;
    const sampling = canonicalJsonValue(input.sampling, jsonLimits()) as JsonObject;
    if (stableHash(policy) !== input.policyHash || stableHash(sampling) !== input.samplingHash) {
      throw new TypeError("Workflow metric-set policy or sampling hash is invalid");
    }
    assertIsoDate(input.createdAt, "workflow metric-set time");
    const existing = this.readMetricSetBySite(input.sourceSite, input.occurrence);
    const proposed = {
      ...input,
      runId: this.readRun().runId,
      policy,
      sampling,
      states: [] as PersistedMetricState[],
      stateHash: stableHash([]),
      updatedAt: input.createdAt,
    };
    if (existing) {
      if (existing.metricSetId !== proposed.metricSetId
        || existing.runId !== proposed.runId
        || existing.authorityId !== proposed.authorityId
        || existing.policyHash !== proposed.policyHash
        || existing.samplingHash !== proposed.samplingHash
        || stableJson(existing.policy) !== stableJson(proposed.policy)
        || stableJson(existing.sampling) !== stableJson(proposed.sampling)) {
        throw state(`Workflow metric set ${input.sourceSite}/${input.occurrence} changed identity`);
      }
      return existing;
    }
    this.mutate(expectedRevision, {
      type: "metric-set-registered",
      payload: { metricSetId: input.metricSetId, sourceSite: input.sourceSite, occurrence: input.occurrence },
      at: input.createdAt,
    }, (run, nextRevision) => {
      this.database.prepare(`
        INSERT INTO metric_sets(
          metric_set_id, run_id, authority_id, source_site, occurrence,
          policy_json, policy_hash, sampling_json, sampling_hash,
          states_json, state_hash, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.metricSetId, run.runId, input.authorityId, input.sourceSite, input.occurrence,
        json(policy), input.policyHash, json(sampling), input.samplingHash,
        json([]), stableHash([]), input.createdAt, input.createdAt,
      );
      this.setRunRevisionOnly(run.revision, nextRevision, input.createdAt);
      return {};
    });
    return this.readMetricSet(input.metricSetId)!;
  }

  recordMeasurement(
    expectedRevision: number,
    input: Omit<WorkflowMeasurementRecord, "runId">,
  ): WorkflowMeasurementRecord {
    assertWorkflowMeasurement(input);
    const existing = this.readMeasurementByOperation(input.operationId);
    const proposed = { ...input, runId: this.readRun().runId };
    if (existing) {
      if (stableJson(existing) !== stableJson(proposed)) {
        throw state(`Workflow measurement ${input.operationId} changed identity`);
      }
      return existing;
    }
    this.mutate(expectedRevision, {
      type: "measurement-recorded",
      operationId: input.operationId,
      ...(input.candidateId ? { candidateId: input.candidateId } : {}),
      payload: { measurementId: input.measurementId, metricSetId: input.metricSetId },
      at: input.createdAt,
    }, (run, nextRevision) => {
      const operation = this.requireOperation(input.operationId);
      if (operation.kind !== "measure" || !["running", "completed"].includes(operation.status)) {
        throw state("Workflow measurement requires its measure operation");
      }
      const metricSet = this.readMetricSet(input.metricSetId);
      if (!metricSet || metricSet.runId !== run.runId) throw state("Workflow measurement metric set is unavailable");
      if (input.candidateId) {
        const candidate = this.requirePendingCandidate(input.candidateId);
        if (candidate.runId !== run.runId
          || candidate.finalObjectId !== input.workspaceObjectId) {
          throw state("Workflow measurement candidate belongs elsewhere");
        }
      }
      const workspaceObject = this.readSubvolumeObject(input.workspaceObjectId);
      if (!workspaceObject || workspaceObject.runId !== run.runId
        || workspaceObject.bindingHash !== input.workspaceAuthorityHash
        || !workspaceObject.authority.readOnly
        || !["launch", "candidate"].includes(workspaceObject.role)) {
        throw state("Workflow measurement workspace authority is unavailable");
      }
      this.requireArtifact(input.artifactDigest);
      if (input.diagnosticsArtifactDigest) this.requireArtifact(input.diagnosticsArtifactDigest);
      for (const sample of input.samples) {
        this.requireArtifact(sample.stdoutArtifactDigest);
        this.requireArtifact(sample.stderrArtifactDigest);
      }
      const states = applyMetricCohortDeltaToSnapshot(metricSet.states, input.delta);
      const stateHash = stableHash(states);
      this.database.prepare(`
        INSERT INTO workflow_measurements(
          measurement_id, run_id, operation_id, metric_set_id, profile_json, profile_hash,
          command_hash, environment_json, environment_hash, workspace_object_id,
          workspace_authority_hash, candidate_id,
          binding_hash, delta_json, observations_json, artifact_digest,
          diagnostics_artifact_digest, samples_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.measurementId, run.runId, operation.operationId, metricSet.metricSetId,
        json(input.profile as unknown as JsonValue), input.profileHash, input.commandHash,
        json(input.environment), input.environmentHash, input.workspaceObjectId,
        input.workspaceAuthorityHash, input.candidateId ?? null, input.bindingHash,
        json(input.delta as unknown as JsonValue),
        json(input.observations), input.artifactDigest, input.diagnosticsArtifactDigest ?? null,
        json(input.samples as unknown as JsonValue), input.createdAt,
      );
      if (input.candidateId) {
        this.database.prepare(`
          INSERT INTO candidate_measurements(
            measurement_id, run_id, candidate_id, operation_id, binding_hash, status, created_at
          ) VALUES (?, ?, ?, ?, ?, 'pending', ?)
        `).run(
          input.measurementId, run.runId, input.candidateId, operation.operationId,
          input.bindingHash, input.createdAt,
        );
      }
      this.database.prepare(`
        UPDATE metric_sets SET states_json = ?, state_hash = ?, updated_at = ? WHERE metric_set_id = ?
      `).run(json(states as unknown as JsonValue), stateHash, input.createdAt, metricSet.metricSetId);
      this.setRunRevisionOnly(run.revision, nextRevision, input.createdAt);
      return {};
    });
    return this.readMeasurement(input.measurementId)!;
  }

  registerExperiment(
    expectedRevision: number,
    input: Omit<WorkflowExperimentRecord, "runId">,
  ): WorkflowExperimentRecord {
    assertWorkflowExperiment(input);
    const existing = this.readExperimentByOperation(input.operationId);
    const proposed = { ...input, runId: this.readRun().runId };
    if (existing) {
      if (stableJson(existing) !== stableJson(proposed)) {
        throw state(`Workflow experiment ${input.operationId} changed identity`);
      }
      return existing;
    }
    this.mutate(expectedRevision, {
      type: "experiment-recorded",
      operationId: input.operationId,
      candidateId: input.candidateId,
      payload: { experimentId: input.experimentId, disposition: input.disposition },
      at: input.createdAt,
    }, (run, nextRevision) => {
      const operation = this.requireOperation(input.operationId);
      if (operation.kind !== "record-experiment" || operation.status !== "completed") {
        throw state("Workflow experiment requires its completed operation");
      }
      const candidate = this.readCandidate(input.candidateId);
      const measurement = this.readMeasurement(input.measurementId);
      if (!candidate?.disposition || !measurement || measurement.candidateId !== candidate.candidateId) {
        throw state("Workflow experiment evidence is incomplete");
      }
      if (candidate.disposition.disposition !== input.disposition
        || candidate.disposition.measurementId !== measurement.measurementId) {
        throw state("Workflow experiment disposition differs from candidate evidence");
      }
      this.requireArtifact(input.artifactDigest);
      this.database.prepare(`
        INSERT INTO workflow_experiments(
          experiment_id, run_id, operation_id, candidate_id, measurement_id,
          disposition, learned, binding_hash, artifact_digest, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.experimentId, run.runId, operation.operationId, candidate.candidateId,
        measurement.measurementId, input.disposition, input.learned, input.bindingHash,
        input.artifactDigest, input.createdAt,
      );
      this.setRunRevisionOnly(run.revision, nextRevision, input.createdAt);
      return {};
    });
    return this.readExperiment(input.experimentId)!;
  }

  registerCandidateVerification(
    expectedRevision: number,
    verification: Omit<WorkflowCandidateVerificationRecord, "runId">,
  ): WorkflowCandidateVerificationRecord {
    assertVerificationRecord(verification);
    const existing = this.readCandidateVerification(verification.verificationId);
    if (existing) {
      const proposed = { ...verification, runId: existing.runId };
      if (stableJson(existing) !== stableJson(proposed)) {
        throw state(`Candidate verification ${verification.verificationId} changed identity`);
      }
      return existing;
    }
    this.mutate(expectedRevision, {
      type: "candidate-verification-recorded",
      operationId: verification.operationId,
      candidateId: verification.candidateId,
      payload: { verificationId: verification.verificationId, status: verification.status },
      at: verification.createdAt,
    }, (run, nextRevision) => {
      const candidate = this.requirePendingCandidate(verification.candidateId);
      const operation = this.requireOperation(verification.operationId);
      if (operation.kind !== "verify" || operation.status !== "completed") {
        throw state("Candidate verification evidence requires a completed verify operation");
      }
      this.requireArtifact(verification.artifactDigest);
      this.database.prepare(`
        INSERT INTO candidate_verifications(
          verification_id, run_id, candidate_id, operation_id, status, binding_hash,
          evidence_hash, artifact_digest, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        verification.verificationId, run.runId, candidate.candidateId, operation.operationId,
        verification.status, verification.bindingHash, verification.evidenceHash,
        verification.artifactDigest, verification.createdAt,
      );
      this.setRunRevisionOnly(run.revision, nextRevision, verification.createdAt);
      return {};
    });
    const row = this.database.prepare(
      "SELECT * FROM candidate_verifications WHERE verification_id = ?",
    ).get(verification.verificationId) as SqlRow;
    return candidateVerificationFromRow(row);
  }

  disposeCandidate(input: DisposeCandidateInput): WorkflowCandidateRecord {
    assertDisposeCandidateInput(input);
    const before = this.readCandidate(input.candidateId);
    if (before?.disposition) {
      const same = before.disposition.disposition === input.disposition
        && before.disposition.operationId === input.operationId
        && before.disposition.measurementId === input.measurementId
        && before.disposition.verificationId === ("verificationId" in input ? input.verificationId : undefined)
        && stableJson(before.disposition.reason ?? null) === stableJson("reason" in input ? input.reason : null);
      if (same) return before;
    }
    this.mutate(input.expectedRevision, {
      type: `candidate-${input.disposition}`,
      operationId: input.operationId,
      candidateId: input.candidateId,
      payload: { disposition: input.disposition },
      at: input.at,
    }, (run, nextRevision) => {
      const candidate = this.requirePendingCandidate(input.candidateId);
      const measurement = this.readCandidateMeasurement(candidate.candidateId);
      const changed = candidate.changedPaths.length > 0;
      let verification: WorkflowCandidateVerificationRecord | undefined;
      if ("verificationId" in input && input.verificationId) {
        const row = this.database.prepare(
          "SELECT * FROM candidate_verifications WHERE verification_id = ?",
        ).get(input.verificationId) as SqlRow | undefined;
        if (!row) throw state(`Missing candidate verification ${input.verificationId}`);
        verification = candidateVerificationFromRow(row);
        if (verification.candidateId !== candidate.candidateId) {
          throw state("Candidate disposition verification belongs to another candidate");
        }
      }
      if (input.disposition === "accepted") {
        if (!changed) throw state("Unchanged candidate cannot be accepted");
        if (!verification || verification.status !== "passed") {
          throw state("Candidate acceptance requires exact passed verification");
        }
      }
      if (input.disposition === "discarded" && changed) {
        throw state("Only an unchanged candidate may be discarded");
      }
      if (measurement) {
        if (input.measurementId !== measurement.measurementId) {
          throw state("Pending candidate measurement requires its exact disposition evidence");
        }
      } else if (input.measurementId !== undefined) {
        throw state("Candidate disposition names an unavailable measurement");
      }
      if (input.operationId) {
        const operation = this.requireOperation(input.operationId);
        const expectedKind = input.disposition === "accepted" ? "accept" : input.disposition === "rejected" ? "reject" : undefined;
        if (!expectedKind || operation.kind !== expectedKind || operation.status !== "completed") {
          throw state(`Candidate ${input.disposition} disposition has an invalid operation`);
        }
      } else if (input.disposition === "accepted" || input.disposition === "rejected") {
        throw state(`Candidate ${input.disposition} disposition requires its durable operation`);
      }
      const reason = "reason" in input ? input.reason : undefined;
      const authorityHash = stableHash(candidateDispositionSemantic(
        candidate,
        input.disposition,
        reason,
        verification,
        measurement,
      ));
      this.database.prepare(`
        INSERT INTO candidate_dispositions(
          candidate_id, run_id, operation_id, disposition, authority_hash,
          verification_id, measurement_id, reason_json, disposed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        candidate.candidateId, run.runId, input.operationId ?? null, input.disposition, authorityHash,
        verification?.verificationId ?? null, measurement?.measurementId ?? null,
        reason ? json(reason) : null, input.at,
      );
      if (measurement) {
        this.database.prepare(`
          UPDATE candidate_measurements SET status = ?, finalized_at = ?
          WHERE measurement_id = ? AND status = 'pending'
        `).run(input.disposition === "accepted" ? "accepted" : "rejected", input.at, measurement.measurementId);
        this.finalizeMeasurementMetricState(
          measurement.measurementId,
          input.disposition === "accepted" ? "accepted" : "rejected",
          input.at,
        );
      }
      this.setRunRevisionOnly(run.revision, nextRevision, input.at);
      return {};
    });
    return this.readCandidate(input.candidateId)!;
  }

  recordCandidateApply(
    expectedRevision: number,
    apply: Omit<WorkflowCandidateApplyRecord, "runId">,
  ): WorkflowCandidateRecord {
    assertCandidateApplyRecord(apply);
    const existing = this.readCandidateApply(apply.candidateId);
    if (existing) {
      const proposed = { ...apply, runId: existing.runId };
      if (stableJson(existing) !== stableJson(proposed)) {
        throw state(`Candidate apply ${apply.candidateId} changed identity`);
      }
      return this.readCandidate(apply.candidateId)!;
    }
    this.mutate(expectedRevision, {
      type: "candidate-applied",
      operationId: apply.operationId,
      candidateId: apply.candidateId,
      payload: { receiptId: apply.receiptId, approvalId: apply.approvalId },
      at: apply.appliedAt,
    }, (run, nextRevision) => {
      const candidate = this.readCandidate(apply.candidateId);
      if (!candidate || candidate.state !== "accepted" || candidate.disposition?.disposition !== "accepted") {
        throw state("Apply requires an accepted, unapplied candidate");
      }
      const operation = this.requireOperation(apply.operationId);
      if (operation.kind !== "apply" || operation.status !== "completed") {
        throw state("Candidate apply receipt requires a completed apply operation");
      }
      const verificationRow = this.database.prepare(`
        SELECT verification.binding_hash FROM candidate_dispositions disposition
        JOIN candidate_verifications verification ON verification.verification_id = disposition.verification_id
        WHERE disposition.candidate_id = ?
      `).get(candidate.candidateId) as SqlRow | undefined;
      if (!verificationRow || requiredString(verificationRow, "binding_hash") !== apply.verificationBindingHash) {
        throw state("Apply verification differs from accepted candidate authority");
      }
      const preApply = this.readSubvolumeObject(apply.preApplyObjectId);
      const preApplyAction = preApply
        ? this.readSubvolumeAction(preApply.creationActionId)
        : undefined;
      if (!preApply || preApply.role !== "pre-apply"
        || preApply.lifecycle !== "retained"
        || !preApply.authority.readOnly
        || !preApplyAction
        || preApplyAction.ownerKind !== "apply"
        || preApplyAction.ownerId !== operation.operationId) {
        throw state("Apply lacks its exact pre-apply rollback object");
      }
      if (apply.authorityHash !== candidateApplyAuthority(candidate, { ...apply, runId: run.runId })) {
        throw state("Apply receipt authority differs from its candidate and approval binding");
      }
      this.database.prepare(`
        INSERT INTO candidate_applies(
          receipt_id, run_id, candidate_id, operation_id, approval_id,
          pre_apply_object_id, verification_binding_hash, authority_hash,
          applied_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        apply.receiptId, run.runId, candidate.candidateId, operation.operationId, apply.approvalId,
        apply.preApplyObjectId, apply.verificationBindingHash,
        apply.authorityHash, apply.appliedAt,
      );
      this.setRunRevisionOnly(run.revision, nextRevision, apply.appliedAt);
      return {};
    });
    return this.readCandidate(apply.candidateId)!;
  }

  private commitCallTransaction(
    input: CompleteWorkflowCallInput,
    join: CompleteWorkflowStructuralJoinInput | CompleteWorkflowStructuralFailureInput | undefined,
  ): WorkflowOperationRecord {
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      assertExpectedRevision(run.revision, input.expectedRevision);
      const operation = this.requireOperation(input.operationId);
      if (operation.status !== "running" && operation.status !== "waiting") {
        throw state(`Operation ${operation.path} is ${operation.status}`);
      }
      const scope = this.requireScope(operation.scopeId);
      const expectedPrevious = this.expectedPreviousCallKey(scope, operation.cursor);
      if (input.previousCallKey !== expectedPrevious) {
        throw state(`Operation ${operation.path} previous call key differs from its scope chain`);
      }
      if (operation.kind === "apply" && input.replayPolicy !== "never") {
        throw state("Apply calls must never be replayable");
      }
      if (input.outcome === "failure" && input.replayPolicy !== "never") {
        throw state("Failed calls must execute fresh during cross-run replay");
      }
      if (input.replay && (
        input.outcome !== "success"
        || input.replayPolicy === "never"
        || input.replay.sourceRunId === run.runId
        || input.replay.sourceCallKey !== input.callKey
      )) {
        throw state("Cross-run replay evidence does not retain an eligible source call key");
      }
      const terminalValue = input.outcome === "success" ? input.result! : input.failure!;
      if (operation.kind === "agent" && input.outcome === "success") {
        const result = input.result;
        if (
          !result
          || typeof result !== "object"
          || Array.isArray(result)
        ) {
          throw state("Agent completion lacks a structured result");
        }
        const handoffRow = this.database.prepare(
          "SELECT * FROM agent_handoffs WHERE operation_id = ?",
        ).get(operation.operationId) as SqlRow | undefined;
        if (!handoffRow) {
          throw state("Agent completion lacks its durable handoff");
        }
        const handoff = agentHandoffFromRow(handoffRow);
        if (
          stableHash((result as JsonObject).output)
            !== handoff.outputHash
          || (result as JsonObject).handoff !== handoff.handoff
        ) {
          throw state("Agent completion differs from its durable handoff");
        }
        const checkpoint = (result as JsonObject).checkpoint;
        if (checkpoint !== undefined) {
          if (
            !checkpoint
            || typeof checkpoint !== "object"
            || Array.isArray(checkpoint)
            || typeof (checkpoint as JsonObject).checkpointId !== "string"
          ) {
            throw state("Agent completion checkpoint is malformed");
          }
          const physical = this.database.prepare(`
            SELECT checkpoint_hash FROM physical_workspace_checkpoints
            WHERE checkpoint_id = ? AND owner_operation_id = ?
          `).get(
            (checkpoint as JsonObject).checkpointId,
            operation.operationId,
          ) as SqlRow | undefined;
          if (
            !physical
            || requiredString(physical, "checkpoint_hash")
              !== (checkpoint as JsonObject).checkpointHash
          ) {
            throw state(
              "Agent completion lacks its exact physical checkpoint",
            );
          }
        }
      }
      const settlement = this.readEffectSettlement(operation.operationId);
      if (settlement && (
        settlement.semanticKey !== input.semanticKey
        || settlement.outcome !== input.outcome
        || settlement.completionAuthority !== input.completionAuthority
        || settlement.replayPolicy !== input.replayPolicy
        || settlement.postWorkspaceCheckpointId !== input.postWorkspaceCheckpointId
        || stableHash(settlement.outcome === "success" ? settlement.result! : settlement.failure!)
          !== stableHash(terminalValue)
      )) {
        throw state(`Operation ${operation.path} differs from its durable effect settlement`);
      }
      const resultHash = stableHash(terminalValue);
      if (join) {
        const expectedJoinKey = workflowStructuralJoinKey({
          previousCallKey: input.previousCallKey,
          operation: workflowOperationIdentity(operation),
          semanticKey: input.semanticKey,
          policyHash: join.policyHash,
          outputOrder: join.outputOrder,
          lanes: join.lanes,
          ...(input.outcome === "success"
            ? { outcome: "success" as const, result: input.result! }
            : { outcome: "failure" as const, failure: input.failure! }),
        });
        if (input.callKey !== expectedJoinKey || join.joinKey !== expectedJoinKey) {
          throw state(`Structural join ${operation.path} has an invalid causal key`);
        }
      } else if (!input.replay) {
        const expectedCallKey = workflowFreshCallKey({
          runId: run.runId,
          previousCallKey: input.previousCallKey,
          operation: workflowOperationIdentity(operation),
          semanticKey: input.semanticKey,
          outcome: input.outcome,
          completionAuthority: input.completionAuthority,
          replayPolicy: input.replayPolicy,
          result: terminalValue,
        });
        if (input.callKey !== expectedCallKey) {
          throw state(`Operation ${operation.path} has an invalid fresh causal call key`);
        }
      }
      this.insertCallEvidence(run.runId, operation, input);
      if (join) this.insertStructuralJoin(operation, join);
      else if (STRUCTURAL_KINDS.has(operation.kind)) {
        throw state(`Structural operation ${operation.path} requires a structural join`);
      }
      if (!join && input.completionAuthority === "structural-join") {
        throw state("Non-structural call cannot use structural-join completion authority");
      }
      if (input.postWorkspaceCheckpointId) {
        const checkpoint = this.database.prepare(
          "SELECT operation_id FROM workspace_checkpoints WHERE checkpoint_id = ?",
        ).get(input.postWorkspaceCheckpointId) as SqlRow | undefined;
        if (!checkpoint || requiredString(checkpoint, "operation_id") !== operation.operationId) {
          throw state("Post-workspace checkpoint is not bound to this operation");
        }
      }
      this.database.prepare(`
        INSERT INTO scope_calls(
          operation_id, run_id, scope_id, cursor, previous_call_key, semantic_key, call_key,
          outcome, completion_authority, replay_policy, result_hash, post_workspace_checkpoint_id,
          source_run_id, source_operation_id, source_scope_path, source_cursor, source_call_key,
          committed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        operation.operationId, run.runId, scope.scopeId, operation.cursor, input.previousCallKey,
        input.semanticKey, input.callKey, input.outcome, input.completionAuthority, input.replayPolicy,
        resultHash, input.postWorkspaceCheckpointId ?? null,
        input.replay?.sourceRunId ?? null, input.replay?.sourceOperationId ?? null,
        input.replay?.sourceScopePath ?? null, input.replay?.sourceCursor ?? null,
        input.replay?.sourceCallKey ?? null, input.at,
      );
      const status = input.outcome === "success" ? "completed" : "failed";
      this.database.prepare(`
        UPDATE operations SET status = ?, result_present = ?, result_json = ?, failure_json = ?,
          call_key = ?, updated_at = ?, ended_at = ?
        WHERE operation_id = ? AND status IN ('running', 'waiting')
      `).run(
        status,
        input.outcome === "success" ? 1 : 0,
        input.outcome === "success" ? json(input.result!) : null,
        input.outcome === "failure" ? json(input.failure!) : null,
        input.callKey, input.at, input.at, operation.operationId,
      );
      const nextRevision = input.expectedRevision + 1;
      this.bumpRunRevision(input.expectedRevision, nextRevision, input.at,
        run.currentOperationId === operation.operationId ? null : run.currentOperationId ?? null);
      insertEvent(this.database, {
        runId: run.runId,
        sequence: nextRevision,
        revision: nextRevision,
        type: input.outcome === "success" ? "operation-completed" : "operation-failed",
        operationId: operation.operationId,
        scopeId: scope.scopeId,
        payload: {
          callKey: input.callKey,
          replayPolicy: input.replayPolicy,
          ...(join ? { structuralJoin: join.kind } : {}),
        },
        at: input.at,
      });
      this.database.exec("COMMIT");
      return this.readOperation(operation.operationId)!;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
  }

  private insertStructuralJoin(
    operation: WorkflowOperationRecord,
    input: CompleteWorkflowStructuralJoinInput | CompleteWorkflowStructuralFailureInput,
  ): void {
    if (operation.kind !== input.kind || input.callKey !== input.joinKey) {
      throw state(`Structural join identity differs from operation ${operation.path}`);
    }
    const children = this.listChildScopes(operation.operationId);
    if (children.length !== input.lanes.length) {
      throw state(`Structural join ${operation.path} does not settle every child scope`);
    }
    const byId = new Map(children.map((scope) => [scope.scopeId, scope]));
    const seenKeys = new Set<string>();
    for (let ordinal = 0; ordinal < input.lanes.length; ordinal++) {
      const lane = input.lanes[ordinal]!;
      const child = byId.get(lane.scopeId);
      if (!child || child.status === "active" || child.terminalKey !== lane.terminalKey
        || laneOutcome(child.status) !== lane.outcome) {
        throw state(`Structural join ${operation.path} has invalid lane ${lane.laneKey}`);
      }
      const expectedKey = child.laneKey ?? "candidate";
      if (lane.laneKey !== expectedKey || seenKeys.has(lane.laneKey)) {
        throw state(`Structural join ${operation.path} has duplicate or mismatched lane ${lane.laneKey}`);
      }
      seenKeys.add(lane.laneKey);
    }
    if (input.kind === "candidate" && !("failure" in input)) {
      const row = this.database.prepare(
        "SELECT body_scope_id FROM candidates WHERE operation_id = ?",
      ).get(operation.operationId) as SqlRow | undefined;
      if (!row || input.lanes.length !== 1
        || requiredString(row, "body_scope_id") !== input.lanes[0]!.scopeId) {
        throw state(`Candidate join ${operation.path} requires its exact frozen candidate authority`);
      }
    }
    if (input.outputOrder.length !== input.lanes.length
      || input.outputOrder.some((key, ordinal) => key !== input.lanes[ordinal]!.laneKey)) {
      throw state(`Structural join ${operation.path} output order differs from its lane order`);
    }
    this.database.prepare(`
      INSERT INTO structural_joins(
        operation_id, run_id, scope_id, cursor, kind, previous_call_key,
        policy_hash, output_order_json, join_key, committed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      operation.operationId, operation.runId, operation.scopeId, operation.cursor, input.kind,
      input.previousCallKey, input.policyHash, json(input.outputOrder), input.joinKey, input.at,
    );
    for (let ordinal = 0; ordinal < input.lanes.length; ordinal++) {
      const lane = input.lanes[ordinal]!;
      this.database.prepare(`
        INSERT INTO structural_join_lanes(
          operation_id, ordinal, lane_key, scope_id, terminal_key, outcome
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        operation.operationId, ordinal, lane.laneKey, lane.scopeId, lane.terminalKey, lane.outcome,
      );
    }
  }

  private insertCallEvidence(
    runId: string,
    operation: WorkflowOperationRecord,
    input: CompleteWorkflowCallInput,
  ): void {
    if (input.workspaceCheckpoint) {
      const checkpoint = input.workspaceCheckpoint;
      if (checkpoint.runId !== runId || checkpoint.operationId !== operation.operationId
        || checkpoint.checkpointId !== input.postWorkspaceCheckpointId) {
        throw state("Atomic workspace checkpoint differs from its completed operation");
      }
      const existing = this.readWorkspaceCheckpoint(checkpoint.checkpointId);
      if (existing) {
        if (stableJson(existing) !== stableJson(checkpoint)) {
          throw state(`Workspace checkpoint ${checkpoint.checkpointId} changed identity`);
        }
      } else {
        this.database.prepare(`
          INSERT INTO workspace_checkpoints(
            checkpoint_id, run_id, operation_id, workspace_id, source_epoch,
            source_object_id, mutation_head, checkpoint_object_id, lineage_hash,
            write_scope_hash, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          checkpoint.checkpointId, checkpoint.runId, checkpoint.operationId, checkpoint.workspaceId,
          checkpoint.sourceEpoch, checkpoint.sourceObjectId, checkpoint.mutationHead,
          checkpoint.checkpointObjectId, checkpoint.lineageHash ?? null,
          checkpoint.writeScopeHash ?? null, checkpoint.createdAt,
        );
        insertCheckpointPathStates(
          this.database,
          checkpoint.checkpointId,
          this.listWorkspacePathStates(checkpoint.workspaceId),
        );
      }
    }
    for (const link of input.artifacts ?? []) {
      const artifact = link.artifact;
      if (artifact.runId !== runId) throw state(`Artifact ${artifact.digest} belongs to another run`);
      const existing = this.readArtifact(artifact.digest);
      if (existing) {
        if (!sameArtifactIdentity(existing, artifact)) {
          throw state(`Artifact ${artifact.digest} changed identity`);
        }
      } else {
        this.database.prepare(`
          INSERT INTO artifacts(digest, run_id, kind, media_type, bytes, body_path, metadata_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          artifact.digest, artifact.runId, artifact.kind, artifact.mediaType, artifact.bytes,
          artifact.bodyPath, json(artifact.metadata), artifact.createdAt,
        );
      }
      this.database.prepare(`
        INSERT INTO operation_artifacts(operation_id, artifact_digest, role, name, ordinal)
        VALUES (?, ?, ?, ?, ?)
      `).run(operation.operationId, artifact.digest, link.role, link.name ?? null, link.ordinal);
    }
  }

  private applyControlRequest(
    run: WorkflowRunRecord,
    request: WorkflowControlRequestRecord,
    nextRevision: number,
    at: string,
  ): void {
    if (request.kind === "pause") {
      if (run.status !== "queued" && run.status !== "running") {
        throw state(`Workflow run is ${run.status}, not active`);
      }
      this.updateControlledRun(run, nextRevision, "paused", {
        category: "control", code: "paused", summary: "Paused by the primary session", retryable: true,
      }, at, run.currentOperationId ?? null);
      return;
    }
    if (request.kind === "resume") {
      if (run.status !== "paused") throw state(`Workflow run is ${run.status}, not paused`);
      if (this.listWaitingHumanInteractions().length) {
        throw state("Workflow run has an unresolved human interaction");
      }
      this.updateControlledRun(run, nextRevision, "queued", undefined, at, run.currentOperationId ?? null);
      return;
    }
    if (request.kind === "stop" || request.kind === "stop-effect") {
      if (TERMINAL_RUN_STATUSES.has(run.status)) throw state(`Workflow run is already ${run.status}`);
      if (request.kind === "stop-effect") {
        if (!request.targetId) throw state("Workflow stop-effect request lacks an operation");
        const operation = this.requireOperation(request.targetId);
        if (!new Set(["running", "waiting"]).has(operation.status)) {
          throw state(`Workflow operation ${operation.path} is ${operation.status}, not active`);
        }
      }
      const reason = {
        category: "control",
        code: request.kind,
        summary: request.kind === "stop" ? "Stopped by the primary session" : "Stopped with its selected active effect",
        retryable: false,
        ...(request.targetId ? { operationId: request.targetId } : {}),
      } as JsonObject;
      this.terminateCandidates(run.runId, "stopped", reason, at);
      this.terminateActiveExecution(run.runId, "stopped", reason, at);
      this.terminateActivePresentations(run.runId, at);
      this.updateControlledRun(run, nextRevision, "stopped", reason, at, null);
      return;
    }
    if (!request.targetId || !request.challengeHash) {
      throw state(`Workflow ${request.kind} request lacks target authority`);
    }
    const interaction = this.readHumanInteraction(request.targetId);
    if (!interaction || interaction.status !== "waiting" || interaction.challengeHash !== request.challengeHash) {
      throw state("Workflow human interaction challenge is stale");
    }
    const expectedKind = request.kind === "ask-response" ? "ask" : "apply";
    if (interaction.kind !== expectedKind) throw state("Workflow human interaction kind differs from its control request");
    if (request.kind === "ask-response" && request.value === undefined) {
      throw state("Workflow ask response is missing its value");
    }
    if (request.kind === "ask-response") {
      const responseSchema = interaction.request.responseSchema;
      if (!responseSchema || typeof responseSchema !== "object" || Array.isArray(responseSchema)) {
        throw corrupt("Workflow ask interaction lost its response schema");
      }
      let validate: ReturnType<Ajv["compile"]>;
      try { validate = new Ajv({ strict: true, allErrors: true }).compile(responseSchema as JsonSchema); }
      catch { throw corrupt("Workflow ask interaction has an invalid response schema"); }
      if (!validate(request.value)) {
        throw state(`Workflow ask response does not match its reviewed schema: ${new Ajv().errorsText(validate.errors).slice(0, 1_000)}`);
      }
    }
    const status = request.kind === "ask-response"
      ? "answered" : request.kind === "apply-approve" ? "approved" : "rejected";
    assertOneChange(this.database.prepare(`
      UPDATE human_interactions SET status = ?, response_json = ?, resolved_at = ?
      WHERE interaction_id = ? AND status = 'waiting'
    `).run(
      status,
      request.kind === "ask-response" ? json(request.value!) : null,
      at,
      interaction.interactionId,
    ), "workflow human interaction resolution");
    assertOneChange(this.database.prepare(`
      UPDATE operations SET status = 'running', updated_at = ?
      WHERE operation_id = ? AND status = 'waiting'
    `).run(at, interaction.operationId), "workflow resumed human operation");
    this.database.prepare(`
      UPDATE attempts SET status = 'running', updated_at = ?
      WHERE operation_id = ? AND status = 'waiting'
    `).run(at, interaction.operationId);
    this.updateControlledRun(
      run,
      nextRevision,
      "queued",
      undefined,
      at,
      interaction.operationId,
    );
  }

  private updateControlledRun(
    run: WorkflowRunRecord,
    nextRevision: number,
    status: WorkflowRunStatus,
    reason: JsonObject | undefined,
    at: string,
    currentOperationId: string | null,
  ): void {
    assertOneChange(this.database.prepare(`
      UPDATE runs SET status = ?, reason_json = ?, current_operation_id = ?, revision = ?,
        updated_at = ?, ended_at = CASE WHEN ? = 'stopped' THEN ? ELSE NULL END
      WHERE singleton = 1 AND revision = ?
    `).run(
      status, reason ? json(reason) : null, currentOperationId, nextRevision,
      at, status, at, run.revision,
    ), "workflow controlled run transition");
  }

  private mutate(
    expectedRevision: number,
    event: Omit<WorkflowRunEvent, "runId" | "sequence" | "revision">,
    body: (run: WorkflowRunRecord, nextRevision: number) => JsonObject,
  ): void {
    assertPositiveRevision(expectedRevision);
    assertIsoDate(event.at, "workflow event time");
    assertEventType(event.type);
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      assertExpectedRevision(run.revision, expectedRevision);
      const nextRevision = expectedRevision + 1;
      const payload = body(run, nextRevision);
      insertEvent(this.database, {
        runId: run.runId,
        sequence: nextRevision,
        revision: nextRevision,
        type: event.type,
        ...(event.operationId ? { operationId: event.operationId } : {}),
        ...(event.scopeId ? { scopeId: event.scopeId } : {}),
        ...(event.candidateId ? { candidateId: event.candidateId } : {}),
        payload: { ...event.payload, ...payload },
        at: event.at,
      });
      this.database.exec("COMMIT");
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
  }

  private transitionPresentation(
    expectedRevision: number,
    groupId: string,
    at: string,
    transition: (
      current: WorkflowPresentationGroupState,
    ) => WorkflowPresentationGroupState,
    event: (
      next: WorkflowPresentationGroupState,
    ) => { type: string; payload: JsonObject },
  ): WorkflowPresentationGroupState {
    assertPositiveRevision(expectedRevision);
    assertIdentifier(groupId, "workflow presentation group id");
    assertIsoDate(at, "workflow presentation transition time");
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      assertExpectedRevision(run.revision, expectedRevision);
      const current = this.readPresentationState(groupId);
      if (!current) {
        throw state(`Unknown workflow presentation group ${groupId}`);
      }
      const next = transition(current);
      if (next === current) {
        this.database.exec("COMMIT");
        return current;
      }
      if (run.status !== "running") {
        throw state(
          `Workflow presentation cannot change while run is ${run.status}`,
        );
      }
      this.persistPresentationState(current, next);
      const nextRevision = expectedRevision + 1;
      this.bumpRunRevision(
        expectedRevision,
        nextRevision,
        at,
        run.currentOperationId ?? null,
      );
      const description = event(next);
      insertEvent(this.database, {
        runId: run.runId,
        sequence: nextRevision,
        revision: nextRevision,
        type: description.type,
        payload: description.payload,
        at,
      });
      this.database.exec("COMMIT");
      return next;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
  }

  private persistPresentationState(
    current: WorkflowPresentationGroupState,
    next: WorkflowPresentationGroupState,
  ): void {
    if (current.groupId !== next.groupId
      || current.manifestHash !== next.manifestHash
      || current.items.length !== next.items.length) {
      throw state("Workflow presentation transition changed immutable identity");
    }
    assertOneChange(this.database.prepare(`
      UPDATE presentation_groups
      SET status = ?, settled_count = ?, active_ordinal = ?, next_ordinal = ?,
        updated_at = ?, ended_at = ?
      WHERE group_id = ?
    `).run(
      next.status,
      next.settledCount,
      next.activeOrdinal ?? null,
      next.nextOrdinal ?? null,
      next.updatedAt,
      next.endedAt ?? null,
      next.groupId,
    ), "workflow presentation group transition");
    for (let ordinal = 0; ordinal < next.items.length; ordinal++) {
      const before = current.items[ordinal]!;
      const after = next.items[ordinal]!;
      if (before.key !== after.key || before.label !== after.label
        || before.ordinal !== after.ordinal) {
        throw state("Workflow presentation transition changed item identity");
      }
      if (before.status === after.status
        && before.updatedAt === after.updatedAt
        && before.endedAt === after.endedAt) {
        continue;
      }
      assertOneChange(this.database.prepare(`
        UPDATE presentation_items
        SET status = ?, updated_at = ?, ended_at = ?
        WHERE group_id = ? AND ordinal = ?
      `).run(
        after.status,
        after.updatedAt,
        after.endedAt ?? null,
        next.groupId,
        ordinal,
      ), "workflow presentation item transition");
    }
  }

  private setRunRevisionOnly(expected: number, next: number, at: string): void {
    this.bumpRunRevision(expected, next, at, this.readRun().currentOperationId ?? null);
  }

  private terminateActivePresentations(runId: string, at: string): number {
    const groups = this.database.prepare(`
      SELECT group_id FROM presentation_groups
      WHERE run_id = ? AND status = 'active'
      ORDER BY created_at, group_id
    `).all(runId) as SqlRow[];
    for (const row of groups) {
      const groupId = requiredString(row, "group_id");
      this.database.prepare(`
        UPDATE presentation_items
        SET status = CASE status WHEN 'active' THEN 'failed' ELSE 'skipped' END,
          updated_at = ?, ended_at = ?
        WHERE group_id = ? AND status IN ('pending', 'active')
      `).run(at, at, groupId);
      assertOneChange(this.database.prepare(`
        UPDATE presentation_groups
        SET status = 'failed', settled_count = item_count,
          active_ordinal = NULL, next_ordinal = NULL,
          updated_at = ?, ended_at = ?
        WHERE group_id = ? AND status = 'active'
      `).run(at, at, groupId), "workflow terminal presentation group");
    }
    return groups.length;
  }

  private bumpRunRevision(
    expected: number,
    next: number,
    at: string,
    currentOperationId: string | null,
  ): void {
    const changed = this.database.prepare(`
      UPDATE runs SET revision = ?, updated_at = ?, current_operation_id = ?
      WHERE singleton = 1 AND revision = ?
    `).run(next, at, currentOperationId, expected);
    assertOneChange(changed, "workflow run revision");
  }

  private finishSuccessfulCandidates(runId: string, at: string): number {
    const pending = (this.database.prepare(`
      SELECT candidate.candidate_id,
        (SELECT count(*) FROM candidate_path_states path WHERE path.candidate_id = candidate.candidate_id) AS changed
      FROM candidates candidate
      LEFT JOIN candidate_dispositions disposition ON disposition.candidate_id = candidate.candidate_id
      WHERE candidate.run_id = ? AND disposition.candidate_id IS NULL
      ORDER BY candidate.frozen_at, candidate.candidate_id
    `).all(runId) as SqlRow[]);
    const changed = pending.filter((row) => requiredNumber(row, "changed") > 0);
    if (changed.length > 0) {
      throw state(`Successful workflow completion has ${changed.length} undisposed nonempty candidate(s)`);
    }
    for (const row of pending) {
      const candidateId = requiredString(row, "candidate_id");
      this.insertSystemDisposition(candidateId, "discarded", {
        category: "workflow",
        code: "unchanged-candidate",
        summary: "Unchanged candidate discarded at successful workflow completion",
        retryable: false,
      }, at);
    }
    const mutable = requiredNumber(this.database.prepare(
      "SELECT count(*) AS value FROM candidate_workspaces WHERE run_id = ? AND state IN ('planned', 'mutable')",
    ).get(runId) as SqlRow, "value");
    if (mutable > 0) throw state("Successful workflow completion has unfinished candidate workspaces");
    return pending.length;
  }

  private terminateCandidates(runId: string, status: "failed" | "stopped", reason: JsonObject, at: string): number {
    const mutable = this.database.prepare(`
      SELECT workspace_id FROM candidate_workspaces
      WHERE run_id = ? AND state IN ('planned', 'mutable') ORDER BY workspace_id
    `).all(runId) as SqlRow[];
    for (const row of mutable) {
      this.database.prepare(`
        UPDATE candidate_workspaces SET state = 'abandoned', failure_json = ?, ended_at = ?
        WHERE workspace_id = ? AND state IN ('planned', 'mutable')
      `).run(json(reason), at, requiredString(row, "workspace_id"));
      this.database.prepare(`
        UPDATE workspace_epochs
        SET state = 'abandoned', failure_json = ?, ended_at = ?
        WHERE workspace_id = ? AND state = 'active'
      `).run(json(reason), at, requiredString(row, "workspace_id"));
    }
    const pending = this.database.prepare(`
      SELECT candidate.candidate_id FROM candidates candidate
      LEFT JOIN candidate_dispositions disposition ON disposition.candidate_id = candidate.candidate_id
      WHERE candidate.run_id = ? AND disposition.candidate_id IS NULL
      ORDER BY candidate.frozen_at, candidate.candidate_id
    `).all(runId) as SqlRow[];
    for (const row of pending) {
      this.insertSystemDisposition(requiredString(row, "candidate_id"), "abandoned", {
        ...reason,
        termination: status,
      }, at);
    }
    return mutable.length + pending.length;
  }

  private insertSystemDisposition(
    candidateId: string,
    disposition: "discarded" | "abandoned",
    reason: JsonObject,
    at: string,
  ): void {
    const candidate = this.readCandidate(candidateId);
    if (!candidate || candidate.state !== "pending") throw state(`Candidate ${candidateId} is not pending`);
    const measurement = this.readCandidateMeasurement(candidateId);
    const semantic = candidateDispositionSemantic(candidate, disposition, reason, undefined, measurement);
    this.database.prepare(`
      INSERT INTO candidate_dispositions(
        candidate_id, run_id, disposition, authority_hash, measurement_id, reason_json, disposed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      candidateId, candidate.runId, disposition, stableHash(semantic),
      measurement?.measurementId ?? null, json(reason), at,
    );
    if (measurement) {
      this.database.prepare(`
        UPDATE candidate_measurements SET status = 'rejected', finalized_at = ?
        WHERE measurement_id = ? AND status = 'pending'
      `).run(at, measurement.measurementId);
      this.finalizeMeasurementMetricState(measurement.measurementId, "rejected", at);
    }
  }

  private finalizeMeasurementMetricState(
    measurementId: string,
    disposition: "accepted" | "rejected",
    at: string,
  ): void {
    const measurement = this.readMeasurement(measurementId);
    if (!measurement) return; // Pre-metric test evidence has no full measurement cohort.
    const metricSet = this.readMetricSet(measurement.metricSetId);
    if (!metricSet) throw state(`Workflow measurement ${measurementId} lost its metric set`);
    const states = applyMetricDispositionToSnapshot(metricSet.states, measurement.delta, disposition);
    this.database.prepare(`
      UPDATE metric_sets SET states_json = ?, state_hash = ?, updated_at = ? WHERE metric_set_id = ?
    `).run(json(states as unknown as JsonValue), stableHash(states), at, metricSet.metricSetId);
  }

  private terminateActiveExecution(
    runId: string,
    status: "failed" | "stopped",
    reason: JsonObject | undefined,
    at: string,
  ): void {
    this.database.prepare(`
      UPDATE operations SET status = ?, updated_at = ?, ended_at = ?
      WHERE run_id = ? AND status IN ('running', 'waiting')
    `).run(status === "failed" ? "cancelled" : "stopped", at, at, runId);
    this.database.prepare(`
      UPDATE attempts SET status = ?, updated_at = ?, ended_at = ?
      WHERE run_id = ? AND status IN ('running', 'waiting')
    `).run(status === "failed" ? "cancelled" : "stopped", at, at, runId);
    const scopes = this.database.prepare(
      "SELECT scope_id, seed_key FROM scopes WHERE run_id = ? AND status = 'active' ORDER BY path",
    ).all(runId) as SqlRow[];
    for (const row of scopes) {
      const scopeId = requiredString(row, "scope_id");
      const last = this.database.prepare(
        "SELECT call_key FROM scope_calls WHERE scope_id = ? ORDER BY cursor DESC LIMIT 1",
      ).get(scopeId) as SqlRow | undefined;
      const previous = last ? requiredString(last, "call_key") : requiredString(row, "seed_key");
      const failure = reason ?? {
        category: "workflow",
        code: status,
        summary: `Workflow ${status}`,
        retryable: false,
      };
      const terminal = stableHash({ kind: "scope-termination", previous, status, failure });
      this.database.prepare(`
        UPDATE scopes SET status = 'cancelled', terminal_key = ?, failure_json = ?, ended_at = ?
        WHERE scope_id = ? AND status = 'active'
      `).run(terminal, json(failure), at, scopeId);
    }
  }

  private requireScope(scopeId: string): WorkflowScopeRecord {
    const scope = this.readScope(scopeId);
    if (!scope) throw state(`Missing workflow scope ${scopeId}`);
    return scope;
  }

  private requireOperation(operationId: string): WorkflowOperationRecord {
    const operation = this.readOperation(operationId);
    if (!operation) throw state(`Missing workflow operation ${operationId}`);
    return operation;
  }

  private requireArtifact(digest: string): WorkflowArtifactRecord {
    const artifact = this.readArtifact(digest);
    if (!artifact) throw state(`Missing workflow artifact ${digest}`);
    return artifact;
  }

  private requireCandidateWorkspace(workspaceId: string): WorkflowCandidateWorkspaceRecord {
    const workspace = this.readCandidateWorkspace(workspaceId);
    if (!workspace) throw state(`Missing workflow candidate workspace ${workspaceId}`);
    return workspace;
  }

  private requirePendingCandidate(candidateId: string): WorkflowCandidateRecord {
    const candidate = this.readCandidate(candidateId);
    if (!candidate) throw state(`Missing workflow candidate ${candidateId}`);
    if (candidate.state !== "pending") throw state(`Candidate ${candidateId} is ${candidate.state}`);
    return candidate;
  }

  private assertBasicWritableIdentity(): void {
    const run = this.readRun();
    const root = this.readScope(run.rootScopeId);
    if (!root || root.kind !== "root" || root.path !== "run") throw corrupt("Workflow database root is corrupt");
  }
}

export type WorkflowProposalDatabaseFaultPoint =
  | "after-managed-project"
  | "after-transition-reservation"
  | "after-artifact-registration"
  | "after-command-attempt"
  | "after-state-records"
  | "after-inventory-index"
  | "after-lineage-advance"
  | "after-workflow-settlement"
  | "after-live-application"
  | "after-message-delivery"
  | "after-curation-tool"
  | "after-recovery"
  | "before-commit";

export interface WorkflowProposalDatabaseOpenOptions {
  busyTimeoutMs?: number;
  faultInjector?: (point: WorkflowProposalDatabaseFaultPoint) => void;
}

export interface WorkflowProposalDatabaseReadOnlyOptions
extends WorkflowProposalDatabaseOpenOptions {
  artifactRoot?: string;
}

export interface CreateWorkflowProposalDatabaseOptions
  extends WorkflowProposalDatabaseOpenOptions {
  createdAt?: string;
  /** The unpublished caller will checkpoint and publish this database. */
  deferredDurability?: boolean;
}

export interface RegisterWorkflowManagedProjectInput {
  projectId: string;
  initialSource: ProposalTransitionReservation["source"];
  registeredAt: string;
}

export interface ListWorkflowProposalInventoryOptions {
  afterOrdinal?: number;
  limit?: number;
  prefix?: string;
  operation?: "create" | "delete" | "replace";
  protected?: boolean;
}

export class WorkflowProposalDatabaseFormatError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkflowProposalDatabaseFormatError";
  }
}

export class WorkflowProposalStorageExhaustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowProposalStorageExhaustedError";
  }
}

type ProposalStateRecordFamily =
  | "status-transition"
  | "object-receipt"
  | "message"
  | "selection"
  | "selection-objects"
  | "publication-manifest"
  | "publication-receipt"
  | "final-inspection"
  | "verification"
  | "process-absence"
  | "acknowledgement"
  | "failure"
  | "committed-command";

export class WorkflowProposalDatabaseStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowProposalDatabaseStateError";
  }
}

export class WorkflowProposalMutationPausedError
extends WorkflowProposalDatabaseStateError {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowProposalMutationPausedError";
  }
}

export class WorkflowProposalDatabaseCorruptionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkflowProposalDatabaseCorruptionError";
  }
}

/**
 * The clean proposal semantic spine.
 *
 * This store intentionally does not open or migrate WorkflowRunDatabase
 * files. It persists only managed accepted lineage and the executable
 * proposal state machine. Large O/H bodies are content-addressed files; only
 * bounded pagination indexes enter SQLite.
 */
export class WorkflowProposalDatabase implements Disposable {
  readonly databasePath: string;
  readonly artifactRoot: string;
  private closed = false;

  private constructor(
    private readonly proposalDatabase: DatabaseSync,
    databasePath: string,
    private readonly options: WorkflowProposalDatabaseOpenOptions,
    artifactRoot?: string,
  ) {
    this.databasePath = path.resolve(databasePath);
    this.artifactRoot = path.resolve(
      artifactRoot ?? `${this.databasePath}.artifacts`,
    );
  }

  static create(
    databasePathInput: string,
    options: CreateWorkflowProposalDatabaseOptions = {},
  ): WorkflowProposalDatabase {
    const databasePath = path.resolve(databasePathInput);
    const createdAt = options.createdAt ?? new Date().toISOString();
    assertIsoDate(createdAt, "proposal database creation time");
    let placeholder: number | undefined;
    let database: DatabaseSync | undefined;
    let ownsPath = false;
    try {
      placeholder = fs.openSync(databasePath, "wx", 0o600);
      ownsPath = true;
      fs.closeSync(placeholder);
      placeholder = undefined;
      const opened = openProposalConnection(
        databasePath,
        false,
        options,
        true,
      );
      database = opened;
      configureNewConnection(
        opened,
        options.deferredDurability ? "OFF" : "FULL",
      );
      opened.exec("BEGIN IMMEDIATE");
      try {
        opened.exec(WORKFLOW_PROPOSAL_DATABASE_SQL);
        opened.prepare(`
          INSERT INTO proposal_database_metadata(
            singleton, format, format_version, policy_hash,
            curation_policy_hash, settlement_policy_hash,
            live_apply_policy_hash, created_at
          ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          WORKFLOW_PROPOSAL_DATABASE_FORMAT,
          WORKFLOW_PROPOSAL_DATABASE_FORMAT_VERSION,
          PROPOSAL_HANDOFF_POLICY_HASH,
          PROPOSAL_CURATION_POLICY_HASH,
          PROPOSAL_SETTLEMENT_POLICY_HASH,
          PROPOSAL_LIVE_APPLY_POLICY_HASH,
          createdAt,
        );
        opened.exec("COMMIT");
      } catch (error) {
        try { opened.exec("ROLLBACK"); } catch { /* preserve original */ }
        throw error;
      }
      const result = new WorkflowProposalDatabase(opened, databasePath, options);
      result.assertFormat();
      return result;
    } catch (error) {
      if (placeholder !== undefined) fs.closeSync(placeholder);
      database?.close();
      if (ownsPath) removeDatabaseFiles(databasePath);
      throw error;
    }
  }

  static open(
    databasePathInput: string,
    options: WorkflowProposalDatabaseOpenOptions = {},
  ): WorkflowProposalDatabase {
    const databasePath = checkedProposalDatabasePath(databasePathInput);
    const database = openProposalConnection(databasePath, false, options);
    const result = new WorkflowProposalDatabase(database, databasePath, options);
    try {
      result.assertFormat();
      return result;
    } catch (error) {
      result.close();
      throw error;
    }
  }

  static openReadOnly(
    databasePathInput: string,
    options: WorkflowProposalDatabaseReadOnlyOptions = {},
  ): WorkflowProposalDatabase {
    const databasePath = checkedProposalDatabasePath(databasePathInput);
    const database = openProposalConnection(databasePath, true, options);
    const result = new WorkflowProposalDatabase(
      database,
      databasePath,
      options,
      options.artifactRoot,
    );
    try {
      result.assertFormat();
      return result;
    } catch (error) {
      result.close();
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.proposalDatabase.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  checkpointForHandoff(): void {
    this.assertOpen();
    const result = this.proposalDatabase.prepare(
      "PRAGMA wal_checkpoint(TRUNCATE)",
    ).get() as SqlRow;
    if (
      requiredNumber(result, "busy") !== 0
      || requiredNumber(result, "log") !== 0
      || requiredNumber(result, "checkpointed") !== 0
    ) {
      throw new WorkflowProposalDatabaseStateError(
        "Proposal database could not checkpoint for handoff",
      );
    }
  }

  registerManagedProject(
    input: RegisterWorkflowManagedProjectInput,
  ): WorkflowManagedProjectRecord {
    this.assertOpen();
    assertProposalDatabaseProjectId(input.projectId);
    assertIsoDate(input.registeredAt, "managed-project registration time");
    const initialSource = normalizeProposalDatabaseSource(input.initialSource);
    const project = createManagedProjectRecord({
      projectId: input.projectId,
      initialSource,
      registeredAt: input.registeredAt,
    });
    const accepted = createInitialAcceptedLineage(project);
    return this.proposalTransaction(() => {
      const existing = this.readManagedProject(project.projectId);
      if (existing) {
        if (stableJson(existing) !== stableJson(project)) {
          throw proposalState(
            `Managed project ${project.projectId} changed identity`,
          );
        }
        return existing;
      }
      this.proposalDatabase.prepare(`
        INSERT INTO managed_projects(
          project_id, policy_hash, initial_object_id, project_hash,
          record_json, registered_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        project.projectId,
        project.policyHash,
        project.initialSource.objectId,
        project.projectHash,
        proposalJson(project),
        project.registeredAt,
      );
      insertAcceptedLineage(this.proposalDatabase, accepted, true);
      this.fault("after-managed-project");
      return project;
    });
  }

  readManagedProject(projectId: string): WorkflowManagedProjectRecord | undefined {
    this.assertOpen();
    assertProposalDatabaseProjectId(projectId);
    const row = this.proposalDatabase.prepare(
      "SELECT * FROM managed_projects WHERE project_id = ?",
    ).get(projectId) as SqlRow | undefined;
    return row ? managedProjectFromProposalRow(row) : undefined;
  }

  listManagedProjects(): WorkflowManagedProjectRecord[] {
    this.assertOpen();
    return (this.proposalDatabase.prepare(
      "SELECT * FROM managed_projects ORDER BY registered_at, project_id",
    ).all() as SqlRow[]).map(managedProjectFromProposalRow);
  }

  readAcceptedLineage(
    projectId: string,
  ): WorkflowAcceptedLineageRecord | undefined {
    this.assertOpen();
    assertProposalDatabaseProjectId(projectId);
    const row = this.proposalDatabase.prepare(
      "SELECT * FROM accepted_lineages WHERE project_id = ?",
    ).get(projectId) as SqlRow | undefined;
    return row ? acceptedLineageFromProposalRow(row) : undefined;
  }

  listAcceptedLineageHistory(
    projectId: string,
  ): WorkflowAcceptedLineageRecord[] {
    this.assertOpen();
    assertProposalDatabaseProjectId(projectId);
    return (this.proposalDatabase.prepare(`
      SELECT * FROM accepted_lineage_history
      WHERE project_id = ? ORDER BY revision
    `).all(projectId) as SqlRow[]).map(acceptedLineageFromProposalRow);
  }

  reserveProposalTransition(
    input: ProposalTransitionReservation,
  ): ProposalTransitionState {
    this.assertOpen();
    const reservation = normalizeProposalTransitionReservation(input);
    if (reservation.policyHash !== PROPOSAL_HANDOFF_POLICY_HASH) {
      throw proposalState("Proposal reservation uses another policy");
    }
    const initial = createProposalTransitionState(reservation);
    return this.proposalTransaction(() => {
      const existing = this.readProposalTransition(reservation.transitionId);
      if (existing) {
        if (stableJson(existing.reservation) !== stableJson(reservation)) {
          throw proposalState(
            `Proposal transition ${reservation.transitionId} changed reservation identity`,
          );
        }
        return existing;
      }
      const project = this.readManagedProject(reservation.projectId);
      const accepted = this.readAcceptedLineage(reservation.projectId);
      if (!project || !accepted) {
        throw proposalState(
          `Proposal project ${reservation.projectId} is not managed`,
        );
      }
      assertReservationSourceIsCurrent(reservation, accepted);
      this.assertProposalMutationLane(accepted);
      const active = this.proposalDatabase.prepare(`
        SELECT transition_id, status FROM proposal_transitions
        WHERE project_id = ? AND status IN (
          'preparing', 'proposal-ready', 'curating', 'physical-ready'
        ) LIMIT 1
      `).get(reservation.projectId) as SqlRow | undefined;
      if (active) {
        throw new WorkflowProposalMutationPausedError(
          `Mutation epoch ${requiredString(active, "transition_id")} is ${
            requiredString(active, "status")
          }; project mutation is serialized`,
        );
      }
      this.assertProposalStorageAdmission(
        reservation.projectId,
        reservation.reservedAt,
      );
      this.proposalDatabase.prepare(`
        INSERT INTO proposal_transitions(
          transition_id, project_id, status, semantic_revision, policy_hash,
          reservation_hash, reservation_json, state_hash,
          reserved_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        reservation.transitionId,
        reservation.projectId,
        initial.status,
        initial.revision,
        reservation.policyHash,
        reservation.reservationHash,
        proposalJson(reservation),
        initial.stateHash,
        reservation.reservedAt,
        reservation.reservedAt,
      );
      insertProposalObjectBinding(
        this.proposalDatabase,
        reservation.writableObject,
        reservation.reservedAt,
      );
      insertProposalObjectBinding(
        this.proposalDatabase,
        reservation.proposalObject,
        reservation.reservedAt,
      );
      insertProposalStateRecord(
        this.proposalDatabase,
        reservation.transitionId,
        "status-transition",
        0,
        initial.transitions[0]!,
        initial.transitions[0]!.transitionHash,
        reservation.reservedAt,
      );
      this.fault("after-transition-reservation");
      return initial;
    });
  }

  readProposalTransition(
    transitionId: string,
  ): ProposalTransitionState | undefined {
    this.assertOpen();
    assertProposalDatabaseTransitionId(transitionId);
    const row = this.proposalDatabase.prepare(
      "SELECT * FROM proposal_transitions WHERE transition_id = ?",
    ).get(transitionId) as SqlRow | undefined;
    return row ? this.proposalStateFromRow(row) : undefined;
  }

  listProposalTransitions(options: {
    projectId?: string;
    limit?: number;
  } = {}): ProposalTransitionState[] {
    this.assertOpen();
    const limit = proposalPageLimit(options.limit);
    if (options.projectId) {
      assertProposalDatabaseProjectId(options.projectId);
      return (this.proposalDatabase.prepare(`
        SELECT * FROM proposal_transitions
        WHERE project_id = ?
        ORDER BY reserved_at, transition_id LIMIT ?
      `).all(options.projectId, limit) as SqlRow[])
        .map(row => this.proposalStateFromRow(row));
    }
    return (this.proposalDatabase.prepare(`
      SELECT * FROM proposal_transitions
      ORDER BY reserved_at, transition_id LIMIT ?
    `).all(limit) as SqlRow[]).map(row => this.proposalStateFromRow(row));
  }

  readProposalTransitionSummary(
    transitionId: string,
  ): WorkflowProposalTransitionSummary | undefined {
    const state = this.readProposalTransition(transitionId);
    if (!state) return undefined;
    return {
      reservation: state.reservation,
      status: state.status,
      revision: state.revision,
      stateHash: state.stateHash,
      inventoryHash: state.inventory?.inventoryHash ?? null,
      protectedSetHash: state.protectedSet?.protectedSetHash ?? null,
      currentSelection: state.selections.at(-1) ?? null,
    };
  }

  stageProposalInventoryArtifacts(
    input: WorkflowProposalInventoryArtifactInput,
  ): WorkflowProposalInventoryArtifacts {
    this.assertOpen();
    assertIsoDate(input.createdAt, "proposal inventory artifact time");
    const inventory = normalizeProposalObservedInventory(input.inventory);
    const protectedSet = normalizeProposalProtectedSet(
      input.protectedSet,
      inventory,
    );
    const inventoryArtifact = this.writeProposalArtifact(
      "observed-inventory",
      inventory,
      input.createdAt,
    );
    const protectedArtifact = this.writeProposalArtifact(
      "protected-set",
      protectedSet,
      input.createdAt,
    );
    return this.proposalTransaction(() => {
      this.insertProposalArtifact(inventoryArtifact);
      this.insertProposalArtifact(protectedArtifact);
      this.fault("after-artifact-registration");
      return {
        inventory: inventoryArtifact,
        protectedSet: protectedArtifact,
      };
    });
  }

  applyProposalCommand(
    input: WorkflowProposalCommandInput,
  ): WorkflowProposalCommandApplication {
    this.assertOpen();
    const attempt = normalizeProposalCommandAttempt(input.attempt);
    if (attempt.command.kind === "settle") {
      throw proposalState(
        "Proposal settlement requires the atomic settlement boundary",
      );
    }
    return this.proposalTransaction(() => {
      const current = this.readProposalTransition(
        attempt.command.transitionId,
      );
      if (!current) {
        throw proposalState(
          `Unknown proposal transition ${attempt.command.transitionId}`,
        );
      }
      const reduced = reduceProposalTransition(current, attempt);
      if (
        reduced.attempt.outcome === "applied"
        && !reduced.replayedAttempt
        && attempt.command.kind === "record-inventory"
      ) {
        this.assertInventoryArtifacts(
          attempt.command.payload.inventory,
          attempt.command.payload.protectedSet,
          input.inventoryArtifacts,
        );
      } else if (
        input.inventoryArtifacts
        && attempt.command.kind !== "record-inventory"
      ) {
        throw new TypeError(
          "Proposal inventory artifacts accompany a non-inventory command",
        );
      }
      if (!reduced.replayedAttempt) {
        this.persistProposalReduction(
          current,
          reduced.state,
          attempt,
          reduced.attempt,
          input.inventoryArtifacts,
        );
      }
      return reduced;
    });
  }

  settleProposalTransition(
    input: WorkflowProposalSettlementInput,
  ): WorkflowProposalSettlementApplication {
    this.assertOpen();
    const attempt = normalizeProposalCommandAttempt(input.attempt);
    if (attempt.command.kind !== "settle") {
      throw new TypeError("Atomic proposal settlement requires a settle command");
    }
    const storage = normalizeWorkflowProposalStorageObservation(input.storage);
    if (storage.exhausted) {
      throw new WorkflowProposalStorageExhaustedError(
        `Proposal settlement reserve is unavailable: ${storage.availableBytes} bytes`,
      );
    }
    if (storage.observedAt > attempt.attemptedAt) {
      throw new TypeError(
        "Proposal settlement predates its storage observation",
      );
    }
    return this.proposalTransaction(() => {
      const current = this.readProposalTransition(
        attempt.command.transitionId,
      );
      if (!current) {
        throw proposalState(
          `Unknown proposal transition ${attempt.command.transitionId}`,
        );
      }
      const acceptedSource =
        normalizeWorkflowProposalAcceptedObjectObservation(
          input.acceptedSource,
        );
      const acceptedLineage = this.readAcceptedLineage(
        current.reservation.projectId,
      );
      if (
        !acceptedLineage
        || acceptedSource.projectId !== acceptedLineage.projectId
        || acceptedSource.objectId !== acceptedLineage.acceptedObjectId
        || !acceptedSource.exists
        || acceptedSource.readOnly !== true
        || acceptedSource.receiptHash
          !== acceptedLineage.acceptedObjectReceiptHash
        || acceptedSource.authorityHash
          !== acceptedLineage.acceptedAuthorityHash
      ) {
        throw proposalState(
          "Atomic settlement source Q is missing or changed identity",
        );
      }
      const existing = this.readProposalWorkflowSettlement(
        current.reservation.transitionId,
      );
      if (existing) {
        const prior = this.listProposalCommandAttempts(
          current.reservation.transitionId,
          { kind: "settle", limit: 1_024 },
        ).find(entry =>
          entry.attempt.command.commandId === attempt.command.commandId);
        if (
          !prior
          || prior.attempt.command.commandHash !== attempt.command.commandHash
          || prior.attempt.attemptId !== attempt.attemptId
        ) {
          throw proposalState(
            "Successful proposal settlement cannot be replayed with changed identity",
          );
        }
        return {
          application: {
            state: current,
            attempt: prior.result,
            replayedAttempt: true,
          },
          workflowSettlement: existing,
        };
      }
      const recovery = classifyProposalRecovery({
        state: current,
        physicalObjects: input.physicalObjects,
        classifiedAt: attempt.attemptedAt,
      });
      if (recovery.classification !== "resume-settlement") {
        throw proposalState(
          `Atomic settlement physical precondition is ${recovery.classification}`,
        );
      }
      const publishedArtifacts = normalizePublishedArtifactsForSettlement(
        input.publishedArtifacts,
        current,
      );
      const acceptedBefore = this.readAcceptedLineage(
        current.reservation.projectId,
      );
      if (!acceptedBefore) {
        throw proposalCorrupt("Proposal settlement lost prior accepted lineage");
      }
      const reduced = reduceProposalTransition(current, attempt);
      if (
        reduced.replayedAttempt
        || reduced.attempt.outcome !== "applied"
        || reduced.state.status !== "accepted"
        || !reduced.state.settlement
      ) {
        throw proposalState(
          `Atomic proposal settlement was ${reduced.attempt.outcome}`,
        );
      }
      this.persistProposalReduction(
        current,
        reduced.state,
        attempt,
        reduced.attempt,
        undefined,
      );
      const workflowSettlement = this.createWorkflowSettlementRecord({
        previous: current,
        accepted: reduced.state,
        acceptedBefore,
        publishedArtifacts,
      });
      this.insertProposalPublishedArtifacts(
        publishedArtifacts,
        workflowSettlement.settledAt,
      );
      this.insertProposalWorkflowSettlement(workflowSettlement);
      this.insertProposalStorageObservation(storage);
      this.fault("after-workflow-settlement");
      return {
        application: reduced,
        workflowSettlement,
      };
    });
  }

  readProposalWorkflowSettlement(
    transitionId: string,
  ): WorkflowProposalWorkflowSettlementRecord | undefined {
    this.assertOpen();
    assertProposalDatabaseTransitionId(transitionId);
    const row = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_workflow_settlements WHERE transition_id = ?
    `).get(transitionId) as SqlRow | undefined;
    if (!row) return undefined;
    const record = normalizeWorkflowProposalWorkflowSettlement(
      parseProposalRowJson(
        row,
        "record_json",
        "successful proposal settlement",
      ),
    );
    if (
      record.workflowSettlementId
        !== requiredString(row, "workflow_settlement_id")
      || record.projectId !== requiredString(row, "project_id")
      || record.acceptedObjectId
        !== requiredString(row, "accepted_object_id")
      || record.settlementHash !== requiredString(row, "settlement_hash")
      || record.settledAt !== requiredString(row, "settled_at")
    ) {
      throw proposalCorrupt(
        `Successful proposal settlement ${transitionId} differs from its index`,
      );
    }
    const state = this.readProposalTransition(transitionId);
    if (
      !state
      || state.status !== "accepted"
      || state.stateHash !== record.acceptedStateHash
      || state.settlement?.settlementHash
        !== record.proposalSettlementHash
      || state.settlement?.acceptedObjectId !== record.acceptedObjectId
      || state.inventory?.inventoryHash !== record.inventoryHash
      || state.protectedSet?.protectedSetHash !== record.protectedSetHash
      || state.selections.at(-1)?.selectionHash !== record.selectionHash
      || state.verifications.find(entry =>
        entry.selectionId === record.selectionId)?.profileHash
          !== record.verificationProfileHash
      || state.acknowledgements.find(entry =>
        entry.acknowledgementHash === record.acknowledgementHash)
          ?.disposition !== "acknowledge"
    ) {
      throw proposalCorrupt(
        `Successful proposal settlement ${transitionId} lost exact evidence`,
      );
    }
    return record;
  }

  readProposalPublishedArtifacts(
    transitionId: string,
  ): ProposalPublishedArtifacts | undefined {
    this.assertOpen();
    assertProposalDatabaseTransitionId(transitionId);
    const row = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_published_artifacts WHERE transition_id = ?
    `).get(transitionId) as SqlRow | undefined;
    if (!row) return undefined;
    const state = this.readProposalTransition(transitionId);
    if (!state) {
      throw proposalCorrupt(
        `Published artifacts ${transitionId} lost their transition`,
      );
    }
    const record = normalizePublishedArtifactsForSettlement(
      parseProposalRowJson(
        row,
        "record_json",
        "settled published artifacts",
      ) as ProposalPublishedArtifacts,
      state,
    );
    if (
      record.selectionId !== requiredString(row, "selection_id")
      || record.publicationHash !== requiredString(row, "publication_hash")
      || requiredString(row, "settled_at")
        !== state.settlement?.settledAt
    ) {
      throw proposalCorrupt(
        `Published artifacts ${transitionId} differ from their index`,
      );
    }
    return record;
  }

  ensureProposalLiveApplication(
    input: WorkflowProposalLiveApplicationInput,
  ): WorkflowProposalLiveApplicationRecord {
    this.assertOpen();
    assertProposalDatabaseTransitionId(input.transitionId);
    const state = this.readProposalTransition(input.transitionId);
    if (!state || state.status !== "accepted" || !state.settlement) {
      throw proposalState(
        "Live application requires one accepted proposal transition",
      );
    }
    const workflowSettlement = this.readProposalWorkflowSettlement(
      input.transitionId,
    );
    const accepted = this.readAcceptedLineage(
      state.reservation.projectId,
    );
    const selection = state.selections.at(-1);
    const manifest = selection
      ? state.publicationManifests.find(entry =>
          entry.selectionId === selection.selectionId)
      : undefined;
    const finalReceipt = state.objectReceipts.find(entry =>
      entry.objectId === input.finalObjectId);
    if (
      !workflowSettlement
      || !accepted
      || accepted.sourceTransitionId !== input.transitionId
      || accepted.lineageHash !== input.acceptedLineageHash
      || accepted.acceptedObjectId !== input.finalObjectId
      || accepted.acceptedObjectReceiptHash
        !== input.finalObjectReceiptHash
      || workflowSettlement.acceptedObjectId !== input.finalObjectId
      || !selection
      || selection.selectionId !== input.selectionId
      || !manifest
      || manifest.manifestHash !== input.manifestHash
      || !finalReceipt
      || finalReceipt.role !== "F"
      || !finalReceipt.readOnly
      || finalReceipt.receiptHash !== input.finalObjectReceiptHash
      || stableJson(manifest.entries.map(entry => entry.path).sort(
        compareProposalUtf8,
      )) !== stableJson([...input.changedPaths].sort(compareProposalUtf8))
    ) {
      throw proposalState(
        "Live application changed accepted selection or lineage authority",
      );
    }
    const proposed = createProposalLiveApplication({
      projectId: state.reservation.projectId,
      transitionId: input.transitionId,
      acceptedLineageHash: input.acceptedLineageHash,
      sourceObjectId: state.reservation.source.objectId,
      finalObjectId: input.finalObjectId,
      finalObjectReceiptHash: input.finalObjectReceiptHash,
      selectionId: input.selectionId,
      manifestHash: input.manifestHash,
      changedPaths: input.changedPaths,
      createdAt: input.createdAt,
    });
    return this.proposalTransaction(() => {
      const existing = this.readProposalLiveApplication(input.transitionId);
      if (existing) {
        if (
          stableJson(liveApplicationIdentity(existing))
            !== stableJson(liveApplicationIdentity(proposed))
        ) {
          throw proposalState(
            "Live application changed immutable accepted authority",
          );
        }
        return existing;
      }
      this.proposalDatabase.prepare(`
        INSERT INTO proposal_live_applications(
          application_id, project_id, transition_id,
          accepted_lineage_hash, final_object_id, selection_id,
          manifest_hash, status, semantic_revision, record_hash,
          record_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        proposed.applicationId,
        proposed.projectId,
        proposed.transitionId,
        proposed.acceptedLineageHash,
        proposed.finalObjectId,
        proposed.selectionId,
        proposed.manifestHash,
        proposed.status,
        proposed.revision,
        proposed.recordHash,
        proposalJson(proposed),
        proposed.createdAt,
        proposed.updatedAt,
      );
      this.insertProposalLiveApplicationHistory(proposed);
      this.fault("after-live-application");
      return proposed;
    });
  }

  readProposalLiveApplication(
    transitionId: string,
  ): WorkflowProposalLiveApplicationRecord | undefined {
    this.assertOpen();
    assertProposalDatabaseTransitionId(transitionId);
    const row = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_live_applications WHERE transition_id = ?
    `).get(transitionId) as SqlRow | undefined;
    return row ? proposalLiveApplicationFromRow(row) : undefined;
  }

  readProjectProposalLiveApplication(
    projectId: string,
  ): WorkflowProposalLiveApplicationRecord | undefined {
    this.assertOpen();
    assertProposalDatabaseProjectId(projectId);
    const row = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_live_applications
      WHERE project_id = ? ORDER BY created_at DESC, application_id DESC
      LIMIT 1
    `).get(projectId) as SqlRow | undefined;
    return row ? proposalLiveApplicationFromRow(row) : undefined;
  }

  listProposalLiveApplications(
    projectId?: string,
  ): WorkflowProposalLiveApplicationRecord[] {
    this.assertOpen();
    if (projectId) assertProposalDatabaseProjectId(projectId);
    const rows = projectId
      ? this.proposalDatabase.prepare(`
          SELECT * FROM proposal_live_applications
          WHERE project_id = ? ORDER BY created_at, application_id
        `).all(projectId)
      : this.proposalDatabase.prepare(`
          SELECT * FROM proposal_live_applications
          ORDER BY created_at, application_id
        `).all();
    return (rows as SqlRow[]).map(proposalLiveApplicationFromRow);
  }

  updateProposalLiveApplication(
    input: WorkflowProposalLiveApplicationUpdate,
  ): WorkflowProposalLiveApplicationRecord {
    this.assertOpen();
    assertHash(input.expectedRecordHash, "live-application expected hash");
    const next = normalizeProposalLiveApplication(input.record);
    return this.proposalTransaction(() => {
      const current = this.readProposalLiveApplication(next.transitionId);
      if (!current) {
        throw proposalState(
          `Unknown proposal live application ${next.applicationId}`,
        );
      }
      if (current.recordHash === next.recordHash) return current;
      if (
        current.recordHash !== input.expectedRecordHash
        || current.applicationId !== next.applicationId
        || next.revision !== current.revision + 1
        || stableJson(liveApplicationIdentity(current))
          !== stableJson(liveApplicationIdentity(next))
      ) {
        throw proposalState(
          "Proposal live application lost compare-and-swap authority",
        );
      }
      if (
        current.status === "applied"
        || (current.status === "pending" && next.status === "pending")
      ) {
        throw proposalState(
          `Proposal live application cannot move ${current.status} → ${next.status}`,
        );
      }
      assertOneProposalChange(this.proposalDatabase.prepare(`
        UPDATE proposal_live_applications
        SET status = ?, semantic_revision = ?, record_hash = ?,
          record_json = ?, updated_at = ?
        WHERE application_id = ? AND semantic_revision = ?
          AND record_hash = ?
      `).run(
        next.status,
        next.revision,
        next.recordHash,
        proposalJson(next),
        next.updatedAt,
        current.applicationId,
        current.revision,
        current.recordHash,
      ), "proposal live application");
      this.insertProposalLiveApplicationHistory(next);
      this.fault("after-live-application");
      return next;
    });
  }

  settleProposalLiveApplication(input: {
    transitionId: string;
    expectedRecordHash: string;
    status: "applied" | "conflicted";
    appliedPaths: string[];
    conflicts?: Array<{
      path: string;
      beforeStateHash: string;
      observedStateHash: string;
      finalStateHash: string;
    }>;
    receiptHash: string;
    updatedAt: string;
  }): WorkflowProposalLiveApplicationRecord {
    const current = this.readProposalLiveApplication(input.transitionId);
    if (!current) {
      throw proposalState(
        `Unknown proposal live application for ${input.transitionId}`,
      );
    }
    const next = advanceProposalLiveApplication({
      current,
      status: input.status,
      appliedPaths: input.appliedPaths,
      ...(input.conflicts ? { conflicts: input.conflicts } : {}),
      receiptHash: input.receiptHash,
      updatedAt: input.updatedAt,
    });
    return this.updateProposalLiveApplication({
      expectedRecordHash: input.expectedRecordHash,
      record: next,
    });
  }

  resumeProposalLiveApplication(input: {
    transitionId: string;
    expectedRecordHash: string;
    updatedAt: string;
  }): WorkflowProposalLiveApplicationRecord {
    const current = this.readProposalLiveApplication(input.transitionId);
    if (!current) {
      throw proposalState(
        `Unknown proposal live application for ${input.transitionId}`,
      );
    }
    const next = resumeProposalLiveApplication({
      current,
      updatedAt: input.updatedAt,
    });
    if (next.recordHash === current.recordHash) return current;
    return this.updateProposalLiveApplication({
      expectedRecordHash: input.expectedRecordHash,
      record: next,
    });
  }

  listProposalInventory(
    transitionId: string,
    options: ListWorkflowProposalInventoryOptions = {},
  ): WorkflowProposalInventoryPage {
    this.assertOpen();
    assertProposalDatabaseTransitionId(transitionId);
    const transition = this.proposalDatabase.prepare(`
      SELECT inventory_artifact_digest
      FROM proposal_transitions WHERE transition_id = ?
    `).get(transitionId) as SqlRow | undefined;
    if (!transition) {
      throw proposalState(`Unknown proposal transition ${transitionId}`);
    }
    if (!optionalString(transition, "inventory_artifact_digest")) {
      return { entries: [] };
    }
    const after = options.afterOrdinal ?? -1;
    if (!Number.isSafeInteger(after) || after < -1) {
      throw new TypeError("Invalid proposal inventory cursor");
    }
    const limit = proposalInventoryPageLimit(options.limit);
    if (options.prefix !== undefined) {
      if (options.prefix !== "") {
        // Prefix filters may name an exact path or a directory prefix.
        const trimmed = options.prefix.endsWith("/")
          ? options.prefix.slice(0, -1)
          : options.prefix;
        if (trimmed) assertProposalDatabasePath(trimmed);
      }
    }
    const clauses = ["transition_id = ?", "ordinal > ?"];
    const parameters: unknown[] = [transitionId, after];
    if (options.prefix !== undefined && options.prefix !== "") {
      const prefix = options.prefix.endsWith("/")
        ? options.prefix.slice(0, -1)
        : options.prefix;
      clauses.push("(path = ? OR path LIKE ? ESCAPE '\\')");
      parameters.push(prefix, `${escapeProposalLike(prefix)}/%`);
    }
    if (options.operation) {
      clauses.push("operation = ?");
      parameters.push(options.operation);
    }
    if (options.protected !== undefined) {
      clauses.push("protected = ?");
      parameters.push(options.protected ? 1 : 0);
    }
    parameters.push(limit + 1);
    const rows = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_inventory_index
      WHERE ${clauses.join(" AND ")}
      ORDER BY ordinal LIMIT ?
    `).all(...parameters) as SqlRow[];
    const more = rows.length > limit;
    const selected = more ? rows.slice(0, limit) : rows;
    const entries = selected.map(proposalInventoryIndexFromRow);
    return {
      entries,
      ...(more && entries.length
        ? { nextOrdinal: entries.at(-1)!.ordinal }
        : {}),
    };
  }

  listProposalSelectionDecisions(
    transitionId: string,
    selectionRevision: number,
    options: { afterOrdinal?: number; limit?: number } = {},
  ): WorkflowProposalSelectionDecisionIndexRecord[] {
    this.assertOpen();
    assertProposalDatabaseTransitionId(transitionId);
    if (!Number.isSafeInteger(selectionRevision) || selectionRevision < 1) {
      throw new TypeError("Invalid proposal selection revision");
    }
    const transition = this.proposalDatabase.prepare(`
      SELECT transition_id FROM proposal_transitions WHERE transition_id = ?
    `).get(transitionId) as SqlRow | undefined;
    if (!transition) {
      throw proposalState(`Unknown proposal transition ${transitionId}`);
    }
    const selection = this.proposalDatabase.prepare(`
      SELECT 1 AS value FROM proposal_state_records
      WHERE transition_id = ? AND family = 'selection' AND ordinal = ?
    `).get(transitionId, selectionRevision - 1) as SqlRow | undefined;
    if (!selection) {
      return [];
    }
    const after = options.afterOrdinal ?? -1;
    if (!Number.isSafeInteger(after) || after < -1) {
      throw new TypeError("Invalid proposal selection-decision cursor");
    }
    const limit = proposalPageLimit(options.limit);
    return (this.proposalDatabase.prepare(`
      SELECT * FROM proposal_selection_decisions
      WHERE transition_id = ? AND selection_revision = ? AND ordinal > ?
      ORDER BY ordinal LIMIT ?
    `).all(transitionId, selectionRevision, after, limit) as SqlRow[])
      .map(proposalSelectionDecisionFromRow);
  }

  appendProposalCurationToolReceipt(
    input: WorkflowProposalCurationToolInput,
  ): WorkflowProposalCurationToolApplication {
    this.assertOpen();
    const proposed = input.receipt;
    assertProposalDatabaseTransitionId(proposed.transitionId);
    return this.proposalTransaction(() => {
      const existingRow = this.proposalDatabase.prepare(`
        SELECT * FROM proposal_curation_tool_receipts
        WHERE tool_call_id = ?
      `).get(proposed.toolCallId) as SqlRow | undefined;
      const expectedRequestHash = proposalCurationToolRequestHash({
        bindingHash: proposed.bindingHash,
        toolCallId: proposed.toolCallId,
        toolName: proposed.toolName,
        request: proposed.request,
      });
      if (existingRow) {
        const existing = proposalCurationToolReceiptFromRow(existingRow);
        if (
          existing.transitionId !== proposed.transitionId
          || existing.bindingHash !== proposed.bindingHash
          || existing.toolName !== proposed.toolName
          || existing.actorSessionId !== proposed.actorSessionId
          || existing.actorTurnId !== proposed.actorTurnId
          || existing.requestHash !== expectedRequestHash
        ) {
          throw proposalState(
            `Proposal curation tool call ${proposed.toolCallId} changed identity`,
          );
        }
        return { receipt: existing, replayed: true };
      }

      const state = this.readProposalTransition(proposed.transitionId);
      if (!state?.inventory || !state.protectedSet) {
        throw proposalState(
          "Proposal curation requires complete durable O and H",
        );
      }
      if (!["proposal-ready", "curating", "physical-ready"].includes(
        state.status,
      )) {
        throw proposalState(
          `Proposal ${proposed.transitionId} cannot be curated while ${state.status}`,
        );
      }
      const current = state.selections.at(-1) ?? null;
      const binding = createProposalCurationBinding({
        transitionId: state.reservation.transitionId,
        proposalObjectId: state.reservation.proposalObject.objectId,
        inventoryHash: state.inventory.inventoryHash,
        protectedSetHash: state.protectedSet.protectedSetHash,
        receiverSessionId: proposed.actorSessionId,
        targetSelectionRevision: (current?.revision ?? 0) + 1,
        parentSelectionId: current?.selectionId ?? null,
      });
      if (
        proposed.actorRole !== "receiver"
        || proposed.transitionId !== binding.transitionId
        || proposed.inventoryHash !== binding.inventoryHash
        || proposed.protectedSetHash !== binding.protectedSetHash
        || proposed.targetSelectionRevision
          !== binding.targetSelectionRevision
        || proposed.parentSelectionId !== binding.parentSelectionId
        || proposed.bindingHash !== binding.bindingHash
      ) {
        throw proposalState(
          "Proposal curation tool call uses stale or mismatched authority",
        );
      }
      const revisionOwnerRow = this.proposalDatabase.prepare(`
        SELECT actor_session_id, binding_hash
        FROM proposal_curation_tool_receipts
        WHERE transition_id = ? AND target_selection_revision = ?
        ORDER BY sequence LIMIT 1
      `).get(
        binding.transitionId,
        binding.targetSelectionRevision,
      ) as SqlRow | undefined;
      if (
        revisionOwnerRow
        && (
          requiredString(revisionOwnerRow, "actor_session_id")
            !== binding.receiverSessionId
          || requiredString(revisionOwnerRow, "binding_hash")
            !== binding.bindingHash
        )
      ) {
        throw proposalState(
          "Proposal selection revision already belongs to another receiver session",
        );
      }
      const count = requiredNumber(this.proposalDatabase.prepare(`
        SELECT COUNT(*) AS value
        FROM proposal_curation_tool_receipts
        WHERE transition_id = ? AND target_selection_revision = ?
      `).get(
        binding.transitionId,
        binding.targetSelectionRevision,
      ) as SqlRow, "value");
      if (count >= PROPOSAL_CURATION_LIMITS.toolReceiptsPerRevision) {
        throw proposalState("Proposal curation tool receipt limit is exhausted");
      }
      if (["changes.read", "changes.diff"].includes(proposed.toolName)) {
        const reads = requiredNumber(this.proposalDatabase.prepare(`
          SELECT COUNT(*) AS value
          FROM proposal_curation_tool_receipts
          WHERE transition_id = ? AND target_selection_revision = ?
            AND actor_session_id = ? AND actor_turn_id = ?
            AND tool_name IN ('changes.read', 'changes.diff')
        `).get(
          binding.transitionId,
          binding.targetSelectionRevision,
          binding.receiverSessionId,
          proposed.actorTurnId,
        ) as SqlRow, "value");
        if (
          reads
            >= PROPOSAL_HANDOFF_LIMITS.read.maximumCallsPerReceiverTurn
        ) {
          throw proposalState(
            "Proposal receiver read-call limit is exhausted for this turn",
          );
        }
      }
      const sequenceRow = this.proposalDatabase.prepare(`
        SELECT COALESCE(MAX(sequence), -1) + 1 AS value
        FROM proposal_curation_tool_receipts
        WHERE transition_id = ? AND target_selection_revision = ?
      `).get(
        binding.transitionId,
        binding.targetSelectionRevision,
      ) as SqlRow;
      const sequence = requiredNumber(sequenceRow, "value");
      const receipt = createProposalCurationToolReceipt({
        ...proposed,
        sequence,
      });
      normalizeProposalCurationToolReceipt(receipt, binding);
      this.assertProposalCurationDecisions(state, receipt);
      this.proposalDatabase.prepare(`
        INSERT INTO proposal_curation_tool_receipts(
          transition_id, target_selection_revision, sequence,
          tool_call_id, actor_session_id, actor_turn_id, tool_name,
          binding_hash, request_hash, response_hash, receipt_hash,
          receipt_json, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        receipt.transitionId,
        receipt.targetSelectionRevision,
        receipt.sequence,
        receipt.toolCallId,
        receipt.actorSessionId,
        receipt.actorTurnId,
        receipt.toolName,
        receipt.bindingHash,
        receipt.requestHash,
        receipt.responseHash,
        receipt.receiptHash,
        proposalJson(receipt),
        receipt.recordedAt,
      );
      for (const decision of receipt.decisions) {
        this.proposalDatabase.prepare(`
          INSERT INTO proposal_curation_decisions(
            decision_id, transition_id, target_selection_revision,
            receipt_sequence, tool_call_id, decision_kind, action,
            scope, path, change_ids_json, decision_hash,
            decision_json, recorded_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          decision.decisionId,
          receipt.transitionId,
          receipt.targetSelectionRevision,
          receipt.sequence,
          receipt.toolCallId,
          decision.kind,
          decision.action,
          decision.scope,
          decision.path,
          proposalJson(decision.changeIds),
          decision.decisionHash,
          proposalJson(decision),
          receipt.recordedAt,
        );
      }
      this.fault("after-curation-tool");
      return { receipt, replayed: false };
    });
  }

  readProposalCurationToolReceipt(
    transitionId: string,
    toolCallId: string,
  ): ProposalCurationToolReceipt | undefined {
    this.assertOpen();
    assertProposalDatabaseTransitionId(transitionId);
    const row = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_curation_tool_receipts
      WHERE transition_id = ? AND tool_call_id = ?
    `).get(transitionId, toolCallId) as SqlRow | undefined;
    return row ? proposalCurationToolReceiptFromRow(row) : undefined;
  }

  listProposalCurationToolReceipts(
    transitionId: string,
    options: { targetSelectionRevision?: number } = {},
  ): ProposalCurationToolReceipt[] {
    this.assertOpen();
    assertProposalDatabaseTransitionId(transitionId);
    if (
      options.targetSelectionRevision !== undefined
      && (
        !Number.isSafeInteger(options.targetSelectionRevision)
        || options.targetSelectionRevision < 1
      )
    ) {
      throw new TypeError("Invalid proposal curation selection revision");
    }
    const rows = options.targetSelectionRevision === undefined
      ? this.proposalDatabase.prepare(`
          SELECT * FROM proposal_curation_tool_receipts
          WHERE transition_id = ?
          ORDER BY target_selection_revision, sequence
        `).all(transitionId)
      : this.proposalDatabase.prepare(`
          SELECT * FROM proposal_curation_tool_receipts
          WHERE transition_id = ? AND target_selection_revision = ?
          ORDER BY sequence
        `).all(transitionId, options.targetSelectionRevision);
    if (
      (rows as SqlRow[]).length
        > PROPOSAL_CURATION_LIMITS.toolReceiptsPerRevision
          * Math.max(
            1,
            (this.readProposalTransition(transitionId)?.selections.length ?? 0)
              + 1,
          )
    ) {
      throw proposalCorrupt(
        `Proposal ${transitionId} has too many curation receipts`,
      );
    }
    return (rows as SqlRow[]).map(proposalCurationToolReceiptFromRow);
  }

  recordProposalMessageDelivery(
    input: WorkflowProposalMessageDeliveryRecord,
  ): ProposalMessageDelivery {
    this.assertOpen();
    assertProposalDatabaseTransitionId(input.transitionId);
    const delivery = normalizeProposalMessageDelivery(input.delivery);
    return this.proposalTransaction(() => {
      const message = this.readStoredProposalMessage(
        input.transitionId,
        delivery.messageId,
      );
      if (!message) {
        throw proposalState(
          `Proposal delivery names uncommitted message ${delivery.messageId}`,
        );
      }
      const row = this.proposalDatabase.prepare(`
        SELECT * FROM proposal_message_deliveries WHERE delivery_id = ?
      `).get(delivery.deliveryId) as SqlRow | undefined;
      if (row) {
        if (requiredString(row, "transition_id") !== input.transitionId) {
          throw proposalCorrupt(
            `Proposal delivery ${delivery.deliveryId} changed transition`,
          );
        }
        const existing = proposalMessageDeliveryFromRow(row);
        if (existing.deliveryHash !== delivery.deliveryHash) {
          throw proposalCorrupt(
            `Proposal delivery ${delivery.deliveryId} changed identity`,
          );
        }
        return existing;
      } else {
        const previousRow = this.proposalDatabase.prepare(`
          SELECT * FROM proposal_message_deliveries
          WHERE transition_id = ? AND attempt_id = ?
          ORDER BY recorded_at DESC, delivery_id DESC LIMIT 1
        `).get(
          input.transitionId,
          delivery.attemptId,
        ) as SqlRow | undefined;
        const previous = previousRow
          ? proposalMessageDeliveryFromRow(previousRow)
          : undefined;
        if (!previous && delivery.status !== "pending") {
          throw proposalState(
            "Proposal delivery must commit pending before external delivery",
          );
        }
        if (previous) {
          assertDeliveryTransition(previous, delivery);
          if (
            previous.status !== "pending"
            || delivery.status === "pending"
            || delivery.recordedAt < previous.recordedAt
          ) {
            throw proposalState(
              `Proposal delivery attempt ${delivery.attemptId} is already terminal`,
            );
          }
        }
        this.proposalDatabase.prepare(`
          INSERT INTO proposal_message_deliveries(
            delivery_id, transition_id, message_id, recipient_role,
            recipient_session_id, attempt_id, status, delivery_hash,
            delivery_json, recorded_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          delivery.deliveryId,
          input.transitionId,
          delivery.messageId,
          delivery.recipientRole,
          delivery.recipientSessionId,
          delivery.attemptId,
          delivery.status,
          delivery.deliveryHash,
          proposalJson(delivery),
          delivery.recordedAt,
        );
      }
      this.fault("after-message-delivery");
      return delivery;
    });
  }

  listProposalMessageDeliveries(
    transitionId: string,
  ): ProposalMessageDelivery[] {
    this.assertOpen();
    assertProposalDatabaseTransitionId(transitionId);
    const transition = this.proposalDatabase.prepare(`
      SELECT transition_id FROM proposal_transitions WHERE transition_id = ?
    `).get(transitionId) as SqlRow | undefined;
    if (!transition) {
      throw proposalState(`Unknown proposal transition ${transitionId}`);
    }
    const deliveries = (this.proposalDatabase.prepare(`
      SELECT * FROM proposal_message_deliveries
      WHERE transition_id = ? ORDER BY recorded_at, delivery_id
    `).all(transitionId) as SqlRow[]).map(proposalMessageDeliveryFromRow);
    if (deliveries.some(delivery =>
      !this.readStoredProposalMessage(transitionId, delivery.messageId))) {
      throw proposalCorrupt(
        `Proposal ${transitionId} has a delivery without a message`,
      );
    }
    return deliveries;
  }

  listProposalCommandAttempts(
    transitionId: string,
    options: { kind?: ProposalCommandAttempt["command"]["kind"]; limit?: number } = {},
  ): Array<{ attempt: ProposalCommandAttempt; result: ProposalCommandAttemptResult }> {
    this.assertOpen();
    assertProposalDatabaseTransitionId(transitionId);
    if (!this.proposalDatabase.prepare(`
      SELECT 1 AS value FROM proposal_transitions WHERE transition_id = ?
    `).get(transitionId)) {
      throw proposalState(`Unknown proposal transition ${transitionId}`);
    }
    const limit = proposalPageLimit(options.limit);
    const rows = options.kind
      ? this.proposalDatabase.prepare(`
          SELECT * FROM proposal_command_attempts
          WHERE transition_id = ? AND kind = ?
          ORDER BY ordinal LIMIT ?
        `).all(transitionId, options.kind, limit)
      : this.proposalDatabase.prepare(`
          SELECT * FROM proposal_command_attempts
          WHERE transition_id = ? ORDER BY ordinal LIMIT ?
        `).all(transitionId, limit);
    return (rows as SqlRow[]).map(proposalCommandAttemptFromRow);
  }

  snapshotProposalDatabase(): WorkflowProposalDatabaseSnapshot {
    this.assertOpen();
    return {
      managedProjects: this.listManagedProjects(),
      acceptedLineages: this.listManagedProjects().map(project => {
        const lineage = this.readAcceptedLineage(project.projectId);
        if (!lineage) {
          throw proposalCorrupt(
            `Managed project ${project.projectId} lost accepted lineage`,
          );
        }
        return lineage;
      }),
      transitions: this.readAllProposalTransitions(),
      liveApplications: this.listProposalLiveApplications(),
    };
  }

  reconcileProposalStartup(
    observation: WorkflowProposalStartupObservation,
    classifiedAt: string,
  ): WorkflowProposalStartupReconciliation {
    this.assertOpen();
    assertIsoDate(classifiedAt, "proposal startup reconciliation time");
    const states = this.readAllProposalTransitions();
    const acceptedLineages = this.listManagedProjects().map(project => {
      const lineage = this.readAcceptedLineage(project.projectId);
      if (!lineage) {
        throw proposalCorrupt(
          `Managed project ${project.projectId} lost accepted lineage`,
        );
      }
      return lineage;
    });
    const stateById = new Map(
      states.map(state => [state.reservation.transitionId, state]),
    );
    const groups = new Map<string, WorkflowProposalStartupObservation["transitions"][number]>();
    const seenObjectIds = new Set<string>();
    for (const group of observation.transitions) {
      assertProposalDatabaseTransitionId(group.transitionId);
      if (groups.has(group.transitionId)) {
        throw new TypeError(
          `Duplicate proposal observation group ${group.transitionId}`,
        );
      }
      for (const object of group.objects) {
        if (object.transitionId !== group.transitionId) {
          throw new TypeError(
            "Proposal physical observation changed transition identity",
          );
        }
        if (seenObjectIds.has(object.objectId)) {
          throw new TypeError(
            `Duplicate proposal physical observation ${object.objectId}`,
          );
        }
        seenObjectIds.add(object.objectId);
      }
      groups.set(group.transitionId, group);
    }
    for (const object of observation.orphanedObjects) {
      if (!object.exists) {
        throw new TypeError(
          `Orphan observation ${object.objectId} must name an existing object`,
        );
      }
      if (stateById.has(object.transitionId)) {
        throw new TypeError(
          `Known transition observation ${object.objectId} must stay in its transition group`,
        );
      }
      if (seenObjectIds.has(object.objectId)) {
        throw new TypeError(
          `Duplicate proposal physical observation ${object.objectId}`,
        );
      }
      seenObjectIds.add(object.objectId);
    }
    const acceptedObservationByProject = new Map(
      (observation.acceptedObjects ?? []).map(entry => {
        const normalized =
          normalizeWorkflowProposalAcceptedObjectObservation(entry);
        return [normalized.projectId, normalized] as const;
      }),
    );
    if (
      acceptedObservationByProject.size
        !== (observation.acceptedObjects ?? []).length
    ) {
      throw new TypeError("Duplicate accepted object observation");
    }
    for (const [projectId, acceptedObject] of acceptedObservationByProject) {
      if (!acceptedLineages.some(entry => entry.projectId === projectId)) {
        throw new TypeError(
          `Accepted object observation names unknown project ${projectId}`,
        );
      }
      seenObjectIds.add(acceptedObject.objectId);
    }
    const accounting = (observation.accounting ?? []).map(
      normalizeWorkflowProposalPhysicalAccounting,
    );
    const accountingByObject = new Map(
      accounting.map(entry => [entry.objectId, entry]),
    );
    if (accountingByObject.size !== accounting.length) {
      throw new TypeError("Duplicate proposal physical accounting");
    }
    for (const objectId of accountingByObject.keys()) {
      if (!seenObjectIds.has(objectId)) {
        throw new TypeError(
          `Proposal accounting names unobserved object ${objectId}`,
        );
      }
    }
    const storage = observation.storage
      ? normalizeWorkflowProposalStorageObservation(observation.storage)
      : undefined;
    for (const transitionId of groups.keys()) {
      if (!stateById.has(transitionId)) {
        throw new TypeError(
          `Unknown transition observation ${transitionId} belongs in orphanedObjects`,
        );
      }
    }

    const recoveries = states.map(state => classifyProposalRecovery({
      state,
      physicalObjects: groups.get(
        state.reservation.transitionId,
      )?.objects ?? [],
      classifiedAt,
    }));
    if (observation.orphanedObjects.length) {
      recoveries.push(classifyProposalRecovery({
        state: null,
        physicalObjects: observation.orphanedObjects,
        classifiedAt,
      }));
    }
    const acceptedRecoveries = acceptedLineages.map(lineage => {
      const acceptedObservation = acceptedObservationByProject.get(
        lineage.projectId,
      ) ?? {
        projectId: lineage.projectId,
        objectId: lineage.acceptedObjectId,
        exists: false,
        readOnly: null,
        receiptHash: null,
        authorityHash: null,
      };
      const exact = acceptedObservation.objectId
          === lineage.acceptedObjectId
        && acceptedObservation.exists
        && acceptedObservation.readOnly === true
        && acceptedObservation.receiptHash
          === lineage.acceptedObjectReceiptHash
        && acceptedObservation.authorityHash
          === lineage.acceptedAuthorityHash;
      return createWorkflowProposalAcceptedObjectRecovery({
        projectId: lineage.projectId,
        objectId: lineage.acceptedObjectId,
        lineageHash: lineage.lineageHash,
        observation: acceptedObservation,
        classification: exact ? "accepted" : "unresolved",
        classifiedAt,
      });
    });
    const retention = createProposalRetentionRecords({
      states,
      recoveries,
      acceptedLineages,
      acceptedRecoveries,
      acceptedObservationByProject,
      groups,
      orphanedObjects: observation.orphanedObjects,
      accountingByObject,
      classifiedAt,
    });
    return this.proposalTransaction(() => {
      for (const recovery of recoveries) {
        this.insertProposalRecovery(recovery);
      }
      for (const recovery of acceptedRecoveries) {
        this.insertProposalAcceptedObjectRecovery(recovery);
      }
      for (const record of retention) {
        this.insertProposalRetention(record);
      }
      if (storage) this.insertProposalStorageObservation(storage);
      this.fault("after-recovery");
      return { recoveries, acceptedRecoveries, retention };
    });
  }

  listProposalRecoveries(
    transitionId?: string,
  ): ProposalRecoveryRecord[] {
    this.assertOpen();
    if (transitionId !== undefined) {
      assertProposalDatabaseTransitionId(transitionId);
    }
    const rows = transitionId === undefined
      ? this.proposalDatabase.prepare(`
          SELECT * FROM proposal_recoveries
          ORDER BY classified_at, recovery_hash
        `).all()
      : this.proposalDatabase.prepare(`
          SELECT * FROM proposal_recoveries
          WHERE transition_id = ?
          ORDER BY classified_at, recovery_hash
        `).all(transitionId);
    return (rows as SqlRow[]).map(row =>
      normalizeProposalRecoveryRecord(parseProposalRowJson(
        row,
        "recovery_json",
        "proposal recovery",
      )));
  }

  listProposalAcceptedObjectRecoveries(
    projectId?: string,
  ): WorkflowProposalAcceptedObjectRecovery[] {
    this.assertOpen();
    if (projectId !== undefined) assertProposalDatabaseProjectId(projectId);
    const rows = projectId === undefined
      ? this.proposalDatabase.prepare(`
          SELECT recovery_json FROM proposal_accepted_object_recoveries
          ORDER BY classified_at, recovery_hash
        `).all()
      : this.proposalDatabase.prepare(`
          SELECT recovery_json FROM proposal_accepted_object_recoveries
          WHERE project_id = ? ORDER BY classified_at, recovery_hash
        `).all(projectId);
    return (rows as SqlRow[]).map(row =>
      normalizeWorkflowProposalAcceptedObjectRecovery(parseProposalRowJson(
        row,
        "recovery_json",
        "accepted object recovery",
      )));
  }

  listProposalRetention(
    options: {
      classification?: WorkflowProposalRetentionRecord["classification"];
      limit?: number;
      latestOnly?: boolean;
    } = {},
  ): WorkflowProposalRetentionRecord[] {
    this.assertOpen();
    const limit = proposalPageLimit(options.limit);
    const rows = options.classification
      ? this.proposalDatabase.prepare(`
          SELECT * FROM proposal_retention_classifications
          WHERE classification = ?
          ORDER BY classified_at DESC, classification_id DESC
        `).all(options.classification)
      : this.proposalDatabase.prepare(`
          SELECT * FROM proposal_retention_classifications
          ORDER BY classified_at DESC, classification_id DESC
        `).all();
    const records = (rows as SqlRow[]).map(proposalRetentionFromRow);
    const latest = new Map<string, WorkflowProposalRetentionRecord>();
    for (const record of records) {
      if (!latest.has(record.objectId)) latest.set(record.objectId, record);
    }
    const selected = options.latestOnly === false
      ? records
      : [...latest.values()];
    return selected
      .sort((left, right) =>
        left.classifiedAt.localeCompare(right.classifiedAt)
        || left.objectId.localeCompare(right.objectId))
      .slice(0, limit);
  }

  readLatestProposalStorageObservation():
  WorkflowProposalStorageObservation | undefined {
    this.assertOpen();
    const row = this.proposalDatabase.prepare(`
      SELECT observation_json FROM proposal_storage_observations
      ORDER BY observed_at DESC, observation_hash DESC LIMIT 1
    `).get() as SqlRow | undefined;
    return row
      ? normalizeWorkflowProposalStorageObservation(parseProposalRowJson(
          row,
          "observation_json",
          "proposal storage observation",
        ))
      : undefined;
  }

  listUnreferencedProposalArtifacts(): WorkflowProposalArtifactRecord[] {
    this.assertOpen();
    return (this.proposalDatabase.prepare(`
      SELECT artifact.* FROM proposal_artifacts artifact
      LEFT JOIN proposal_inventories inventory_body
        ON inventory_body.inventory_artifact_digest = artifact.digest
      LEFT JOIN proposal_inventories protected_body
        ON protected_body.protected_artifact_digest = artifact.digest
      WHERE inventory_body.transition_id IS NULL
        AND protected_body.transition_id IS NULL
      ORDER BY artifact.created_at, artifact.digest
    `).all() as SqlRow[]).map(proposalArtifactFromRow);
  }

  listOrphanedProposalArtifactBodies(): WorkflowProposalArtifactOrphanRecord[] {
    this.assertOpen();
    let names: string[];
    try {
      names = fs.readdirSync(this.artifactRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const registered = new Set(
      (this.proposalDatabase.prepare(
        "SELECT body_name FROM proposal_artifacts",
      ).all() as SqlRow[]).map(row => requiredString(row, "body_name")),
    );
    const result: WorkflowProposalArtifactOrphanRecord[] = [];
    for (const bodyName of names.sort()) {
      if (registered.has(bodyName)) continue;
      const target = path.join(this.artifactRoot, bodyName);
      const stat = fs.lstatSync(target);
      if (
        !stat.isFile()
        || stat.isSymbolicLink()
        || (stat.mode & 0o077) !== 0
      ) {
        throw proposalCorrupt(
          `Orphaned proposal artifact body ${bodyName} is unsafe`,
        );
      }
      const descriptor = fs.openSync(
        target,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
      );
      let body: Buffer;
      try {
        body = fs.readFileSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
      if (body.length !== stat.size) {
        throw proposalCorrupt(
          `Orphaned proposal artifact body ${bodyName} changed while read`,
        );
      }
      result.push({
        bodyName,
        digest: sha256(body),
        bytes: body.length,
      });
    }
    return result;
  }

  validateProposalIntegrity(): void {
    this.assertOpen();
    this.assertFormat();
    const quick = this.proposalDatabase.prepare(
      "PRAGMA quick_check",
    ).get() as SqlRow | undefined;
    if (!quick || Object.values(quick)[0] !== "ok") {
      throw proposalCorrupt("Proposal SQLite quick_check failed");
    }
    if (this.proposalDatabase.prepare("PRAGMA foreign_key_check").all().length) {
      throw proposalCorrupt("Proposal database has broken foreign keys");
    }
    for (const project of this.listManagedProjects()) {
      const lineage = this.readAcceptedLineage(project.projectId);
      const history = this.listAcceptedLineageHistory(project.projectId);
      if (
        !lineage
        || history.length !== lineage.revision + 1
        || stableJson(history.at(-1)) !== stableJson(lineage)
        || history[0]?.acceptedObjectId !== project.initialSource.objectId
      ) {
        throw proposalCorrupt(
          `Managed project ${project.projectId} has invalid accepted lineage`,
        );
      }
      for (let revision = 1; revision < history.length; revision++) {
        const prior = history[revision - 1]!;
        const current = history[revision]!;
        const transitionId = current.sourceTransitionId;
        const transition = transitionId
          ? this.readProposalTransition(transitionId)
          : undefined;
        const settlement = transition?.settlement;
        if (!transitionId || !settlement) {
          throw proposalCorrupt(
            `Accepted lineage ${project.projectId}/${revision} lost settlement`,
          );
        }
        const expected = createAcceptedLineageRecord({
          projectId: project.projectId,
          revision,
          acceptedObjectId: current.acceptedObjectId,
          acceptedObjectReceiptHash: current.acceptedObjectReceiptHash,
          acceptedAuthorityHash: current.acceptedAuthorityHash,
          priorLineageHash: prior.lineageHash,
          sourceTransitionId: transitionId,
          settlementHash: settlement.settlementHash,
          acceptedAt: current.acceptedAt,
        });
        if (proposalJson(expected) !== proposalJson(current)) {
          throw proposalCorrupt(
            `Accepted lineage ${project.projectId}/${revision} changed chain identity`,
          );
        }
      }
    }
    for (const state of this.readAllProposalTransitions()) {
      if (state.status === "accepted") {
        const accepted = this.readAcceptedLineage(
          state.reservation.projectId,
        );
        const historical = this.listAcceptedLineageHistory(
          state.reservation.projectId,
        ).find(entry =>
          entry.sourceTransitionId === state.reservation.transitionId);
        if (
          !accepted
          || !historical
          || historical.acceptedObjectId
            !== state.settlement?.acceptedObjectId
          || !this.readProposalWorkflowSettlement(
            state.reservation.transitionId,
          )
          || !this.readProposalPublishedArtifacts(
            state.reservation.transitionId,
          )
        ) {
          throw proposalCorrupt(
            `Accepted proposal ${state.reservation.transitionId} is absent from lineage`,
          );
        }
      }
    }
    for (const row of this.proposalDatabase.prepare(
      "SELECT * FROM proposal_artifacts ORDER BY digest",
    ).all() as SqlRow[]) {
      const artifact = proposalArtifactFromRow(row);
      this.readProposalArtifact(artifact);
    }
    const deliveryRows = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_message_deliveries
      ORDER BY transition_id, attempt_id, recorded_at, delivery_id
    `).all() as SqlRow[];
    const lastDeliveryByAttempt = new Map<string, ProposalMessageDelivery>();
    for (const row of deliveryRows) {
      const transitionId = requiredString(row, "transition_id");
      const delivery = proposalMessageDeliveryFromRow(row);
      if (!this.readStoredProposalMessage(transitionId, delivery.messageId)) {
        throw proposalCorrupt(
          `Proposal delivery ${delivery.deliveryId} lost its message`,
        );
      }
      const key = `${transitionId}:${delivery.attemptId}`;
      const previous = lastDeliveryByAttempt.get(key);
      if (previous) {
        try {
          assertDeliveryTransition(previous, delivery);
        } catch (error) {
          throw proposalCorrupt(
            `Proposal delivery attempt ${delivery.attemptId} changed identity`,
            error,
          );
        }
        if (
          previous.status !== "pending"
          || delivery.status === "pending"
          || delivery.recordedAt < previous.recordedAt
        ) {
          throw proposalCorrupt(
            `Proposal delivery attempt ${delivery.attemptId} has an invalid history`,
          );
        }
      } else if (delivery.status !== "pending") {
        throw proposalCorrupt(
          `Proposal delivery attempt ${delivery.attemptId} lacks pending intent`,
        );
      }
      lastDeliveryByAttempt.set(key, delivery);
    }
    const curationDecisionRows = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_curation_decisions
      ORDER BY transition_id, target_selection_revision, receipt_sequence
    `).all() as SqlRow[];
    const decisionsByToolCall = new Map(
      curationDecisionRows.map(row => {
        const decision = proposalCurationDecisionFromRow(row);
        return [decision.toolCallId, decision] as const;
      }),
    );
    if (decisionsByToolCall.size !== curationDecisionRows.length) {
      throw proposalCorrupt("Proposal curation decision tool identity is not unique");
    }
    const curationRows = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_curation_tool_receipts
      ORDER BY transition_id, target_selection_revision, sequence
    `).all() as SqlRow[];
    const nextSequence = new Map<string, number>();
    const activeByRevision = new Map<string, Map<string, string>>();
    let embeddedDecisionCount = 0;
    for (const row of curationRows) {
      const receipt = proposalCurationToolReceiptFromRow(row);
      const state = this.readProposalTransition(receipt.transitionId);
      if (!state?.inventory || !state.protectedSet) {
        throw proposalCorrupt(
          `Proposal curation receipt ${receipt.receiptHash} lost O or H`,
        );
      }
      const parent = receipt.targetSelectionRevision === 1
        ? null
        : state.selections[receipt.targetSelectionRevision - 2];
      if (
        receipt.targetSelectionRevision > state.selections.length + 1
        || receipt.parentSelectionId !== (parent?.selectionId ?? null)
      ) {
        throw proposalCorrupt(
          `Proposal curation receipt ${receipt.receiptHash} has stale revision ancestry`,
        );
      }
      const binding = createProposalCurationBinding({
        transitionId: state.reservation.transitionId,
        proposalObjectId: state.reservation.proposalObject.objectId,
        inventoryHash: state.inventory.inventoryHash,
        protectedSetHash: state.protectedSet.protectedSetHash,
        receiverSessionId: receipt.actorSessionId,
        targetSelectionRevision: receipt.targetSelectionRevision,
        parentSelectionId: receipt.parentSelectionId,
      });
      try {
        normalizeProposalCurationToolReceipt(receipt, binding);
      } catch (error) {
        throw proposalCorrupt(
          `Proposal curation receipt ${receipt.receiptHash} changed binding`,
          error,
        );
      }
      const key =
        `${receipt.transitionId}:${receipt.targetSelectionRevision}`;
      const expectedSequence = nextSequence.get(key) ?? 0;
      if (receipt.sequence !== expectedSequence) {
        throw proposalCorrupt(
          `Proposal curation receipt sequence ${key} is not contiguous`,
        );
      }
      nextSequence.set(key, expectedSequence + 1);
      const active = activeByRevision.get(key) ?? new Map<string, string>();
      activeByRevision.set(key, active);
      for (const decision of receipt.decisions) {
        embeddedDecisionCount++;
        const indexed = decisionsByToolCall.get(receipt.toolCallId);
        if (!indexed || proposalJson(indexed) !== proposalJson(decision)) {
          throw proposalCorrupt(
            `Proposal curation decision ${decision.decisionId} lost its index`,
          );
        }
        const expectedPrior = [...new Set(decision.changeIds.flatMap(
          changeId => {
            const prior = active.get(changeId);
            return prior ? [prior] : [];
          },
        ))].sort((left, right) =>
          Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")));
        if (
          proposalJson(expectedPrior)
            !== proposalJson(decision.priorDecisionIds)
        ) {
          throw proposalCorrupt(
            `Proposal curation decision ${decision.decisionId} changed ancestry`,
          );
        }
        for (const changeId of decision.changeIds) {
          active.set(changeId, decision.decisionId);
        }
      }
    }
    if (embeddedDecisionCount !== curationDecisionRows.length) {
      throw proposalCorrupt("Proposal curation decision index has extra rows");
    }
  }

  private proposalStateFromRow(row: SqlRow): ProposalTransitionState {
    const transitionId = requiredString(row, "transition_id");
    try {
      const reservation = normalizeProposalTransitionReservation(
        parseProposalRowJson(
          row,
          "reservation_json",
          "proposal reservation",
        ),
      );
      const inventoryRow = this.proposalDatabase.prepare(`
        SELECT * FROM proposal_inventories WHERE transition_id = ?
      `).get(transitionId) as SqlRow | undefined;
      let inventory: ProposalObservedInventory | null = null;
      let protectedSet: ProposalProtectedSet | null = null;
      if (inventoryRow) {
        const inventoryArtifact = this.requireProposalArtifact(
          requiredString(inventoryRow, "inventory_artifact_digest"),
          "observed-inventory",
        );
        const protectedArtifact = this.requireProposalArtifact(
          requiredString(inventoryRow, "protected_artifact_digest"),
          "protected-set",
        );
        inventory = normalizeProposalObservedInventory(
          this.readProposalArtifact(inventoryArtifact),
        );
        protectedSet = normalizeProposalProtectedSet(
          this.readProposalArtifact(protectedArtifact),
          inventory,
        );
        if (
          inventory.inventoryHash
            !== requiredString(inventoryRow, "inventory_hash")
          || protectedSet.protectedSetHash
            !== requiredString(inventoryRow, "protected_set_hash")
          || inventory.entries.length
            !== requiredNumber(inventoryRow, "entry_count")
          || protectedSet.entries.length
            !== requiredNumber(inventoryRow, "protected_count")
        ) {
          throw proposalCorrupt(
            `Proposal inventory ${transitionId} differs from its artifact`,
          );
        }
        this.assertStoredProposalInventoryIndex(inventory, protectedSet);
      }
      const records = <T>(family: ProposalStateRecordFamily): T[] =>
        this.readProposalStateRecords<T>(transitionId, family);
      const settlementRow = this.proposalDatabase.prepare(`
        SELECT * FROM proposal_settlements WHERE transition_id = ?
      `).get(transitionId) as SqlRow | undefined;
      const attempts = (this.proposalDatabase.prepare(`
        SELECT * FROM proposal_command_attempts
        WHERE transition_id = ? ORDER BY ordinal
      `).all(transitionId) as SqlRow[]).map(
        attemptRow => proposalCommandAttemptFromRow(attemptRow).result,
      );
      const state = normalizeProposalTransitionState({
        format: "pi-workflow-proposal-state-machine",
        formatVersion: 1,
        reservation,
        status: requiredString(row, "status"),
        revision: requiredNumber(row, "semantic_revision"),
        transitions: records("status-transition"),
        objectReceipts: records("object-receipt"),
        inventory,
        protectedSet,
        messages: records("message"),
        selections: records("selection"),
        selectionObjects: records("selection-objects"),
        publicationManifests: records("publication-manifest"),
        publicationReceipts: records("publication-receipt"),
        finalInspections: records("final-inspection"),
        verifications: records("verification"),
        processAbsenceEvidence: records("process-absence"),
        acknowledgements: records("acknowledgement"),
        failures: records("failure"),
        settlement: settlementRow
          ? parseProposalRowJson(
              settlementRow,
              "settlement_json",
              "proposal settlement",
            )
          : null,
        committedCommands: records("committed-command"),
        attempts,
        stateHash: requiredString(row, "state_hash"),
      });
      if (
        state.reservation.transitionId !== transitionId
        || state.reservation.projectId !== requiredString(row, "project_id")
        || state.reservation.policyHash !== requiredString(row, "policy_hash")
        || state.reservation.reservationHash
          !== requiredString(row, "reservation_hash")
        || state.inventory
          && state.inventory.inventoryHash
            !== requiredString(inventoryRow!, "inventory_hash")
      ) {
        throw proposalCorrupt(
          `Proposal transition ${transitionId} changed stored identity`,
        );
      }
      this.assertStoredObjectBindings(state);
      this.assertStoredProposalSelectionIndex(state);
      return state;
    } catch (error) {
      if (error instanceof WorkflowProposalDatabaseCorruptionError) throw error;
      throw proposalCorrupt(
        `Proposal transition ${transitionId} is corrupt`,
        error,
      );
    }
  }

  private readAllProposalTransitions(): ProposalTransitionState[] {
    return (this.proposalDatabase.prepare(`
      SELECT * FROM proposal_transitions
      ORDER BY reserved_at, transition_id
    `).all() as SqlRow[]).map(row => this.proposalStateFromRow(row));
  }

  private persistProposalReduction(
    previous: ProposalTransitionState,
    next: ProposalTransitionState,
    attempt: ProposalCommandAttempt,
    result: ProposalCommandAttemptResult,
    inventoryArtifacts: WorkflowProposalInventoryArtifacts | undefined,
  ): void {
    const transitionId = previous.reservation.transitionId;
    assertProposalStateAppendOnly(previous, next);
    this.appendProposalStateRecords(
      transitionId,
      "status-transition",
      previous.transitions,
      next.transitions,
      attempt.attemptedAt,
    );
    this.appendProposalStateRecords(
      transitionId,
      "object-receipt",
      previous.objectReceipts,
      next.objectReceipts,
      attempt.attemptedAt,
    );
    for (const receipt of next.objectReceipts.slice(
      previous.objectReceipts.length,
    )) {
      assertOneProposalChange(this.proposalDatabase.prepare(`
        UPDATE proposal_object_bindings
        SET receipt_hash = ?, receipt_json = ?, receipted_at = ?
        WHERE object_id = ? AND transition_id = ? AND receipt_hash IS NULL
      `).run(
        receipt.receiptHash,
        proposalJson(receipt),
        receipt.createdAt,
        receipt.objectId,
        transitionId,
      ), "proposal physical object receipt");
    }
    this.appendProposalStateRecords(
      transitionId,
      "message",
      previous.messages,
      next.messages,
      attempt.attemptedAt,
    );
    this.appendProposalStateRecords(
      transitionId,
      "selection",
      previous.selections,
      next.selections,
      attempt.attemptedAt,
    );
    this.appendProposalStateRecords(
      transitionId,
      "selection-objects",
      previous.selectionObjects,
      next.selectionObjects,
      attempt.attemptedAt,
    );
    for (let index = previous.selections.length; index < next.selections.length; index++) {
      const selection = next.selections[index]!;
      const objects = next.selectionObjects[index]!;
      insertProposalObjectBinding(
        this.proposalDatabase,
        objects.candidateObject,
        selection.createdAt,
      );
      insertProposalObjectBinding(
        this.proposalDatabase,
        objects.finalObject,
        selection.createdAt,
      );
      insertProposalSelectionDecisionIndex(
        this.proposalDatabase,
        selection,
      );
    }
    this.appendProposalStateRecords(
      transitionId,
      "publication-manifest",
      previous.publicationManifests,
      next.publicationManifests,
      attempt.attemptedAt,
    );
    this.appendProposalStateRecords(
      transitionId,
      "publication-receipt",
      previous.publicationReceipts,
      next.publicationReceipts,
      attempt.attemptedAt,
    );
    this.appendProposalStateRecords(
      transitionId,
      "final-inspection",
      previous.finalInspections,
      next.finalInspections,
      attempt.attemptedAt,
    );
    this.appendProposalStateRecords(
      transitionId,
      "verification",
      previous.verifications,
      next.verifications,
      attempt.attemptedAt,
    );
    this.appendProposalStateRecords(
      transitionId,
      "process-absence",
      previous.processAbsenceEvidence,
      next.processAbsenceEvidence,
      attempt.attemptedAt,
    );
    this.appendProposalStateRecords(
      transitionId,
      "acknowledgement",
      previous.acknowledgements,
      next.acknowledgements,
      attempt.attemptedAt,
    );
    this.appendProposalStateRecords(
      transitionId,
      "failure",
      previous.failures,
      next.failures,
      attempt.attemptedAt,
    );
    this.appendProposalStateRecords(
      transitionId,
      "committed-command",
      previous.committedCommands,
      next.committedCommands,
      attempt.attemptedAt,
    );
    this.fault("after-state-records");

    if (!previous.inventory && next.inventory && next.protectedSet) {
      this.persistProposalInventory(
        next.inventory,
        next.protectedSet,
        inventoryArtifacts,
      );
      this.fault("after-inventory-index");
    }
    if (!previous.settlement && next.settlement) {
      this.proposalDatabase.prepare(`
        INSERT INTO proposal_settlements(
          settlement_id, transition_id, project_id, settlement_hash,
          settlement_json, settled_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        next.settlement.settlementId,
        transitionId,
        next.settlement.projectId,
        next.settlement.settlementHash,
        proposalJson(next.settlement),
        next.settlement.settledAt,
      );
    }
    if (next.attempts.length !== previous.attempts.length + 1) {
      throw proposalCorrupt(
        "Proposal reducer did not append exactly one delivered attempt",
      );
    }
    const ordinal = previous.attempts.length;
    this.proposalDatabase.prepare(`
      INSERT INTO proposal_command_attempts(
        attempt_id, transition_id, ordinal, command_id, command_hash, kind,
        attempt_json, result_json, outcome, failure_class,
        observed_revision, result_revision, attempted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      attempt.attemptId,
      transitionId,
      ordinal,
      attempt.command.commandId,
      attempt.command.commandHash,
      attempt.command.kind,
      proposalJson(attempt),
      proposalJson(result),
      result.outcome,
      result.failureClass,
      result.observedRevision,
      result.resultRevision,
      attempt.attemptedAt,
    );
    this.fault("after-command-attempt");

    const currentHead = this.proposalDatabase.prepare(`
      SELECT inventory_artifact_digest, protected_artifact_digest
      FROM proposal_transitions WHERE transition_id = ?
    `).get(transitionId) as SqlRow;
    const inventoryDigest = next.inventory
      ? inventoryArtifacts?.inventory.digest
        ?? optionalString(currentHead, "inventory_artifact_digest")
      : undefined;
    const protectedDigest = next.protectedSet
      ? inventoryArtifacts?.protectedSet.digest
        ?? optionalString(currentHead, "protected_artifact_digest")
      : undefined;
    if (
      next.inventory
      && (!inventoryDigest || !protectedDigest)
    ) {
      throw proposalCorrupt(
        "Proposal transition lost immutable inventory artifact bindings",
      );
    }
    assertOneProposalChange(this.proposalDatabase.prepare(`
      UPDATE proposal_transitions
      SET status = ?, semantic_revision = ?, state_hash = ?,
        inventory_artifact_digest = ?, protected_artifact_digest = ?,
        updated_at = ?
      WHERE transition_id = ? AND state_hash = ? AND semantic_revision = ?
    `).run(
      next.status,
      next.revision,
      next.stateHash,
      inventoryDigest ?? null,
      protectedDigest ?? null,
      attempt.attemptedAt,
      transitionId,
      previous.stateHash,
      previous.revision,
    ), "proposal transition head");

    if (next.status === "accepted" && previous.status !== "accepted") {
      this.advanceAcceptedLineage(next);
      this.fault("after-lineage-advance");
    }
    const stored = this.readProposalTransition(transitionId);
    if (!stored || stableJson(stored) !== stableJson(next)) {
      throw proposalCorrupt(
        `Proposal transition ${transitionId} did not persist exact reducer output`,
      );
    }
  }

  private appendProposalStateRecords<T>(
    transitionId: string,
    family: ProposalStateRecordFamily,
    previous: readonly T[],
    next: readonly T[],
    recordedAt: string,
  ): void {
    assertAppendOnlyArray(previous, next, `proposal ${family}`);
    for (let ordinal = previous.length; ordinal < next.length; ordinal++) {
      const record = next[ordinal]!;
      insertProposalStateRecord(
        this.proposalDatabase,
        transitionId,
        family,
        ordinal,
        record,
        proposalStateRecordIdentity(family, record),
        recordedAt,
      );
    }
  }

  private persistProposalInventory(
    inventory: ProposalObservedInventory,
    protectedSet: ProposalProtectedSet,
    artifacts: WorkflowProposalInventoryArtifacts | undefined,
  ): void {
    this.assertInventoryArtifacts(inventory, protectedSet, artifacts);
    const exact = artifacts!;
    this.proposalDatabase.prepare(`
      INSERT INTO proposal_inventories(
        transition_id, inventory_hash, protected_set_hash,
        inventory_artifact_digest, protected_artifact_digest,
        entry_count, protected_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      inventory.transitionId,
      inventory.inventoryHash,
      protectedSet.protectedSetHash,
      exact.inventory.digest,
      exact.protectedSet.digest,
      inventory.entries.length,
      protectedSet.entries.length,
      inventory.createdAt,
    );
    const protectedByChange = new Map(
      protectedSet.entries.map(entry => [entry.changeId, entry]),
    );
    for (let ordinal = 0; ordinal < inventory.entries.length; ordinal++) {
      const entry = inventory.entries[ordinal]!;
      const protection = protectedByChange.get(entry.changeId);
      this.proposalDatabase.prepare(`
        INSERT INTO proposal_inventory_index(
          transition_id, ordinal, change_id, path, operation,
          before_kind, after_kind, protected, protection_reasons_json,
          dependency_count, change_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        inventory.transitionId,
        ordinal,
        entry.changeId,
        entry.path,
        entry.operation,
        entry.before.kind,
        entry.after.kind,
        protection ? 1 : 0,
        proposalJson(protection?.reasons ?? []),
        entry.dependencyPaths.length,
        entry.changeHash,
      );
    }
  }

  private assertInventoryArtifacts(
    inventoryInput: ProposalObservedInventory,
    protectedInput: ProposalProtectedSet,
    artifacts: WorkflowProposalInventoryArtifacts | undefined,
  ): void {
    if (!artifacts) {
      throw proposalState(
        "Complete O/H must exist as verified immutable artifacts before its semantic write",
      );
    }
    const inventory = normalizeProposalObservedInventory(inventoryInput);
    const protectedSet = normalizeProposalProtectedSet(
      protectedInput,
      inventory,
    );
    const storedInventory = this.requireProposalArtifact(
      artifacts.inventory.digest,
      "observed-inventory",
    );
    const storedProtected = this.requireProposalArtifact(
      artifacts.protectedSet.digest,
      "protected-set",
    );
    if (
      stableJson(storedInventory) !== stableJson(artifacts.inventory)
      || stableJson(storedProtected) !== stableJson(artifacts.protectedSet)
      || stableJson(this.readProposalArtifact(storedInventory))
        !== stableJson(inventory)
      || stableJson(this.readProposalArtifact(storedProtected))
        !== stableJson(protectedSet)
    ) {
      throw proposalState(
        "Proposal inventory artifacts do not bind exact canonical O/H",
      );
    }
  }

  private createWorkflowSettlementRecord(input: {
    previous: ProposalTransitionState;
    accepted: ProposalTransitionState;
    acceptedBefore: WorkflowAcceptedLineageRecord;
    publishedArtifacts: ProposalPublishedArtifacts;
  }): WorkflowProposalWorkflowSettlementRecord {
    const { previous, accepted } = input;
    const settlement = accepted.settlement;
    const inventory = accepted.inventory;
    const protectedSet = accepted.protectedSet;
    const selection = accepted.selections.at(-1);
    const publication = selection
      ? accepted.publicationReceipts.find(entry =>
          entry.selectionId === selection.selectionId)
      : undefined;
    const inspection = selection
      ? accepted.finalInspections.find(entry =>
          entry.selectionId === selection.selectionId)
      : undefined;
    const verification = selection
      ? accepted.verifications.find(entry =>
          entry.selectionId === selection.selectionId)
      : undefined;
    const processAbsence = selection
      ? accepted.processAbsenceEvidence.find(entry =>
          entry.selectionId === selection.selectionId)
      : undefined;
    const acknowledgement = selection
      ? [...accepted.acknowledgements].reverse().find(entry =>
          entry.selectionId === selection.selectionId
          && entry.disposition === "acknowledge")
      : undefined;
    const artifactRow = this.proposalDatabase.prepare(`
      SELECT inventory_artifact_digest, protected_artifact_digest
      FROM proposal_transitions WHERE transition_id = ?
    `).get(accepted.reservation.transitionId) as SqlRow | undefined;
    if (
      !settlement
      || !inventory
      || !protectedSet
      || !selection
      || !publication
      || !inspection
      || !verification
      || !processAbsence
      || !acknowledgement
      || !artifactRow
    ) {
      throw proposalCorrupt(
        "Successful workflow settlement lacks exact current evidence",
      );
    }
    const messageHashes = accepted.messages.map(entry => entry.messageHash)
      .sort();
    const messageDeliveryHashes = this.listProposalMessageDeliveries(
      accepted.reservation.transitionId,
    ).map(entry => entry.deliveryHash).sort();
    const curationReceiptHashes = this.listProposalCurationToolReceipts(
      accepted.reservation.transitionId,
      { targetSelectionRevision: selection.revision },
    ).map(entry => entry.receiptHash).sort();
    return createWorkflowProposalWorkflowSettlement({
      transitionId: accepted.reservation.transitionId,
      projectId: accepted.reservation.projectId,
      priorStateHash: previous.stateHash,
      acceptedStateHash: accepted.stateHash,
      priorAcceptedLineageHash: input.acceptedBefore.lineageHash,
      proposalSettlementHash: settlement.settlementHash,
      acceptedObjectId: settlement.acceptedObjectId,
      acceptedObjectReceiptHash: settlement.acceptedObjectReceiptHash,
      inventoryHash: inventory.inventoryHash,
      protectedSetHash: protectedSet.protectedSetHash,
      inventoryArtifactDigest: requiredString(
        artifactRow,
        "inventory_artifact_digest",
      ),
      protectedArtifactDigest: requiredString(
        artifactRow,
        "protected_artifact_digest",
      ),
      producerMessageId: settlement.producerMessageId,
      messageHashes,
      messageDeliveryHashes,
      curationReceiptHashes,
      selectionId: selection.selectionId,
      selectionRevision: selection.revision,
      selectionHash: selection.selectionHash,
      artifactSelectionHashes: selection.artifactSelections
        .map(entry => entry.selectionHash)
        .sort(),
      publishedArtifactsHash: input.publishedArtifacts.publicationHash,
      manifestHash: settlement.manifestHash,
      publicationReceiptHash: publication.receiptHash,
      finalInspectionHash: inspection.inspectionHash,
      verificationResultHash: verification.resultHash,
      verificationProfileHash: verification.profileHash,
      processAbsenceHash: processAbsence.processAbsenceHash,
      acknowledgementHash: acknowledgement.acknowledgementHash,
      settledAt: settlement.settledAt,
    });
  }

  private insertProposalPublishedArtifacts(
    record: ProposalPublishedArtifacts,
    settledAt: string,
  ): void {
    this.proposalDatabase.prepare(`
      INSERT INTO proposal_published_artifacts(
        transition_id, selection_id, publication_hash, record_json, settled_at
      ) VALUES (?, ?, ?, ?, ?)
    `).run(
      record.transitionId,
      record.selectionId,
      record.publicationHash,
      proposalJson(record),
      settledAt,
    );
  }

  private insertProposalWorkflowSettlement(
    record: WorkflowProposalWorkflowSettlementRecord,
  ): void {
    this.proposalDatabase.prepare(`
      INSERT INTO proposal_workflow_settlements(
        workflow_settlement_id, transition_id, project_id,
        accepted_object_id, settlement_hash, record_json, settled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.workflowSettlementId,
      record.transitionId,
      record.projectId,
      record.acceptedObjectId,
      record.settlementHash,
      proposalJson(record),
      record.settledAt,
    );
  }

  private insertProposalStorageObservation(
    observationInput: WorkflowProposalStorageObservation,
  ): void {
    const observation = normalizeWorkflowProposalStorageObservation(
      observationInput,
    );
    const existing = this.proposalDatabase.prepare(`
      SELECT observation_json FROM proposal_storage_observations
      WHERE observation_hash = ?
    `).get(observation.observationHash) as SqlRow | undefined;
    if (existing) {
      if (
        requiredString(existing, "observation_json")
          !== proposalJson(observation)
      ) {
        throw proposalCorrupt(
          `Storage observation ${observation.observationHash} changed`,
        );
      }
      return;
    }
    this.proposalDatabase.prepare(`
      INSERT INTO proposal_storage_observations(
        observation_hash, capacity_bytes, available_bytes, exhausted,
        observation_json, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      observation.observationHash,
      observation.capacityBytes,
      observation.availableBytes,
      observation.exhausted ? 1 : 0,
      proposalJson(observation),
      observation.observedAt,
    );
  }

  private insertProposalLiveApplicationHistory(
    recordInput: WorkflowProposalLiveApplicationRecord,
  ): void {
    const record = normalizeProposalLiveApplication(recordInput);
    const existing = this.proposalDatabase.prepare(`
      SELECT record_json FROM proposal_live_application_history
      WHERE application_id = ? AND semantic_revision = ?
    `).get(record.applicationId, record.revision) as SqlRow | undefined;
    if (existing) {
      if (
        requiredString(existing, "record_json") !== proposalJson(record)
      ) {
        throw proposalCorrupt(
          `Proposal live application ${record.applicationId} revision changed`,
        );
      }
      return;
    }
    this.proposalDatabase.prepare(`
      INSERT INTO proposal_live_application_history(
        application_id, semantic_revision, status, record_hash,
        record_json, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      record.applicationId,
      record.revision,
      record.status,
      record.recordHash,
      proposalJson(record),
      record.updatedAt,
    );
  }

  private assertProposalMutationLane(
    accepted: WorkflowAcceptedLineageRecord,
  ): void {
    if (accepted.sourceTransitionId === null) return;
    const application = this.readProposalLiveApplication(
      accepted.sourceTransitionId,
    );
    if (
      !application
      || application.status !== "applied"
      || application.projectId !== accepted.projectId
      || application.acceptedLineageHash !== accepted.lineageHash
      || application.finalObjectId !== accepted.acceptedObjectId
    ) {
      throw new WorkflowProposalMutationPausedError(
        application?.status === "conflicted"
          ? "Accepted state has a live-apply conflict; mutation is paused"
          : "Accepted state is not live-applied; mutation is paused",
      );
    }
  }

  private assertProposalStorageAdmission(
    projectId: string,
    at: string,
  ): void {
    const storage = this.readLatestProposalStorageObservation();
    if (storage?.exhausted) {
      throw new WorkflowProposalStorageExhaustedError(
        "Proposal storage is exhausted; refusing a new mutation epoch",
      );
    }
    const projectTransitions = new Set(
      this.listProposalTransitions({ projectId, limit: 1_024 }).map(
        state => state.reservation.transitionId,
      ),
    );
    const current = this.listProposalRetention({
      latestOnly: true,
      limit: 1_024,
    });
    const relevant = current.filter(entry =>
      entry.transitionId === null
      || projectTransitions.has(entry.transitionId));
    const retained = relevant.filter(entry =>
      entry.classification !== "accepted");
    if (retained.some(entry =>
      !entry.sizeComplete || entry.logicalBytes === null)) {
      throw new WorkflowProposalStorageExhaustedError(
        "Proposal retention accounting is incomplete",
      );
    }
    const proposalCount = retained.filter(entry =>
      entry.role === "P").length;
    const rejectedFinalCount = retained.filter(entry =>
      entry.role === "F"
      && entry.classification === "retained-rejected").length;
    const orphanCount = retained.filter(entry =>
      entry.classification === "orphaned").length;
    const retainedBytes = retained.reduce(
      (sum, entry) => sum + BigInt(entry.logicalBytes!),
      0n,
    );
    const maximumAgeMilliseconds =
      PROPOSAL_HANDOFF_LIMITS.retention.maximumAgeDays * 86_400_000;
    const atMilliseconds = Date.parse(at);
    const tooOld = retained.some(entry =>
      atMilliseconds - Date.parse(entry.createdAt)
        > maximumAgeMilliseconds);
    if (
      proposalCount
        >= PROPOSAL_HANDOFF_LIMITS.retention.maximumProposalsPerProject
      || rejectedFinalCount
        >= PROPOSAL_HANDOFF_LIMITS.retention
          .maximumRejectedFinalsPerProject
      || orphanCount
        >= PROPOSAL_HANDOFF_LIMITS.retention.maximumOrphansPerProject
      || retainedBytes
        >= BigInt(
          PROPOSAL_HANDOFF_LIMITS.retention.maximumRetainedBytesPerProject,
        )
      || tooOld
    ) {
      throw new WorkflowProposalStorageExhaustedError(
        "Proposal retention limit blocks a new mutation epoch",
      );
    }
  }

  private advanceAcceptedLineage(state: ProposalTransitionState): void {
    const settlement = state.settlement;
    if (!settlement || state.status !== "accepted") {
      throw proposalCorrupt("Accepted-lineage advance lacks settlement");
    }
    const current = this.readAcceptedLineage(state.reservation.projectId);
    if (!current) {
      throw proposalCorrupt("Proposal settlement lost accepted lineage");
    }
    assertReservationSourceIsCurrent(state.reservation, current);
    const finalReceipt = state.objectReceipts.find(
      receipt => receipt.objectId === settlement.acceptedObjectId,
    );
    if (
      !finalReceipt
      || !finalReceipt.readOnly
      || finalReceipt.receiptHash !== settlement.acceptedObjectReceiptHash
    ) {
      throw proposalCorrupt(
        "Proposal settlement cannot advance to unverified physical F",
      );
    }
    const next = createAcceptedLineageRecord({
      projectId: current.projectId,
      revision: current.revision + 1,
      acceptedObjectId: finalReceipt.objectId,
      acceptedObjectReceiptHash: finalReceipt.receiptHash,
      acceptedAuthorityHash: finalReceipt.authorityHash,
      priorLineageHash: current.lineageHash,
      sourceTransitionId: state.reservation.transitionId,
      settlementHash: settlement.settlementHash,
      acceptedAt: settlement.settledAt,
    });
    assertOneProposalChange(this.proposalDatabase.prepare(`
      UPDATE accepted_lineages
      SET revision = ?, accepted_object_id = ?,
        accepted_object_receipt_hash = ?, accepted_authority_hash = ?,
        lineage_hash = ?, source_transition_id = ?, policy_hash = ?,
        accepted_at = ?, record_hash = ?, record_json = ?
      WHERE project_id = ? AND revision = ? AND lineage_hash = ?
        AND accepted_object_id = ?
    `).run(
      next.revision,
      next.acceptedObjectId,
      next.acceptedObjectReceiptHash,
      next.acceptedAuthorityHash,
      next.lineageHash,
      next.sourceTransitionId,
      next.policyHash,
      next.acceptedAt,
      next.recordHash,
      proposalJson(next),
      current.projectId,
      current.revision,
      current.lineageHash,
      current.acceptedObjectId,
    ), "accepted proposal lineage");
    insertAcceptedLineage(this.proposalDatabase, next, false);
  }

  private writeProposalArtifact(
    kind: WorkflowProposalArtifactRecord["kind"],
    value: ProposalObservedInventory | ProposalProtectedSet,
    createdAt: string,
  ): WorkflowProposalArtifactRecord {
    ensureProposalArtifactRoot(this.artifactRoot);
    const body = Buffer.from(proposalJson(value), "utf8");
    const maximum = 72 * 1024 * 1024;
    if (body.length < 1 || body.length > maximum) {
      throw new TypeError(
        `Proposal ${kind} artifact exceeds ${maximum} bytes`,
      );
    }
    const digest = sha256(body);
    const bodyName = `${digest.slice(7)}.json`;
    const target = path.join(this.artifactRoot, bodyName);
    publishProposalArtifactBody(target, body);
    const recordBody = {
      digest,
      kind,
      mediaType: "application/json" as const,
      bytes: body.length,
      bodyName,
      contentHash: digest,
      createdAt,
      verifiedAt: createdAt,
    };
    return {
      ...recordBody,
      recordHash: stableHash({
        format: "pi-workflow-proposal-artifact",
        ...recordBody,
      }),
    };
  }

  private insertProposalArtifact(record: WorkflowProposalArtifactRecord): void {
    const existing = this.proposalDatabase.prepare(
      "SELECT * FROM proposal_artifacts WHERE digest = ?",
    ).get(record.digest) as SqlRow | undefined;
    if (existing) {
      if (stableJson(proposalArtifactFromRow(existing)) !== stableJson(record)) {
        throw proposalState(
          `Proposal artifact ${record.digest} changed identity`,
        );
      }
      this.readProposalArtifact(record);
      return;
    }
    this.readProposalArtifact(record);
    this.proposalDatabase.prepare(`
      INSERT INTO proposal_artifacts(
        digest, kind, media_type, bytes, body_name, content_hash,
        record_hash, created_at, verified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.digest,
      record.kind,
      record.mediaType,
      record.bytes,
      record.bodyName,
      record.contentHash,
      record.recordHash,
      record.createdAt,
      record.verifiedAt,
    );
  }

  private requireProposalArtifact(
    digest: string,
    kind: WorkflowProposalArtifactRecord["kind"],
  ): WorkflowProposalArtifactRecord {
    const row = this.proposalDatabase.prepare(
      "SELECT * FROM proposal_artifacts WHERE digest = ?",
    ).get(digest) as SqlRow | undefined;
    if (!row) {
      throw proposalState(
        `Proposal semantic record precedes verified artifact ${digest}`,
      );
    }
    const artifact = proposalArtifactFromRow(row);
    if (artifact.kind !== kind) {
      throw proposalState(
        `Proposal artifact ${digest} has role ${artifact.kind}, expected ${kind}`,
      );
    }
    return artifact;
  }

  private readProposalArtifact(
    artifact: WorkflowProposalArtifactRecord,
  ): unknown {
    const target = path.join(this.artifactRoot, artifact.bodyName);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(target);
    } catch (error) {
      throw proposalCorrupt(
        `Proposal artifact ${artifact.digest} is missing`,
        error,
      );
    }
    if (
      !stat.isFile()
      || stat.isSymbolicLink()
      || (stat.mode & 0o077) !== 0
      || stat.size !== artifact.bytes
      || path.basename(target) !== artifact.bodyName
    ) {
      throw proposalCorrupt(
        `Proposal artifact ${artifact.digest} has unsafe physical identity`,
      );
    }
    const descriptor = fs.openSync(
      target,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    let body: Buffer;
    try {
      body = fs.readFileSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    if (
      body.length !== artifact.bytes
      || sha256(body) !== artifact.digest
      || artifact.contentHash !== artifact.digest
    ) {
      throw proposalCorrupt(
        `Proposal artifact ${artifact.digest} failed content verification`,
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(body.toString("utf8"));
    } catch (error) {
      throw proposalCorrupt(
        `Proposal artifact ${artifact.digest} is invalid JSON`,
        error,
      );
    }
    if (proposalJson(value) !== body.toString("utf8")) {
      throw proposalCorrupt(
        `Proposal artifact ${artifact.digest} is not canonical`,
      );
    }
    return value;
  }

  private readProposalStateRecords<T>(
    transitionId: string,
    family: ProposalStateRecordFamily,
  ): T[] {
    return (this.proposalDatabase.prepare(`
      SELECT * FROM proposal_state_records
      WHERE transition_id = ? AND family = ? ORDER BY ordinal
    `).all(transitionId, family) as SqlRow[]).map((row, ordinal) => {
      if (requiredNumber(row, "ordinal") !== ordinal) {
        throw proposalCorrupt(
          `Proposal ${family} record ordinals are not contiguous`,
        );
      }
      const record = parseProposalRowJson(
        row,
        "record_json",
        `proposal ${family} record`,
      ) as T;
      if (
        requiredString(row, "record_hash")
          !== proposalStateStorageHash(family, record)
        || requiredString(row, "record_id")
          !== proposalStateRecordIdentity(family, record)
      ) {
        throw proposalCorrupt(
          `Proposal ${family} record changed identity`,
        );
      }
      return record;
    });
  }

  private readStoredProposalMessage(
    transitionId: string,
    messageId: string,
  ): AnyProposalMessageRecord | undefined {
    const row = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_state_records
      WHERE transition_id = ? AND family = 'message' AND record_id = ?
    `).get(transitionId, messageId) as SqlRow | undefined;
    if (!row) return undefined;
    const message = normalizeProposalMessage(parseProposalRowJson(
      row,
      "record_json",
      "proposal message",
    ));
    if (
      message.messageId !== messageId
      || requiredString(row, "record_hash")
        !== proposalStateStorageHash("message", message)
    ) {
      throw proposalCorrupt(
        `Proposal message ${messageId} changed stored identity`,
      );
    }
    return message;
  }

  private assertStoredObjectBindings(state: ProposalTransitionState): void {
    const expected = proposalStateBindings(state);
    const rows = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_object_bindings
      WHERE transition_id = ?
      ORDER BY CASE role WHEN 'W' THEN 0 WHEN 'P' THEN 1
        WHEN 'C' THEN 2 ELSE 3 END, selection_revision
    `).all(state.reservation.transitionId) as SqlRow[];
    if (rows.length !== expected.length) {
      throw proposalCorrupt(
        `Proposal ${state.reservation.transitionId} object binding count changed`,
      );
    }
    const expectedById = new Map(expected.map(binding => [binding.objectId, binding]));
    for (const row of rows) {
      const binding = parseProposalRowJson(
        row,
        "binding_json",
        "proposal object binding",
      );
      const objectId = requiredString(row, "object_id");
      const expectedBinding = expectedById.get(objectId);
      const indexedSelectionRevision = row.selection_revision === null
        ? null
        : requiredNumber(row, "selection_revision");
      if (
        !expectedBinding
        || stableJson(binding) !== stableJson(expectedBinding)
        || requiredString(row, "transition_id")
          !== expectedBinding.transitionId
        || requiredString(row, "role") !== expectedBinding.role
        || indexedSelectionRevision !== expectedBinding.selectionRevision
        || (optionalString(row, "selection_id") ?? null)
          !== expectedBinding.selectionId
        || requiredString(row, "source_object_id")
          !== expectedBinding.sourceObjectId
        || (requiredNumber(row, "expected_read_only") === 1)
          !== expectedBinding.expectedReadOnly
        || requiredString(row, "policy_hash") !== expectedBinding.policyHash
        || requiredString(row, "binding_hash")
          !== expectedBinding.bindingHash
      ) {
        throw proposalCorrupt(
          `Proposal object binding ${objectId} changed identity`,
        );
      }
      const receipt = state.objectReceipts.find(
        entry => entry.objectId === objectId,
      );
      if (
        (optionalString(row, "receipt_hash") ?? null)
          !== (receipt?.receiptHash ?? null)
        || (receipt
          ? stableJson(parseProposalRowJson(
              row,
              "receipt_json",
              "proposal object receipt",
            )) !== stableJson(receipt)
          : row.receipt_json !== null)
        || (receipt?.createdAt ?? null)
          !== (optionalString(row, "receipted_at") ?? null)
      ) {
        throw proposalCorrupt(
          `Proposal object ${objectId} receipt changed identity`,
        );
      }
    }
  }

  private assertStoredProposalInventoryIndex(
    inventory: ProposalObservedInventory,
    protectedSet: ProposalProtectedSet,
  ): void {
    const rows = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_inventory_index
      WHERE transition_id = ? ORDER BY ordinal
    `).all(inventory.transitionId) as SqlRow[];
    if (rows.length !== inventory.entries.length) {
      throw proposalCorrupt(
        `Proposal inventory ${inventory.transitionId} index is incomplete`,
      );
    }
    const protectedByChange = new Map(
      protectedSet.entries.map(entry => [entry.changeId, entry]),
    );
    for (let ordinal = 0; ordinal < inventory.entries.length; ordinal++) {
      const entry = inventory.entries[ordinal]!;
      const indexed = proposalInventoryIndexFromRow(rows[ordinal]!);
      const protection = protectedByChange.get(entry.changeId);
      if (
        indexed.ordinal !== ordinal
        || indexed.changeId !== entry.changeId
        || indexed.path !== entry.path
        || indexed.operation !== entry.operation
        || indexed.beforeKind !== entry.before.kind
        || indexed.afterKind !== entry.after.kind
        || indexed.protected !== Boolean(protection)
        || proposalJson(indexed.protectionReasons)
          !== proposalJson(protection?.reasons ?? [])
        || indexed.dependencyCount !== entry.dependencyPaths.length
        || indexed.changeHash !== entry.changeHash
      ) {
        throw proposalCorrupt(
          `Proposal inventory ${inventory.transitionId} index entry ${ordinal} changed`,
        );
      }
    }
  }

  private assertStoredProposalSelectionIndex(
    state: ProposalTransitionState,
  ): void {
    const rows = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_selection_decisions
      WHERE transition_id = ?
      ORDER BY selection_revision, ordinal
    `).all(state.reservation.transitionId) as SqlRow[];
    const expected = state.selections.flatMap(selection => [
      ...selection.projectDecisions.map(decision => ({
        selectionRevision: selection.revision,
        kind: "project" as const,
        decisionId: decision.decisionId,
        action: decision.action,
        scope: decision.scope,
        path: decision.path,
        changeCount: decision.changeIds.length,
        decisionHash: decision.decisionHash,
      })),
      ...selection.artifactSelections.map(artifact => ({
        selectionRevision: selection.revision,
        kind: "artifact" as const,
        decisionId: artifact.artifactSelectionId,
        action: "publish-artifact" as const,
        scope: artifact.scope,
        path: artifact.path,
        changeCount: artifact.changeIds.length,
        decisionHash: artifact.selectionHash,
      })),
    ]);
    if (rows.length !== expected.length) {
      throw proposalCorrupt(
        `Proposal ${state.reservation.transitionId} selection index is incomplete`,
      );
    }
    for (let index = 0; index < expected.length; index++) {
      const actual = proposalSelectionDecisionFromRow(rows[index]!);
      const expectedEntry = expected[index]!;
      const expectedOrdinal = expected.slice(0, index).filter(
        entry =>
          entry.selectionRevision === expectedEntry.selectionRevision,
      ).length;
      const { ordinal: _ordinal, ...actualBody } = actual;
      if (
        actual.ordinal !== expectedOrdinal
        || proposalJson(actualBody) !== proposalJson(expectedEntry)
      ) {
        throw proposalCorrupt(
          `Proposal ${state.reservation.transitionId} selection index entry ${index} changed`,
        );
      }
    }
  }

  private assertProposalCurationDecisions(
    state: ProposalTransitionState,
    receipt: ProposalCurationToolReceipt,
  ): void {
    if (!state.inventory || !state.protectedSet) {
      throw proposalCorrupt("Proposal curation decision lost O or H");
    }
    const changes = new Map(
      state.inventory.entries.map(entry => [entry.changeId, entry]),
    );
    const protectedIds = new Set(
      state.protectedSet.entries.map(entry => entry.changeId),
    );
    const active = new Map<string, string>();
    const priorRows = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_curation_decisions
      WHERE transition_id = ? AND target_selection_revision = ?
      ORDER BY receipt_sequence
    `).all(
      receipt.transitionId,
      receipt.targetSelectionRevision,
    ) as SqlRow[];
    for (const row of priorRows) {
      const prior = proposalCurationDecisionFromRow(row);
      for (const changeId of prior.changeIds) {
        active.set(changeId, prior.decisionId);
      }
    }
    for (const decision of receipt.decisions) {
      if (decision.toolCallId !== receipt.toolCallId) {
        throw proposalState(
          "Proposal curation decision changed tool-call identity",
        );
      }
      const expectedPrior = [...new Set(decision.changeIds.flatMap(changeId => {
        const prior = active.get(changeId);
        return prior ? [prior] : [];
      }))].sort((left, right) =>
        Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")));
      if (proposalJson(expectedPrior) !== proposalJson(decision.priorDecisionIds)) {
        throw proposalState(
          "Proposal curation decision changed its append-only ancestry",
        );
      }
      for (const changeId of decision.changeIds) {
        const change = changes.get(changeId);
        if (!change) {
          throw proposalState(
            `Proposal curation decision names unknown change ${changeId}`,
          );
        }
        if (
          decision.scope === "exact"
            ? change.path !== decision.path
            : change.path !== decision.path
              && !change.path.startsWith(`${decision.path}/`)
        ) {
          throw proposalState(
            "Proposal curation decision scope changed exact expansion",
          );
        }
        if (protectedIds.has(changeId)) {
          throw proposalState(
            "Mechanically protected proposal state cannot receive a receiver decision",
          );
        }
        if (
          decision.action === "promote"
          && change.after.kind === "unsupported"
        ) {
          throw proposalState(
            "Unsupported proposal state cannot be promoted",
          );
        }
        if (
          decision.action === "publish-artifact"
          && change.after.kind !== "file"
        ) {
          throw proposalState(
            "Only a proposed regular-file state can become an artifact",
          );
        }
        active.set(changeId, decision.decisionId);
      }
    }
  }

  private insertProposalRecovery(recoveryInput: ProposalRecoveryRecord): void {
    const recovery = normalizeProposalRecoveryRecord(recoveryInput);
    const existing = this.proposalDatabase.prepare(`
      SELECT recovery_json FROM proposal_recoveries WHERE recovery_hash = ?
    `).get(recovery.recoveryHash) as SqlRow | undefined;
    if (existing) {
      if (
        proposalJson(recovery)
          !== requiredString(existing, "recovery_json")
      ) {
        throw proposalCorrupt(
          `Proposal recovery ${recovery.recoveryHash} changed identity`,
        );
      }
      return;
    }
    this.proposalDatabase.prepare(`
      INSERT INTO proposal_recoveries(
        recovery_hash, transition_id, classification,
        recovery_json, classified_at
      ) VALUES (?, ?, ?, ?, ?)
    `).run(
      recovery.recoveryHash,
      recovery.transitionId,
      recovery.classification,
      proposalJson(recovery),
      recovery.classifiedAt,
    );
  }

  private insertProposalAcceptedObjectRecovery(
    recoveryInput: WorkflowProposalAcceptedObjectRecovery,
  ): void {
    const recovery = normalizeWorkflowProposalAcceptedObjectRecovery(
      recoveryInput,
    );
    const existing = this.proposalDatabase.prepare(`
      SELECT recovery_json FROM proposal_accepted_object_recoveries
      WHERE recovery_hash = ?
    `).get(recovery.recoveryHash) as SqlRow | undefined;
    if (existing) {
      if (
        requiredString(existing, "recovery_json") !== proposalJson(recovery)
      ) {
        throw proposalCorrupt(
          `Accepted object recovery ${recovery.recoveryHash} changed identity`,
        );
      }
      return;
    }
    this.proposalDatabase.prepare(`
      INSERT INTO proposal_accepted_object_recoveries(
        recovery_hash, project_id, object_id, classification,
        recovery_json, classified_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      recovery.recoveryHash,
      recovery.projectId,
      recovery.objectId,
      recovery.classification,
      proposalJson(recovery),
      recovery.classifiedAt,
    );
  }

  private insertProposalRetention(
    record: WorkflowProposalRetentionRecord,
  ): void {
    const body = proposalRetentionBody(record);
    const existing = this.proposalDatabase.prepare(`
      SELECT record_json FROM proposal_retention_classifications
      WHERE classification_id = ?
    `).get(record.classificationId) as SqlRow | undefined;
    if (existing) {
      if (requiredString(existing, "record_json") !== proposalJson(body)) {
        throw proposalCorrupt(
          `Proposal retention ${record.classificationId} changed identity`,
        );
      }
      return;
    }
    this.proposalDatabase.prepare(`
      INSERT INTO proposal_retention_classifications(
        classification_id, transition_id, object_id, role, classification,
        exists_now, read_only, created_at, age_milliseconds, logical_bytes,
        size_complete, recovery_hash, classification_hash,
        classified_at, record_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.classificationId,
      record.transitionId,
      record.objectId,
      record.role,
      record.classification,
      record.exists ? 1 : 0,
      record.readOnly === null ? null : record.readOnly ? 1 : 0,
      record.createdAt,
      record.ageMilliseconds,
      record.logicalBytes,
      record.sizeComplete ? 1 : 0,
      record.recoveryHash,
      record.classificationHash,
      record.classifiedAt,
      proposalJson(body),
    );
  }

  private assertFormat(): void {
    this.assertOpen();
    let row: SqlRow | undefined;
    try {
      row = this.proposalDatabase.prepare(
        "SELECT * FROM proposal_database_metadata WHERE singleton = 1",
      ).get() as SqlRow | undefined;
    } catch (error) {
      throw new WorkflowProposalDatabaseFormatError(
        "Refusing database without the proposal-handoff format; rebuild it",
        { cause: error },
      );
    }
    if (
      !row
      || requiredString(row, "format") !== WORKFLOW_PROPOSAL_DATABASE_FORMAT
      || requiredNumber(row, "format_version")
        !== WORKFLOW_PROPOSAL_DATABASE_FORMAT_VERSION
      || requiredString(row, "policy_hash") !== PROPOSAL_HANDOFF_POLICY_HASH
      || requiredString(row, "curation_policy_hash")
        !== PROPOSAL_CURATION_POLICY_HASH
      || requiredString(row, "settlement_policy_hash")
        !== PROPOSAL_SETTLEMENT_POLICY_HASH
      || requiredString(row, "live_apply_policy_hash")
        !== PROPOSAL_LIVE_APPLY_POLICY_HASH
    ) {
      throw new WorkflowProposalDatabaseFormatError(
        "Refusing old or policy-incompatible proposal database; no migration is supported",
      );
    }
    try {
      assertIsoDate(
        requiredString(row, "created_at"),
        "proposal database creation time",
      );
    } catch (error) {
      throw proposalCorrupt("Proposal database metadata is corrupt", error);
    }
  }

  private proposalTransaction<T>(body: () => T): T {
    this.assertOpen();
    this.proposalDatabase.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.fault("before-commit");
      this.proposalDatabase.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.proposalDatabase.exec("ROLLBACK");
      } catch {
        /* preserve original */
      }
      if (
        error instanceof WorkflowProposalDatabaseStateError
        || error instanceof WorkflowProposalDatabaseCorruptionError
        || error instanceof WorkflowProposalDatabaseFormatError
        || error instanceof TypeError
      ) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (/constraint|foreign key|unique/iu.test(message)) {
        throw proposalState(`Proposal database rejected state: ${message}`);
      }
      throw error;
    }
  }

  private fault(point: WorkflowProposalDatabaseFaultPoint): void {
    this.options.faultInjector?.(point);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("Workflow proposal database connection is closed");
    }
  }
}

function proposalJson(value: unknown): string {
  return stableJson(value);
}

function proposalState(message: string): WorkflowProposalDatabaseStateError {
  return new WorkflowProposalDatabaseStateError(message);
}

function proposalCorrupt(
  message: string,
  cause?: unknown,
): WorkflowProposalDatabaseCorruptionError {
  return new WorkflowProposalDatabaseCorruptionError(
    message,
    cause === undefined ? undefined : { cause },
  );
}

function assertProposalDatabaseProjectId(value: string): void {
  if (!/^project_[a-f0-9]{32}$/u.test(value)) {
    throw new TypeError("Invalid managed proposal project id");
  }
}

function assertProposalDatabaseTransitionId(value: string): void {
  if (!/^transition_[a-f0-9]{32}$/u.test(value)) {
    throw new TypeError("Invalid proposal transition id");
  }
}

function assertProposalDatabasePath(value: string): void {
  assertProposalPath(value, "proposal inventory prefix");
}

function normalizeProposalDatabaseSource(
  input: ProposalTransitionReservation["source"],
): ProposalTransitionReservation["source"] {
  const value = canonicalJsonValue(input as unknown as JsonValue, {
    maxBytes: 8 * 1024,
    maxDepth: 4,
    maxNodes: 32,
    maxStringScalars: 8_192,
  }) as unknown as Record<string, unknown>;
  const keys = Object.keys(value).sort().join(",");
  if (
    keys !== [
      "acceptedLineageHash",
      "authorityHash",
      "objectId",
      "readOnly",
      "receiptHash",
      "role",
    ].sort().join(",")
    || value.role !== "Q"
    || value.readOnly !== true
    || typeof value.objectId !== "string"
    || !/^obj_[a-f0-9]{32}$/u.test(value.objectId)
  ) {
    throw new TypeError("Managed project source is not exact immutable Q");
  }
  if (
    typeof value.receiptHash !== "string"
    || typeof value.authorityHash !== "string"
    || typeof value.acceptedLineageHash !== "string"
  ) {
    throw new TypeError("Managed project source lacks exact Q hashes");
  }
  assertHash(value.receiptHash, "managed Q receipt hash");
  assertHash(value.authorityHash, "managed Q authority hash");
  assertHash(value.acceptedLineageHash, "managed Q lineage hash");
  return deepFreezeJson(
    value as unknown as JsonValue,
  ) as unknown as ProposalTransitionReservation["source"];
}

function createManagedProjectRecord(input: {
  projectId: string;
  initialSource: ProposalTransitionReservation["source"];
  registeredAt: string;
}): WorkflowManagedProjectRecord {
  const body = {
    format: "pi-workflow-managed-project" as const,
    formatVersion: 1 as const,
    projectId: input.projectId,
    initialSource: input.initialSource,
    policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    registeredAt: input.registeredAt,
  };
  return deepFreezeJson({
    ...body,
    projectHash: stableHash({
      format: "pi-workflow-managed-project-record",
      value: body,
    }),
  } as unknown as JsonValue) as unknown as WorkflowManagedProjectRecord;
}

function normalizeManagedProjectRecord(
  input: unknown,
): WorkflowManagedProjectRecord {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw proposalCorrupt("Managed project record is not an object");
  }
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",") !== [
      "format",
      "formatVersion",
      "initialSource",
      "policyHash",
      "projectHash",
      "projectId",
      "registeredAt",
    ].sort().join(",")
    || value.format !== "pi-workflow-managed-project"
    || value.formatVersion !== 1
    || typeof value.projectId !== "string"
    || typeof value.registeredAt !== "string"
    || value.policyHash !== PROPOSAL_HANDOFF_POLICY_HASH
  ) {
    throw proposalCorrupt("Managed project record has another format");
  }
  assertProposalDatabaseProjectId(value.projectId);
  assertIsoDate(value.registeredAt, "managed project registration time");
  const expected = createManagedProjectRecord({
    projectId: value.projectId,
    initialSource: normalizeProposalDatabaseSource(
      value.initialSource as ProposalTransitionReservation["source"],
    ),
    registeredAt: value.registeredAt,
  });
  if (proposalJson(expected) !== proposalJson(value)) {
    throw proposalCorrupt("Managed project record changed identity");
  }
  return expected;
}

function managedProjectFromProposalRow(
  row: SqlRow,
): WorkflowManagedProjectRecord {
  const record = normalizeManagedProjectRecord(parseProposalRowJson(
    row,
    "record_json",
    "managed project",
  ));
  if (
    record.projectId !== requiredString(row, "project_id")
    || record.policyHash !== requiredString(row, "policy_hash")
    || record.initialSource.objectId
      !== requiredString(row, "initial_object_id")
    || record.projectHash !== requiredString(row, "project_hash")
    || record.registeredAt !== requiredString(row, "registered_at")
  ) {
    throw proposalCorrupt(
      `Managed project ${record.projectId} differs from its index`,
    );
  }
  return record;
}

function createInitialAcceptedLineage(
  project: WorkflowManagedProjectRecord,
): WorkflowAcceptedLineageRecord {
  const source = project.initialSource;
  return sealAcceptedLineageRecord({
    format: "pi-workflow-accepted-lineage",
    formatVersion: 1,
    projectId: project.projectId,
    revision: 0,
    acceptedObjectId: source.objectId,
    acceptedObjectReceiptHash: source.receiptHash,
    acceptedAuthorityHash: source.authorityHash,
    lineageHash: source.acceptedLineageHash,
    sourceTransitionId: null,
    policyHash: project.policyHash,
    acceptedAt: project.registeredAt,
  });
}

function createAcceptedLineageRecord(input: {
  projectId: string;
  revision: number;
  acceptedObjectId: string;
  acceptedObjectReceiptHash: string;
  acceptedAuthorityHash: string;
  priorLineageHash: string;
  sourceTransitionId: string;
  settlementHash: string;
  acceptedAt: string;
}): WorkflowAcceptedLineageRecord {
  const lineageHash = stableHash({
    format: "pi-workflow-accepted-lineage-link",
    projectId: input.projectId,
    revision: input.revision,
    priorLineageHash: input.priorLineageHash,
    acceptedObjectId: input.acceptedObjectId,
    acceptedObjectReceiptHash: input.acceptedObjectReceiptHash,
    acceptedAuthorityHash: input.acceptedAuthorityHash,
    sourceTransitionId: input.sourceTransitionId,
    settlementHash: input.settlementHash,
    policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
  });
  return sealAcceptedLineageRecord({
    format: "pi-workflow-accepted-lineage",
    formatVersion: 1,
    projectId: input.projectId,
    revision: input.revision,
    acceptedObjectId: input.acceptedObjectId,
    acceptedObjectReceiptHash: input.acceptedObjectReceiptHash,
    acceptedAuthorityHash: input.acceptedAuthorityHash,
    lineageHash,
    sourceTransitionId: input.sourceTransitionId,
    policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    acceptedAt: input.acceptedAt,
  });
}

function sealAcceptedLineageRecord(
  body: Omit<WorkflowAcceptedLineageRecord, "recordHash">,
): WorkflowAcceptedLineageRecord {
  const recordHash = stableHash({
    format: "pi-workflow-accepted-lineage-record",
    value: body,
  });
  return deepFreezeJson({
    ...body,
    recordHash,
  } as unknown as JsonValue) as unknown as WorkflowAcceptedLineageRecord;
}

function normalizeAcceptedLineageRecord(
  input: unknown,
): WorkflowAcceptedLineageRecord {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw proposalCorrupt("Accepted lineage record is not an object");
  }
  const value = input as unknown as WorkflowAcceptedLineageRecord;
  if (
    Object.keys(value).sort().join(",") !== [
      "acceptedAt",
      "acceptedAuthorityHash",
      "acceptedObjectId",
      "acceptedObjectReceiptHash",
      "format",
      "formatVersion",
      "lineageHash",
      "policyHash",
      "projectId",
      "recordHash",
      "revision",
      "sourceTransitionId",
    ].sort().join(",")
    || value.format !== "pi-workflow-accepted-lineage"
    || value.formatVersion !== 1
    || value.policyHash !== PROPOSAL_HANDOFF_POLICY_HASH
  ) {
    throw proposalCorrupt("Accepted lineage record has another format");
  }
  assertProposalDatabaseProjectId(value.projectId);
  if (!Number.isSafeInteger(value.revision) || value.revision < 0) {
    throw proposalCorrupt("Accepted lineage has an invalid revision");
  }
  if (!/^obj_[a-f0-9]{32}$/u.test(value.acceptedObjectId)) {
    throw proposalCorrupt("Accepted lineage has an invalid object id");
  }
  assertHash(value.acceptedObjectReceiptHash, "accepted object receipt hash");
  assertHash(value.acceptedAuthorityHash, "accepted object authority hash");
  assertHash(value.lineageHash, "accepted lineage hash");
  assertHash(value.recordHash, "accepted lineage record hash");
  if (value.sourceTransitionId !== null) {
    assertProposalDatabaseTransitionId(value.sourceTransitionId);
  }
  assertIsoDate(value.acceptedAt, "accepted lineage time");
  const { recordHash: _recordHash, ...body } = value;
  if (
    value.recordHash !== stableHash({
      format: "pi-workflow-accepted-lineage-record",
      value: body,
    })
  ) {
    throw proposalCorrupt("Accepted lineage record hash changed");
  }
  return deepFreezeJson(
    structuredClone(value) as unknown as JsonValue,
  ) as unknown as WorkflowAcceptedLineageRecord;
}

function acceptedLineageFromProposalRow(
  row: SqlRow,
): WorkflowAcceptedLineageRecord {
  const record = normalizeAcceptedLineageRecord(parseProposalRowJson(
    row,
    "record_json",
    "accepted lineage",
  ));
  if (
    record.projectId !== requiredString(row, "project_id")
    || record.revision !== requiredNumber(row, "revision")
    || record.acceptedObjectId
      !== requiredString(row, "accepted_object_id")
    || record.lineageHash !== requiredString(row, "lineage_hash")
    || record.recordHash !== requiredString(row, "record_hash")
    || record.sourceTransitionId
      !== (optionalString(row, "source_transition_id") ?? null)
    || record.acceptedAt !== requiredString(row, "accepted_at")
  ) {
    throw proposalCorrupt(
      `Accepted lineage ${record.projectId}/${record.revision} differs from its index`,
    );
  }
  if ("accepted_object_receipt_hash" in row && (
    record.acceptedObjectReceiptHash
      !== requiredString(row, "accepted_object_receipt_hash")
    || record.acceptedAuthorityHash
      !== requiredString(row, "accepted_authority_hash")
    || record.policyHash !== requiredString(row, "policy_hash")
  )) {
    throw proposalCorrupt(
      `Current accepted lineage ${record.projectId} differs from its evidence`,
    );
  }
  return record;
}

function insertAcceptedLineage(
  database: DatabaseSync,
  record: WorkflowAcceptedLineageRecord,
  insertCurrent: boolean,
): void {
  if (insertCurrent) {
    database.prepare(`
      INSERT INTO accepted_lineages(
        project_id, revision, accepted_object_id,
        accepted_object_receipt_hash, accepted_authority_hash, lineage_hash,
        source_transition_id, policy_hash, accepted_at, record_hash,
        record_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.projectId,
      record.revision,
      record.acceptedObjectId,
      record.acceptedObjectReceiptHash,
      record.acceptedAuthorityHash,
      record.lineageHash,
      record.sourceTransitionId,
      record.policyHash,
      record.acceptedAt,
      record.recordHash,
      proposalJson(record),
    );
  }
  database.prepare(`
    INSERT INTO accepted_lineage_history(
      project_id, revision, accepted_object_id, lineage_hash,
      source_transition_id, record_hash, record_json, accepted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.projectId,
    record.revision,
    record.acceptedObjectId,
    record.lineageHash,
    record.sourceTransitionId,
    record.recordHash,
    proposalJson(record),
    record.acceptedAt,
  );
}

function assertReservationSourceIsCurrent(
  reservation: ProposalTransitionReservation,
  accepted: WorkflowAcceptedLineageRecord,
): void {
  if (
    reservation.projectId !== accepted.projectId
    || reservation.source.objectId !== accepted.acceptedObjectId
    || reservation.source.receiptHash
      !== accepted.acceptedObjectReceiptHash
    || reservation.source.authorityHash !== accepted.acceptedAuthorityHash
    || reservation.source.acceptedLineageHash !== accepted.lineageHash
    || !reservation.source.readOnly
    || reservation.policyHash !== accepted.policyHash
  ) {
    throw proposalState(
      `Proposal transition ${reservation.transitionId} uses stale accepted authority`,
    );
  }
}

function insertProposalObjectBinding(
  database: DatabaseSync,
  binding: ProposalPhysicalObjectBinding,
  boundAt: string,
): void {
  database.prepare(`
    INSERT INTO proposal_object_bindings(
      object_id, transition_id, role, selection_revision, selection_id,
      source_object_id, expected_read_only, policy_hash, binding_hash,
      binding_json, bound_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    binding.objectId,
    binding.transitionId,
    binding.role,
    binding.selectionRevision,
    binding.selectionId,
    binding.sourceObjectId,
    binding.expectedReadOnly ? 1 : 0,
    binding.policyHash,
    binding.bindingHash,
    proposalJson(binding),
    boundAt,
  );
}

function insertProposalStateRecord(
  database: DatabaseSync,
  transitionId: string,
  family: ProposalStateRecordFamily,
  ordinal: number,
  record: unknown,
  recordId: string,
  recordedAt: string,
): void {
  database.prepare(`
    INSERT INTO proposal_state_records(
      transition_id, family, ordinal, record_id, record_hash,
      record_json, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    transitionId,
    family,
    ordinal,
    recordId,
    proposalStateStorageHash(family, record),
    proposalJson(record),
    recordedAt,
  );
}

function proposalStateStorageHash(
  family: ProposalStateRecordFamily,
  record: unknown,
): string {
  return stableHash({
    format: "pi-workflow-proposal-sqlite-record",
    family,
    record,
  });
}

function proposalStateRecordIdentity(
  family: ProposalStateRecordFamily,
  record: unknown,
): string {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw proposalCorrupt(`Proposal ${family} record is not an object`);
  }
  const value = record as Record<string, unknown>;
  const field: string = {
    "status-transition": "transitionHash",
    "object-receipt": "objectId",
    message: "messageId",
    selection: "selectionId",
    "selection-objects": "selectionId",
    "publication-manifest": "manifestHash",
    "publication-receipt": "publicationAttemptId",
    "final-inspection": "inspectionId",
    verification: "verificationId",
    "process-absence": "processAbsenceHash",
    acknowledgement: "acknowledgementId",
    failure: "failureId",
    "committed-command": "commandId",
  }[family]!;
  const identity = value[field];
  if (typeof identity !== "string" || identity.length === 0) {
    throw proposalCorrupt(
      `Proposal ${family} record has no stable identity`,
    );
  }
  return identity;
}

function insertProposalSelectionDecisionIndex(
  database: DatabaseSync,
  selection: ProposalTransitionState["selections"][number],
): void {
  let ordinal = 0;
  for (const decision of selection.projectDecisions) {
    database.prepare(`
      INSERT INTO proposal_selection_decisions(
        transition_id, selection_revision, ordinal, decision_kind,
        decision_id, action, scope, path, change_count, decision_hash
      ) VALUES (?, ?, ?, 'project', ?, ?, ?, ?, ?, ?)
    `).run(
      selection.transitionId,
      selection.revision,
      ordinal++,
      decision.decisionId,
      decision.action,
      decision.scope,
      decision.path,
      decision.changeIds.length,
      decision.decisionHash,
    );
  }
  for (const artifact of selection.artifactSelections) {
    database.prepare(`
      INSERT INTO proposal_selection_decisions(
        transition_id, selection_revision, ordinal, decision_kind,
        decision_id, action, scope, path, change_count, decision_hash
      ) VALUES (?, ?, ?, 'artifact', ?, 'publish-artifact', ?, ?, ?, ?)
    `).run(
      selection.transitionId,
      selection.revision,
      ordinal++,
      artifact.artifactSelectionId,
      artifact.scope,
      artifact.path,
      artifact.changeIds.length,
      artifact.selectionHash,
    );
  }
}

function proposalStateBindings(
  state: ProposalTransitionState,
): ProposalPhysicalObjectBinding[] {
  return [
    state.reservation.writableObject,
    state.reservation.proposalObject,
    ...state.selectionObjects.flatMap(objects => [
      objects.candidateObject,
      objects.finalObject,
    ]),
  ];
}

function assertProposalStateAppendOnly(
  previous: ProposalTransitionState,
  next: ProposalTransitionState,
): void {
  if (
    proposalJson(previous.reservation) !== proposalJson(next.reservation)
    || next.revision < previous.revision
  ) {
    throw proposalCorrupt("Proposal reducer changed immutable transition identity");
  }
  const arrays: Array<[readonly unknown[], readonly unknown[], string]> = [
    [previous.transitions, next.transitions, "status transitions"],
    [previous.objectReceipts, next.objectReceipts, "object receipts"],
    [previous.messages, next.messages, "messages"],
    [previous.selections, next.selections, "selections"],
    [previous.selectionObjects, next.selectionObjects, "selection objects"],
    [
      previous.publicationManifests,
      next.publicationManifests,
      "publication manifests",
    ],
    [
      previous.publicationReceipts,
      next.publicationReceipts,
      "publication receipts",
    ],
    [previous.finalInspections, next.finalInspections, "final inspections"],
    [previous.verifications, next.verifications, "verifications"],
    [
      previous.processAbsenceEvidence,
      next.processAbsenceEvidence,
      "process-absence evidence",
    ],
    [previous.acknowledgements, next.acknowledgements, "acknowledgements"],
    [previous.failures, next.failures, "failures"],
    [
      previous.committedCommands,
      next.committedCommands,
      "committed commands",
    ],
    [previous.attempts, next.attempts, "command attempts"],
  ];
  for (const [before, after, label] of arrays) {
    assertAppendOnlyArray(before, after, `proposal ${label}`);
  }
  if (
    previous.inventory
    && proposalJson(previous.inventory) !== proposalJson(next.inventory)
    || previous.protectedSet
    && proposalJson(previous.protectedSet) !== proposalJson(next.protectedSet)
    || previous.settlement
    && proposalJson(previous.settlement) !== proposalJson(next.settlement)
    || !previous.inventory && Boolean(next.inventory) !== Boolean(next.protectedSet)
  ) {
    throw proposalCorrupt("Proposal reducer rewrote immutable singleton evidence");
  }
}

function assertAppendOnlyArray(
  previous: readonly unknown[],
  next: readonly unknown[],
  label: string,
): void {
  if (
    next.length < previous.length
    || previous.some(
      (entry, index) => proposalJson(entry) !== proposalJson(next[index]),
    )
  ) {
    throw proposalCorrupt(`${label} are not append-only`);
  }
}

function proposalArtifactFromRow(
  row: SqlRow,
): WorkflowProposalArtifactRecord {
  const record: WorkflowProposalArtifactRecord = {
    digest: requiredString(row, "digest"),
    kind: requiredString(
      row,
      "kind",
    ) as WorkflowProposalArtifactRecord["kind"],
    mediaType: requiredString(
      row,
      "media_type",
    ) as WorkflowProposalArtifactRecord["mediaType"],
    bytes: requiredNumber(row, "bytes"),
    bodyName: requiredString(row, "body_name"),
    contentHash: requiredString(row, "content_hash"),
    recordHash: requiredString(row, "record_hash"),
    createdAt: requiredString(row, "created_at"),
    verifiedAt: requiredString(row, "verified_at"),
  };
  if (
    !/^sha256:[a-f0-9]{64}$/u.test(record.digest)
    || !["observed-inventory", "protected-set"].includes(record.kind)
    || record.mediaType !== "application/json"
    || record.bytes < 1
    || record.bodyName !== `${record.digest.slice(7)}.json`
    || record.contentHash !== record.digest
    || record.recordHash !== stableHash({
      format: "pi-workflow-proposal-artifact",
      digest: record.digest,
      kind: record.kind,
      mediaType: record.mediaType,
      bytes: record.bytes,
      bodyName: record.bodyName,
      contentHash: record.contentHash,
      createdAt: record.createdAt,
      verifiedAt: record.verifiedAt,
    })
  ) {
    throw proposalCorrupt(
      `Proposal artifact ${record.digest} changed identity`,
    );
  }
  assertIsoDate(record.createdAt, "proposal artifact creation time");
  assertIsoDate(record.verifiedAt, "proposal artifact verification time");
  return Object.freeze(record);
}

function proposalLiveApplicationFromRow(
  row: SqlRow,
): WorkflowProposalLiveApplicationRecord {
  const value = normalizeProposalLiveApplication(parseProposalRowJson(
    row,
    "record_json",
    "proposal live application",
  ));
  if (
    value.applicationId !== requiredString(row, "application_id")
    || value.projectId !== requiredString(row, "project_id")
    || value.transitionId !== requiredString(row, "transition_id")
    || value.acceptedLineageHash
      !== requiredString(row, "accepted_lineage_hash")
    || value.finalObjectId !== requiredString(row, "final_object_id")
    || value.selectionId !== requiredString(row, "selection_id")
    || value.manifestHash !== requiredString(row, "manifest_hash")
    || value.status !== requiredString(row, "status")
    || value.revision !== requiredNumber(row, "semantic_revision")
    || value.recordHash !== requiredString(row, "record_hash")
    || value.createdAt !== requiredString(row, "created_at")
    || value.updatedAt !== requiredString(row, "updated_at")
  ) {
    throw proposalCorrupt(
      `Proposal live application ${value.applicationId} differs from its index`,
    );
  }
  return value;
}

function liveApplicationIdentity(
  value: WorkflowProposalLiveApplicationRecord,
): unknown {
  return {
    format: value.format,
    formatVersion: value.formatVersion,
    applicationId: value.applicationId,
    projectId: value.projectId,
    transitionId: value.transitionId,
    acceptedLineageHash: value.acceptedLineageHash,
    sourceObjectId: value.sourceObjectId,
    finalObjectId: value.finalObjectId,
    finalObjectReceiptHash: value.finalObjectReceiptHash,
    selectionId: value.selectionId,
    manifestHash: value.manifestHash,
    changedPaths: value.changedPaths,
  };
}

function compareProposalUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function proposalInventoryIndexFromRow(
  row: SqlRow,
): WorkflowProposalInventoryPage["entries"][number] {
  const reasons = parseProposalRowJson(
    row,
    "protection_reasons_json",
    "proposal protection reasons",
  );
  if (
    !Array.isArray(reasons)
    || reasons.some(reason => typeof reason !== "string")
  ) {
    throw proposalCorrupt("Proposal protection index is invalid");
  }
  return {
    ordinal: requiredNumber(row, "ordinal"),
    changeId: requiredString(row, "change_id"),
    path: requiredString(row, "path"),
    operation: requiredString(
      row,
      "operation",
    ) as WorkflowProposalInventoryPage["entries"][number]["operation"],
    beforeKind: requiredString(
      row,
      "before_kind",
    ) as WorkflowProposalInventoryPage["entries"][number]["beforeKind"],
    afterKind: requiredString(
      row,
      "after_kind",
    ) as WorkflowProposalInventoryPage["entries"][number]["afterKind"],
    protected: requiredNumber(row, "protected") === 1,
    protectionReasons: reasons as string[],
    dependencyCount: requiredNumber(row, "dependency_count"),
    changeHash: requiredString(row, "change_hash"),
  };
}

function proposalSelectionDecisionFromRow(
  row: SqlRow,
): WorkflowProposalSelectionDecisionIndexRecord {
  return {
    selectionRevision: requiredNumber(row, "selection_revision"),
    ordinal: requiredNumber(row, "ordinal"),
    kind: requiredString(
      row,
      "decision_kind",
    ) as WorkflowProposalSelectionDecisionIndexRecord["kind"],
    decisionId: requiredString(row, "decision_id"),
    action: requiredString(
      row,
      "action",
    ) as WorkflowProposalSelectionDecisionIndexRecord["action"],
    scope: requiredString(
      row,
      "scope",
    ) as WorkflowProposalSelectionDecisionIndexRecord["scope"],
    path: requiredString(row, "path"),
    changeCount: requiredNumber(row, "change_count"),
    decisionHash: requiredString(row, "decision_hash"),
  };
}

function proposalCurationToolReceiptFromRow(
  row: SqlRow,
): ProposalCurationToolReceipt {
  const receipt = normalizeProposalCurationToolReceipt(parseProposalRowJson(
    row,
    "receipt_json",
    "proposal curation tool receipt",
  ));
  if (
    receipt.transitionId !== requiredString(row, "transition_id")
    || receipt.targetSelectionRevision
      !== requiredNumber(row, "target_selection_revision")
    || receipt.sequence !== requiredNumber(row, "sequence")
    || receipt.toolCallId !== requiredString(row, "tool_call_id")
    || receipt.actorSessionId !== requiredString(row, "actor_session_id")
    || receipt.actorTurnId !== requiredString(row, "actor_turn_id")
    || receipt.toolName !== requiredString(row, "tool_name")
    || receipt.bindingHash !== requiredString(row, "binding_hash")
    || receipt.requestHash !== requiredString(row, "request_hash")
    || receipt.responseHash !== requiredString(row, "response_hash")
    || receipt.receiptHash !== requiredString(row, "receipt_hash")
    || receipt.recordedAt !== requiredString(row, "recorded_at")
  ) {
    throw proposalCorrupt(
      `Proposal curation receipt ${receipt.receiptHash} differs from its index`,
    );
  }
  return receipt;
}

function proposalCurationDecisionFromRow(
  row: SqlRow,
): ReturnType<typeof normalizeProposalCurationDecision> {
  const decision = normalizeProposalCurationDecision(parseProposalRowJson(
    row,
    "decision_json",
    "proposal curation decision",
  ));
  const changeIds = parseProposalRowJson(
    row,
    "change_ids_json",
    "proposal curation decision change ids",
  );
  if (
    decision.decisionId !== requiredString(row, "decision_id")
    || decision.transitionId !== requiredString(row, "transition_id")
    || decision.targetSelectionRevision
      !== requiredNumber(row, "target_selection_revision")
    || decision.toolCallId !== requiredString(row, "tool_call_id")
    || decision.kind !== requiredString(row, "decision_kind")
    || decision.action !== requiredString(row, "action")
    || decision.scope !== requiredString(row, "scope")
    || decision.path !== requiredString(row, "path")
    || proposalJson(decision.changeIds) !== proposalJson(changeIds)
    || decision.decisionHash !== requiredString(row, "decision_hash")
  ) {
    throw proposalCorrupt(
      `Proposal curation decision ${decision.decisionId} differs from its index`,
    );
  }
  return decision;
}

function proposalMessageDeliveryFromRow(
  row: SqlRow,
): ProposalMessageDelivery {
  const delivery = normalizeProposalMessageDelivery(parseProposalRowJson(
    row,
    "delivery_json",
    "proposal message delivery",
  ));
  if (
    delivery.deliveryId !== requiredString(row, "delivery_id")
    || delivery.messageId !== requiredString(row, "message_id")
    || delivery.recipientRole !== requiredString(row, "recipient_role")
    || delivery.recipientSessionId
      !== requiredString(row, "recipient_session_id")
    || delivery.attemptId !== requiredString(row, "attempt_id")
    || delivery.status !== requiredString(row, "status")
    || delivery.deliveryHash !== requiredString(row, "delivery_hash")
    || delivery.recordedAt !== requiredString(row, "recorded_at")
  ) {
    throw proposalCorrupt(
      `Proposal delivery ${delivery.deliveryId} differs from its index`,
    );
  }
  return delivery;
}

function assertDeliveryTransition(
  previous: ProposalMessageDelivery,
  next: ProposalMessageDelivery,
): void {
  if (
    previous.messageId !== next.messageId
    || previous.recipientRole !== next.recipientRole
    || previous.recipientSessionId !== next.recipientSessionId
    || previous.attemptId !== next.attemptId
  ) {
    throw proposalState(
      `Proposal delivery ${previous.deliveryId} changed stable identity`,
    );
  }
}

function proposalCommandAttemptFromRow(row: SqlRow): {
  attempt: ProposalCommandAttempt;
  result: ProposalCommandAttemptResult;
} {
  const attempt = normalizeProposalCommandAttempt(parseProposalRowJson(
    row,
    "attempt_json",
    "proposal command attempt",
  ));
  const result = parseProposalRowJson(
    row,
    "result_json",
    "proposal command result",
  ) as unknown as ProposalCommandAttemptResult;
  if (
    attempt.attemptId !== requiredString(row, "attempt_id")
    || attempt.command.transitionId !== requiredString(row, "transition_id")
    || attempt.command.commandId !== requiredString(row, "command_id")
    || attempt.command.commandHash !== requiredString(row, "command_hash")
    || attempt.command.kind !== requiredString(row, "kind")
    || result.attemptId !== attempt.attemptId
    || result.commandId !== attempt.command.commandId
    || result.commandHash !== attempt.command.commandHash
    || result.outcome !== requiredString(row, "outcome")
    || result.failureClass
      !== (optionalString(row, "failure_class") ?? null)
    || result.observedRevision !== requiredNumber(row, "observed_revision")
    || result.resultRevision !== requiredNumber(row, "result_revision")
    || result.recordedAt !== requiredString(row, "attempted_at")
  ) {
    throw proposalCorrupt(
      `Proposal command attempt ${attempt.attemptId} differs from its index`,
    );
  }
  return { attempt, result };
}

function parseProposalRowJson(
  row: SqlRow,
  field: string,
  label: string,
): unknown {
  const source = requiredString(row, field);
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch (error) {
    throw proposalCorrupt(`${label} contains invalid JSON`, error);
  }
  if (proposalJson(value) !== source) {
    throw proposalCorrupt(`${label} is not canonical JSON`);
  }
  return value;
}

function proposalRetentionBody(
  record: WorkflowProposalRetentionRecord,
): WorkflowProposalRetentionRecord {
  return { ...record };
}

function proposalRetentionFromRow(
  row: SqlRow,
): WorkflowProposalRetentionRecord {
  const value = parseProposalRowJson(
    row,
    "record_json",
    "proposal retention classification",
  ) as WorkflowProposalRetentionRecord;
  if (
    value.classificationId !== requiredString(row, "classification_id")
    || value.transitionId
      !== (optionalString(row, "transition_id") ?? null)
    || value.objectId !== requiredString(row, "object_id")
    || value.role !== (optionalString(row, "role") ?? null)
    || value.classification !== requiredString(row, "classification")
    || value.exists !== (requiredNumber(row, "exists_now") === 1)
    || value.readOnly !== (
      row.read_only === null
        ? null
        : requiredNumber(row, "read_only") === 1
    )
    || value.createdAt !== requiredString(row, "created_at")
    || value.ageMilliseconds !== requiredNumber(row, "age_milliseconds")
    || value.logicalBytes
      !== (optionalString(row, "logical_bytes") ?? null)
    || value.sizeComplete
      !== (requiredNumber(row, "size_complete") === 1)
    || value.recoveryHash
      !== (optionalString(row, "recovery_hash") ?? null)
    || value.classificationHash
      !== requiredString(row, "classification_hash")
    || value.classifiedAt !== requiredString(row, "classified_at")
  ) {
    throw proposalCorrupt(
      `Proposal retention ${value.classificationId} differs from its index`,
    );
  }
  const expectedHash = stableHash({
    format: "pi-workflow-proposal-retention-classification",
    transitionId: value.transitionId,
    objectId: value.objectId,
    role: value.role,
    classification: value.classification,
    exists: value.exists,
    readOnly: value.readOnly,
    createdAt: value.createdAt,
    ageMilliseconds: value.ageMilliseconds,
    logicalBytes: value.logicalBytes,
    sizeComplete: value.sizeComplete,
    recoveryHash: value.recoveryHash,
    classifiedAt: value.classifiedAt,
  });
  if (
    value.classificationHash !== expectedHash
    || value.classificationId !== `retention_${expectedHash.slice(7, 39)}`
  ) {
    throw proposalCorrupt(
      `Proposal retention ${value.classificationId} hash changed`,
    );
  }
  return Object.freeze(value);
}

function createProposalRetentionRecords(input: {
  states: ProposalTransitionState[];
  recoveries: ProposalRecoveryRecord[];
  acceptedLineages: WorkflowAcceptedLineageRecord[];
  acceptedRecoveries: WorkflowProposalAcceptedObjectRecovery[];
  acceptedObservationByProject: Map<
    string,
    WorkflowProposalAcceptedObjectObservation
  >;
  groups: Map<string, WorkflowProposalStartupObservation["transitions"][number]>;
  orphanedObjects: ProposalPhysicalObservation[];
  accountingByObject: Map<string, WorkflowProposalPhysicalAccounting>;
  classifiedAt: string;
}): WorkflowProposalRetentionRecord[] {
  const result: WorkflowProposalRetentionRecord[] = [];
  const recoveryByTransition = new Map(
    input.recoveries
      .filter(recovery => recovery.transitionId !== null)
      .map(recovery => [recovery.transitionId!, recovery]),
  );
  for (const state of input.states) {
    const transitionId = state.reservation.transitionId;
    const recovery = recoveryByTransition.get(transitionId);
    if (!recovery) {
      throw proposalCorrupt(
        `Proposal transition ${transitionId} lacks startup recovery`,
      );
    }
    const bindingById = new Map(
      proposalStateBindings(state).map(binding => [binding.objectId, binding]),
    );
    for (const observation of input.groups.get(transitionId)?.objects ?? []) {
      if (!observation.exists) continue;
      const binding = bindingById.get(observation.objectId);
      const classification: WorkflowProposalRetentionRecord["classification"] =
        !binding || recovery.classification === "orphaned-physical-object"
          ? "orphaned"
          : recovery.classification === "unresolved-physical-work"
            ? "unresolved"
            : observation.readOnly === false
              && (state.status === "accepted" || state.status === "rejected")
              ? "unresolved"
            : state.status === "rejected"
              ? "retained-rejected"
              : state.status === "accepted"
                && state.settlement?.acceptedObjectId === observation.objectId
                ? "accepted"
                : "active-proposal";
      result.push(createProposalRetentionRecord({
        transitionId,
        objectId: observation.objectId,
        role: binding?.role ?? null,
        classification,
        observation,
        accounting: input.accountingByObject.get(observation.objectId),
        fallbackCreatedAt: proposalObjectCreatedAt(state, observation.objectId),
        recoveryHash: recovery.recoveryHash,
        classifiedAt: input.classifiedAt,
      }));
    }
  }
  const orphanRecovery = input.recoveries.find(
    recovery => recovery.transitionId === null
      && recovery.classification === "orphaned-physical-object",
  );
  for (const observation of input.orphanedObjects) {
    result.push(createProposalRetentionRecord({
      transitionId: null,
      objectId: observation.objectId,
      role: null,
      classification: "orphaned",
      observation,
      accounting: input.accountingByObject.get(observation.objectId),
      fallbackCreatedAt: input.classifiedAt,
      recoveryHash: orphanRecovery?.recoveryHash ?? null,
      classifiedAt: input.classifiedAt,
    }));
  }
  const alreadyClassified = new Set(result.map(entry => entry.objectId));
  const acceptedRecoveryByProject = new Map(
    input.acceptedRecoveries.map(entry => [entry.projectId, entry]),
  );
  for (const lineage of input.acceptedLineages) {
    if (alreadyClassified.has(lineage.acceptedObjectId)) continue;
    const observation = input.acceptedObservationByProject.get(
      lineage.projectId,
    );
    if (
      !observation?.exists
      || observation.objectId !== lineage.acceptedObjectId
    ) continue;
    const recovery = acceptedRecoveryByProject.get(lineage.projectId);
    if (!recovery) {
      throw proposalCorrupt(
        `Accepted lineage ${lineage.projectId} lacks recovery`,
      );
    }
    result.push(createProposalRetentionRecord({
      transitionId: lineage.sourceTransitionId,
      objectId: lineage.acceptedObjectId,
      role: lineage.sourceTransitionId ? "F" : "Q",
      classification: recovery.classification,
      observation: {
        transitionId: lineage.sourceTransitionId
          ?? `transition_${stableHash({
            format: "pi-workflow-initial-accepted-transition",
            projectId: lineage.projectId,
          }).slice(7, 39)}`,
        objectId: observation.objectId,
        bindingHash: stableHash({
          format: "pi-workflow-accepted-object-binding",
          projectId: lineage.projectId,
          objectId: observation.objectId,
        }),
        exists: observation.exists,
        readOnly: observation.readOnly,
        receiptHash: observation.receiptHash,
      },
      accounting: input.accountingByObject.get(observation.objectId),
      fallbackCreatedAt: lineage.acceptedAt,
      recoveryHash: null,
      classifiedAt: input.classifiedAt,
    }));
  }
  return result;
}

function createProposalRetentionRecord(input: {
  transitionId: string | null;
  objectId: string;
  role: WorkflowProposalRetentionRecord["role"];
  classification: WorkflowProposalRetentionRecord["classification"];
  observation: ProposalPhysicalObservation;
  accounting: WorkflowProposalPhysicalAccounting | undefined;
  fallbackCreatedAt: string;
  recoveryHash: string | null;
  classifiedAt: string;
}): WorkflowProposalRetentionRecord {
  const createdAt = input.accounting?.createdAt ?? input.fallbackCreatedAt;
  const ageMilliseconds = Date.parse(input.classifiedAt) - Date.parse(createdAt);
  if (!Number.isSafeInteger(ageMilliseconds) || ageMilliseconds < 0) {
    throw new TypeError("Proposal retention age is invalid");
  }
  const hashBody = {
    format: "pi-workflow-proposal-retention-classification",
    transitionId: input.transitionId,
    objectId: input.objectId,
    role: input.role,
    classification: input.classification,
    exists: input.observation.exists,
    readOnly: input.observation.readOnly,
    createdAt,
    ageMilliseconds,
    logicalBytes: input.accounting?.logicalBytes ?? null,
    sizeComplete: input.accounting?.sizeComplete ?? false,
    recoveryHash: input.recoveryHash,
    classifiedAt: input.classifiedAt,
  };
  const classificationHash = stableHash(hashBody);
  return Object.freeze({
    classificationId: `retention_${classificationHash.slice(7, 39)}`,
    transitionId: input.transitionId,
    objectId: input.objectId,
    role: input.role,
    classification: input.classification,
    exists: input.observation.exists,
    readOnly: input.observation.readOnly,
    createdAt,
    ageMilliseconds,
    logicalBytes: input.accounting?.logicalBytes ?? null,
    sizeComplete: input.accounting?.sizeComplete ?? false,
    recoveryHash: input.recoveryHash,
    classificationHash,
    classifiedAt: input.classifiedAt,
  });
}

function proposalObjectCreatedAt(
  state: ProposalTransitionState,
  objectId: string,
): string {
  return state.objectReceipts.find(entry =>
    entry.objectId === objectId)?.createdAt ?? state.reservation.reservedAt;
}

function ensureProposalArtifactRoot(root: string): void {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw proposalState("Proposal artifact root is unsafe");
  }
  fs.chmodSync(root, 0o700);
}

function publishProposalArtifactBody(target: string, body: Buffer): void {
  const before = readExistingProposalArtifactBody(target);
  if (before) {
    if (!before.equals(body)) {
      throw proposalCorrupt(
        `Proposal artifact target ${path.basename(target)} changed content`,
      );
    }
    return;
  }
  const temporary = path.join(
    path.dirname(target),
    `.artifact-${crypto.randomUUID()}.tmp`,
  );
  const descriptor = fs.openSync(
    temporary,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
    0o600,
  );
  try {
    fs.writeFileSync(descriptor, body);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  try {
    try {
      fs.linkSync(temporary, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = readExistingProposalArtifactBody(target);
      if (!existing) {
        throw proposalCorrupt(
          `Proposal artifact target ${path.basename(target)} disappeared`,
        );
      }
      if (!existing.equals(body)) {
        throw proposalCorrupt(
          `Proposal artifact target ${path.basename(target)} collided`,
        );
      }
    }
    const directory = fs.openSync(
      path.dirname(target),
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
    );
    try {
      fs.fsyncSync(directory);
    } finally {
      fs.closeSync(directory);
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function readExistingProposalArtifactBody(target: string): Buffer | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (
    !stat.isFile()
    || stat.isSymbolicLink()
    || (stat.mode & 0o077) !== 0
  ) {
    throw proposalCorrupt(
      `Proposal artifact target ${path.basename(target)} is unsafe`,
    );
  }
  const descriptor = fs.openSync(
    target,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  try {
    const existing = fs.readFileSync(descriptor);
    if (existing.length !== stat.size) {
      throw proposalCorrupt(
        `Proposal artifact target ${path.basename(target)} changed while read`,
      );
    }
    return existing;
  } finally {
    fs.closeSync(descriptor);
  }
}

function checkedProposalDatabasePath(input: string): string {
  const databasePath = path.resolve(input);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(databasePath);
  } catch (error) {
    throw new WorkflowProposalDatabaseFormatError(
      `Proposal database is unavailable: ${databasePath}`,
      { cause: error },
    );
  }
  if (
    !stat.isFile()
    || stat.isSymbolicLink()
    || (stat.mode & 0o077) !== 0
  ) {
    throw new WorkflowProposalDatabaseFormatError(
      `Unsafe proposal database: ${databasePath}`,
    );
  }
  return databasePath;
}

function openProposalConnection(
  databasePath: string,
  readOnly: boolean,
  options: WorkflowProposalDatabaseOpenOptions,
  creating = false,
): DatabaseSync {
  const busyTimeoutMs =
    options.busyTimeoutMs ?? WORKFLOW_RUN_DATABASE_BUSY_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(busyTimeoutMs)
    || busyTimeoutMs < 1
    || busyTimeoutMs > 60_000
  ) {
    throw new TypeError("Invalid proposal SQLite busy timeout");
  }
  const database = new DatabaseSync(databasePath, {
    readOnly,
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
  });
  try {
    database.exec(
      `PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyTimeoutMs}${
        readOnly ? "" : "; PRAGMA synchronous = FULL"
      }`,
    );
    if (!creating) {
      const mode = pragmaText(database, "journal_mode").toLowerCase();
      if (mode !== "wal") {
        throw new WorkflowProposalDatabaseFormatError(
          `Proposal database journal mode is ${mode}, expected WAL`,
        );
      }
    }
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function assertOneProposalChange(
  result: { changes: number | bigint },
  label: string,
): void {
  if (Number(result.changes) !== 1) {
    throw proposalState(`Failed exact ${label} write`);
  }
}

function proposalPageLimit(value = 256): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_024) {
    throw new TypeError("Invalid proposal page limit");
  }
  return value;
}

function proposalInventoryPageLimit(value = 128): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 256) {
    throw new TypeError("Invalid proposal inventory page limit");
  }
  return value;
}

function escapeProposalLike(value: string): string {
  return value.replace(/[\\%_]/gu, character => `\\${character}`);
}

function insertInitialRun(
  database: DatabaseSync,
  options: CreateWorkflowRunDatabaseOptions,
  origin: WorkflowLaunchOrigin,
  rootScopeId: string,
): void {
  const snapshot = options.snapshot;
  database.prepare(`
    INSERT INTO runs(
      singleton, run_id, revision, workflow_id, workflow_name, workflow_source_hash,
      workflow_definition_hash, invocation_snapshot_hash, runtime_api_hash, invocation_hash,
      resources_hash, project_binding_hash, route_snapshot_hash, static_resources_hash, context_identity_hash,
      launch_authority, launch_origin_kind, launch_mode, launch_session_id, launch_project_root,
      launch_schedule_id, launch_schedule_definition_hash, launch_occurrence_id,
      launch_triggered_at, launch_nominal_trigger_at,
      exposure, policy_hash, project_trusted, status,
      safety_concurrency, safety_maximum_agent_launches, safety_memory_bytes, safety_tasks,
      safety_cpu_quota_percent, safety_cpu_weight, safety_output_bytes, safety_command_timeout_ms,
      root_scope_id, result_present, created_at, updated_at
    ) VALUES (
      1, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?
    )
  `).run(
    options.runId,
    snapshot.workflowId,
    snapshot.name,
    snapshot.sourceHash,
    snapshot.definitionHash,
    snapshot.snapshotHash,
    snapshot.runtimeApiHash,
    workflowInvocationIdentityHash(snapshot),
    snapshot.resourcesHash,
    workflowProjectBindingHash({
      runId: options.projectBinding.runId,
      projectId: options.projectBinding.projectId,
      canonicalRoot: options.projectBinding.canonicalRoot,
      cwdRelative: options.projectBinding.cwdRelative,
      liveAuthorityHash: stableHash(options.projectBinding.liveAuthority),
      ...(options.projectBinding.gitPointer
        ? { gitPointer: options.projectBinding.gitPointer }
        : {}),
      storageFilesystemUuid: options.projectBinding.storageFilesystemUuid,
      storageMetadataUuid: options.projectBinding.storageMetadataUuid,
      bootstrapFormat: options.projectBinding.bootstrapFormat,
      launchActionId: options.projectBinding.launchActionId,
      launchObjectId: options.projectBinding.launchObjectId,
    }),
    options.routeSnapshotHash,
    options.staticResourcesHash,
    options.contextIdentityHash,
    snapshot.launch.authority,
    origin.kind,
    origin.kind === "interactive" ? origin.mode : null,
    origin.kind === "interactive" ? origin.sessionId : null,
    origin.kind === "interactive" ? origin.projectRoot : null,
    origin.kind === "schedule" ? origin.scheduleId : null,
    origin.kind === "schedule" ? origin.scheduleDefinitionHash : null,
    origin.kind === "schedule" ? origin.occurrenceId : null,
    origin.kind === "schedule" ? origin.triggeredAt : null,
    origin.kind === "schedule" ? origin.nominalTriggerAt ?? null : null,
    snapshot.exposure,
    snapshot.launch.policyHash,
    snapshot.launch.projectTrusted ? 1 : 0,
    options.safety.concurrency,
    options.safety.maximumAgentLaunches,
    options.safety.memoryBytes,
    options.safety.tasks,
    options.safety.cpuQuotaPercent,
    options.safety.cpuWeight,
    options.safety.outputBytes,
    options.safety.commandTimeoutMs,
    rootScopeId,
    options.createdAt,
    options.createdAt,
  );
  const capabilities = [...snapshot.review.capabilities].sort();
  for (let ordinal = 0; ordinal < capabilities.length; ordinal++) {
    database.prepare(`
      INSERT INTO run_capabilities(run_id, ordinal, capability) VALUES (?, ?, ?)
    `).run(options.runId, ordinal, capabilities[ordinal]!);
  }
}

function insertProjectBinding(
  database: DatabaseSync,
  input: RegisterWorkflowProjectBindingInput,
): void {
  const liveAuthorityHash = stableHash(input.liveAuthority);
  const bindingHash = workflowProjectBindingHash({
    runId: input.runId,
    projectId: input.projectId,
    canonicalRoot: input.canonicalRoot,
    cwdRelative: input.cwdRelative,
    liveAuthorityHash,
    ...(input.gitPointer ? { gitPointer: input.gitPointer } : {}),
    storageFilesystemUuid: input.storageFilesystemUuid,
    storageMetadataUuid: input.storageMetadataUuid,
    bootstrapFormat: input.bootstrapFormat,
    launchActionId: input.launchActionId,
    launchObjectId: input.launchObjectId,
  });
  database.prepare(`
    INSERT INTO project_bindings(
      singleton, run_id, project_id, canonical_root, cwd_relative,
      live_filesystem_uuid, live_metadata_uuid, live_subvolume_uuid,
      live_parent_uuid, live_received_uuid, live_read_only, live_authority_hash,
      git_pointer_base64, git_pointer_hash, git_dir,
      storage_filesystem_uuid, storage_metadata_uuid, bootstrap_format,
      launch_action_id, launch_object_id, binding_hash, admitted_at
    ) VALUES (
      1, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?
    )
  `).run(
    input.runId,
    input.projectId,
    input.canonicalRoot,
    input.cwdRelative,
    input.liveAuthority.filesystemUuid,
    input.liveAuthority.metadataUuid,
    input.liveAuthority.subvolumeUuid,
    input.liveAuthority.parentUuid,
    input.liveAuthority.receivedUuid,
    input.liveAuthority.readOnly ? 1 : 0,
    liveAuthorityHash,
    input.gitPointer?.bytesBase64 ?? null,
    input.gitPointer?.hash ?? null,
    input.gitPointer?.gitDir ?? null,
    input.storageFilesystemUuid,
    input.storageMetadataUuid,
    input.bootstrapFormat,
    input.launchActionId,
    input.launchObjectId,
    bindingHash,
    input.admittedAt,
  );
}

function insertInitialRootScope(
  database: DatabaseSync,
  options: CreateWorkflowRunDatabaseOptions,
  rootScopeId: string,
): void {
  database.prepare(`
    INSERT INTO scopes(
      scope_id, run_id, path, kind, sibling_ordinal, seed_key, status, created_at
    ) VALUES (?, ?, 'run', 'root', 0, ?, 'active', ?)
  `).run(rootScopeId, options.runId, WORKFLOW_ROOT_SCOPE_SEED, options.createdAt);
}

function insertInitialResources(
  database: DatabaseSync,
  options: CreateWorkflowRunDatabaseOptions,
): void {
  for (const resource of options.snapshot.resources) {
    const resourceId = workflowResourceId(resource.inputPath, resource.bindingHash);
    database.prepare(`
      INSERT INTO invocation_resources(
        resource_id, run_id, kind, input_path, selector, snapshot_hash, binding_hash, resource_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      resourceId,
      options.runId,
      resource.identity.kind,
      resource.inputPath,
      resource.identity.selector,
      resource.identity.snapshotHash,
      resource.bindingHash,
      json(resource as unknown as JsonValue),
    );
  }
}

function insertEvent(database: DatabaseSync, event: WorkflowRunEvent): void {
  assertEvent(event);
  database.prepare(`
    INSERT INTO events(
      run_id, sequence, revision, type, operation_id, scope_id, candidate_id, payload_json, at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    event.runId,
    event.sequence,
    event.revision,
    event.type,
    event.operationId ?? null,
    event.scopeId ?? null,
    event.candidateId ?? null,
    json(event.payload),
    event.at,
  );
}

function insertCheckpointPathStates(
  database: DatabaseSync,
  checkpointId: string,
  states: readonly WorkflowCandidatePathStateRecord[],
): void {
  for (let ordinal = 0; ordinal < states.length; ordinal++) {
    const state = states[ordinal]!;
    database.prepare(`
      INSERT INTO workspace_checkpoint_path_states(
        checkpoint_id, ordinal, path, launch_fingerprint_json,
        launch_fingerprint_hash, final_fingerprint_json,
        final_fingerprint_hash, last_mutation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      checkpointId,
      ordinal,
      state.path,
      json(state.launchFingerprint),
      state.launchFingerprintHash,
      json(state.finalFingerprint),
      state.finalFingerprintHash,
      state.lastMutationId,
    );
  }
}

function resourceFromRow(row: SqlRow): WorkflowInvocationResourceRecord {
  const resource = (jsonColumnRequired<JsonValue>(row, "resource_json") as unknown) as WorkflowInvocationResourceRecord["resource"];
  return {
    resourceId: requiredString(row, "resource_id"),
    runId: requiredString(row, "run_id"),
    kind: requiredString(row, "kind") as "measurement-profile",
    inputPath: requiredString(row, "input_path"),
    selector: requiredString(row, "selector"),
    snapshotHash: requiredString(row, "snapshot_hash"),
    bindingHash: requiredString(row, "binding_hash"),
    resource,
  };
}

function eventFromRow(row: SqlRow): WorkflowRunEvent {
  return {
    runId: requiredString(row, "run_id"),
    sequence: requiredNumber(row, "sequence"),
    revision: requiredNumber(row, "revision"),
    type: requiredString(row, "type"),
    ...(optionalString(row, "operation_id") ? { operationId: optionalString(row, "operation_id")! } : {}),
    ...(optionalString(row, "scope_id") ? { scopeId: optionalString(row, "scope_id")! } : {}),
    ...(optionalString(row, "candidate_id") ? { candidateId: optionalString(row, "candidate_id")! } : {}),
    payload: jsonColumnRequired<JsonObject>(row, "payload_json"),
    at: requiredString(row, "at"),
  };
}

function presentationGroupFromRow(
  row: SqlRow,
): WorkflowPresentationGroupRecord {
  return {
    groupId: requiredString(row, "group_id"),
    runId: requiredString(row, "run_id"),
    sourceSite: requiredString(row, "source_site"),
    occurrence: requiredNumber(row, "occurrence"),
    manifestHash: requiredString(row, "manifest_hash"),
    ...(optionalString(row, "title")
      ? { title: optionalString(row, "title")! }
      : {}),
    status: requiredString(
      row,
      "status",
    ) as WorkflowPresentationGroupRecord["status"],
    itemCount: requiredNumber(row, "item_count"),
    settledCount: requiredNumber(row, "settled_count"),
    ...(row.active_ordinal !== null && row.active_ordinal !== undefined
      ? { activeOrdinal: requiredNumber(row, "active_ordinal") }
      : {}),
    ...(row.next_ordinal !== null && row.next_ordinal !== undefined
      ? { nextOrdinal: requiredNumber(row, "next_ordinal") }
      : {}),
    createdAt: requiredString(row, "created_at"),
    updatedAt: requiredString(row, "updated_at"),
    ...(optionalString(row, "ended_at")
      ? { endedAt: optionalString(row, "ended_at")! }
      : {}),
  };
}

function presentationItemFromRow(
  row: SqlRow,
): WorkflowPresentationItemRecord {
  return {
    groupId: requiredString(row, "group_id"),
    ordinal: requiredNumber(row, "ordinal"),
    key: requiredString(row, "item_key"),
    label: requiredString(row, "label"),
    status: requiredString(
      row,
      "status",
    ) as WorkflowPresentationItemRecord["status"],
    updatedAt: requiredString(row, "updated_at"),
    ...(optionalString(row, "ended_at")
      ? { endedAt: optionalString(row, "ended_at")! }
      : {}),
  };
}

function presentationState(
  group: WorkflowPresentationGroupRecord,
  items: readonly WorkflowPresentationItemRecord[],
): WorkflowPresentationGroupState {
  if (items.length !== group.itemCount) {
    throw corrupt(
      `Workflow presentation group ${group.groupId} has an invalid item count`,
    );
  }
  return {
    groupId: group.groupId,
    runId: group.runId,
    sourceSite: group.sourceSite,
    occurrence: group.occurrence,
    manifestHash: group.manifestHash,
    ...(group.title !== undefined ? { title: group.title } : {}),
    status: group.status,
    items: items.map(item => ({
      key: item.key,
      label: item.label,
      ordinal: item.ordinal,
      status: item.status,
      updatedAt: item.updatedAt,
      ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
    })),
    settledCount: group.settledCount,
    ...(group.activeOrdinal !== undefined
      ? { activeOrdinal: group.activeOrdinal }
      : {}),
    ...(group.nextOrdinal !== undefined
      ? { nextOrdinal: group.nextOrdinal }
      : {}),
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
    ...(group.endedAt !== undefined ? { endedAt: group.endedAt } : {}),
  };
}

function humanInteractionFromRow(row: SqlRow): WorkflowHumanInteractionRecord {
  const response = jsonColumn<JsonValue>(row, "response_json");
  return {
    interactionId: requiredString(row, "interaction_id"),
    runId: requiredString(row, "run_id"),
    operationId: requiredString(row, "operation_id"),
    kind: requiredString(row, "kind") as WorkflowHumanInteractionRecord["kind"],
    status: requiredString(row, "status") as WorkflowHumanInteractionRecord["status"],
    challengeHash: requiredString(row, "challenge_hash"),
    request: jsonColumnRequired<JsonObject>(row, "request_json"),
    ...(response !== undefined ? { response } : {}),
    requestedAt: requiredString(row, "requested_at"),
    ...(optionalString(row, "resolved_at") ? { resolvedAt: optionalString(row, "resolved_at")! } : {}),
  };
}

function controlRequestFromRow(row: SqlRow): WorkflowControlRequestRecord {
  const value = jsonColumn<JsonValue>(row, "value_json");
  const reason = jsonColumn<JsonObject>(row, "reason_json");
  return {
    requestId: requiredString(row, "request_id"),
    runId: requiredString(row, "run_id"),
    kind: requiredString(row, "kind") as WorkflowControlRequestRecord["kind"],
    ...(optionalString(row, "target_id") ? { targetId: optionalString(row, "target_id")! } : {}),
    ...(optionalString(row, "challenge_hash") ? { challengeHash: optionalString(row, "challenge_hash")! } : {}),
    ...(value !== undefined ? { value } : {}),
    actor: requiredString(row, "actor"),
    status: requiredString(row, "status") as WorkflowControlRequestRecord["status"],
    ...(reason ? { reason } : {}),
    requestedAt: requiredString(row, "requested_at"),
    ...(optionalString(row, "processed_at") ? { processedAt: optionalString(row, "processed_at")! } : {}),
  };
}

function scopeFromRow(row: SqlRow): WorkflowScopeRecord {
  const failure = jsonColumn<JsonObject>(row, "failure_json");
  return {
    scopeId: requiredString(row, "scope_id"),
    runId: requiredString(row, "run_id"),
    ...(optionalString(row, "parent_scope_id") ? { parentScopeId: optionalString(row, "parent_scope_id")! } : {}),
    ...(optionalString(row, "owner_operation_id") ? { ownerOperationId: optionalString(row, "owner_operation_id")! } : {}),
    path: requiredString(row, "path"),
    kind: requiredString(row, "kind") as WorkflowScopeRecord["kind"],
    siblingOrdinal: requiredNumber(row, "sibling_ordinal"),
    ...(optionalString(row, "lane_key") ? { laneKey: optionalString(row, "lane_key")! } : {}),
    seedKey: requiredString(row, "seed_key"),
    status: requiredString(row, "status") as WorkflowScopeRecord["status"],
    ...(optionalString(row, "terminal_key") ? { terminalKey: optionalString(row, "terminal_key")! } : {}),
    ...(failure ? { failure } : {}),
    createdAt: requiredString(row, "created_at"),
    ...(optionalString(row, "ended_at") ? { endedAt: optionalString(row, "ended_at")! } : {}),
  };
}

function operationFromRow(row: SqlRow): WorkflowOperationRecord {
  const result = requiredNumber(row, "result_present") === 1
    ? jsonColumnRequired<JsonValue>(row, "result_json")
    : undefined;
  const failure = jsonColumn<JsonObject>(row, "failure_json");
  return {
    operationId: requiredString(row, "operation_id"),
    runId: requiredString(row, "run_id"),
    scopeId: requiredString(row, "scope_id"),
    cursor: requiredNumber(row, "cursor"),
    path: requiredString(row, "path"),
    kind: requiredString(row, "kind") as WorkflowOperationKind,
    ordinal: requiredNumber(row, "ordinal"),
    sourceSite: requiredString(row, "source_site"),
    ...(optionalString(row, "descriptor_source_site") ? {
      descriptorSourceSite: optionalString(row, "descriptor_source_site")!,
    } : {}),
    ...(optionalString(row, "title") ? { title: optionalString(row, "title")! } : {}),
    semanticInputHash: requiredString(row, "semantic_input_hash"),
    status: requiredString(row, "status") as WorkflowOperationRecord["status"],
    ...(result !== undefined ? { result } : {}),
    ...(failure ? { failure } : {}),
    ...(optionalString(row, "call_key") ? { callKey: optionalString(row, "call_key")! } : {}),
    createdAt: requiredString(row, "created_at"),
    updatedAt: requiredString(row, "updated_at"),
    ...(optionalString(row, "ended_at") ? { endedAt: optionalString(row, "ended_at")! } : {}),
  };
}

function scopeCallFromRow(row: SqlRow): WorkflowScopeCallRecord {
  const sourceRunId = optionalString(row, "source_run_id");
  return {
    operationId: requiredString(row, "operation_id"),
    runId: requiredString(row, "run_id"),
    scopeId: requiredString(row, "scope_id"),
    cursor: requiredNumber(row, "cursor"),
    previousCallKey: requiredString(row, "previous_call_key"),
    semanticKey: requiredString(row, "semantic_key"),
    callKey: requiredString(row, "call_key"),
    outcome: requiredString(row, "outcome") as WorkflowScopeCallRecord["outcome"],
    completionAuthority: requiredString(row, "completion_authority") as WorkflowScopeCallRecord["completionAuthority"],
    replayPolicy: requiredString(row, "replay_policy") as WorkflowScopeCallRecord["replayPolicy"],
    resultHash: requiredString(row, "result_hash"),
    ...(optionalString(row, "post_workspace_checkpoint_id") ? {
      postWorkspaceCheckpointId: optionalString(row, "post_workspace_checkpoint_id")!,
    } : {}),
    ...(sourceRunId ? {
      replay: {
        sourceRunId,
        sourceOperationId: requiredString(row, "source_operation_id"),
        sourceScopePath: requiredString(row, "source_scope_path"),
        sourceCursor: requiredNumber(row, "source_cursor"),
        sourceCallKey: requiredString(row, "source_call_key"),
      },
    } : {}),
    committedAt: requiredString(row, "committed_at"),
  };
}

function effectSettlementFromRow(row: SqlRow): WorkflowEffectSettlementRecord {
  const outcome = requiredString(row, "outcome") as WorkflowEffectSettlementRecord["outcome"];
  return {
    operationId: requiredString(row, "operation_id"),
    runId: requiredString(row, "run_id"),
    semanticKey: requiredString(row, "semantic_key"),
    outcome,
    completionAuthority: requiredString(row, "completion_authority") as WorkflowEffectSettlementRecord["completionAuthority"],
    replayPolicy: requiredString(row, "replay_policy") as WorkflowEffectSettlementRecord["replayPolicy"],
    ...(outcome === "success" ? { result: jsonColumnRequired<JsonValue>(row, "result_json") } : {}),
    ...(outcome === "failure" ? { failure: jsonColumnRequired<JsonObject>(row, "failure_json") } : {}),
    ...(optionalString(row, "post_workspace_checkpoint_id") ? {
      postWorkspaceCheckpointId: optionalString(row, "post_workspace_checkpoint_id")!,
    } : {}),
    settledAt: requiredString(row, "settled_at"),
  };
}

function structuralJoinFromRow(
  row: SqlRow,
  lanes: WorkflowStructuralJoinLaneRecord[],
): WorkflowStructuralJoinRecord {
  return {
    operationId: requiredString(row, "operation_id"),
    runId: requiredString(row, "run_id"),
    scopeId: requiredString(row, "scope_id"),
    cursor: requiredNumber(row, "cursor"),
    kind: requiredString(row, "kind") as WorkflowStructuralJoinRecord["kind"],
    previousCallKey: requiredString(row, "previous_call_key"),
    policyHash: requiredString(row, "policy_hash"),
    outputOrder: jsonColumnRequired<string[]>(row, "output_order_json"),
    joinKey: requiredString(row, "join_key"),
    lanes,
    committedAt: requiredString(row, "committed_at"),
  };
}

function joinLaneFromRow(row: SqlRow): WorkflowStructuralJoinLaneRecord {
  return {
    ordinal: requiredNumber(row, "ordinal"),
    laneKey: requiredString(row, "lane_key"),
    scopeId: requiredString(row, "scope_id"),
    terminalKey: requiredString(row, "terminal_key"),
    outcome: requiredString(row, "outcome") as WorkflowStructuralJoinLaneRecord["outcome"],
  };
}

function artifactFromRow(row: SqlRow): WorkflowArtifactRecord {
  return {
    digest: requiredString(row, "digest"),
    runId: requiredString(row, "run_id"),
    kind: requiredString(row, "kind"),
    mediaType: requiredString(row, "media_type") as WorkflowArtifactRecord["mediaType"],
    bytes: requiredNumber(row, "bytes"),
    bodyPath: requiredString(row, "body_path"),
    metadata: jsonColumnRequired<JsonObject>(row, "metadata_json"),
    createdAt: requiredString(row, "created_at"),
  };
}

function attemptFromRow(row: SqlRow): WorkflowAttemptRecord {
  return {
    attemptId: requiredString(row, "attempt_id"),
    runId: requiredString(row, "run_id"),
    operationId: requiredString(row, "operation_id"),
    number: requiredNumber(row, "number"),
    effect: requiredString(row, "effect") as WorkflowAttemptRecord["effect"],
    ...(optionalString(row, "execution_id") ? { executionId: optionalString(row, "execution_id")! } : {}),
    status: requiredString(row, "status") as WorkflowAttemptRecord["status"],
    usage: jsonColumnRequired<JsonObject>(row, "usage_json"),
    ...(optionalString(row, "resources_json") ? {
      resources: jsonColumnRequired<JsonObject>(row, "resources_json"),
    } : {}),
    createdAt: requiredString(row, "created_at"),
    updatedAt: requiredString(row, "updated_at"),
    ...(optionalString(row, "ended_at") ? { endedAt: optionalString(row, "ended_at")! } : {}),
  };
}

function agentHandoffFromRow(row: SqlRow): WorkflowAgentHandoffRecord {
  return {
    operationId: requiredString(row, "operation_id"),
    runId: requiredString(row, "run_id"),
    attemptId: requiredString(row, "attempt_id"),
    executionId: requiredString(row, "execution_id"),
    toolCallId: requiredString(row, "tool_call_id"),
    instructionHash: requiredString(row, "instruction_hash"),
    outputSchemaHash: requiredString(row, "output_schema_hash"),
    finishSchemaHash: requiredString(row, "finish_schema_hash"),
    output: jsonColumnRequired<JsonObject>(row, "output_json"),
    outputHash: requiredString(row, "output_hash"),
    handoff: requiredString(row, "handoff"),
    handoffHash: requiredString(row, "handoff_hash"),
    committedAt: requiredString(row, "committed_at"),
    recordHash: requiredString(row, "record_hash"),
  };
}

function scopeWorkspaceFromRow(row: SqlRow): WorkflowScopeWorkspaceRecord {
  return {
    scopeId: requiredString(row, "scope_id"),
    runId: requiredString(row, "run_id"),
    objectId: requiredString(row, "object_id"),
    ...(optionalString(row, "fork_checkpoint_id")
      ? { forkCheckpointId: optionalString(row, "fork_checkpoint_id")! }
      : {}),
    state: requiredString(row, "state") as WorkflowScopeWorkspaceRecord["state"],
    authorityHash: requiredString(row, "authority_hash"),
    createdAt: requiredString(row, "created_at"),
    updatedAt: requiredString(row, "updated_at"),
    recordHash: requiredString(row, "record_hash"),
  };
}

function physicalWorkspaceCheckpointFromRow(
  database: DatabaseSync,
  row: SqlRow,
): WorkflowPhysicalWorkspaceCheckpointRecord {
  const checkpointId = requiredString(row, "checkpoint_id");
  const roots = (database.prepare(`
    SELECT * FROM workspace_checkpoint_roots
    WHERE checkpoint_id = ? ORDER BY ordinal
  `).all(checkpointId) as SqlRow[]).map(
    (root): WorkflowPhysicalWorkspaceCheckpointRootRecord => ({
      checkpointId,
      ordinal: requiredNumber(root, "ordinal"),
      semanticPath: requiredString(root, "semantic_path"),
      objectParent: requiredString(root, "object_parent"),
      projectRelative: requiredString(root, "project_relative"),
      objectPath: requiredString(root, "object_path"),
      inspection: jsonColumnRequired<JsonObject>(root, "inspection_json"),
      authorityHash: requiredString(root, "authority_hash"),
      receiptHash: requiredString(root, "receipt_hash"),
      rootHash: requiredString(root, "root_hash"),
    }),
  );
  return {
    checkpointId,
    runId: requiredString(row, "run_id"),
    ownerOperationId: requiredString(row, "owner_operation_id"),
    operationId: requiredString(row, "checkpoint_operation_id"),
    scopeId: requiredString(row, "scope_id"),
    objectId: requiredString(row, "object_id"),
    transitionId: requiredString(row, "transition_id"),
    stateHash: requiredString(row, "state_hash"),
    inventoryHash: requiredString(row, "inventory_hash"),
    changedPaths: jsonColumnRequired<string[]>(row, "changed_paths_json"),
    createdAt: requiredString(row, "created_at"),
    checkpointHash: requiredString(row, "checkpoint_hash"),
    roots,
  };
}

function workspaceEdgeFromRow(row: SqlRow): WorkflowWorkspaceEdgeRecord {
  return {
    edgeId: requiredString(row, "edge_id"),
    runId: requiredString(row, "run_id"),
    kind: requiredString(row, "kind") as WorkflowWorkspaceEdgeRecord["kind"],
    operationId: requiredString(row, "operation_id"),
    parentScopeId: requiredString(row, "parent_scope_id"),
    ...(optionalString(row, "child_scope_id")
      ? { childScopeId: optionalString(row, "child_scope_id")! }
      : {}),
    ...(optionalString(row, "source_checkpoint_id")
      ? {
          sourceCheckpointId: optionalString(
            row,
            "source_checkpoint_id",
          )!,
        }
      : {}),
    ...(optionalString(row, "target_checkpoint_id")
      ? {
          targetCheckpointId: optionalString(
            row,
            "target_checkpoint_id",
          )!,
        }
      : {}),
    createdAt: requiredString(row, "created_at"),
    edgeHash: requiredString(row, "edge_hash"),
  };
}

function agentTelemetryFromRow(row: SqlRow): WorkflowAgentTelemetryRecord {
  const result: WorkflowAgentTelemetryRecord = {
    attemptId: requiredString(row, "attempt_id"),
    runId: requiredString(row, "run_id"),
    operationId: requiredString(row, "operation_id"),
    executionId: requiredString(row, "execution_id"),
    phase: requiredString(row, "phase") as WorkflowAgentTelemetryRecord["phase"],
    ...(optionalString(row, "agent_session_id") ? {
      agentSessionId: optionalString(row, "agent_session_id")!,
    } : {}),
    ...(optionalString(row, "model")
      ? { model: optionalString(row, "model")! }
      : {}),
    lastEventType: requiredString(row, "last_event_type"),
    progress: jsonColumnRequired<JsonValue>(row, "progress_json") as unknown as AgentProgress,
    activityCount: requiredNumber(row, "activity_count"),
    omittedActivityCount: requiredNumber(row, "omitted_activity_count"),
    createdAt: requiredString(row, "created_at"),
    updatedAt: requiredString(row, "updated_at"),
  };
  assertAgentTelemetryRecord(result);
  return result;
}

function agentActivityFromRow(row: SqlRow): WorkflowAgentActivityRecord {
  const result: WorkflowAgentActivityRecord = {
    attemptId: requiredString(row, "attempt_id"),
    ordinal: requiredNumber(row, "ordinal"),
    sourceSequence: requiredNumber(row, "source_sequence"),
    type: requiredString(row, "type"),
    payload: jsonColumnRequired<JsonObject>(row, "payload_json"),
    payloadBytes: requiredNumber(row, "payload_bytes"),
    at: requiredString(row, "at"),
  };
  assertAgentActivityRecord(result);
  return result;
}

function coordinatorTelemetryFromRow(
  row: SqlRow,
): WorkflowCoordinatorTelemetryRecord {
  const result: WorkflowCoordinatorTelemetryRecord = {
    runId: requiredString(row, "run_id"),
    state: requiredString(row, "state") as WorkflowCoordinatorTelemetryRecord["state"],
    unit: requiredString(row, "unit"),
    pid: requiredNumber(row, "pid"),
    startedAt: requiredString(row, "started_at"),
    heartbeatAt: requiredString(row, "heartbeat_at"),
    ...(optionalString(row, "ended_at")
      ? { endedAt: optionalString(row, "ended_at")! }
      : {}),
  };
  assertCoordinatorTelemetryRecord(result);
  return result;
}

function projectBindingFromRow(row: SqlRow): WorkflowProjectBindingRecord {
  const gitPointerBase64 = optionalString(row, "git_pointer_base64");
  const gitPointerHash = optionalString(row, "git_pointer_hash");
  const gitDir = optionalString(row, "git_dir");
  return {
    runId: requiredString(row, "run_id"),
    projectId: requiredString(row, "project_id"),
    canonicalRoot: requiredString(row, "canonical_root"),
    cwdRelative: requiredString(row, "cwd_relative"),
    liveAuthority: {
      format: "pi-workflow-btrfs-physical-authority",
      filesystemUuid: requiredString(row, "live_filesystem_uuid"),
      metadataUuid: requiredString(row, "live_metadata_uuid"),
      subvolumeUuid: requiredString(row, "live_subvolume_uuid"),
      parentUuid: requiredString(row, "live_parent_uuid"),
      receivedUuid: requiredString(row, "live_received_uuid"),
      readOnly: requiredSqlBoolean(row, "live_read_only"),
    },
    liveAuthorityHash: requiredString(row, "live_authority_hash"),
    ...(gitPointerBase64 && gitPointerHash && gitDir ? {
      gitPointer: {
        bytesBase64: gitPointerBase64,
        hash: gitPointerHash,
        gitDir,
      },
    } : {}),
    storageFilesystemUuid: requiredString(row, "storage_filesystem_uuid"),
    storageMetadataUuid: requiredString(row, "storage_metadata_uuid"),
    bootstrapFormat: requiredString(
      row,
      "bootstrap_format",
    ) as WorkflowProjectBindingRecord["bootstrapFormat"],
    launchActionId: requiredString(row, "launch_action_id"),
    launchObjectId: requiredString(row, "launch_object_id"),
    bindingHash: requiredString(row, "binding_hash"),
    admittedAt: requiredString(row, "admitted_at"),
  };
}

function subvolumeActionFromRow(row: SqlRow): WorkflowSubvolumeActionRecord {
  const failure = jsonColumn<JsonObject>(row, "failure_json");
  return {
    actionId: requiredString(row, "action_id"),
    runId: requiredString(row, "run_id"),
    objectId: requiredString(row, "object_id"),
    kind: requiredString(row, "kind") as WorkflowSubvolumeActionRecord["kind"],
    state: requiredString(row, "state") as WorkflowSubvolumeActionRecord["state"],
    ...(optionalString(row, "source_object_id")
      ? { sourceObjectId: optionalString(row, "source_object_id")! }
      : {}),
    sourceAuthority: {
      format: "pi-workflow-btrfs-physical-authority",
      filesystemUuid: requiredString(row, "source_filesystem_uuid"),
      metadataUuid: requiredString(row, "source_metadata_uuid"),
      subvolumeUuid: requiredString(row, "source_subvolume_uuid"),
      parentUuid: requiredString(row, "source_parent_uuid"),
      receivedUuid: requiredString(row, "source_received_uuid"),
      readOnly: requiredSqlBoolean(row, "source_read_only"),
    },
    sourceAuthorityHash: requiredString(row, "source_authority_hash"),
    targetRole: requiredString(row, "target_role") as WorkflowSubvolumeObjectRole,
    targetLifecycle: requiredString(row, "target_lifecycle") as Extract<
      WorkflowSubvolumeObjectLifecycle,
      "active" | "retained"
    >,
    targetName: requiredString(row, "target_name"),
    requestedReadOnly: requiredSqlBoolean(row, "requested_read_only"),
    ownerKind: requiredString(row, "owner_kind") as WorkflowSubvolumeActionOwnerKind,
    ownerId: requiredString(row, "owner_id"),
    ...(row.syscall_errno !== null && row.syscall_errno !== undefined
      ? { syscallErrno: requiredNumber(row, "syscall_errno") }
      : {}),
    ...(failure ? { failure } : {}),
    intentAt: requiredString(row, "intent_at"),
    ...(optionalString(row, "committed_at")
      ? { committedAt: optionalString(row, "committed_at")! }
      : {}),
    ...(optionalString(row, "quarantined_at")
      ? { quarantinedAt: optionalString(row, "quarantined_at")! }
      : {}),
  };
}

function subvolumeObjectFromRow(row: SqlRow): WorkflowSubvolumeObjectRecord {
  const authority: WorkflowBtrfsPhysicalAuthorityRecord = {
    format: "pi-workflow-btrfs-physical-authority",
    filesystemUuid: requiredString(row, "filesystem_uuid"),
    metadataUuid: requiredString(row, "metadata_uuid"),
    subvolumeUuid: requiredString(row, "subvolume_uuid"),
    parentUuid: requiredString(row, "parent_uuid"),
    receivedUuid: requiredString(row, "received_uuid"),
    readOnly: requiredSqlBoolean(row, "read_only"),
  };
  const inspection: WorkflowBtrfsSubvolumeInspectionRecord = {
    ...authority,
    format: "pi-workflow-btrfs-inspection",
    subvolumeId: requiredString(row, "subvolume_id"),
    generation: requiredString(row, "generation"),
    changeTransaction: requiredString(row, "change_transaction"),
    creationTransaction: requiredString(row, "creation_transaction"),
    rootItemFlags: requiredString(row, "root_item_flags"),
  };
  return {
    objectId: requiredString(row, "object_id"),
    runId: requiredString(row, "run_id"),
    role: requiredString(row, "role") as WorkflowSubvolumeObjectRole,
    lifecycle: requiredString(row, "lifecycle") as WorkflowSubvolumeObjectLifecycle,
    creationActionId: requiredString(row, "creation_action_id"),
    ...(optionalString(row, "source_object_id")
      ? { sourceObjectId: optionalString(row, "source_object_id")! }
      : {}),
    authority,
    authorityHash: requiredString(row, "authority_hash"),
    bindingHash: requiredString(row, "binding_hash"),
    storageName: requiredString(row, "storage_name"),
    inspection,
    createdAt: requiredString(row, "created_at"),
    ...(optionalString(row, "delete_action_id")
      ? { deleteActionId: optionalString(row, "delete_action_id")! }
      : {}),
    ...(optionalString(row, "deleted_at")
      ? { deletedAt: optionalString(row, "deleted_at")! }
      : {}),
  };
}

function workspaceCheckpointFromRow(row: SqlRow): WorkflowWorkspaceCheckpointRecord {
  return {
    checkpointId: requiredString(row, "checkpoint_id"),
    runId: requiredString(row, "run_id"),
    operationId: requiredString(row, "operation_id"),
    workspaceId: requiredString(row, "workspace_id"),
    sourceEpoch: requiredNumber(row, "source_epoch"),
    sourceObjectId: requiredString(row, "source_object_id"),
    mutationHead: requiredString(row, "mutation_head"),
    checkpointObjectId: requiredString(row, "checkpoint_object_id"),
    ...(optionalString(row, "lineage_hash") ? { lineageHash: optionalString(row, "lineage_hash")! } : {}),
    ...(optionalString(row, "write_scope_hash") ? { writeScopeHash: optionalString(row, "write_scope_hash")! } : {}),
    createdAt: requiredString(row, "created_at"),
  };
}

function candidateWorkspaceFromRow(row: SqlRow): WorkflowCandidateWorkspaceRecord {
  const failure = jsonColumn<JsonObject>(row, "failure_json");
  return {
    workspaceId: requiredString(row, "workspace_id"),
    runId: requiredString(row, "run_id"),
    candidateOperationId: requiredString(row, "candidate_operation_id"),
    bodyScopeId: requiredString(row, "body_scope_id"),
    ...(optionalString(row, "parent_candidate_id") ? { parentCandidateId: optionalString(row, "parent_candidate_id")! } : {}),
    state: requiredString(row, "state") as WorkflowCandidateWorkspaceRecord["state"],
    baseObjectId: requiredString(row, "base_object_id"),
    baseLineageHash: requiredString(row, "base_lineage_hash"),
    inheritedMutationHead: requiredString(row, "inherited_mutation_head"),
    writeScope: jsonColumnRequired<JsonValue>(row, "write_scope_json"),
    writeScopeHash: requiredString(row, "write_scope_hash"),
    initialActionId: requiredString(row, "initial_action_id"),
    initialObjectId: requiredString(row, "initial_object_id"),
    ...(failure ? { failure } : {}),
    createdAt: requiredString(row, "created_at"),
    ...(optionalString(row, "ended_at") ? { endedAt: optionalString(row, "ended_at")! } : {}),
  };
}

function workspaceEpochFromRow(row: SqlRow): WorkflowWorkspaceEpochRecord {
  const failure = jsonColumn<JsonObject>(row, "failure_json");
  return {
    workspaceId: requiredString(row, "workspace_id"),
    epoch: requiredNumber(row, "epoch"),
    runId: requiredString(row, "run_id"),
    objectId: requiredString(row, "object_id"),
    baseObjectId: requiredString(row, "base_object_id"),
    inheritedMutationHead: requiredString(row, "inherited_mutation_head"),
    currentMutationHead: requiredString(row, "current_mutation_head"),
    state: requiredString(row, "state") as WorkflowWorkspaceEpochRecord["state"],
    ...(failure ? { failure } : {}),
    createdAt: requiredString(row, "created_at"),
    ...(optionalString(row, "ended_at")
      ? { endedAt: optionalString(row, "ended_at")! }
      : {}),
  };
}

function workspaceMutationFromRow(
  row: SqlRow,
): WorkflowWorkspaceMutationRecord {
  const failure = jsonColumn<JsonObject>(row, "failure_json");
  return {
    mutationId: requiredString(row, "mutation_id"),
    runId: requiredString(row, "run_id"),
    workspaceId: requiredString(row, "workspace_id"),
    epoch: requiredNumber(row, "epoch"),
    executionId: requiredString(row, "execution_id"),
    attemptId: requiredString(row, "attempt_id"),
    toolCallId: requiredString(row, "tool_call_id"),
    toolName: requiredString(
      row,
      "tool_name",
    ) as WorkflowWorkspaceMutationRecord["toolName"],
    requestHash: requiredString(row, "request_hash"),
    parentHead: requiredString(row, "parent_head"),
    resultHead: requiredString(row, "result_head"),
    path: requiredString(row, "path"),
    steps: jsonColumnRequired<JsonValue>(row, "steps_json"),
    beforeFingerprint: jsonColumnRequired<JsonObject>(
      row,
      "before_fingerprint_json",
    ),
    beforeFingerprintHash: requiredString(
      row,
      "before_fingerprint_hash",
    ),
    afterFingerprint: jsonColumnRequired<JsonObject>(
      row,
      "after_fingerprint_json",
    ),
    afterFingerprintHash: requiredString(row, "after_fingerprint_hash"),
    ...(optionalString(row, "postimage_path")
      ? { postimagePath: optionalString(row, "postimage_path")! }
      : {}),
    response: jsonColumnRequired<JsonValue>(row, "response_json"),
    responseHash: requiredString(row, "response_hash"),
    state: requiredString(
      row,
      "state",
    ) as WorkflowWorkspaceMutationRecord["state"],
    ...(failure ? { failure } : {}),
    intentAt: requiredString(row, "intent_at"),
    ...(optionalString(row, "committed_at")
      ? { committedAt: optionalString(row, "committed_at")! }
      : {}),
    ...(optionalString(row, "quarantined_at")
      ? { quarantinedAt: optionalString(row, "quarantined_at")! }
      : {}),
  };
}

function candidatePathStateFromRow(
  row: SqlRow,
): WorkflowCandidatePathStateRecord {
  return {
    ordinal: requiredNumber(row, "ordinal"),
    path: requiredString(row, "path"),
    launchFingerprint: jsonColumnRequired<JsonObject>(
      row,
      "launch_fingerprint_json",
    ),
    launchFingerprintHash: requiredString(row, "launch_fingerprint_hash"),
    finalFingerprint: jsonColumnRequired<JsonObject>(
      row,
      "final_fingerprint_json",
    ),
    finalFingerprintHash: requiredString(row, "final_fingerprint_hash"),
    lastMutationId: requiredString(row, "last_mutation_id"),
  };
}

function candidateDispositionFromRow(row: SqlRow): WorkflowCandidateDispositionRecord {
  const reason = jsonColumn<JsonObject>(row, "reason_json");
  return {
    candidateId: requiredString(row, "candidate_id"),
    runId: requiredString(row, "run_id"),
    ...(optionalString(row, "operation_id") ? { operationId: optionalString(row, "operation_id")! } : {}),
    disposition: requiredString(row, "disposition") as WorkflowCandidateDispositionRecord["disposition"],
    authorityHash: requiredString(row, "authority_hash"),
    ...(optionalString(row, "verification_id") ? { verificationId: optionalString(row, "verification_id")! } : {}),
    ...(optionalString(row, "measurement_id") ? { measurementId: optionalString(row, "measurement_id")! } : {}),
    ...(reason ? { reason } : {}),
    disposedAt: requiredString(row, "disposed_at"),
  };
}

function candidateMeasurementFromRow(row: SqlRow): WorkflowCandidateMeasurementRecord {
  return {
    measurementId: requiredString(row, "measurement_id"),
    runId: requiredString(row, "run_id"),
    candidateId: requiredString(row, "candidate_id"),
    operationId: requiredString(row, "operation_id"),
    bindingHash: requiredString(row, "binding_hash"),
    status: requiredString(row, "status") as WorkflowCandidateMeasurementRecord["status"],
    createdAt: requiredString(row, "created_at"),
    ...(optionalString(row, "finalized_at") ? { finalizedAt: optionalString(row, "finalized_at")! } : {}),
  };
}

function metricSetFromRow(row: SqlRow): WorkflowMetricSetRecord {
  return {
    metricSetId: requiredString(row, "metric_set_id"),
    runId: requiredString(row, "run_id"),
    authorityId: requiredString(row, "authority_id"),
    sourceSite: requiredString(row, "source_site"),
    occurrence: requiredNumber(row, "occurrence"),
    policy: jsonColumnRequired<JsonObject>(row, "policy_json"),
    policyHash: requiredString(row, "policy_hash"),
    sampling: jsonColumnRequired<JsonObject>(row, "sampling_json"),
    samplingHash: requiredString(row, "sampling_hash"),
    states: jsonColumnRequired<JsonValue>(row, "states_json") as unknown as PersistedMetricState[],
    stateHash: requiredString(row, "state_hash"),
    createdAt: requiredString(row, "created_at"),
    updatedAt: requiredString(row, "updated_at"),
  };
}

function measurementFromRow(row: SqlRow): WorkflowMeasurementRecord {
  return {
    measurementId: requiredString(row, "measurement_id"),
    runId: requiredString(row, "run_id"),
    operationId: requiredString(row, "operation_id"),
    metricSetId: requiredString(row, "metric_set_id"),
    profile: jsonColumnRequired<JsonValue>(row, "profile_json") as unknown as WorkflowMeasurementRecord["profile"],
    profileHash: requiredString(row, "profile_hash"),
    commandHash: requiredString(row, "command_hash"),
    environment: jsonColumnRequired<JsonObject>(row, "environment_json"),
    environmentHash: requiredString(row, "environment_hash"),
    workspaceObjectId: requiredString(row, "workspace_object_id"),
    workspaceAuthorityHash: requiredString(row, "workspace_authority_hash"),
    ...(optionalString(row, "candidate_id") ? { candidateId: optionalString(row, "candidate_id")! } : {}),
    bindingHash: requiredString(row, "binding_hash"),
    delta: jsonColumnRequired<JsonValue>(row, "delta_json") as unknown as WorkflowMeasurementRecord["delta"],
    observations: jsonColumnRequired<JsonObject>(row, "observations_json"),
    artifactDigest: requiredString(row, "artifact_digest"),
    ...(optionalString(row, "diagnostics_artifact_digest") ? {
      diagnosticsArtifactDigest: optionalString(row, "diagnostics_artifact_digest")!,
    } : {}),
    samples: jsonColumnRequired<JsonValue>(row, "samples_json") as unknown as WorkflowMeasurementSampleRecord[],
    createdAt: requiredString(row, "created_at"),
  };
}

function experimentFromRow(row: SqlRow): WorkflowExperimentRecord {
  return {
    experimentId: requiredString(row, "experiment_id"),
    runId: requiredString(row, "run_id"),
    operationId: requiredString(row, "operation_id"),
    candidateId: requiredString(row, "candidate_id"),
    measurementId: requiredString(row, "measurement_id"),
    disposition: requiredString(row, "disposition") as WorkflowExperimentRecord["disposition"],
    learned: requiredString(row, "learned"),
    bindingHash: requiredString(row, "binding_hash"),
    artifactDigest: requiredString(row, "artifact_digest"),
    createdAt: requiredString(row, "created_at"),
  };
}

function candidateVerificationFromRow(row: SqlRow): WorkflowCandidateVerificationRecord {
  return {
    verificationId: requiredString(row, "verification_id"),
    runId: requiredString(row, "run_id"),
    candidateId: requiredString(row, "candidate_id"),
    operationId: requiredString(row, "operation_id"),
    status: requiredString(row, "status") as WorkflowCandidateVerificationRecord["status"],
    bindingHash: requiredString(row, "binding_hash"),
    evidenceHash: requiredString(row, "evidence_hash"),
    artifactDigest: requiredString(row, "artifact_digest"),
    createdAt: requiredString(row, "created_at"),
  };
}

function candidateApplyFromRow(row: SqlRow): WorkflowCandidateApplyRecord {
  return {
    receiptId: requiredString(row, "receipt_id"),
    runId: requiredString(row, "run_id"),
    candidateId: requiredString(row, "candidate_id"),
    operationId: requiredString(row, "operation_id"),
    approvalId: requiredString(row, "approval_id"),
    preApplyObjectId: requiredString(row, "pre_apply_object_id"),
    verificationBindingHash: requiredString(row, "verification_binding_hash"),
    authorityHash: requiredString(row, "authority_hash"),
    appliedAt: requiredString(row, "applied_at"),
  };
}

function candidateDispositionSemantic(
  candidate: WorkflowCandidateRecord,
  disposition: WorkflowCandidateDispositionRecord["disposition"],
  reason: JsonObject | undefined,
  verification: WorkflowCandidateVerificationRecord | undefined,
  measurement: WorkflowCandidateMeasurementRecord | undefined,
): JsonObject {
  return {
    candidateId: candidate.candidateId,
    candidateObjectId: candidate.finalObjectId,
    candidateMutationHead: candidate.mutationHead,
    candidateLineageHash: candidate.lineageHash,
    candidateWriteScopeHash: candidate.writeScopeHash,
    disposition,
    ...(verification ? {
      verificationId: verification.verificationId,
      verificationBindingHash: verification.bindingHash,
    } : {}),
    ...(measurement ? {
      measurementId: measurement.measurementId,
      measurementBindingHash: measurement.bindingHash,
    } : {}),
    ...(reason ? { reason } : {}),
  };
}

function candidateApplyAuthority(
  candidate: WorkflowCandidateRecord,
  apply: WorkflowCandidateApplyRecord,
): string {
  return stableHash({
    candidateId: candidate.candidateId,
    approvalId: apply.approvalId,
    receiptId: apply.receiptId,
    preApplyObjectId: apply.preApplyObjectId,
    verificationBindingHash: apply.verificationBindingHash,
    changedPaths: candidate.changedPaths,
  });
}

function assertCreateOptions(
  options: CreateWorkflowRunDatabaseOptions,
  origin: WorkflowLaunchOrigin,
): void {
  assertIdentifier(options.runId, "workflow run id");
  assertAdmittedWorkflowInvocationSnapshot(options.snapshot);
  if (options.snapshot.runtimeApiHash !== WORKFLOW_RUNTIME_API_HASH) {
    throw new TypeError("Workflow invocation uses another runtime API");
  }
  assertRegisterProjectBindingInput(options.projectBinding);
  if (options.projectBinding.runId !== options.runId) {
    throw new TypeError("Workflow project binding belongs to another run");
  }
  assertHash(options.routeSnapshotHash, "workflow route snapshot hash");
  assertHash(options.staticResourcesHash, "workflow static resources hash");
  assertHash(options.contextIdentityHash, "workflow context identity hash");
  if (origin.authority !== options.snapshot.launch.authority) {
    throw new TypeError(
      "Workflow launch origin authority differs from its invocation snapshot",
    );
  }
  assertSafety(options.safety);
  assertIsoDate(options.createdAt, "workflow run createdAt");
}

function assertRunRecord(run: WorkflowRunRecord): void {
  assertIdentifier(run.runId, "workflow run id");
  assertPositiveRevision(run.revision);
  if (!/^(?:builtin|user|project):[a-z][a-z0-9_-]{0,63}$/u.test(run.workflow.id)) {
    throw corrupt("Workflow run has invalid workflow id");
  }
  assertText(run.workflow.name, "workflow workflow name", 64);
  for (const [label, value] of [
    ["source", run.workflow.sourceHash],
    ["definition", run.workflow.definitionHash],
    ["snapshot", run.workflow.snapshotHash],
    ["runtime API", run.workflow.runtimeApiHash],
    ["invocation", run.invocationHash],
    ["resources", run.resourcesHash],
    ["project binding", run.projectBindingHash],
    ["route snapshot", run.routeSnapshotHash],
    ["static resources", run.staticResourcesHash],
    ["context identity", run.contextIdentityHash],
    ["policy", run.launch.policyHash],
  ] as const) assertHash(value, `workflow ${label} hash`);
  if (run.workflow.runtimeApiHash !== WORKFLOW_RUNTIME_API_HASH) {
    throw corrupt("Workflow run uses another runtime API hash");
  }
  try {
    assertWorkflowLaunchOrigin(run.origin);
  } catch {
    throw corrupt("Workflow run has invalid launch origin");
  }
  if (!new Set(["model", "user", "rpc", "schedule"]).has(run.launch.authority)
    || run.origin.authority !== run.launch.authority
    || !new Set(["human", "model"]).has(run.launch.exposure)
    || (run.launch.authority === "model" && run.launch.exposure !== "model")
    || (run.workflow.id.startsWith("project:") && !run.launch.projectTrusted)) {
    throw corrupt("Workflow run has invalid launch authority");
  }
  if (!new Set<WorkflowRunStatus>(["queued", "running", "waiting", "paused", "completed", "failed", "stopped"]).has(run.status)) {
    throw corrupt("Workflow run has invalid status");
  }
  const sortedCapabilities = [...run.capabilities].sort();
  if (new Set(run.capabilities).size !== run.capabilities.length
    || sortedCapabilities.some((value, index) => value !== run.capabilities[index])) {
    throw corrupt("Workflow run capabilities are not canonical");
  }
  assertSafety(run.safety);
  assertIdentifier(run.rootScopeId, "workflow root scope id");
  if (run.currentOperationId) assertIdentifier(run.currentOperationId, "workflow current operation id");
  if (run.rootTerminalKey) assertHash(run.rootTerminalKey, "workflow root terminal key");
  if ((run.status === "completed") !== Boolean(run.rootTerminalKey)
    || TERMINAL_RUN_STATUSES.has(run.status) !== Boolean(run.endedAt)) {
    throw corrupt("Workflow run terminal fields are inconsistent");
  }
  assertIsoDate(run.createdAt, "workflow run createdAt");
  if (run.startedAt) assertIsoDate(run.startedAt, "workflow run startedAt");
  assertIsoDate(run.updatedAt, "workflow run updatedAt");
  if (run.endedAt) assertIsoDate(run.endedAt, "workflow run endedAt");
}

function launchOriginFromRow(row: SqlRow): WorkflowLaunchOrigin {
  const authority = requiredString(row, "launch_authority");
  const kind = requiredString(row, "launch_origin_kind");
  if (kind === "interactive") {
    return {
      kind,
      authority: authority as WorkflowInteractiveLaunchAuthority,
      mode: requiredString(row, "launch_mode") as "await" | "async",
      sessionId: requiredString(row, "launch_session_id"),
      projectRoot: requiredString(row, "launch_project_root"),
    };
  }
  if (kind === "schedule") {
    const nominalTriggerAt = optionalString(row, "launch_nominal_trigger_at");
    return {
      kind,
      authority: authority as "schedule",
      scheduleId: requiredString(row, "launch_schedule_id") as WorkflowScheduleId,
      scheduleDefinitionHash: requiredString(row, "launch_schedule_definition_hash"),
      occurrenceId: requiredString(row, "launch_occurrence_id") as WorkflowScheduleOccurrenceId,
      triggeredAt: requiredString(row, "launch_triggered_at"),
      ...(nominalTriggerAt ? { nominalTriggerAt } : {}),
    };
  }
  throw corrupt("Workflow run has invalid launch origin kind");
}

function assertResourceRecord(resource: WorkflowInvocationResourceRecord, runId: string): void {
  if (resource.runId !== runId || resource.kind !== "measurement-profile"
    || resource.resourceId !== workflowResourceId(resource.inputPath, resource.bindingHash)
    || resource.resource.identity.kind !== resource.kind
    || resource.resource.inputPath !== resource.inputPath
    || resource.resource.identity.selector !== resource.selector
    || resource.resource.identity.snapshotHash !== resource.snapshotHash
    || resource.resource.bindingHash !== resource.bindingHash) {
    throw corrupt(`Workflow resource ${resource.inputPath} identity is corrupt`);
  }
  const { bindingHash, ...body } = resource.resource;
  if (stableHash(body) !== bindingHash) throw corrupt(`Workflow resource ${resource.inputPath} binding hash is corrupt`);
}

function assertClaimInput(input: ClaimWorkflowOperationInput): void {
  assertPositiveRevision(input.expectedRevision);
  assertIdentifier(input.scopeId, "workflow operation scope id");
  assertNonNegativeInteger(input.cursor, "workflow operation cursor");
  if (input.cursor > 999_999) throw new TypeError("Workflow operation cursor exceeds path bound");
  if (!new Set<WorkflowOperationKind>([
    "parallel", "map", "agent", "command", "ask", "measure", "candidate",
    "verify", "accept", "reject", "record-experiment", "apply",
  ]).has(input.kind)) throw new TypeError("Invalid workflow operation kind");
  assertSourceSite(input.sourceSite);
  if (input.descriptorSourceSite) assertSourceSite(input.descriptorSourceSite);
  if (input.title !== undefined) assertDisplayTitle(input.title);
  assertHash(input.semanticInputHash, "workflow semantic input hash");
  if (input.maximumOperations !== undefined) {
    assertPositiveInteger(input.maximumOperations, "workflow maximum operations");
    if (input.maximumOperations > DEFINITION_LIMITS.semanticOperations) {
      throw new TypeError(`Workflow maximum operations exceeds ${DEFINITION_LIMITS.semanticOperations}`);
    }
  }
  if (input.maximumAgentOperations !== undefined) {
    assertPositiveInteger(input.maximumAgentOperations, "workflow maximum agent operations");
  }
  assertIsoDate(input.at, "workflow operation claim time");
}

function assertSettleEffectInput(input: SettleWorkflowEffectInput): void {
  assertPositiveRevision(input.expectedRevision);
  assertIdentifier(input.operationId, "workflow operation id");
  assertHash(input.semanticKey, "workflow settlement semantic key");
  if (!new Set(["success", "failure"]).has(input.outcome)
    || !new Set(["finish-work", "host-effect"]).has(input.completionAuthority)
    || !new Set(["immutable", "workspace", "never"]).has(input.replayPolicy)) {
    throw new TypeError("Invalid workflow effect settlement policy");
  }
  if ((input.outcome === "success") !== Object.prototype.hasOwnProperty.call(input, "result")
    || (input.outcome === "failure") !== Object.prototype.hasOwnProperty.call(input, "failure")) {
    throw new TypeError("Workflow settlement requires exactly its success result or failure");
  }
  if (input.outcome === "failure" && input.replayPolicy !== "never") {
    throw new TypeError("Failed workflow settlements must never be replayable");
  }
  if ((input.replayPolicy === "workspace") !== Boolean(input.postWorkspaceCheckpointId)) {
    throw new TypeError("Workflow workspace settlement requires exactly one post-workspace checkpoint");
  }
  if (input.postWorkspaceCheckpointId) {
    assertIdentifier(input.postWorkspaceCheckpointId, "workflow settlement checkpoint id");
  }
  canonicalJsonValue(input.outcome === "success" ? input.result! : input.failure!, jsonLimits());
  assertIsoDate(input.at, "workflow effect settlement time");
}

function sameEffectSettlement(
  current: WorkflowEffectSettlementRecord,
  input: SettleWorkflowEffectInput,
): boolean {
  return current.semanticKey === input.semanticKey
    && current.outcome === input.outcome
    && current.completionAuthority === input.completionAuthority
    && current.replayPolicy === input.replayPolicy
    && current.postWorkspaceCheckpointId === input.postWorkspaceCheckpointId
    && stableHash(current.outcome === "success" ? current.result! : current.failure!)
      === stableHash(input.outcome === "success" ? input.result! : input.failure!);
}

function assertCompleteCallInput(input: CompleteWorkflowCallInput): void {
  assertPositiveRevision(input.expectedRevision);
  assertIdentifier(input.operationId, "workflow operation id");
  assertHash(input.previousCallKey, "workflow previous call key");
  assertHash(input.semanticKey, "workflow semantic key");
  assertHash(input.callKey, "workflow call key");
  if (!new Set(["success", "failure"]).has(input.outcome)
    || !new Set(["finish-work", "host-effect", "structural-join"]).has(input.completionAuthority)
    || !new Set(["immutable", "workspace", "never"]).has(input.replayPolicy)) {
    throw new TypeError("Invalid workflow call policy");
  }
  if ((input.outcome === "success") !== Object.prototype.hasOwnProperty.call(input, "result")
    || (input.outcome === "failure") !== Object.prototype.hasOwnProperty.call(input, "failure")) {
    throw new TypeError("Workflow call requires exactly its success result or failure");
  }
  if (input.postWorkspaceCheckpointId) assertIdentifier(input.postWorkspaceCheckpointId, "workflow checkpoint id");
  if (input.replayPolicy === "workspace" && !input.postWorkspaceCheckpointId) {
    throw new TypeError("Workflow workspace call requires a post-workspace checkpoint");
  }
  if (input.replayPolicy !== "workspace" && input.postWorkspaceCheckpointId) {
    throw new TypeError("Only workflow workspace calls may bind a post-workspace checkpoint");
  }
  if (input.workspaceCheckpoint) assertWorkspaceCheckpoint(input.workspaceCheckpoint);
  const artifactKeys = new Set<string>();
  for (const link of input.artifacts ?? []) {
    if (!new Set(["input", "output", "evidence", "progress"]).has(link.role)) {
      throw new TypeError("Invalid workflow operation artifact role");
    }
    if (link.name !== undefined) assertText(link.name, "workflow operation artifact name", 256);
    assertNonNegativeInteger(link.ordinal, "workflow operation artifact ordinal");
    assertArtifactRecord(link.artifact);
    const key = `${link.role}\0${link.ordinal}`;
    if (artifactKeys.has(key)) throw new TypeError("Duplicate workflow operation artifact ordinal");
    artifactKeys.add(key);
  }
  if (input.replay) {
    assertIdentifier(input.replay.sourceRunId, "workflow replay source run id");
    assertIdentifier(input.replay.sourceOperationId, "workflow replay source operation id");
    assertScopePath(input.replay.sourceScopePath);
    assertNonNegativeInteger(input.replay.sourceCursor, "workflow replay source cursor");
    assertHash(input.replay.sourceCallKey, "workflow replay source call key");
  }
  assertIsoDate(input.at, "workflow call completion time");
}

function assertCompleteStructuralJoinInput(input: CompleteWorkflowStructuralJoinInput): void {
  assertCompleteCallInput({
    ...input,
    outcome: "success",
    completionAuthority: "structural-join",
    replayPolicy: "immutable",
  });
  if (!new Set(["parallel", "map", "candidate"]).has(input.kind)) throw new TypeError("Invalid workflow join kind");
  assertHash(input.policyHash, "workflow structural policy hash");
  assertHash(input.joinKey, "workflow structural join key");
  if (!Array.isArray(input.outputOrder) || !Array.isArray(input.lanes)) throw new TypeError("Invalid workflow structural lanes");
  for (const key of input.outputOrder) assertLaneOrCandidateKey(key);
  for (const lane of input.lanes) {
    assertLaneOrCandidateKey(lane.laneKey);
    assertIdentifier(lane.scopeId, "workflow structural lane scope id");
    assertHash(lane.terminalKey, "workflow structural lane terminal key");
    if (!new Set(["success", "failure", "cancelled"]).has(lane.outcome)) throw new TypeError("Invalid structural lane outcome");
  }
}

function assertCompleteStructuralFailureInput(input: CompleteWorkflowStructuralFailureInput): void {
  assertCompleteCallInput({
    ...input,
    outcome: "failure",
    completionAuthority: "structural-join",
    replayPolicy: "never",
  });
  if (!new Set(["parallel", "map", "candidate"]).has(input.kind)) {
    throw new TypeError("Invalid workflow failed join kind");
  }
  assertHash(input.policyHash, "workflow failed structural policy hash");
  assertHash(input.joinKey, "workflow failed structural join key");
  if (!Array.isArray(input.outputOrder) || !Array.isArray(input.lanes)) {
    throw new TypeError("Invalid workflow failed structural lanes");
  }
  for (const key of input.outputOrder) assertLaneOrCandidateKey(key);
  for (const lane of input.lanes) {
    assertLaneOrCandidateKey(lane.laneKey);
    assertIdentifier(lane.scopeId, "workflow failed structural lane scope id");
    assertHash(lane.terminalKey, "workflow failed structural lane terminal key");
    if (!new Set(["success", "failure", "cancelled"]).has(lane.outcome)) {
      throw new TypeError("Invalid failed structural lane outcome");
    }
  }
}

function assertChildScopeSpecs(specs: readonly CreateWorkflowChildScopeSpec[]): void {
  if (!Array.isArray(specs) || specs.length > 1_024) throw new TypeError("Invalid workflow child scope count");
  const keys = new Set<string>();
  for (const spec of specs) {
    if (!new Set(["parallel-branch", "map-item", "candidate-body"]).has(spec.kind)) {
      throw new TypeError("Invalid workflow child scope kind");
    }
    if (spec.kind === "candidate-body") {
      if (spec.laneKey !== undefined) throw new TypeError("Candidate body scope cannot have a lane key");
    } else {
      if (spec.laneKey === undefined) throw new TypeError("Concurrent child scope requires a lane key");
      assertLaneKey(spec.laneKey);
      if (keys.has(spec.laneKey)) throw new TypeError(`Duplicate workflow child lane ${spec.laneKey}`);
      keys.add(spec.laneKey);
    }
    assertHash(spec.seedKey, "workflow child scope seed");
  }
}

function assertChildKinds(
  ownerKind: WorkflowOperationKind,
  specs: readonly CreateWorkflowChildScopeSpec[],
): void {
  const expected = ownerKind === "parallel"
    ? "parallel-branch"
    : ownerKind === "map"
      ? "map-item"
      : "candidate-body";
  if (specs.some((spec) => spec.kind !== expected)
    || (ownerKind === "candidate" && specs.length !== 1)) {
    throw state(`${ownerKind} operation received incompatible child scopes`);
  }
}

function assertExistingChildScopes(
  existing: readonly WorkflowScopeRecord[],
  owner: WorkflowOperationRecord,
  specs: readonly CreateWorkflowChildScopeSpec[],
): void {
  if (existing.length !== specs.length) throw state(`Child scopes for ${owner.path} changed after preclaim`);
  for (let index = 0; index < existing.length; index++) {
    const scope = existing[index]!;
    const spec = specs[index]!;
    if (scope.kind !== spec.kind || scope.laneKey !== spec.laneKey || scope.seedKey !== spec.seedKey
      || scope.path !== childScopePath(owner, spec)) {
      throw state(`Child scope ${index} for ${owner.path} changed identity`);
    }
  }
}

function assertCreateCandidateWorkspaceInput(input: CreateCandidateWorkspaceInput): void {
  assertPositiveRevision(input.expectedRevision);
  assertIdentifier(input.workspaceId, "workflow candidate workspace id");
  assertIdentifier(input.candidateOperationId, "workflow candidate operation id");
  assertIdentifier(input.bodyScopeId, "workflow candidate body scope id");
  if (input.parentCandidateId) assertIdentifier(input.parentCandidateId, "workflow parent candidate id");
  assertSubvolumeObjectId(input.baseObjectId);
  assertHash(input.baseLineageHash, "workflow candidate base lineage hash");
  assertHash(input.inheritedMutationHead, "workflow candidate inherited mutation head");
  canonicalJsonValue(input.writeScope, jsonLimits());
  assertHash(input.writeScopeHash, "workflow candidate write scope hash");
  assertSubvolumeActionId(input.initialActionId);
  assertSubvolumeObjectId(input.initialObjectId);
  assertIsoDate(input.at, "workflow candidate workspace time");
}

function assertFreezeCandidateInput(input: FreezeCandidateInput): void {
  assertPositiveRevision(input.expectedRevision);
  assertIdentifier(input.workspaceId, "workflow candidate workspace id");
  assertHash(input.bodyTerminalKey, "workflow candidate body terminal key");
  assertSubvolumeObjectId(input.finalObjectId);
  assertHash(input.mutationHead, "workflow candidate mutation head");
  assertHash(input.lineageHash, "workflow candidate lineage hash");
  canonicalJsonValue(input.output, jsonLimits());
  assertHash(input.authorityArtifactDigest, "workflow candidate authority digest");
  assertHash(input.changesArtifactDigest, "workflow candidate changes digest");
  assertCandidatePathStates(input.pathStates);
  assertIsoDate(input.at, "workflow candidate freeze time");
}

function assertCandidatePathStates(
  pathStates: WorkflowCandidatePathStateRecord[],
): void {
  if (!Array.isArray(pathStates) || pathStates.length > 10_000) {
    throw new TypeError("Invalid workflow candidate path states");
  }
  const sorted = pathStates.map(state => state.path).sort((left, right) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")));
  if (new Set(sorted).size !== sorted.length
    || sorted.some((entry, index) => entry !== pathStates[index]?.path)) {
    throw new TypeError("Workflow candidate path states must be unique and sorted");
  }
  for (let ordinal = 0; ordinal < pathStates.length; ordinal++) {
    const state = pathStates[ordinal]!;
    if (state.ordinal !== ordinal) {
      throw new TypeError("Workflow candidate path-state ordinals are invalid");
    }
    assertSemanticPath(state.path);
    canonicalJsonValue(state.launchFingerprint, jsonLimits());
    canonicalJsonValue(state.finalFingerprint, jsonLimits());
    if (state.launchFingerprintHash !== stableHash(state.launchFingerprint)
      || state.finalFingerprintHash !== stableHash(state.finalFingerprint)) {
      throw new TypeError("Workflow candidate path fingerprint is invalid");
    }
    assertIdentifier(state.lastMutationId, "workflow candidate last mutation id");
  }
}

function assertDisposeCandidateInput(input: DisposeCandidateInput): void {
  assertPositiveRevision(input.expectedRevision);
  assertIdentifier(input.candidateId, "workflow candidate id");
  if (input.operationId) assertIdentifier(input.operationId, "workflow disposition operation id");
  if (input.measurementId) assertIdentifier(input.measurementId, "workflow disposition measurement id");
  if ("verificationId" in input && input.verificationId) {
    assertIdentifier(input.verificationId, "workflow disposition verification id");
  }
  if ("reason" in input) canonicalJsonValue(input.reason, jsonLimits());
  assertIsoDate(input.at, "workflow candidate disposition time");
}

function assertVerificationRecord(
  verification: Omit<WorkflowCandidateVerificationRecord, "runId">,
): void {
  assertIdentifier(verification.verificationId, "workflow verification id");
  assertIdentifier(verification.candidateId, "workflow candidate id");
  assertIdentifier(verification.operationId, "workflow verification operation id");
  if (!new Set(["passed", "failed", "blocked"]).has(verification.status)) {
    throw new TypeError("Invalid workflow verification status");
  }
  assertHash(verification.bindingHash, "workflow verification binding hash");
  assertHash(verification.evidenceHash, "workflow verification evidence hash");
  assertHash(verification.artifactDigest, "workflow verification artifact digest");
  assertIsoDate(verification.createdAt, "workflow verification time");
}

function assertCandidateApplyRecord(apply: Omit<WorkflowCandidateApplyRecord, "runId">): void {
  assertIdentifier(apply.receiptId, "workflow apply receipt id");
  assertIdentifier(apply.candidateId, "workflow apply candidate id");
  assertIdentifier(apply.operationId, "workflow apply operation id");
  assertIdentifier(apply.approvalId, "workflow approval id");
  assertSubvolumeObjectId(apply.preApplyObjectId);
  assertHash(apply.verificationBindingHash, "workflow apply verification binding hash");
  assertHash(apply.authorityHash, "workflow apply authority hash");
  assertIsoDate(apply.appliedAt, "workflow apply time");
}

function assertArtifactRecord(artifact: WorkflowArtifactRecord): void {
  assertHash(artifact.digest, "workflow artifact digest");
  assertIdentifier(artifact.runId, "workflow artifact run id");
  assertText(artifact.kind, "workflow artifact kind", 128);
  if (!new Set(["text/plain; charset=utf-8", "application/json", "application/octet-stream"]).has(artifact.mediaType)) {
    throw new TypeError("Invalid workflow artifact media type");
  }
  assertNonNegativeInteger(artifact.bytes, "workflow artifact bytes");
  assertRelativeStoragePath(artifact.bodyPath, "workflow artifact body path");
  canonicalJsonValue(artifact.metadata, jsonLimits());
  assertIsoDate(artifact.createdAt, "workflow artifact time");
}

function sameArtifactIdentity(
  left: WorkflowArtifactRecord,
  right: WorkflowArtifactRecord,
): boolean {
  return left.runId === right.runId
    && left.digest === right.digest
    && left.kind === right.kind
    && left.mediaType === right.mediaType
    && left.bytes === right.bytes
    && left.bodyPath === right.bodyPath
    && stableJson(left.metadata) === stableJson(right.metadata);
}

function assertAttemptRecord(attempt: WorkflowAttemptRecord): void {
  assertIdentifier(attempt.attemptId, "workflow attempt id");
  assertIdentifier(attempt.runId, "workflow attempt run id");
  assertIdentifier(attempt.operationId, "workflow attempt operation id");
  assertPositiveInteger(attempt.number, "workflow attempt number");
  if (!new Set(["agent", "command", "measurement", "verification", "apply"]).has(attempt.effect)
    || !new Set(["running", "waiting", "completed", "failed", "stopped", "cancelled"]).has(attempt.status)) {
    throw new TypeError("Invalid workflow attempt kind or status");
  }
  if (attempt.executionId) assertIdentifier(attempt.executionId, "workflow attempt execution id");
  canonicalJsonValue(attempt.usage, jsonLimits());
  if (attempt.resources) canonicalJsonValue(attempt.resources, jsonLimits());
  assertIsoDate(attempt.createdAt, "workflow attempt createdAt");
  assertIsoDate(attempt.updatedAt, "workflow attempt updatedAt");
  if (attempt.endedAt) assertIsoDate(attempt.endedAt, "workflow attempt endedAt");
  if (["running", "waiting"].includes(attempt.status) === Boolean(attempt.endedAt)) {
    throw new TypeError("Workflow attempt terminal fields are inconsistent");
  }
}

function assertAgentTelemetryRecord(value: WorkflowAgentTelemetryRecord): void {
  assertIdentifier(value.attemptId, "workflow agent telemetry attempt id");
  assertIdentifier(value.runId, "workflow agent telemetry run id");
  assertIdentifier(value.operationId, "workflow agent telemetry operation id");
  assertIdentifier(value.executionId, "workflow agent telemetry execution id");
  if (!new Set([
    "starting", "idle", "model", "tool", "retrying", "yielded",
    "stopping", "finished", "failed", "stopped",
  ]).has(value.phase)) {
    throw new TypeError("Invalid workflow agent telemetry phase");
  }
  if (value.agentSessionId) {
    assertIdentifier(value.agentSessionId, "workflow agent session id");
  }
  if (value.model) assertText(value.model, "workflow agent telemetry model", 512);
  assertText(value.lastEventType, "workflow agent telemetry event type", 64);
  assertAgentProgress(value.progress);
  assertNonNegativeInteger(
    value.activityCount,
    "workflow agent telemetry activity count",
  );
  assertNonNegativeInteger(
    value.omittedActivityCount,
    "workflow agent omitted activity count",
  );
  if (value.omittedActivityCount > value.activityCount) {
    throw new TypeError("Workflow agent omitted activity count exceeds its total");
  }
  assertIsoDate(value.createdAt, "workflow agent telemetry creation time");
  assertIsoDate(value.updatedAt, "workflow agent telemetry update time");
}

function assertAgentActivityRecord(value: WorkflowAgentActivityRecord): void {
  assertIdentifier(value.attemptId, "workflow agent activity attempt id");
  assertPositiveInteger(value.ordinal, "workflow agent activity ordinal");
  assertPositiveInteger(value.sourceSequence, "workflow agent activity source sequence");
  assertText(value.type, "workflow agent activity type", 64);
  canonicalJsonValue(value.payload, jsonLimits());
  assertPositiveInteger(value.payloadBytes, "workflow agent activity payload bytes");
  if (value.payloadBytes !== Buffer.byteLength(json(value.payload), "utf8")) {
    throw new TypeError("Workflow agent activity payload byte count differs");
  }
  if (value.payloadBytes > AGENT_TELEMETRY_LIMITS.activityPayloadBytes) {
    throw new TypeError("Workflow agent activity payload exceeds its hard bound");
  }
  assertIsoDate(value.at, "workflow agent activity time");
}

function assertAgentProgress(value: AgentProgress): void {
  if (!value || typeof value !== "object") {
    throw new TypeError("Invalid workflow agent progress");
  }
  if (value.message !== undefined) {
    assertText(
      value.message,
      "workflow agent progress message",
      AGENT_PROGRESS_LIMITS.messageScalars,
    );
  }
  if (value.current !== undefined) {
    assertNonNegativeInteger(value.current, "workflow agent progress current");
  }
  if (value.total !== undefined) {
    assertNonNegativeInteger(value.total, "workflow agent progress total");
  }
  if (!Array.isArray(value.metrics)
    || value.metrics.length > AGENT_PROGRESS_LIMITS.metrics) {
    throw new TypeError("Invalid workflow agent progress metrics");
  }
  for (const metric of value.metrics) {
    assertText(
      metric.name,
      "workflow agent progress metric name",
      AGENT_PROGRESS_LIMITS.metricNameScalars,
    );
    if (!Number.isFinite(metric.value)
      || Math.abs(metric.value) > AGENT_PROGRESS_LIMITS.metricAbsoluteValue) {
      throw new TypeError("Invalid workflow agent progress metric value");
    }
    if (metric.unit !== undefined) {
      assertText(
        metric.unit,
        "workflow agent progress metric unit",
        AGENT_PROGRESS_LIMITS.metricUnitScalars,
      );
    }
  }
  assertUsageMeasurement(value.usage);
  assertNonNegativeInteger(value.modelTurn, "workflow agent model turn");
  if (value.currentTool !== undefined) {
    assertText(value.currentTool, "workflow agent current tool", 256);
  }
  assertNonNegativeInteger(value.toolCount, "workflow agent tool count");
  assertNonNegativeInteger(value.retries, "workflow agent retry count");
  assertNonNegativeInteger(
    value.workspaceChangeCount,
    "workflow agent workspace change count",
  );
  if (!Array.isArray(value.recentWorkspaceChanges)
    || value.recentWorkspaceChanges.length
      > AGENT_PROGRESS_LIMITS.recentWorkspacePaths) {
    throw new TypeError("Invalid workflow agent workspace change list");
  }
  for (const pathValue of value.recentWorkspaceChanges) {
    assertText(
      pathValue,
      "workflow agent workspace path",
      AGENT_PROGRESS_LIMITS.workspacePathScalars,
    );
  }
  if (value.resources) {
    canonicalJsonValue(value.resources as unknown as JsonValue, jsonLimits());
  }
  assertIsoDate(value.updatedAt, "workflow agent progress update time");
}

function assertUsageMeasurement(value: UsageMeasurement): void {
  for (const field of [
    "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens",
    "providerRequests", "elapsedMs",
  ] as const) {
    assertNonNegativeInteger(value[field], `workflow agent usage ${field}`);
  }
  if (!Number.isFinite(value.cost) || value.cost < 0) {
    throw new TypeError("Invalid workflow agent usage cost");
  }
  if (typeof value.complete !== "boolean") {
    throw new TypeError("Invalid workflow agent usage completeness");
  }
}

function assertCoordinatorTelemetryRecord(
  value: WorkflowCoordinatorTelemetryRecord,
): void {
  assertIdentifier(value.runId, "workflow coordinator telemetry run id");
  if (!new Set(["active", "settled", "exited"]).has(value.state)) {
    throw new TypeError("Invalid workflow coordinator telemetry state");
  }
  assertText(value.unit, "workflow coordinator telemetry unit", 512);
  assertPositiveInteger(value.pid, "workflow coordinator telemetry pid");
  assertIsoDate(value.startedAt, "workflow coordinator telemetry start time");
  assertIsoDate(
    value.heartbeatAt,
    "workflow coordinator telemetry heartbeat time",
  );
  if (value.endedAt) {
    assertIsoDate(value.endedAt, "workflow coordinator telemetry end time");
  }
  if ((value.state === "active") === Boolean(value.endedAt)) {
    throw new TypeError("Workflow coordinator telemetry terminal fields are inconsistent");
  }
}

function loweredObservabilityLimit(
  value: number | undefined,
  hardMaximum: number,
  label: string,
): number {
  const result = value ?? hardMaximum;
  if (!Number.isSafeInteger(result) || result < 1 || result > hardMaximum) {
    throw new TypeError(`${label} must be 1–${hardMaximum}`);
  }
  return result;
}

function assertControlRequestRecord(request: WorkflowControlRequestRecord): void {
  assertIdentifier(request.requestId, "workflow control request id");
  assertIdentifier(request.runId, "workflow control request run id");
  if (!new Set([
    "pause", "resume", "stop", "stop-effect", "ask-response", "apply-approve", "apply-reject",
  ]).has(request.kind)) throw new TypeError("Workflow control request kind is invalid");
  if (request.targetId) assertIdentifier(request.targetId, "workflow control target id");
  if (request.challengeHash) assertHash(request.challengeHash, "workflow control challenge hash");
  if (request.value !== undefined) canonicalJsonValue(request.value, jsonLimits());
  assertText(request.actor, "workflow control actor", 512);
  if (!new Set(["pending", "processed", "rejected"]).has(request.status)) {
    throw new TypeError("Workflow control request status is invalid");
  }
  if (request.reason) canonicalJsonValue(request.reason, jsonLimits());
  assertIsoDate(request.requestedAt, "workflow control request time");
  if (request.processedAt) assertIsoDate(request.processedAt, "workflow control processed time");
}

function assertHumanInteractionRequest(input: WorkflowHumanInteractionRequest): void {
  assertPositiveRevision(input.expectedRevision);
  assertIdentifier(input.interactionId, "workflow human interaction id");
  assertIdentifier(input.operationId, "workflow human operation id");
  if (input.kind !== "ask" && input.kind !== "apply") {
    throw new TypeError("Workflow human interaction kind is invalid");
  }
  assertHash(input.challengeHash, "workflow human challenge hash");
  canonicalJsonValue(input.request, jsonLimits());
  assertIsoDate(input.at, "workflow human interaction time");
}

function assertHumanInteractionIdentity(
  existing: WorkflowHumanInteractionRecord,
  input: WorkflowHumanInteractionRequest,
): void {
  if (existing.interactionId !== input.interactionId
    || existing.operationId !== input.operationId
    || existing.kind !== input.kind
    || existing.challengeHash !== input.challengeHash
    || stableJson(existing.request) !== stableJson(input.request)) {
    throw state("Workflow human interaction changed identity");
  }
}

function assertSubvolumeObjectId(value: string): void {
  if (typeof value !== "string" || !BTRFS_OBJECT_ID.test(value)) {
    throw new TypeError("Invalid Btrfs object id");
  }
}

function assertSubvolumeActionId(value: string): void {
  if (typeof value !== "string" || !BTRFS_ACTION_ID.test(value)) {
    throw new TypeError("Invalid Btrfs action id");
  }
}

function assertProjectId(value: string): void {
  if (typeof value !== "string" || !BTRFS_PROJECT_ID.test(value)) {
    throw new TypeError("Invalid Btrfs project id");
  }
}

function assertWorkspaceMutationId(value: string): void {
  if (typeof value !== "string" || !WORKSPACE_MUTATION_ID.test(value)) {
    throw new TypeError("Invalid workflow workspace mutation id");
  }
}

function assertBeginWorkspaceMutation(
  input: BeginWorkflowWorkspaceMutationInput,
): void {
  assertWorkspaceMutationId(input.mutationId);
  assertIdentifier(input.workspaceId, "workflow mutation workspace id");
  assertPositiveInteger(input.epoch, "workflow mutation epoch");
  assertIdentifier(input.executionId, "workflow mutation execution id");
  assertIdentifier(input.attemptId, "workflow mutation attempt id");
  if (!isAgentToolCallId(input.toolCallId)) {
    throw new TypeError("Invalid workflow mutation tool call id");
  }
  if (!new Set(["edit", "write", "delete_file"]).has(input.toolName)) {
    throw new TypeError("Invalid workflow mutation tool name");
  }
  assertHash(input.requestHash, "workflow mutation request hash");
  assertHash(input.parentHead, "workflow mutation parent head");
  assertHash(input.resultHead, "workflow mutation result head");
  assertSemanticPath(input.path);
  canonicalJsonValue(input.steps, jsonLimits());
  canonicalJsonValue(input.beforeFingerprint, jsonLimits());
  canonicalJsonValue(input.afterFingerprint, jsonLimits());
  const beforeFingerprintHash = stableHash(input.beforeFingerprint);
  const afterFingerprintHash = stableHash(input.afterFingerprint);
  if (input.resultHead !== workflowWorkspaceMutationHead({
    mutationId: input.mutationId,
    parentHead: input.parentHead,
    requestHash: input.requestHash,
    beforeFingerprintHash,
    afterFingerprintHash,
  })) {
    throw new TypeError("Workflow mutation result head is invalid");
  }
  if (input.postimagePath) {
    assertRelativeStoragePath(
      input.postimagePath,
      "workflow mutation postimage path",
    );
    if (!input.postimagePath.startsWith("mutation-blobs/")) {
      throw new TypeError("Workflow mutation postimage is outside private storage");
    }
  }
  canonicalJsonValue(input.response, jsonLimits());
  assertIsoDate(input.intentAt, "workflow mutation intent time");
}

function assertWorkspaceMutationIdentity(
  existing: WorkflowWorkspaceMutationRecord,
  input: BeginWorkflowWorkspaceMutationInput,
): void {
  if (existing.mutationId !== input.mutationId
    || existing.workspaceId !== input.workspaceId
    || existing.epoch !== input.epoch
    || existing.executionId !== input.executionId
    || existing.attemptId !== input.attemptId
    || existing.toolCallId !== input.toolCallId
    || existing.toolName !== input.toolName
    || existing.requestHash !== input.requestHash
    || existing.parentHead !== input.parentHead
    || existing.resultHead !== input.resultHead
    || existing.path !== input.path
    || stableJson(existing.steps) !== stableJson(input.steps)
    || stableJson(existing.beforeFingerprint)
      !== stableJson(input.beforeFingerprint)
    || stableJson(existing.afterFingerprint)
      !== stableJson(input.afterFingerprint)
    || existing.postimagePath !== input.postimagePath
    || stableJson(existing.response) !== stableJson(input.response)) {
    throw state("Workflow workspace mutation changed identity");
  }
}

function assertCanonicalAbsolutePath(value: string, label: string): void {
  if (typeof value !== "string"
    || !path.isAbsolute(value)
    || path.resolve(value) !== value
    || path.dirname(value) === value
    || value.includes("\0")
    || Buffer.byteLength(value, "utf8") > 4_096) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertProjectCwd(value: string): void {
  if (value === ".") return;
  if (typeof value !== "string"
    || !value
    || value.includes("\\")
    || value.includes("\0")
    || path.posix.isAbsolute(value)
    || Buffer.byteLength(value, "utf8") > 4_096
    || value.split("/").some(part => !part || part === "." || part === "..")) {
    throw new TypeError("Invalid Btrfs project cwd");
  }
}

function assertBtrfsUuid(value: string, label: string, zeroAllowed: boolean): void {
  if (typeof value !== "string"
    || !BTRFS_UUID.test(value)
    || (!zeroAllowed && value === ZERO_BTRFS_UUID)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertProjectGitPointer(
  pointer: WorkflowProjectGitPointerRecord,
  canonicalRoot: string,
): void {
  if (!pointer || typeof pointer !== "object"
    || Object.keys(pointer).sort().join(",") !== "bytesBase64,gitDir,hash") {
    throw new TypeError("Invalid Btrfs project Git pointer");
  }
  assertCanonicalAbsolutePath(pointer.gitDir, "Btrfs project Git directory");
  const relative = path.relative(canonicalRoot, pointer.gitDir);
  if (!relative
    || (relative !== ".."
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative))) {
    throw new TypeError("Btrfs project Git directory must be external");
  }
  if (typeof pointer.bytesBase64 !== "string" || !pointer.bytesBase64) {
    throw new TypeError("Invalid Btrfs project Git pointer bytes");
  }
  const bytes = Buffer.from(pointer.bytesBase64, "base64");
  if (bytes.length < 1
    || bytes.length > MAX_GIT_POINTER_BYTES
    || bytes.toString("base64") !== pointer.bytesBase64
    || Buffer.from(bytes.toString("utf8"), "utf8").compare(bytes) !== 0
    || bytes.toString("utf8") !== `gitdir: ${pointer.gitDir}\n`
    || pointer.hash !== sha256(bytes)) {
    throw new TypeError("Invalid Btrfs project Git pointer evidence");
  }
}

function assertRegisterProjectBindingInput(
  input: RegisterWorkflowProjectBindingInput,
): void {
  assertIdentifier(input.runId, "Btrfs project run id");
  assertProjectId(input.projectId);
  assertCanonicalAbsolutePath(input.canonicalRoot, "Btrfs project root");
  assertProjectCwd(input.cwdRelative);
  assertBtrfsPhysicalAuthority(input.liveAuthority);
  if (
    input.liveAuthority.readOnly
      !== (input.bootstrapFormat === BTRFS_PROPOSAL_SOURCE_FORMAT)
  ) {
    throw new TypeError(
      "Btrfs project source mutability differs from its bootstrap format",
    );
  }
  if (input.projectId !== workflowHostProjectId({
    canonicalRoot: input.canonicalRoot,
    liveAuthority: input.liveAuthority,
  })) {
    throw new TypeError("Btrfs host project id differs from its authority");
  }
  if (input.gitPointer) {
    assertProjectGitPointer(input.gitPointer, input.canonicalRoot);
  }
  assertBtrfsUuid(
    input.storageFilesystemUuid,
    "Btrfs project storage filesystem UUID",
    false,
  );
  assertBtrfsUuid(
    input.storageMetadataUuid,
    "Btrfs project storage metadata UUID",
    false,
  );
  if (input.storageFilesystemUuid !== input.liveAuthority.filesystemUuid
    || input.storageMetadataUuid !== input.liveAuthority.metadataUuid) {
    throw new TypeError("Btrfs project storage authority differs from its live project");
  }
  if (
    input.bootstrapFormat !== BTRFS_PROJECT_BOOTSTRAP_FORMAT
    && input.bootstrapFormat !== BTRFS_PROPOSAL_SOURCE_FORMAT
    && input.bootstrapFormat !== BTRFS_ANCESTOR_SOURCE_FORMAT
  ) {
    throw new TypeError("Invalid Btrfs project bootstrap format");
  }
  assertSubvolumeActionId(input.launchActionId);
  assertSubvolumeObjectId(input.launchObjectId);
  assertIsoDate(input.admittedAt, "Btrfs project admission time");
}

function assertProjectBindingRecord(binding: WorkflowProjectBindingRecord): void {
  assertRegisterProjectBindingInput({
    runId: binding.runId,
    projectId: binding.projectId,
    canonicalRoot: binding.canonicalRoot,
    cwdRelative: binding.cwdRelative,
    liveAuthority: binding.liveAuthority,
    ...(binding.gitPointer ? { gitPointer: binding.gitPointer } : {}),
    storageFilesystemUuid: binding.storageFilesystemUuid,
    storageMetadataUuid: binding.storageMetadataUuid,
    bootstrapFormat: binding.bootstrapFormat,
    launchActionId: binding.launchActionId,
    launchObjectId: binding.launchObjectId,
    admittedAt: binding.admittedAt,
  });
  const liveAuthorityHash = stableHash(binding.liveAuthority);
  if (binding.liveAuthorityHash !== liveAuthorityHash
    || binding.bindingHash !== workflowProjectBindingHash({
      runId: binding.runId,
      projectId: binding.projectId,
      canonicalRoot: binding.canonicalRoot,
      cwdRelative: binding.cwdRelative,
      liveAuthorityHash,
      ...(binding.gitPointer ? { gitPointer: binding.gitPointer } : {}),
      storageFilesystemUuid: binding.storageFilesystemUuid,
      storageMetadataUuid: binding.storageMetadataUuid,
      bootstrapFormat: binding.bootstrapFormat,
      launchActionId: binding.launchActionId,
      launchObjectId: binding.launchObjectId,
    })) {
    throw new TypeError("Invalid Btrfs project binding hash");
  }
}

function assertProjectBindingIdentity(
  existing: WorkflowProjectBindingRecord,
  input: RegisterWorkflowProjectBindingInput,
): void {
  assertProjectBindingRecord(existing);
  const requested = workflowProjectBindingHash({
    runId: input.runId,
    projectId: input.projectId,
    canonicalRoot: input.canonicalRoot,
    cwdRelative: input.cwdRelative,
    liveAuthorityHash: stableHash(input.liveAuthority),
    ...(input.gitPointer ? { gitPointer: input.gitPointer } : {}),
    storageFilesystemUuid: input.storageFilesystemUuid,
    storageMetadataUuid: input.storageMetadataUuid,
    bootstrapFormat: input.bootstrapFormat,
    launchActionId: input.launchActionId,
    launchObjectId: input.launchObjectId,
  });
  if (existing.bindingHash !== requested) {
    throw state("Btrfs project binding changed identity");
  }
}

function assertSubvolumeRole(value: WorkflowSubvolumeObjectRole): void {
  if (!SUBVOLUME_ROLES.has(value)) throw new TypeError("Invalid Btrfs object role");
}

function assertSubvolumeLifecycle(value: WorkflowSubvolumeObjectLifecycle): void {
  if (!SUBVOLUME_LIFECYCLES.has(value)) {
    throw new TypeError("Invalid Btrfs object lifecycle");
  }
}

function assertSubvolumeOwnerKind(value: WorkflowSubvolumeActionOwnerKind): void {
  if (!SUBVOLUME_OWNER_KINDS.has(value)) {
    throw new TypeError("Invalid Btrfs action owner kind");
  }
}

function assertSubvolumeRoleState(
  role: WorkflowSubvolumeObjectRole,
  lifecycle: Extract<WorkflowSubvolumeObjectLifecycle, "active" | "retained">,
  readOnly: boolean,
): void {
  const workspace = role === "workspace";
  if (workspace !== (lifecycle === "active") || workspace === readOnly) {
    throw new TypeError("Btrfs object role, lifecycle, and read-only state differ");
  }
}

function assertBtrfsPhysicalAuthority(
  authority: WorkflowBtrfsPhysicalAuthorityRecord,
): void {
  if (!authority || typeof authority !== "object"
    || Object.keys(authority).sort().join(",")
      !== "filesystemUuid,format,metadataUuid,parentUuid,readOnly,receivedUuid,subvolumeUuid"
    || authority.format !== "pi-workflow-btrfs-physical-authority"
    || !BTRFS_UUID.test(authority.filesystemUuid)
    || !BTRFS_UUID.test(authority.metadataUuid)
    || !BTRFS_UUID.test(authority.subvolumeUuid)
    || !BTRFS_UUID.test(authority.parentUuid)
    || authority.receivedUuid !== ZERO_BTRFS_UUID
    || authority.filesystemUuid === ZERO_BTRFS_UUID
    || authority.metadataUuid === ZERO_BTRFS_UUID
    || authority.subvolumeUuid === ZERO_BTRFS_UUID
    || typeof authority.readOnly !== "boolean") {
    throw new TypeError("Invalid Btrfs physical authority");
  }
}

function assertBtrfsInspection(
  inspection: WorkflowBtrfsSubvolumeInspectionRecord,
): void {
  if (!inspection || typeof inspection !== "object"
    || Object.keys(inspection).sort().join(",")
      !== "changeTransaction,creationTransaction,filesystemUuid,format,generation,metadataUuid,parentUuid,readOnly,receivedUuid,rootItemFlags,subvolumeId,subvolumeUuid"
    || inspection.format !== "pi-workflow-btrfs-inspection") {
    throw new TypeError("Invalid Btrfs subvolume inspection");
  }
  assertBtrfsPhysicalAuthority(physicalAuthorityFromInspection(inspection));
  for (const value of [
    inspection.subvolumeId,
    inspection.generation,
    inspection.changeTransaction,
    inspection.creationTransaction,
    inspection.rootItemFlags,
  ]) {
    if (typeof value !== "string" || !BTRFS_UNSIGNED.test(value)
      || BigInt(value) > 0xffff_ffff_ffff_ffffn) {
      throw new TypeError("Invalid Btrfs subvolume diagnostic");
    }
  }
}

function physicalAuthorityFromInspection(
  inspection: WorkflowBtrfsSubvolumeInspectionRecord,
): WorkflowBtrfsPhysicalAuthorityRecord {
  return {
    format: "pi-workflow-btrfs-physical-authority",
    filesystemUuid: inspection.filesystemUuid,
    metadataUuid: inspection.metadataUuid,
    subvolumeUuid: inspection.subvolumeUuid,
    parentUuid: inspection.parentUuid,
    receivedUuid: inspection.receivedUuid,
    readOnly: inspection.readOnly,
  };
}

function assertBeginSubvolumeSnapshotActionInput(
  input: BeginWorkflowSubvolumeSnapshotActionInput,
): void {
  assertSubvolumeActionId(input.actionId);
  assertIdentifier(input.runId, "Btrfs action run id");
  assertSubvolumeObjectId(input.objectId);
  if (input.sourceObjectId) assertSubvolumeObjectId(input.sourceObjectId);
  if (input.sourceObjectId === input.objectId) {
    throw new TypeError("Btrfs snapshot object cannot be its own source");
  }
  assertBtrfsPhysicalAuthority(input.sourceAuthority);
  assertSubvolumeRole(input.targetRole);
  if (input.targetLifecycle !== "active" && input.targetLifecycle !== "retained") {
    throw new TypeError("Invalid Btrfs snapshot target lifecycle");
  }
  assertSubvolumeObjectId(input.targetName);
  if (input.targetName !== input.objectId) {
    throw new TypeError("Btrfs object id and storage name differ");
  }
  if (typeof input.requestedReadOnly !== "boolean") {
    throw new TypeError("Invalid Btrfs requested read-only state");
  }
  assertSubvolumeRoleState(
    input.targetRole,
    input.targetLifecycle,
    input.requestedReadOnly,
  );
  assertSubvolumeOwnerKind(input.ownerKind);
  assertIdentifier(input.ownerId, "Btrfs action owner id");
  if ((input.targetRole === "launch") !== (input.ownerKind === "launch")
    || (input.targetRole === "launch" && input.sourceObjectId !== undefined)) {
    throw new TypeError("Invalid Btrfs launch action identity");
  }
  assertIsoDate(input.intentAt, "Btrfs action intent time");
}

function assertCommitSubvolumeSnapshotActionInput(
  input: CommitWorkflowSubvolumeSnapshotActionInput,
): void {
  assertSubvolumeActionId(input.actionId);
  assertBtrfsInspection(input.inspection);
  if (!Number.isSafeInteger(input.snapshotIoctlErrno)
    || input.snapshotIoctlErrno < 0 || input.snapshotIoctlErrno > 4_096) {
    throw new TypeError("Invalid Btrfs snapshot ioctl errno");
  }
  assertIsoDate(input.committedAt, "Btrfs snapshot commit time");
}

function assertSubvolumeActionIdentity(
  existing: WorkflowSubvolumeActionRecord,
  input: BeginWorkflowSubvolumeSnapshotActionInput,
): void {
  if (existing.actionId !== input.actionId
    || existing.runId !== input.runId
    || existing.objectId !== input.objectId
    || existing.kind !== "snapshot"
    || existing.sourceObjectId !== input.sourceObjectId
    || stableJson(existing.sourceAuthority) !== stableJson(input.sourceAuthority)
    || existing.sourceAuthorityHash !== stableHash(input.sourceAuthority)
    || existing.targetRole !== input.targetRole
    || existing.targetLifecycle !== input.targetLifecycle
    || existing.targetName !== input.targetName
    || existing.requestedReadOnly !== input.requestedReadOnly
    || existing.ownerKind !== input.ownerKind
    || existing.ownerId !== input.ownerId) {
    throw state("Btrfs snapshot action changed identity");
  }
}

function assertSnapshotReceiptMatchesAction(
  action: WorkflowSubvolumeActionRecord,
  authority: WorkflowBtrfsPhysicalAuthorityRecord,
): void {
  assertBtrfsPhysicalAuthority(authority);
  if (authority.filesystemUuid !== action.sourceAuthority.filesystemUuid
    || authority.metadataUuid !== action.sourceAuthority.metadataUuid
    || authority.parentUuid !== action.sourceAuthority.subvolumeUuid
    || authority.subvolumeUuid === action.sourceAuthority.subvolumeUuid
    || authority.receivedUuid !== ZERO_BTRFS_UUID
    || authority.readOnly !== action.requestedReadOnly) {
    throw state(`Btrfs snapshot action ${action.actionId} produced unexpected authority`);
  }
}

function assertSubvolumeObjectReceipt(
  object: WorkflowSubvolumeObjectRecord,
  action: WorkflowSubvolumeActionRecord,
  inspection: WorkflowBtrfsSubvolumeInspectionRecord,
  authorityHash: string,
): void {
  const authority = physicalAuthorityFromInspection(inspection);
  const bindingHash = workflowSubvolumeObjectBindingHash({
    runId: action.runId,
    objectId: action.objectId,
    role: action.targetRole,
    creationActionId: action.actionId,
    ...(action.sourceObjectId ? { sourceObjectId: action.sourceObjectId } : {}),
    authorityHash,
    storageName: action.targetName,
  });
  if (object.objectId !== action.objectId
    || object.runId !== action.runId
    || object.role !== action.targetRole
    || object.lifecycle !== action.targetLifecycle
    || object.creationActionId !== action.actionId
    || object.sourceObjectId !== action.sourceObjectId
    || stableJson(object.authority) !== stableJson(authority)
    || object.authorityHash !== authorityHash
    || object.bindingHash !== bindingHash
    || object.storageName !== action.targetName) {
    throw state(`Btrfs snapshot action ${action.actionId} changed its object receipt`);
  }
}

function assertSubvolumeActionRecord(action: WorkflowSubvolumeActionRecord): void {
  assertSubvolumeActionId(action.actionId);
  assertIdentifier(action.runId, "Btrfs action run id");
  assertSubvolumeObjectId(action.objectId);
  if (action.kind !== "snapshot" && action.kind !== "delete") {
    throw new TypeError("Invalid Btrfs action kind");
  }
  if (action.state !== "pending" && action.state !== "committed"
    && action.state !== "quarantined") {
    throw new TypeError("Invalid Btrfs action state");
  }
  if (action.sourceObjectId) assertSubvolumeObjectId(action.sourceObjectId);
  assertBtrfsPhysicalAuthority(action.sourceAuthority);
  if (action.sourceAuthorityHash !== stableHash(action.sourceAuthority)) {
    throw new TypeError("Invalid Btrfs source authority hash");
  }
  assertSubvolumeRole(action.targetRole);
  if (action.targetLifecycle !== "active" && action.targetLifecycle !== "retained") {
    throw new TypeError("Invalid Btrfs target lifecycle");
  }
  assertSubvolumeObjectId(action.targetName);
  if (action.targetName !== action.objectId
    || typeof action.requestedReadOnly !== "boolean") {
    throw new TypeError("Invalid Btrfs action target");
  }
  assertSubvolumeRoleState(
    action.targetRole,
    action.targetLifecycle,
    action.requestedReadOnly,
  );
  assertSubvolumeOwnerKind(action.ownerKind);
  assertIdentifier(action.ownerId, "Btrfs action owner id");
  if ((action.targetRole === "launch") !== (action.ownerKind === "launch")
    || (action.targetRole === "launch" && action.sourceObjectId !== undefined)) {
    throw new TypeError("Invalid Btrfs launch action identity");
  }
  assertIsoDate(action.intentAt, "Btrfs action intent time");
  if (action.syscallErrno !== undefined
    && (!Number.isSafeInteger(action.syscallErrno)
      || action.syscallErrno < 0 || action.syscallErrno > 4_096)) {
    throw new TypeError("Invalid Btrfs action syscall errno");
  }
  if (action.failure) canonicalJsonValue(action.failure, jsonLimits());
  if (action.committedAt) assertIsoDate(action.committedAt, "Btrfs action commit time");
  if (action.quarantinedAt) {
    assertIsoDate(action.quarantinedAt, "Btrfs action quarantine time");
  }
  if ((action.state === "pending"
      && (action.syscallErrno !== undefined || action.failure
        || action.committedAt || action.quarantinedAt))
    || (action.state === "committed"
      && (action.syscallErrno === undefined || action.failure
        || !action.committedAt || action.quarantinedAt))
    || (action.state === "quarantined"
      && (!action.failure || action.committedAt || !action.quarantinedAt))) {
    throw new TypeError("Invalid Btrfs action lifecycle evidence");
  }
}

function assertSubvolumeObjectRecord(object: WorkflowSubvolumeObjectRecord): void {
  assertSubvolumeObjectId(object.objectId);
  assertIdentifier(object.runId, "Btrfs object run id");
  assertSubvolumeRole(object.role);
  assertSubvolumeLifecycle(object.lifecycle);
  assertSubvolumeActionId(object.creationActionId);
  if (object.sourceObjectId) assertSubvolumeObjectId(object.sourceObjectId);
  if (object.sourceObjectId === object.objectId) {
    throw new TypeError("Btrfs object cannot be its own source");
  }
  assertBtrfsPhysicalAuthority(object.authority);
  assertBtrfsInspection(object.inspection);
  if (stableJson(physicalAuthorityFromInspection(object.inspection))
      !== stableJson(object.authority)
    || object.authorityHash !== stableHash(object.authority)) {
    throw new TypeError("Invalid Btrfs object physical authority");
  }
  assertSubvolumeObjectId(object.storageName);
  if (object.storageName !== object.objectId) {
    throw new TypeError("Invalid Btrfs object storage name");
  }
  if (object.lifecycle === "active" || object.lifecycle === "retained") {
    assertSubvolumeRoleState(object.role, object.lifecycle, object.authority.readOnly);
  }
  const bindingHash = workflowSubvolumeObjectBindingHash({
    runId: object.runId,
    objectId: object.objectId,
    role: object.role,
    creationActionId: object.creationActionId,
    ...(object.sourceObjectId ? { sourceObjectId: object.sourceObjectId } : {}),
    authorityHash: object.authorityHash,
    storageName: object.storageName,
  });
  if (object.bindingHash !== bindingHash) {
    throw new TypeError("Invalid Btrfs object binding hash");
  }
  assertIsoDate(object.createdAt, "Btrfs object creation time");
  if (object.deleteActionId) assertSubvolumeActionId(object.deleteActionId);
  if (object.deletedAt) assertIsoDate(object.deletedAt, "Btrfs object deletion time");
  if ((object.lifecycle === "active" || object.lifecycle === "retained"
      || object.lifecycle === "quarantined")
      && (object.deleteActionId || object.deletedAt)
    || object.lifecycle === "delete-pending"
      && (!object.deleteActionId || object.deletedAt)
    || object.lifecycle === "deleted"
      && (!object.deleteActionId || !object.deletedAt)) {
    throw new TypeError("Invalid Btrfs object lifecycle evidence");
  }
}

function assertWorkspaceCheckpoint(checkpoint: WorkflowWorkspaceCheckpointRecord): void {
  assertIdentifier(checkpoint.checkpointId, "workflow checkpoint id");
  assertIdentifier(checkpoint.runId, "workflow checkpoint run id");
  assertIdentifier(checkpoint.operationId, "workflow checkpoint operation id");
  assertIdentifier(checkpoint.workspaceId, "workflow checkpoint workspace id");
  assertPositiveInteger(checkpoint.sourceEpoch, "workflow checkpoint source epoch");
  assertSubvolumeObjectId(checkpoint.sourceObjectId);
  assertHash(checkpoint.mutationHead, "workflow checkpoint mutation head");
  assertSubvolumeObjectId(checkpoint.checkpointObjectId);
  if (checkpoint.lineageHash) assertHash(checkpoint.lineageHash, "workflow checkpoint lineage hash");
  if (checkpoint.writeScopeHash) assertHash(checkpoint.writeScopeHash, "workflow checkpoint write scope hash");
  assertIsoDate(checkpoint.createdAt, "workflow checkpoint time");
}

function assertRunTransitionInput(input: TransitionWorkflowRunInput): void {
  if (!new Set<WorkflowRunStatus>(["queued", "running", "waiting", "paused", "completed", "failed", "stopped"]).has(input.status)) {
    throw new TypeError("Invalid workflow run transition status");
  }
  if (input.reason) canonicalJsonValue(input.reason, jsonLimits());
  if (input.currentOperationId) assertIdentifier(input.currentOperationId, "workflow current operation id");
  if (input.status === "completed") {
    if (!input.rootTerminalKey) throw new TypeError("Completed workflow run requires root terminal key");
    assertHash(input.rootTerminalKey, "workflow root terminal key");
    canonicalJsonValue(input.result ?? null, jsonLimits());
  } else if (input.rootTerminalKey !== undefined) {
    throw new TypeError("Only completed workflow run accepts root terminal key");
  } else if (input.result !== undefined) {
    throw new TypeError("Only completed workflow run accepts a result");
  }
  assertIsoDate(input.at, "workflow run transition time");
}

function assertRunTransition(from: WorkflowRunStatus, to: WorkflowRunStatus): void {
  const allowed: Record<WorkflowRunStatus, readonly WorkflowRunStatus[]> = {
    queued: ["running", "failed", "stopped"],
    running: ["waiting", "paused", "completed", "failed", "stopped"],
    waiting: ["running", "paused", "failed", "stopped"],
    paused: ["running", "stopped"],
    completed: [],
    failed: [],
    stopped: [],
  };
  if (!allowed[from].includes(to)) throw state(`Workflow run cannot transition from ${from} to ${to}`);
}

function childScopePath(
  owner: WorkflowOperationRecord,
  spec: CreateWorkflowChildScopeSpec,
): string {
  if (spec.kind === "candidate-body") return `${owner.path}/candidate`;
  return `${owner.path}/${spec.kind === "parallel-branch" ? "branch" : "item"}:${spec.laneKey!}`;
}

function operationPath(scopePath: string, cursor: number): string {
  assertScopePath(scopePath);
  assertNonNegativeInteger(cursor, "workflow operation cursor");
  if (cursor > 999_999) throw new TypeError("Workflow operation cursor exceeds path bound");
  return `${scopePath}/${String(cursor).padStart(6, "0")}`;
}

function assertScopePath(value: string): void {
  if (typeof value !== "string" || value.length < 3 || value.length > 4_096) {
    throw new TypeError("Invalid workflow scope path");
  }
  const segments = value.split("/");
  if (segments[0] !== "run" || segments.some((segment, index) => {
    if (index === 0) return false;
    return !/^\d{6}$/u.test(segment)
      && segment !== "candidate"
      && !/^(?:branch|item):[a-z][a-z0-9_-]{0,63}$/u.test(segment);
  })) throw new TypeError("Invalid workflow scope path");
  const tail = segments.at(-1)!;
  if (value !== "run" && /^\d{6}$/u.test(tail)) throw new TypeError("Workflow scope path ends in an operation cursor");
}

function assertOperationPath(value: string): void {
  if (typeof value !== "string" || value.length > 4_096 || !/\/\d{6}$/u.test(value)) {
    throw new TypeError("Invalid workflow operation path");
  }
  const scope = value.slice(0, value.lastIndexOf("/"));
  assertScopePath(scope);
}

function assertJsonPointer(value: string, label: string): void {
  if (typeof value !== "string" || !value.startsWith("/") || value.length > 4_096
    || /(?:^|\/)\.\.?($|\/)/u.test(value) || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertLaneKey(value: string): void {
  if (typeof value !== "string" || !LANE_KEY.test(value)) throw new TypeError("Invalid workflow lane key");
}

function assertLaneOrCandidateKey(value: string): void {
  if (value !== "candidate") assertLaneKey(value);
}

function assertSourceSite(value: string): void {
  if (typeof value !== "string" || !SOURCE_SITE.test(value)) throw new TypeError("Invalid workflow source site");
}

function assertWorkflowMeasurement(input: Omit<WorkflowMeasurementRecord, "runId">): void {
  assertIdentifier(input.measurementId, "workflow measurement id");
  assertIdentifier(input.operationId, "workflow measurement operation id");
  assertIdentifier(input.metricSetId, "workflow measurement metric-set id");
  assertHash(input.profileHash, "workflow measurement profile hash");
  assertHash(input.commandHash, "workflow measurement command hash");
  assertHash(input.environmentHash, "workflow measurement environment hash");
  assertSubvolumeObjectId(input.workspaceObjectId);
  assertHash(
    input.workspaceAuthorityHash,
    "workflow measurement workspace authority hash",
  );
  assertHash(input.bindingHash, "workflow measurement binding hash");
  assertHash(input.artifactDigest, "workflow measurement artifact digest");
  if (input.diagnosticsArtifactDigest) {
    assertHash(input.diagnosticsArtifactDigest, "workflow measurement diagnostics artifact digest");
  }
  if (input.candidateId) assertIdentifier(input.candidateId, "workflow measurement candidate id");
  const profile = input.profile;
  if (!profile || profile.id !== `${profile.namespace}:${profile.name}` || profile.hash !== input.profileHash) {
    throw new TypeError("Workflow measurement profile identity is invalid");
  }
  const { id: _id, namespace, path: _path, hash, ...definition } = profile;
  const normalized = normalizeMeasurementProfile(definition);
  if (stableJson(normalized) !== stableJson(definition)
    || stableHash({ namespace, definition }) !== hash) {
    throw new TypeError("Workflow measurement profile snapshot is corrupt");
  }
  const environment = canonicalJsonValue(input.environment, jsonLimits()) as JsonObject;
  if (stableHash(environment) !== input.environmentHash) {
    throw new TypeError("Workflow measurement environment fingerprint is invalid");
  }
  const delta = normalizeMetricCohortDelta(input.delta);
  const observations = canonicalJsonValue(input.observations, jsonLimits()) as JsonObject;
  const expectedObservations = Object.fromEntries(delta.observations.map(value => [value.outputId, {
    observationId: value.observationId,
    metricId: value.metricId,
    outputId: value.outputId,
    value: value.value,
    samples: value.samples,
  }]));
  if (stableJson(observations) !== stableJson(expectedObservations)) {
    throw new TypeError("Workflow measurement observations differ from their cohort");
  }
  if (!Array.isArray(input.samples) || input.samples.length < 1) {
    throw new TypeError("Workflow measurement samples are empty");
  }
  for (let ordinal = 0; ordinal < input.samples.length; ordinal++) {
    const sample = input.samples[ordinal]!;
    if (sample.ordinal !== ordinal || !["warmup", "sample"].includes(sample.kind)
      || !Number.isSafeInteger(sample.sampleIndex) || sample.sampleIndex < 0
      || !["completed", "timed-out", "output-limited", "infrastructure-failure", "cancelled"].includes(sample.status)
      || (sample.exitCode !== null && !Number.isSafeInteger(sample.exitCode))
      || typeof sample.timedOut !== "boolean") {
      throw new TypeError(`Workflow measurement sample ${ordinal} is invalid`);
    }
    assertIdentifier(sample.executionId, `workflow measurement sample ${ordinal} execution id`);
    assertHash(sample.stdoutArtifactDigest, `workflow measurement sample ${ordinal} stdout artifact`);
    assertHash(sample.stderrArtifactDigest, `workflow measurement sample ${ordinal} stderr artifact`);
    assertIsoDate(sample.startedAt, `workflow measurement sample ${ordinal} start`);
    assertIsoDate(sample.endedAt, `workflow measurement sample ${ordinal} end`);
    if (sample.resources) canonicalJsonValue(sample.resources, jsonLimits());
  }
  assertIsoDate(input.createdAt, "workflow measurement time");
}

function assertWorkflowExperiment(input: Omit<WorkflowExperimentRecord, "runId">): void {
  assertIdentifier(input.experimentId, "workflow experiment id");
  assertIdentifier(input.operationId, "workflow experiment operation id");
  assertIdentifier(input.candidateId, "workflow experiment candidate id");
  assertIdentifier(input.measurementId, "workflow experiment measurement id");
  if (input.disposition !== "accepted" && input.disposition !== "rejected") {
    throw new TypeError("Workflow experiment disposition is invalid");
  }
  assertText(input.learned, "workflow experiment lesson", 8_000);
  if (!input.learned.trim()) throw new TypeError("Workflow experiment lesson is empty");
  assertHash(input.bindingHash, "workflow experiment binding hash");
  assertHash(input.artifactDigest, "workflow experiment artifact digest");
  assertIsoDate(input.createdAt, "workflow experiment time");
}

function assertDisplayTitle(value: string): void {
  if (typeof value !== "string" || !value.trim() || Array.from(value).length > 192
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError("Invalid workflow operation title");
  }
}

function assertSemanticPath(value: string): void {
  if (typeof value !== "string" || !value || value.length > 4_096 || path.isAbsolute(value)
    || value.split("/").some((part) => !part || part === "." || part === "..")
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError("Invalid workflow semantic project path");
  }
}

function assertRelativeStoragePath(value: string, label: string): void {
  if (typeof value !== "string" || !value || value.length > 4_096 || path.isAbsolute(value)
    || value.split(/[\\/]/u).some((part) => !part || part === "." || part === "..")
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function laneOutcome(status: WorkflowScopeRecord["status"]): WorkflowStructuralJoinLaneRecord["outcome"] {
  if (status === "completed") return "success";
  if (status === "failed") return "failure";
  if (status === "cancelled") return "cancelled";
  throw state("Active scope has no structural lane outcome");
}

function assertEvent(event: WorkflowRunEvent): void {
  assertIdentifier(event.runId, "workflow event run id");
  assertPositiveInteger(event.sequence, "workflow event sequence");
  assertPositiveRevision(event.revision);
  assertEventType(event.type);
  if (event.operationId) assertIdentifier(event.operationId, "workflow event operation id");
  if (event.scopeId) assertIdentifier(event.scopeId, "workflow event scope id");
  if (event.candidateId) assertIdentifier(event.candidateId, "workflow event candidate id");
  canonicalJsonValue(event.payload, jsonLimits());
  assertIsoDate(event.at, "workflow event time");
}

function assertEventType(value: string): void {
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,127}$/u.test(value)) {
    throw new TypeError("Invalid workflow event type");
  }
}

function assertPositiveRevision(value: number): void {
  assertPositiveInteger(value, "workflow revision");
}

function assertExpectedRevision(actual: number, expected: number): void {
  assertPositiveRevision(expected);
  if (actual !== expected) throw new WorkflowRunDatabaseRevisionConflictError(expected, actual);
}

function assertOneChange(result: { changes: number | bigint }, label: string): void {
  if (Number(result.changes) !== 1) throw state(`Could not commit ${label}`);
}

function requiredSqlBoolean(row: SqlRow, key: string): boolean {
  const value = requiredNumber(row, key);
  if (value !== 0 && value !== 1) throw corrupt(`Workflow boolean column ${key} is invalid`);
  return value === 1;
}

function safetyFromRow(row: SqlRow): SafetyConfiguration {
  return {
    concurrency: requiredNumber(row, "safety_concurrency"),
    maximumAgentLaunches: requiredNumber(row, "safety_maximum_agent_launches"),
    memoryBytes: requiredNumber(row, "safety_memory_bytes"),
    tasks: requiredNumber(row, "safety_tasks"),
    cpuQuotaPercent: requiredNumber(row, "safety_cpu_quota_percent"),
    cpuWeight: requiredNumber(row, "safety_cpu_weight"),
    outputBytes: requiredNumber(row, "safety_output_bytes"),
    commandTimeoutMs: requiredNumber(row, "safety_command_timeout_ms"),
  };
}

function json(value: JsonValue): string {
  const canonical = canonicalJsonValue(value, jsonLimits());
  return stableJson(canonical);
}

function jsonColumn<T extends JsonValue>(row: SqlRow, key: string): T | undefined {
  const source = optionalString(row, key);
  return source === undefined ? undefined : parseCanonicalJson<T>(source, key);
}

function jsonColumnRequired<T extends JsonValue>(row: SqlRow, key: string): T {
  return parseCanonicalJson<T>(requiredString(row, key), key);
}

function parseCanonicalJson<T extends JsonValue>(source: string, label: string): T {
  let parsed: unknown;
  try { parsed = JSON.parse(source); }
  catch { throw corrupt(`Workflow column ${label} contains invalid JSON`); }
  const canonical = canonicalJsonValue(parsed, jsonLimits());
  if (stableJson(canonical) !== source) throw corrupt(`Workflow column ${label} is not canonical JSON`);
  return deepFreezeJson(canonical) as T;
}

function jsonLimits() {
  return {
    maxBytes: 512 * 1024,
    maxDepth: 48,
    maxNodes: 50_000,
    maxStringScalars: 200_000,
  };
}

function pageLimit(value = 256): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_024) throw new TypeError("Invalid workflow page limit");
  return value;
}

function openConnection(
  databasePath: string,
  readOnly: boolean,
  options: WorkflowRunDatabaseOpenOptions,
  creating = false,
): DatabaseSync {
  const busyTimeoutMs = options.busyTimeoutMs ?? WORKFLOW_RUN_DATABASE_BUSY_TIMEOUT_MS;
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 1 || busyTimeoutMs > 60_000) {
    throw new TypeError("Invalid workflow SQLite busy timeout");
  }
  const database = new DatabaseSync(databasePath, {
    readOnly,
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
  });
  try {
    database.exec(
      `PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyTimeoutMs}${
        readOnly ? "" : "; PRAGMA synchronous = FULL"
      }`,
    );
    if (!creating) {
      const mode = pragmaText(database, "journal_mode").toLowerCase();
      if (mode !== "wal") throw corrupt(`Workflow database journal mode is ${mode}, expected WAL`);
    }
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function configureNewConnection(
  database: DatabaseSync,
  synchronous: "FULL" | "NORMAL" | "OFF" = "FULL",
): void {
  const row = database.prepare("PRAGMA journal_mode = WAL").get() as SqlRow | undefined;
  if (!row || requiredString(row, "journal_mode").toLowerCase() !== "wal") {
    throw corrupt("SQLite refused workflow WAL mode");
  }
  database.exec(
    `PRAGMA foreign_keys = ON; PRAGMA synchronous = ${synchronous}`,
  );
}

function pragmaNumber(database: DatabaseSync, name: string): number {
  const row = database.prepare(`PRAGMA ${name}`).get() as SqlRow | undefined;
  const value = row ? Object.values(row)[0] : undefined;
  const number = typeof value === "bigint" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number)) throw corrupt(`Workflow PRAGMA ${name} is invalid`);
  return number;
}

function pragmaText(database: DatabaseSync, name: string): string {
  const row = database.prepare(`PRAGMA ${name}`).get() as SqlRow | undefined;
  const value = row ? Object.values(row)[0] : undefined;
  if (typeof value !== "string") throw corrupt(`Workflow PRAGMA ${name} is invalid`);
  return value;
}

function removeDatabaseFiles(databasePath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try { fs.rmSync(`${databasePath}${suffix}`, { force: true }); } catch { /* preserve create failure */ }
  }
}

function normalizeConstraint(error: unknown): unknown {
  if (error instanceof WorkflowRunDatabaseStateError
    || error instanceof WorkflowRunDatabaseRevisionConflictError
    || error instanceof WorkflowRunDatabaseAdmissionError
    || error instanceof WorkflowRunDatabaseCorruptionError
    || error instanceof TypeError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/constraint|foreign key|unique/iu.test(message)) return state(`Workflow database rejected state: ${message}`);
  return error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function state(message: string): WorkflowRunDatabaseStateError {
  return new WorkflowRunDatabaseStateError(message);
}

function corrupt(message: string): WorkflowRunDatabaseCorruptionError {
  return new WorkflowRunDatabaseCorruptionError(message);
}
