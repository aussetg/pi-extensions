import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Ajv } from "ajv";
import { canonicalJsonValue, deepFreezeJson } from "../definition/canonical-json.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import { WORKFLOW_RUNTIME_API_HASH } from "../definition/workflow-language.js";
import type {
  WorkflowInvocationSnapshot,
  WorkflowMeasurementResourceBinding,
} from "./workflow-invocation.js";
import {
  agentResourceCapsuleId,
  assertAgentResourceCapsuleManifest,
} from "../agents/resource-capsule-contract.js";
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
  WORKFLOW_STORAGE_POLICY,
  WORKFLOW_STORAGE_POLICY_HASH,
} from "../workspaces/storage-policy.js";
import {
  assertWorkflowWorklistState,
  registerWorkflowWorklist,
  settleWorkflowWorklist,
  settleWorkflowWorklistItem,
  startWorkflowWorklistItem,
  WORKFLOW_WORKLIST_LIMITS,
  type WorkflowWorklistState,
  type WorkflowWorklistItemDefinition,
  type WorkflowWorklistItemStatus,
} from "../runtime/worklist-contract.js";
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
  WORKFLOW_ROOT_SCOPE_SEED,
  workflowFreshCallKey,
  workflowCausalResultHash,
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
  WORKFLOW_RUN_DATABASE_FORMAT_VERSION,
  WORKFLOW_RUN_DATABASE_SQL,
} from "./run-database-schema.js";
import {
  PROPOSAL_SETTLEMENT_FORMAT_VERSION,
  PROPOSAL_PHYSICAL_LIMITS,
  PROPOSAL_PHYSICAL_POLICY_HASH,
  assertProposalPath,
  normalizeProposalSettlementAttempt,
  normalizeProposalObservedInventory,
  normalizeProposalProtectedSet,
  normalizeProposalRecoveryRecord,
  normalizeProposalSettlementReservation,
} from "../proposals/settlement-contract.js";
import {
  PROPOSAL_SELECTION_POLICY_HASH,
} from "../proposals/selection-policy.js";
import {
  createWorkflowProposalAcceptedObjectRecovery,
  createWorkflowProposalWorkflowSettlement,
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
  createProposalSettlementState,
  normalizeProposalSettlementState,
  reduceProposalSettlement,
} from "../proposals/settlement-state.js";
import type {
  ProposalSettlementCommandAttempt,
  ProposalSettlementCommandResult,
  ProposalObservedInventory,
  ProposalPhysicalObjectBinding,
  ProposalPhysicalObservation,
  ProposalProtectedSet,
  ProposalRecoveryRecord,
  ProposalSettlementReservation,
  ProposalSettlementState,
} from "../proposals/settlement-types.js";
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
  WorkflowEffectProgressRecord,
  WorkflowEffectProgressUpdate,
  WorkflowEffectSettlementRecord,
  WorkflowControlRequestRecord,
  WorkflowCoordinatorTelemetryRecord,
  WorkflowHumanInteractionRecord,
  WorkflowInvocationResourceRecord,
  WorkflowOperationKind,
  WorkflowOperationArtifactRecord,
  WorkflowOperationRecord,
  WorkflowOperationStatus,
  WorkflowWorklistRecord,
  WorkflowWorklistItemRecord,
  WorkflowProjectBindingRecord,
  WorkflowProjectGitPointerRecord,
  WorkflowRunEvent,
  WorkflowRunRecord,
  WorkflowRunStatus,
  WorkflowOperationBoundaryRecord,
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
  WorkflowPhysicalWorkspaceCheckpointRecord,
  WorkflowPhysicalWorkspaceCheckpointImportRecord,
  WorkflowPhysicalWorkspaceCheckpointImportRootRecord,
  WorkflowPhysicalWorkspaceCheckpointRootRecord,
  WorkflowWorkspaceEdgeRecord,
  WorkflowWorkspaceGenerationRecord,
  WorkflowWorkspaceGenerationRootRecord,
  WorkflowWorkspaceReplacementRecord,
  WorkflowRunStorageObservationRecord,
  WorkflowRunStorageQuotaMemberRecord,
  WorkflowRunStorageQuotaRecord,
} from "./run-database-types.js";
import type {
  WorkflowAcceptedLineageRecord,
  WorkflowManagedProjectRecord,
  WorkflowProposalArtifactRecord,
  WorkflowProposalArtifactOrphanRecord,
  WorkflowProposalSettlementMutation,
  WorkflowProposalSettlementMutationInput,
  WorkflowProposalDatabaseSnapshot,
  WorkflowProposalInventoryArtifactInput,
  WorkflowProposalInventoryArtifacts,
  WorkflowProposalInventoryPage,
  WorkflowProposalRetentionRecord,
  WorkflowProposalSettlementApplication,
  WorkflowProposalSettlementInput,
  WorkflowProposalStartupObservation,
  WorkflowProposalStartupReconciliation,
  WorkflowProposalSettlementSummary,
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
]);
const SUBVOLUME_OWNER_KINDS = new Set<WorkflowSubvolumeActionOwnerKind>([
  "launch",
  "workspace",
  "operation",
  "checkpoint",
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
const STRUCTURAL_KINDS = new Set<WorkflowOperationKind>(["parallel", "map"]);
const HOST_EFFECT_KINDS = new Set<WorkflowOperationKind>([
  "command",
  "ask",
  "measure",
  "record-experiment",
]);

export const WORKFLOW_EFFECT_PROGRESS_LIMITS = Object.freeze({
  messageScalars: 512,
  overviewRecords: 64,
} as const);

interface WorkflowHumanInteractionRequest {
  expectedRevision: number;
  interactionId: string;
  operationId: string;
  kind: "ask";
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
  capsules?: Array<{
    capsuleId: string;
    capsuleHash: string;
    bindingHash: string;
    manifest: JsonObject;
  }>;
}

export interface TransitionWorkflowRunInput {
  status: WorkflowRunStatus;
  reason?: JsonObject;
  currentOperationId?: string | null;
  rootTerminalKey?: string;
  result?: JsonValue;
  at: string;
}

export interface RegisterWorkflowWorklistInput {
  expectedRevision: number;
  sourceSite: string;
  occurrence: number;
  title?: string;
  items: readonly WorkflowWorklistItemDefinition[];
  at: string;
}

export interface StartWorkflowWorklistItemInput {
  expectedRevision: number;
  worklistId: string;
  key: string;
  at: string;
}

export interface SettleWorkflowWorklistItemInput
  extends StartWorkflowWorklistItemInput {
  status: Extract<WorkflowWorklistItemStatus, "completed" | "failed">;
}

export interface SettleWorkflowWorklistInput {
  expectedRevision: number;
  worklistId: string;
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

export interface WriteWorkflowEffectProgressInput
extends WorkflowEffectProgressUpdate {
  operationId: string;
  at: string;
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
      storagePolicyHash: requiredString(row, "storage_policy_hash"),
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

  readWorklist(
    worklistId: string,
  ): WorkflowWorklistRecord | undefined {
    this.assertOpen();
    assertIdentifier(worklistId, "workflow worklist id");
    const row = this.database.prepare(
      "SELECT * FROM worklist_groups WHERE worklist_id = ?",
    ).get(worklistId) as SqlRow | undefined;
    return row ? worklistFromRow(row) : undefined;
  }

  readWorklistBySite(
    sourceSite: string,
    occurrence: number,
  ): WorkflowWorklistRecord | undefined {
    this.assertOpen();
    assertSourceSite(sourceSite);
    assertNonNegativeInteger(
      occurrence,
      "workflow worklist occurrence",
    );
    const row = this.database.prepare(`
      SELECT * FROM worklist_groups
      WHERE run_id = ? AND source_site = ? AND occurrence = ?
    `).get(
      this.readRun().runId,
      sourceSite,
      occurrence,
    ) as SqlRow | undefined;
    return row ? worklistFromRow(row) : undefined;
  }

  listWorklists(): WorkflowWorklistRecord[] {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT * FROM worklist_groups
      ORDER BY created_at, source_site, occurrence
    `).all() as SqlRow[]).map(worklistFromRow);
  }

  listWorklistItems(worklistId: string): WorkflowWorklistItemRecord[] {
    this.assertOpen();
    assertIdentifier(worklistId, "workflow worklist id");
    return (this.database.prepare(`
      SELECT * FROM worklist_items
      WHERE worklist_id = ? ORDER BY ordinal
    `).all(worklistId) as SqlRow[]).map(worklistItemFromRow);
  }

  readWorklistState(
    worklistId: string,
  ): WorkflowWorklistState | undefined {
    const worklist = this.readWorklist(worklistId);
    if (!worklist) return undefined;
    return worklistState(worklist, this.listWorklistItems(worklistId));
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

  readTerminalOperation(
    scopeId: string,
  ): WorkflowOperationRecord | undefined {
    this.assertOpen();
    assertIdentifier(scopeId, "workflow terminal operation scope id");
    const row = this.database.prepare(`
      SELECT * FROM operations
      WHERE scope_id = ? AND call_key IS NOT NULL
      ORDER BY cursor DESC LIMIT 1
    `).get(scopeId) as SqlRow | undefined;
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

  /**
   * Returns a bounded chronological overview window. Active operations,
   * explicitly retained attention operations, and recent failures take
   * precedence over the ordinary recent tail.
   */
  listOverviewOperations(options: {
    limit?: number;
    recentTail?: number;
    retainOperationIds?: readonly string[];
  } = {}): WorkflowOperationRecord[] {
    this.assertOpen();
    const limit = pageLimit(options.limit);
    const recentTail = options.recentTail ?? Math.min(32, limit);
    if (
      !Number.isSafeInteger(recentTail)
      || recentTail < 1
      || recentTail > limit
    ) {
      throw new TypeError(
        "Workflow overview recent operation tail is invalid",
      );
    }
    const retainOperationIds = [
      ...new Set(options.retainOperationIds ?? []),
    ];
    if (retainOperationIds.length > 32) {
      throw new TypeError(
        "Workflow overview operation retention exceeds its bound",
      );
    }
    for (const operationId of retainOperationIds) {
      assertIdentifier(
        operationId,
        "workflow overview retained operation id",
      );
    }
    const retainedSql = retainOperationIds.length
      ? `OR operation_id IN (${
          retainOperationIds.map(() => "?").join(", ")
        })`
      : "";
    const runId = this.readRun().runId;
    const mandatoryCount = requiredNumber(
      this.database.prepare(`
        SELECT count(*) AS value
        FROM operations
        WHERE run_id = ?
          AND (
            status IN ('running', 'waiting')
            ${retainedSql}
          )
      `).get(
        runId,
        ...retainOperationIds,
      ) as SqlRow,
      "value",
    );
    if (mandatoryCount >= limit) {
      throw corrupt(
        "Workflow active and attention operations exceed the overview bound",
      );
    }
    const retainedRecentTail = Math.min(
      recentTail,
      limit - mandatoryCount,
    );
    return (this.database.prepare(`
      WITH recent AS (
        SELECT operation_id
        FROM operations
        WHERE run_id = ?
        ORDER BY ordinal DESC
        LIMIT ?
      )
      SELECT *
      FROM (
        SELECT operation.*
        FROM operations operation
        WHERE run_id = ?
        ORDER BY
          CASE
            WHEN status IN ('running', 'waiting')
              OR operation_id IN (SELECT operation_id FROM recent)
              ${retainedSql}
              THEN 0
            WHEN status = 'failed' THEN 1
            ELSE 2
          END,
          ordinal DESC
        LIMIT ?
      )
      ORDER BY ordinal
    `).all(
      runId,
      retainedRecentTail,
      runId,
      ...retainOperationIds,
      limit,
    ) as SqlRow[]).map(operationFromRow);
  }

  listExperimentOperations(
    options: { beforeOrdinal?: number } = {},
  ): WorkflowOperationRecord[] {
    this.assertOpen();
    const before = options.beforeOrdinal ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(before) || before < 0) {
      throw new TypeError("Invalid workflow experiment operation boundary");
    }
    const runId = this.readRun().runId;
    const counts = this.database.prepare(`
      SELECT kind, count(*) AS value
      FROM operations
      WHERE run_id = ?
        AND kind IN ('measure', 'record-experiment')
        AND ordinal < ?
      GROUP BY kind
      ORDER BY kind
    `).all(runId, before) as SqlRow[];
    for (const row of counts) {
      if (requiredNumber(row, "value") > DEFINITION_LIMITS.experiments) {
        throw corrupt(
          `Workflow experiment history exceeds ${
            DEFINITION_LIMITS.experiments
          } ${requiredString(row, "kind")} operations`,
        );
      }
    }
    return (this.database.prepare(`
      SELECT * FROM operations
      WHERE run_id = ?
        AND kind IN ('measure', 'record-experiment')
        AND ordinal < ?
      ORDER BY ordinal
      LIMIT ?
    `).all(
      runId,
      before,
      DEFINITION_LIMITS.experiments * 2,
    ) as SqlRow[]).map(operationFromRow);
  }

  listOperationsBetween(options: {
    afterOrdinal: number;
    beforeOrdinal: number;
    limit?: number;
  }): WorkflowOperationRecord[] {
    this.assertOpen();
    const limit = pageLimit(options.limit ?? 1);
    if (
      !Number.isSafeInteger(options.afterOrdinal)
      || options.afterOrdinal < -1
      || !Number.isSafeInteger(options.beforeOrdinal)
      || options.beforeOrdinal <= options.afterOrdinal
    ) {
      throw new TypeError("Invalid workflow operation ordinal interval");
    }
    const runId = this.readRun().runId;
    return (this.database.prepare(`
      SELECT * FROM operations
      WHERE run_id = ? AND ordinal > ? AND ordinal < ?
      ORDER BY ordinal
      LIMIT ?
    `).all(
      runId,
      options.afterOrdinal,
      options.beforeOrdinal,
      limit,
    ) as SqlRow[]).map(operationFromRow);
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

  readOperationBoundary(operationId: string): WorkflowOperationBoundaryRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow operation id");
    const row = this.database.prepare(
      "SELECT * FROM operations WHERE operation_id = ? AND call_key IS NOT NULL",
    ).get(operationId) as SqlRow | undefined;
    return row ? operationBoundaryFromRow(row) : undefined;
  }

  readEffectSettlement(operationId: string): WorkflowEffectSettlementRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow operation id");
    const row = this.database.prepare(`
      SELECT * FROM operations
      WHERE operation_id = ? AND settlement_outcome IS NOT NULL
    `).get(operationId) as SqlRow | undefined;
    return row ? effectSettlementFromOperationRow(row) : undefined;
  }

  readEffectProgress(
    operationId: string,
  ): WorkflowEffectProgressRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workflow effect progress operation id");
    const row = this.database.prepare(`
      SELECT * FROM effect_progress WHERE operation_id = ?
    `).get(operationId) as SqlRow | undefined;
    return row ? effectProgressFromRow(row) : undefined;
  }

  listEffectProgress(
    options: { activeOnly?: boolean; limit?: number } = {},
  ): WorkflowEffectProgressRecord[] {
    this.assertOpen();
    const limit = pageLimit(
      options.limit ?? WORKFLOW_EFFECT_PROGRESS_LIMITS.overviewRecords,
    );
    const rows = options.activeOnly
      ? this.database.prepare(`
          SELECT progress.*
          FROM effect_progress progress
          JOIN operations operation
            ON operation.operation_id = progress.operation_id
          WHERE operation.status IN ('running', 'waiting')
          ORDER BY progress.updated_at DESC, progress.operation_id
          LIMIT ?
        `).all(limit)
      : this.database.prepare(`
          SELECT * FROM effect_progress
          ORDER BY updated_at DESC, operation_id
          LIMIT ?
        `).all(limit);
    return (rows as SqlRow[]).map(effectProgressFromRow);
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

  listRunStorageQuotas(): WorkflowRunStorageQuotaRecord[] {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT * FROM run_storage_quotas
      ORDER BY filesystem_uuid
    `).all() as SqlRow[]).map(runStorageQuotaFromRow);
  }

  listRunStorageQuotaMembers(): WorkflowRunStorageQuotaMemberRecord[] {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT * FROM run_storage_quota_members
      ORDER BY filesystem_uuid, subvolume_id
    `).all() as SqlRow[]).map(runStorageQuotaMemberFromRow);
  }

  listRunStorageObservations(): WorkflowRunStorageObservationRecord[] {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT * FROM run_storage_observations
      ORDER BY observed_at, observation_id
    `).all() as SqlRow[]).map(runStorageObservationFromRow);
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

  readScopeWorkspace(
    scopeId: string,
  ): WorkflowScopeWorkspaceRecord | undefined {
    this.assertOpen();
    assertIdentifier(scopeId, "scope workspace scope id");
    const row = this.database.prepare(
      "SELECT * FROM scope_workspaces WHERE scope_id = ?",
    ).get(scopeId) as SqlRow | undefined;
    return row ? scopeWorkspaceFromRow(row) : undefined;
  }

  listScopeWorkspaces(): WorkflowScopeWorkspaceRecord[] {
    this.assertOpen();
    return (this.database.prepare(
      "SELECT * FROM scope_workspaces ORDER BY created_at, scope_id",
    ).all() as SqlRow[]).map(scopeWorkspaceFromRow);
  }

  readWorkspaceGeneration(
    generationId: string,
  ): WorkflowWorkspaceGenerationRecord | undefined {
    this.assertOpen();
    assertIdentifier(generationId, "workspace generation id");
    const row = this.database.prepare(
      "SELECT * FROM workspace_generations WHERE generation_id = ?",
    ).get(generationId) as SqlRow | undefined;
    return row
      ? workspaceGenerationFromRow(this.database, row)
      : undefined;
  }

  listWorkspaceGenerations(): WorkflowWorkspaceGenerationRecord[] {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT * FROM workspace_generations
      ORDER BY created_at, generation_id
    `).all() as SqlRow[]).map(row =>
      workspaceGenerationFromRow(this.database, row));
  }

  readWorkspaceReplacement(
    replacementId: string,
  ): WorkflowWorkspaceReplacementRecord | undefined {
    this.assertOpen();
    assertIdentifier(replacementId, "workspace replacement id");
    const row = this.database.prepare(
      "SELECT * FROM workspace_replacements WHERE replacement_id = ?",
    ).get(replacementId) as SqlRow | undefined;
    return row ? workspaceReplacementFromRow(row) : undefined;
  }

  readWorkspaceReplacementByOperation(
    operationId: string,
  ): WorkflowWorkspaceReplacementRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "workspace replacement operation id");
    const row = this.database.prepare(`
      SELECT * FROM workspace_replacements
      WHERE run_id = (SELECT run_id FROM runs WHERE singleton = 1)
        AND operation_id = ?
    `).get(operationId) as SqlRow | undefined;
    return row ? workspaceReplacementFromRow(row) : undefined;
  }

  listWorkspaceReplacements(): WorkflowWorkspaceReplacementRecord[] {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT * FROM workspace_replacements
      ORDER BY created_at, replacement_id
    `).all() as SqlRow[]).map(workspaceReplacementFromRow);
  }

  readPhysicalWorkspaceCheckpoint(
    checkpointId: string,
  ): WorkflowPhysicalWorkspaceCheckpointRecord | undefined {
    this.assertOpen();
    assertIdentifier(checkpointId, "physical workspace checkpoint id");
    const row = this.database.prepare(`
      SELECT * FROM physical_workspace_checkpoints
      WHERE checkpoint_id = ?
    `).get(checkpointId) as SqlRow | undefined;
    return row
      ? physicalWorkspaceCheckpointFromRow(this.database, row)
      : undefined;
  }

  listPhysicalWorkspaceCheckpoints(): WorkflowPhysicalWorkspaceCheckpointRecord[] {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT * FROM physical_workspace_checkpoints
      ORDER BY created_at, checkpoint_id
    `).all() as SqlRow[]).map(row =>
      physicalWorkspaceCheckpointFromRow(this.database, row));
  }

  readPhysicalWorkspaceCheckpointImport(
    checkpointId: string,
  ): WorkflowPhysicalWorkspaceCheckpointImportRecord | undefined {
    this.assertOpen();
    assertIdentifier(checkpointId, "physical workspace checkpoint import id");
    const row = this.database.prepare(`
      SELECT * FROM workspace_checkpoint_imports
      WHERE checkpoint_id = ?
    `).get(checkpointId) as SqlRow | undefined;
    return row ? physicalWorkspaceCheckpointImportFromRow(row) : undefined;
  }

  listPhysicalWorkspaceCheckpointImports():
  WorkflowPhysicalWorkspaceCheckpointImportRecord[] {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT * FROM workspace_checkpoint_imports
      ORDER BY imported_at, checkpoint_id
    `).all() as SqlRow[]).map(physicalWorkspaceCheckpointImportFromRow);
  }

  listWorkspaceEdges(): WorkflowWorkspaceEdgeRecord[] {
    this.assertOpen();
    return (this.database.prepare(
      "SELECT * FROM workspace_edges ORDER BY created_at, edge_id",
    ).all() as SqlRow[]).map(workspaceEdgeFromRow);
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

  validateIntegrity(): void {
    this.assertOpen();
    this.assertBasicIdentity();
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
    const invocationResources = resources.filter(resource =>
      resource.kind === "measurement-profile");
    if (
      stableHash(invocationResources.map(resource => resource.resource))
        !== run.resourcesHash
    ) {
      throw corrupt("Workflow invocation resources differ from the run identity");
    }
    for (const resource of resources) assertResourceRecord(resource, run.runId);
    for (const scope of scopes) this.assertScopeIntegrity(scope, run.runId);
    const worklists = this.listWorklists();
    if (worklists.length > WORKFLOW_WORKLIST_LIMITS.worklistsPerRun) {
      throw corrupt("Workflow database has too many worklists");
    }
    for (const worklist of worklists) {
      const state = worklistState(
        worklist,
        this.listWorklistItems(worklist.worklistId),
      );
      try {
        assertWorkflowWorklistState(state);
      } catch (error) {
        throw corrupt(
          `Workflow worklist ${worklist.worklistId} is corrupt: ${errorMessage(error)}`,
        );
      }
      if (worklist.runId !== run.runId) {
        throw corrupt(
          `Workflow worklist ${worklist.worklistId} belongs to another run`,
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
      if (action.ownerKind === "workspace"
        && (action.targetRole !== "workspace"
          || action.ownerId !== run.rootScopeId
          || action.sourceObjectId !== projectBinding.launchObjectId)) {
        throw corrupt(
          `Btrfs root workspace action ${action.actionId} has invalid ownership`,
        );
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
    this.assertWorkspaceGraphIntegrity(run.runId);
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
    const progressRows = this.database.prepare(`
      SELECT * FROM effect_progress ORDER BY operation_id
    `).all() as SqlRow[];
    for (const row of progressRows) {
      const progress = effectProgressFromRow(row);
      const operation = this.readOperation(progress.operationId);
      if (
        progress.runId !== run.runId
        || !operation
        || operation.runId !== run.runId
        || !HOST_EFFECT_KINDS.has(operation.kind)
      ) {
        throw corrupt(
          `Workflow effect progress ${progress.operationId} is corrupt`,
        );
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
      `SELECT coalesce(max(cursor), -1) + 1 AS value
       FROM operations WHERE scope_id = ? AND call_key IS NOT NULL`,
    ).get(scope.scopeId) as SqlRow, "value");
    if (target === 0) return scope.seedKey;
    const row = this.database.prepare(
      "SELECT call_key FROM operations WHERE scope_id = ? AND cursor = ?",
    ).get(scope.scopeId, target - 1) as SqlRow | undefined;
    if (!row) throw state(`Scope ${scope.path} is missing call cursor ${target - 1}`);
    return requiredString(row, "call_key");
  }

  protected assertBasicIdentity(): void {
    let compatible = false;
    try {
      const metadata = this.database.prepare(
        "SELECT * FROM run_database_metadata WHERE singleton = 1",
      ).get() as SqlRow | undefined;
      compatible = metadata !== undefined
        && requiredString(metadata, "format")
          === "pi-workflow-run-database"
        && requiredNumber(metadata, "format_version")
          === WORKFLOW_RUN_DATABASE_FORMAT_VERSION;
    } catch {
      // Every foreign or obsolete schema takes the same rebuild boundary.
    }
    if (!compatible) {
      throw corrupt("Workflow database uses another format; rebuild it");
    }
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
        || (owner.kind !== "parallel" && owner.kind !== "map")) {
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
      }
      const call = this.readOperationBoundary(operation.operationId);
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
        if (
          terminal === undefined
          || workflowCausalResultHash(terminal) !== call.resultHash
        ) {
          throw corrupt(`Workflow scope ${scope.path} call result hash is corrupt at cursor ${index}`);
        }
        if (call.replay && (call.replay.sourceRunId === runId
          || call.replay.sourceCallKey !== call.callKey
          || (
            call.outcome === "success"
              ? call.replayPolicy === "never"
              : call.replayPolicy !== "never"
          ))) {
          throw corrupt(`Workflow scope ${scope.path} has invalid replay evidence at cursor ${index}`);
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
          || workflowCausalResultHash(
            settlement.outcome === "success"
              ? settlement.result!
              : settlement.failure!,
          )
            !== call.resultHash
        )) {
          throw corrupt(`Workflow scope ${scope.path} call differs from its effect settlement at cursor ${index}`);
        }
        if (
          call.completionAuthority !== "structural-join"
          && (
            call.replay
              ? settlement !== undefined
              : settlement === undefined
          )
        ) {
          throw corrupt(
            `Workflow scope ${scope.path} call lacks exact operation settlement authority at cursor ${index}`,
          );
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
    const call = this.readOperationBoundary(operation.operationId);
    if (!call || call.completionAuthority !== "structural-join" || call.callKey !== join.joinKey
      || join.kind !== operation.kind || join.previousCallKey !== call.previousCallKey) {
      throw corrupt(
        `Workflow structural join ${operation.path} differs from its operation boundary`,
      );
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
  }

  private assertWorkspaceGraphIntegrity(runId: string): void {
    const checkpoints = this.listPhysicalWorkspaceCheckpoints();
    const checkpointById = new Map(
      checkpoints.map(checkpoint => [checkpoint.checkpointId, checkpoint]),
    );
    const edges = this.listWorkspaceEdges();
    const imports = this.listPhysicalWorkspaceCheckpointImports();
    const importByCheckpoint = new Map(
      imports.map(record => [record.checkpointId, record]),
    );
    for (const imported of imports) {
      const checkpoint = checkpointById.get(imported.checkpointId);
      const { importHash, ...body } = imported;
      if (
        imported.runId !== runId
        || imported.sourceRunId === runId
        || !checkpoint
        || imported.sourceRoots.length !== checkpoint.roots.length
        || imported.sourceRoots.some((root, ordinal) => {
          const target = checkpoint.roots[ordinal];
          const sourceInspection =
            root.inspection as unknown as WorkflowBtrfsSubvolumeInspectionRecord;
          const targetInspection =
            target?.inspection as unknown as WorkflowBtrfsSubvolumeInspectionRecord;
          const { rootHash, ...rootBody } = root;
          return root.ordinal !== ordinal
            || !target
            || root.semanticPath !== target.semanticPath
            || root.authorityHash !== stableHash({
              format: "pi-workflow-btrfs-physical-authority",
              filesystemUuid: sourceInspection.filesystemUuid,
              metadataUuid: sourceInspection.metadataUuid,
              subvolumeUuid: sourceInspection.subvolumeUuid,
              parentUuid: sourceInspection.parentUuid,
              receivedUuid: sourceInspection.receivedUuid,
              readOnly: sourceInspection.readOnly,
            })
            || rootHash !== stableHash({
              format: "pi-workflow-checkpoint-import-source-root",
              ...rootBody,
            })
            || targetInspection.filesystemUuid
              !== sourceInspection.filesystemUuid
            || targetInspection.metadataUuid
              !== sourceInspection.metadataUuid
            || targetInspection.parentUuid
              !== sourceInspection.subvolumeUuid;
        })
        || importHash !== stableHash({
          format: "pi-workflow-checkpoint-import",
          ...body,
        })
      ) {
        throw corrupt(
          `Physical checkpoint import ${imported.checkpointId} changed authority`,
        );
      }
    }
    for (const checkpoint of checkpoints) {
      const operation = this.readOperation(checkpoint.ownerOperationId);
      const scope = this.readScope(checkpoint.scopeId);
      const laneCheckpoint = checkpoint.operationId.startsWith(
        `${checkpoint.ownerOperationId}:lane-`,
      );
      if (
        checkpoint.runId !== runId
        || !operation
        || (
          operation.scopeId !== checkpoint.scopeId
          && !(
            laneCheckpoint
            && (operation.kind === "parallel" || operation.kind === "map")
            && scope?.ownerOperationId === operation.operationId
            && scope.parentScopeId === operation.scopeId
            && checkpoint.operationId === `${operation.operationId}:lane-${
              scope.scopeId.slice("scope_".length)
            }`
          )
        )
        || !scope
        || scope.runId !== runId
        || checkpoint.operationId.replace(
          /:[a-z][a-z0-9-]*$/u,
          "",
        ) !== checkpoint.ownerOperationId
        || !this.readWorkspaceGeneration(checkpoint.generationId)
        || this.readWorkspaceGeneration(checkpoint.generationId)?.scopeId
          !== checkpoint.scopeId
        || operation.kind === "agent"
          && operation.status === "completed"
          && !this.readAgentHandoff(operation.operationId)
      ) {
        throw corrupt(
          `Physical checkpoint ${checkpoint.checkpointId} has invalid ownership`,
        );
      }
      for (let ordinal = 0; ordinal < checkpoint.roots.length; ordinal++) {
        const root = checkpoint.roots[ordinal]!;
        const { rootHash, ...rootBody } = root;
        const inspection =
          root.inspection as unknown as WorkflowBtrfsSubvolumeInspectionRecord;
        const physicalAuthority = {
          format: "pi-workflow-btrfs-physical-authority",
          filesystemUuid: inspection.filesystemUuid,
          metadataUuid: inspection.metadataUuid,
          subvolumeUuid: inspection.subvolumeUuid,
          parentUuid: inspection.parentUuid,
          receivedUuid: inspection.receivedUuid,
          readOnly: inspection.readOnly,
        };
        if (
          root.ordinal !== ordinal
          || root.checkpointId !== checkpoint.checkpointId
          || root.objectPath
            !== path.join(root.objectParent, checkpoint.objectId)
          || inspection.readOnly !== true
          || root.authorityHash !== stableHash(physicalAuthority)
          || root.receiptHash !== stableHash({
            format:
              "pi-workflow-workspace-checkpoint-root-receipt",
            runId,
            semanticPath: root.semanticPath,
            objectId: checkpoint.objectId,
            authorityHash: root.authorityHash,
          })
          || rootHash !== stableHash({
            format: "pi-workflow-workspace-checkpoint-root",
            ...rootBody,
          })
        ) {
          throw corrupt(
            `Physical checkpoint ${checkpoint.checkpointId} has invalid root evidence`,
          );
        }
      }
      const checkpointBody = {
        format: "pi-workflow-workspace-checkpoint",
        checkpointId: checkpoint.checkpointId,
        operationId: checkpoint.operationId,
        scopeId: checkpoint.scopeId,
        objectId: checkpoint.objectId,
        stateHash: checkpoint.stateHash,
        inventoryHash: checkpoint.inventoryHash,
        changedPaths: checkpoint.changedPaths,
        roots: checkpoint.roots.map(root => ({
          semanticPath: root.semanticPath,
          objectParent: root.objectParent,
          projectRelative: root.projectRelative,
          path: root.objectPath,
          inspection: root.inspection,
          authorityHash: root.authorityHash,
          receiptHash: root.receiptHash,
        })),
        createdAt: checkpoint.createdAt,
      };
      if (checkpoint.checkpointHash !== stableHash(checkpointBody)) {
        throw corrupt(
          `Physical checkpoint ${checkpoint.checkpointId} changed identity`,
        );
      }
      const generation = this.readWorkspaceGeneration(
        checkpoint.generationId,
      );
      const imported = importByCheckpoint.get(checkpoint.checkpointId);
      if (
        !generation
        || checkpoint.roots.some((root, ordinal) => {
          const inspection =
            root.inspection as unknown as WorkflowBtrfsSubvolumeInspectionRecord;
          const parent = (
            imported
              ? imported.sourceRoots[ordinal]?.inspection
              : generation.roots[ordinal]?.inspection
          ) as unknown as
            WorkflowBtrfsSubvolumeInspectionRecord | undefined;
          return !parent
            || root.semanticPath !== (
              imported
                ? imported.sourceRoots[ordinal]?.semanticPath
                : generation.roots[ordinal]?.semanticPath
            )
            || inspection.parentUuid !== parent.subvolumeUuid;
        })
      ) {
        throw corrupt(
          `Physical checkpoint ${checkpoint.checkpointId} changed parent authority`,
        );
      }
      const boundaryEdges = edges.filter(edge =>
        edge.kind === "sequential"
        && edge.targetCheckpointId === checkpoint.checkpointId);
      if (
        boundaryEdges.length !== 1
        || boundaryEdges[0]!.operationId !== checkpoint.ownerOperationId
        || boundaryEdges[0]!.parentScopeId !== checkpoint.scopeId
      ) {
        throw corrupt(
          `Physical checkpoint ${checkpoint.checkpointId} lacks its boundary edge`,
        );
      }
    }
    for (const workspace of this.listScopeWorkspaces()) {
      const scope = this.readScope(workspace.scopeId);
      const generation = this.readWorkspaceGeneration(
        workspace.generationId,
      );
      const { recordHash, ...body } = workspace;
      if (
        workspace.runId !== runId
        || !scope
        || scope.runId !== runId
        || !generation
        || generation.runId !== runId
        || generation.scopeId !== workspace.scopeId
        || generation.objectId !== workspace.objectId
        || generation.state !== (
          workspace.state === "retired" ? "retired" : "active"
        )
        || generation.authorityHash !== workspace.authorityHash
        || recordHash !== stableHash({
          format: "pi-workflow-scope-workspace",
          ...body,
        })
      ) {
        throw corrupt(
          `Scope workspace ${workspace.scopeId} changed identity`,
        );
      }
      const fork = workspace.forkCheckpointId
        ? checkpointById.get(workspace.forkCheckpointId)
        : undefined;
      const current = workspace.currentCheckpointId
        ? checkpointById.get(workspace.currentCheckpointId)
        : undefined;
      if (
        Boolean(workspace.forkCheckpointId) !== Boolean(fork)
        || Boolean(workspace.currentCheckpointId) !== Boolean(current)
        || fork && fork.scopeId !== scope.parentScopeId
        || current && current.scopeId !== workspace.scopeId
      ) {
        throw corrupt(
          `Scope workspace ${workspace.scopeId} has invalid checkpoint authority`,
        );
      }
      if (fork) {
        const forkEdges = edges.filter(edge =>
          edge.kind === "fork"
          && edge.childScopeId === workspace.scopeId
          && edge.sourceCheckpointId === fork.checkpointId);
        if (forkEdges.length !== 1) {
          throw corrupt(
            `Scope workspace ${workspace.scopeId} lacks its fork edge`,
          );
        }
      }
      if (current) {
        const replacementCurrent = generation.sourceCheckpointId
          === current.checkpointId;
        const currentEdges = edges.filter(edge =>
          edge.parentScopeId === workspace.scopeId
          && (
            (
              replacementCurrent
                ? edge.kind === "restore" || edge.kind === "replay"
                : edge.kind === "sequential"
            ) && edge.targetCheckpointId === current.checkpointId
            || edge.kind === "join"
              && edge.sourceCheckpointId === current.checkpointId
          )
          && (
            workspace.state === "retired"
            || edge.createdAt === workspace.updatedAt
          ));
        if (currentEdges.length !== 1) {
          throw corrupt(
            `Scope workspace ${workspace.scopeId} lacks its current-checkpoint edge`,
          );
        }
      }
    }
    for (const generation of this.listWorkspaceGenerations()) {
      const { recordHash, roots, ...body } = generation;
      if (
        generation.runId !== runId
        || !this.readScopeWorkspace(generation.scopeId)
        || generation.objectId.length < 1
        || generation.storageName.length < 1
        || generation.authorityHash.length < 1
        || recordHash !== stableHash({
          format: "pi-workflow-workspace-generation",
          ...body,
        })
        || roots.length < 1
        || roots.some((root, ordinal) => {
          const { rootHash, ...rootBody } = root;
          return root.generationId !== generation.generationId
            || root.ordinal !== ordinal
            || rootHash !== stableHash({
              format: "pi-workflow-workspace-generation-root",
              ...rootBody,
            });
        })
      ) {
        throw corrupt(
          `Workspace generation ${generation.generationId} changed identity`,
        );
      }
    }
    for (const replacement of this.listWorkspaceReplacements()) {
      const operation = this.readOperation(replacement.operationId);
      const workspace = this.readScopeWorkspace(replacement.scopeId);
      const oldGeneration = this.readWorkspaceGeneration(
        replacement.oldGenerationId,
      );
      const newGeneration = this.readWorkspaceGeneration(
        replacement.newGenerationId,
      );
      const { recordHash, ...body } = replacement;
      if (
        replacement.runId !== runId
        || !operation
        || !workspace
        || !oldGeneration
        || (
          replacement.state === "pending"
            ? Boolean(newGeneration)
            : !newGeneration
        )
        || recordHash !== stableHash({
          format: "pi-workflow-workspace-replacement-record",
          ...body,
        })
        || (
          replacement.state === "active"
          || replacement.state === "retired"
        ) && workspace.generationId !== replacement.newGenerationId
      ) {
        throw corrupt(
          `Workspace replacement ${replacement.replacementId} changed identity`,
        );
      }
    }
    for (const edge of edges) {
      const operation = this.readOperation(edge.operationId);
      const parent = this.readScope(edge.parentScopeId);
      const child = edge.childScopeId
        ? this.readScope(edge.childScopeId)
        : undefined;
      const source = edge.sourceCheckpointId
        ? checkpointById.get(edge.sourceCheckpointId)
        : undefined;
      const target = edge.targetCheckpointId
        ? checkpointById.get(edge.targetCheckpointId)
        : undefined;
      const { edgeHash, ...body } = edge;
      const shapeIsValid = edge.kind === "sequential"
        ? !child && Boolean(target)
        : edge.kind === "fork"
          ? Boolean(child && source) && !target
          : edge.kind === "join-evidence"
            ? Boolean(child && source) && !target
            : edge.kind === "join"
              ? !child && Boolean(source) && !target
              : edge.kind === "replay" || edge.kind === "restore"
                ? !child && Boolean(source && target)
                : false;
      const sourceIsValid = !source
        || (
          edge.kind === "join-evidence"
            ? source.scopeId === edge.childScopeId
            : source.scopeId === edge.parentScopeId
        );
      const laneMetadataIsValid = edge.kind === "join-evidence"
        ? Boolean(
            edge.laneTerminalKey
            && edge.laneOutcome
            && child
            && child.status !== "active"
            && child.terminalKey === edge.laneTerminalKey
            && laneOutcome(child.status) === edge.laneOutcome,
          )
        : edge.laneTerminalKey === undefined
          && edge.laneOutcome === undefined;
      const laneTerminalEdge = edge.kind === "sequential"
        && operation
        && (operation.kind === "parallel" || operation.kind === "map")
        && parent?.ownerOperationId === operation.operationId
        && parent.parentScopeId === operation.scopeId
        && target?.operationId.startsWith(
          `${operation.operationId}:lane-`,
        )
        && target.scopeId === parent.scopeId;
      const referencesAreValid = Boolean(laneTerminalEdge) || (
        operation?.scopeId === edge.parentScopeId
        && (!child
          || child.parentScopeId === edge.parentScopeId
            && child.ownerOperationId === edge.operationId)
        && (!target
          || edge.kind === "restore"
          || edge.kind === "replay"
          || target.scopeId === edge.parentScopeId)
        && sourceIsValid
      );
      if (
        edge.runId !== runId
        || !operation
        || !parent
        || parent.runId !== runId
        || Boolean(edge.childScopeId) !== Boolean(child)
        || Boolean(edge.sourceCheckpointId) !== Boolean(source)
        || Boolean(edge.targetCheckpointId) !== Boolean(target)
        || !shapeIsValid
        || !referencesAreValid
        || !laneMetadataIsValid
        || edgeHash !== stableHash({
          format: "pi-workflow-workspace-edge",
          ...body,
        })
      ) {
        throw corrupt(`Workspace edge ${edge.edgeId} changed identity`);
      }
      if (edge.kind === "join-evidence") {
        const childWorkspace = child
          ? this.readScopeWorkspace(child.scopeId)
          : undefined;
        if (
          !child
          || child.status === "active"
          || !childWorkspace
          || childWorkspace.currentCheckpointId
            !== edge.sourceCheckpointId
        ) {
          throw corrupt(
            `Workspace join evidence ${edge.edgeId} is not terminal`,
          );
        }
      }
      if (edge.kind === "join") {
        const childIds = new Set(
          this.listChildScopes(edge.operationId)
            .filter(scope => scope.status !== "active")
            .map(scope => scope.scopeId),
        );
        const evidenceIds = new Set(edges
          .filter(candidate =>
            candidate.kind === "join-evidence"
            && candidate.operationId === edge.operationId)
          .map(candidate => candidate.childScopeId!));
        if (
          childIds.size !== evidenceIds.size
          || [...childIds].some(scopeId => !evidenceIds.has(scopeId))
        ) {
          throw corrupt(
            `Workspace join ${edge.edgeId} omits lane evidence`,
          );
        }
      }
    }
    const operations = (this.database.prepare(
      "SELECT * FROM operations WHERE run_id = ? ORDER BY ordinal",
    ).all(runId) as SqlRow[]).map(operationFromRow);
    for (const operation of operations) {
      if (
        operation.kind === "agent"
        && operation.status === "completed"
        && !operation.checkpointId
      ) {
        throw corrupt(
          `Completed agent ${operation.path} lacks its checkpoint`,
        );
      }
      if (!operation.checkpointId) continue;
      const checkpoint = checkpointById.get(operation.checkpointId);
      if (
        !checkpoint
        || checkpoint.ownerOperationId !== operation.operationId
      ) {
        throw corrupt(
          `Operation ${operation.path} has invalid checkpoint authority`,
        );
      }
    }
    const handoffs = (this.database.prepare(`
      SELECT * FROM agent_handoffs
      WHERE run_id = ? ORDER BY committed_at, operation_id
    `).all(runId) as SqlRow[]).map(agentHandoffFromRow);
    const handoffByOperation = new Map(
      handoffs.map(handoff => [handoff.operationId, handoff]),
    );
    for (const operation of operations) {
      if (
        operation.kind === "agent"
        && operation.status === "completed"
        && !handoffByOperation.has(operation.operationId)
      ) {
        throw corrupt(
          `Completed agent ${operation.path} lacks its durable handoff`,
        );
      }
    }
    for (const handoff of handoffs) {
      const operation = this.readOperation(handoff.operationId);
      const attempt = this.readAttempt(handoff.attemptId);
      const checkpoint = checkpointById.get(handoff.checkpointId);
      const { recordHash, ...body } = handoff;
      try {
        for (const [value, label] of [
          [handoff.instructionHash, "instruction"],
          [handoff.outputSchemaHash, "output schema"],
          [handoff.finishSchemaHash, "finish schema"],
          [handoff.evidenceBoundaryHash, "evidence boundary"],
          [handoff.outputHash, "output"],
          [handoff.handoffHash, "handoff"],
          [handoff.recordHash, "record"],
        ] as const) {
          assertHash(value, `agent handoff ${label} hash`);
        }
      } catch (error) {
        throw corrupt(
          `Agent handoff ${handoff.operationId} is corrupt: ${
            errorMessage(error)
          }`,
        );
      }
      if (
        handoff.runId !== runId
        || !operation
        || operation.kind !== "agent"
        || !attempt
        || attempt.operationId !== operation.operationId
        || attempt.executionId !== handoff.executionId
        || handoff.outputHash !== stableHash(handoff.output)
        || handoff.handoffHash !== stableHash({
          format: "pi-workflow-agent-handoff-text",
          handoff: handoff.handoff,
        })
        || recordHash !== stableHash({
          format: "pi-workflow-agent-handoff",
          ...body,
        })
        || !checkpoint
        || checkpoint.ownerOperationId !== handoff.operationId
        || operation.status === "completed"
          && operation.checkpointId !== handoff.checkpointId
      ) {
        throw corrupt(
          `Agent handoff ${handoff.operationId} changed authority`,
        );
      }
      const evidence = readAgentEvidenceBoundaryIdentity(
        this.databasePath,
        handoff.operationId,
      );
      if (
        evidence.hash !== handoff.evidenceBoundaryHash
        || evidence.instructionHash !== handoff.instructionHash
        || evidence.outputSchemaHash !== handoff.outputSchemaHash
        || evidence.finishSchemaHash !== handoff.finishSchemaHash
        || evidence.outputHash !== handoff.outputHash
        || evidence.handoffHash !== handoff.handoffHash
      ) {
        throw corrupt(
          `Agent evidence boundary ${handoff.operationId} changed authority`,
        );
      }
    }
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
      [input.evidenceBoundaryHash, "evidence boundary hash"],
    ] as const) {
      assertHash(value, `agent handoff ${label}`);
    }
    assertIdentifier(input.checkpointId, "agent handoff checkpoint id");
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
      evidenceBoundaryHash: input.evidenceBoundaryHash,
      checkpointId: input.checkpointId,
      output: structuredClone(input.output),
      outputHash,
      handoff: input.handoff,
      handoffHash,
      committedAt: input.committedAt,
    };
    const evidence = readAgentEvidenceBoundaryIdentity(
      this.databasePath,
      input.operationId,
    );
    if (
      evidence.hash !== input.evidenceBoundaryHash
      || evidence.instructionHash !== input.instructionHash
      || evidence.outputSchemaHash !== input.outputSchemaHash
      || evidence.finishSchemaHash !== input.finishSchemaHash
      || evidence.outputHash !== outputHash
      || evidence.handoffHash !== handoffHash
    ) {
      throw state("Agent handoff differs from its evidence boundary");
    }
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
        const checkpoint = this.readPhysicalWorkspaceCheckpoint(
          input.checkpointId,
        );
        const checkpointOperation = checkpoint
          ? this.readOperation(checkpoint.ownerOperationId)
          : undefined;
        if (
          !checkpoint
          || !checkpointOperation
          || checkpointOperation.kind !== "agent"
          || checkpoint.ownerOperationId !== operation.operationId
          || checkpoint.scopeId !== operation.scopeId
        ) {
          throw state("Agent handoff lacks its exact physical checkpoint");
        }
        this.database.prepare(`
          INSERT INTO agent_handoffs(
            operation_id, run_id, attempt_id, execution_id, tool_call_id,
            instruction_hash, output_schema_hash, finish_schema_hash,
            evidence_boundary_hash, checkpoint_id,
            output_json, output_hash, handoff, handoff_hash, committed_at,
            record_hash
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          record.operationId,
          record.runId,
          record.attemptId,
          record.executionId,
          record.toolCallId,
          record.instructionHash,
          record.outputSchemaHash,
          record.finishSchemaHash,
          record.evidenceBoundaryHash,
          record.checkpointId,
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

  recordRunStorageQuota(input: {
    filesystemUuid: string;
    metadataUuid: string;
    qgroupId: string;
    statusFlags: string;
    referencedBytes: string;
    exclusiveBytes: string;
    maximumExclusiveBytes: string;
    receiptHash: string;
    observedAt: string;
  }): WorkflowRunStorageQuotaRecord {
    this.assertOpen();
    const run = this.readRun();
    for (const value of [
      input.qgroupId,
      input.statusFlags,
      input.referencedBytes,
      input.exclusiveBytes,
      input.maximumExclusiveBytes,
    ]) {
      if (!BTRFS_UNSIGNED.test(value)) {
        throw new TypeError("Workflow storage quota has invalid accounting");
      }
    }
    if (
      !BTRFS_UUID.test(input.filesystemUuid)
      || !BTRFS_UUID.test(input.metadataUuid)
      || input.maximumExclusiveBytes !== String(
        WORKFLOW_STORAGE_POLICY.qgroup
          .maximumExclusiveBytesPerRunAndFilesystem,
      )
    ) {
      throw new TypeError("Workflow storage quota changed host policy");
    }
    assertHash(input.receiptHash, "workflow quota receipt hash");
    assertIsoDate(input.observedAt, "workflow quota observation time");
    const existing = this.database.prepare(`
      SELECT * FROM run_storage_quotas WHERE filesystem_uuid = ?
    `).get(input.filesystemUuid) as SqlRow | undefined;
    if (existing) {
      const current = runStorageQuotaFromRow(existing);
      if (
        current.runId !== run.runId
        || current.metadataUuid !== input.metadataUuid
        || current.qgroupId !== input.qgroupId
        || current.policyHash !== run.storagePolicyHash
        || current.maximumExclusiveBytes !== input.maximumExclusiveBytes
        || current.state === "cleanup-pending"
        || current.state === "removed"
      ) {
        throw state("Workflow quota changed durable identity");
      }
      this.database.prepare(`
        UPDATE run_storage_quotas
        SET state = ?, status_flags = ?, referenced_bytes = ?,
            exclusive_bytes = ?, receipt_hash = ?, observed_at = ?,
            updated_at = ?
        WHERE filesystem_uuid = ?
      `).run(
        current.state === "exceeded"
          || BigInt(input.exclusiveBytes) > BigInt(input.maximumExclusiveBytes)
          ? "exceeded"
          : "active",
        input.statusFlags,
        input.referencedBytes,
        input.exclusiveBytes,
        input.receiptHash,
        input.observedAt,
        input.observedAt,
        input.filesystemUuid,
      );
    } else {
      this.database.prepare(`
        INSERT INTO run_storage_quotas(
          filesystem_uuid, run_id, metadata_uuid, qgroup_id, policy_hash,
          maximum_exclusive_bytes, state, status_flags, referenced_bytes,
          exclusive_bytes, receipt_hash, observed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)
      `).run(
        input.filesystemUuid,
        run.runId,
        input.metadataUuid,
        input.qgroupId,
        run.storagePolicyHash,
        input.maximumExclusiveBytes,
        input.statusFlags,
        input.referencedBytes,
        input.exclusiveBytes,
        input.receiptHash,
        input.observedAt,
        input.observedAt,
      );
    }
    return runStorageQuotaFromRow(this.database.prepare(`
      SELECT * FROM run_storage_quotas WHERE filesystem_uuid = ?
    `).get(input.filesystemUuid) as SqlRow);
  }

  recordRunStorageQuotaMember(input: {
    filesystemUuid: string;
    subvolumeId: string;
    subvolumeUuid: string;
    objectPath: string;
    authorityHash: string;
    assignedAt: string;
  }): WorkflowRunStorageQuotaMemberRecord {
    this.assertOpen();
    if (
      !BTRFS_UUID.test(input.filesystemUuid)
      || !BTRFS_UUID.test(input.subvolumeUuid)
      || !BTRFS_UNSIGNED.test(input.subvolumeId)
      || !path.isAbsolute(input.objectPath)
    ) {
      throw new TypeError("Workflow quota membership is invalid");
    }
    assertHash(input.authorityHash, "workflow quota member authority hash");
    assertIsoDate(input.assignedAt, "workflow quota assignment time");
    if (!this.listRunStorageQuotas().some(
      quota =>
        quota.filesystemUuid === input.filesystemUuid
        && quota.state === "active",
    )) {
      throw state("Workflow quota member lacks active quota authority");
    }
    this.database.prepare(`
      INSERT INTO run_storage_quota_members(
        filesystem_uuid, subvolume_id, subvolume_uuid, object_path,
        authority_hash, state, assigned_at
      ) VALUES (?, ?, ?, ?, ?, 'assigned', ?)
      ON CONFLICT(filesystem_uuid, subvolume_id) DO NOTHING
    `).run(
      input.filesystemUuid,
      input.subvolumeId,
      input.subvolumeUuid,
      input.objectPath,
      input.authorityHash,
      input.assignedAt,
    );
    const row = this.database.prepare(`
      SELECT * FROM run_storage_quota_members
      WHERE filesystem_uuid = ? AND subvolume_id = ?
    `).get(input.filesystemUuid, input.subvolumeId) as SqlRow;
    const record = runStorageQuotaMemberFromRow(row);
    if (
      record.subvolumeUuid !== input.subvolumeUuid
      || record.objectPath !== input.objectPath
      || record.authorityHash !== input.authorityHash
      || record.state !== "assigned"
    ) {
      throw state("Workflow quota member changed durable identity");
    }
    return record;
  }

  markRunStorageQuotaExceeded(input: {
    filesystemUuid: string;
    at: string;
  }): WorkflowRunStorageQuotaRecord {
    this.assertOpen();
    if (!BTRFS_UUID.test(input.filesystemUuid)) {
      throw new TypeError("Workflow quota filesystem is invalid");
    }
    assertIsoDate(input.at, "workflow quota exhaustion time");
    const current = this.listRunStorageQuotas().find(quota =>
      quota.filesystemUuid === input.filesystemUuid);
    if (!current) throw state("Workflow quota exhaustion lacks authority");
    if (current.state === "cleanup-pending" || current.state === "removed") {
      throw state("Workflow quota exhausted after cleanup began");
    }
    this.database.prepare(`
      UPDATE run_storage_quotas
      SET state = 'exceeded', updated_at = ?
      WHERE filesystem_uuid = ?
    `).run(input.at, input.filesystemUuid);
    return runStorageQuotaFromRow(this.database.prepare(`
      SELECT * FROM run_storage_quotas WHERE filesystem_uuid = ?
    `).get(input.filesystemUuid) as SqlRow);
  }

  beginRunStorageQuotaCleanup(input: {
    filesystemUuid: string;
    at: string;
  }): WorkflowRunStorageQuotaRecord {
    this.assertOpen();
    if (!BTRFS_UUID.test(input.filesystemUuid)) {
      throw new TypeError("Workflow quota filesystem is invalid");
    }
    assertIsoDate(input.at, "workflow quota cleanup time");
    const current = this.listRunStorageQuotas().find(quota =>
      quota.filesystemUuid === input.filesystemUuid);
    if (!current) throw state("Workflow quota cleanup lacks authority");
    if (current.state === "removed") return current;
    if (
      current.state !== "active"
      && current.state !== "exceeded"
      && current.state !== "cleanup-pending"
    ) {
      throw state("Workflow quota cannot enter cleanup");
    }
    this.database.prepare(`
      UPDATE run_storage_quotas
      SET state = 'cleanup-pending', updated_at = ?
      WHERE filesystem_uuid = ?
    `).run(input.at, input.filesystemUuid);
    return runStorageQuotaFromRow(this.database.prepare(`
      SELECT * FROM run_storage_quotas WHERE filesystem_uuid = ?
    `).get(input.filesystemUuid) as SqlRow);
  }

  completeRunStorageQuotaCleanup(input: {
    filesystemUuid: string;
    at: string;
  }): WorkflowRunStorageQuotaRecord {
    this.assertOpen();
    if (!BTRFS_UUID.test(input.filesystemUuid)) {
      throw new TypeError("Workflow quota filesystem is invalid");
    }
    assertIsoDate(input.at, "workflow quota removal time");
    const current = this.listRunStorageQuotas().find(quota =>
      quota.filesystemUuid === input.filesystemUuid);
    if (!current) throw state("Workflow quota removal lacks authority");
    if (current.state === "removed") return current;
    if (current.state !== "cleanup-pending") {
      throw state("Workflow quota removal lacks cleanup intent");
    }
    if (this.listRunStorageQuotaMembers().some(member =>
      member.filesystemUuid === input.filesystemUuid
      && member.state !== "retired")) {
      throw state("Workflow quota removal has live members");
    }
    this.database.prepare(`
      UPDATE run_storage_quotas
      SET state = 'removed', updated_at = ?
      WHERE filesystem_uuid = ?
    `).run(input.at, input.filesystemUuid);
    return runStorageQuotaFromRow(this.database.prepare(`
      SELECT * FROM run_storage_quotas WHERE filesystem_uuid = ?
    `).get(input.filesystemUuid) as SqlRow);
  }

  retireRunStorageQuotaMember(input: {
    filesystemUuid: string;
    subvolumeUuid: string;
    at: string;
  }): WorkflowRunStorageQuotaMemberRecord | undefined {
    this.assertOpen();
    if (
      !BTRFS_UUID.test(input.filesystemUuid)
      || !BTRFS_UUID.test(input.subvolumeUuid)
    ) {
      throw new TypeError("Workflow quota member retirement is invalid");
    }
    assertIsoDate(input.at, "workflow quota member retirement time");
    const row = this.database.prepare(`
      SELECT * FROM run_storage_quota_members
      WHERE filesystem_uuid = ? AND subvolume_uuid = ?
    `).get(
      input.filesystemUuid,
      input.subvolumeUuid,
    ) as SqlRow | undefined;
    if (!row) return undefined;
    const current = runStorageQuotaMemberFromRow(row);
    if (current.state === "retired") return current;
    if (current.state !== "assigned") {
      throw state("Workflow quota member cannot retire");
    }
    this.database.prepare(`
      UPDATE run_storage_quota_members
      SET state = 'retired', retired_at = ?
      WHERE filesystem_uuid = ? AND subvolume_uuid = ?
    `).run(
      input.at,
      input.filesystemUuid,
      input.subvolumeUuid,
    );
    return runStorageQuotaMemberFromRow(this.database.prepare(`
      SELECT * FROM run_storage_quota_members
      WHERE filesystem_uuid = ? AND subvolume_uuid = ?
    `).get(
      input.filesystemUuid,
      input.subvolumeUuid,
    ) as SqlRow);
  }

  recordRunStorageObservation(input: {
    filesystemUuid: string;
    kind:
      | "admission"
      | "mutation"
      | "checkpoint"
      | "exceeded"
      | "cleanup";
    capacityBytes: string;
    availableBytes: string;
    requiredReserveBytes: string;
    referencedBytes?: string;
    exclusiveBytes?: string;
    observedAt: string;
  }): void {
    this.assertOpen();
    const run = this.readRun();
    if (
      !BTRFS_UUID.test(input.filesystemUuid)
      || ![
        input.capacityBytes,
        input.availableBytes,
        input.requiredReserveBytes,
        input.referencedBytes,
        input.exclusiveBytes,
      ].filter((value): value is string => value !== undefined)
        .every(value => BTRFS_UNSIGNED.test(value))
      || BigInt(input.availableBytes) > BigInt(input.capacityBytes)
    ) {
      throw new TypeError("Workflow storage observation is invalid");
    }
    assertIsoDate(input.observedAt, "workflow storage observation time");
    const body = {
      runId: run.runId,
      filesystemUuid: input.filesystemUuid,
      kind: input.kind,
      capacityBytes: input.capacityBytes,
      availableBytes: input.availableBytes,
      requiredReserveBytes: input.requiredReserveBytes,
      ...(input.referencedBytes
        ? { referencedBytes: input.referencedBytes }
        : {}),
      ...(input.exclusiveBytes
        ? { exclusiveBytes: input.exclusiveBytes }
        : {}),
      observedAt: input.observedAt,
    };
    const observationHash = stableHash({
      format: "pi-workflow-run-storage-observation",
      ...body,
    });
    const observationId = `storage_observation_${
      observationHash.slice(7, 39)
    }`;
    this.database.prepare(`
      INSERT INTO run_storage_observations(
        observation_id, run_id, filesystem_uuid, kind, capacity_bytes,
        available_bytes, required_reserve_bytes, referenced_bytes,
        exclusive_bytes, observation_hash, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(observation_id) DO NOTHING
    `).run(
      observationId,
      body.runId,
      body.filesystemUuid,
      body.kind,
      body.capacityBytes,
      body.availableBytes,
      body.requiredReserveBytes,
      body.referencedBytes ?? null,
      body.exclusiveBytes ?? null,
      observationHash,
      body.observedAt,
    );
  }

  recordScopeWorkspace(input: Omit<
    WorkflowScopeWorkspaceRecord,
    "runId" | "recordHash"
  > & {
    lineageHash: string;
    generationAnchorHash: string;
    roots: Array<Omit<
      WorkflowWorkspaceGenerationRootRecord,
      "generationId" | "ordinal" | "rootHash"
    >>;
  }): WorkflowScopeWorkspaceRecord {
    this.assertOpen();
    assertIdentifier(input.scopeId, "scope workspace scope id");
    assertIdentifier(input.objectId, "scope workspace object id");
    if (input.forkCheckpointId) {
      assertIdentifier(
        input.forkCheckpointId,
        "scope workspace fork checkpoint id",
      );
    }
    if (input.currentCheckpointId) {
      assertIdentifier(
        input.currentCheckpointId,
        "scope workspace current checkpoint id",
      );
    }
    assertHash(input.authorityHash, "scope workspace authority hash");
    assertHash(input.lineageHash, "scope workspace lineage hash");
    assertHash(
      input.generationAnchorHash,
      "scope workspace generation anchor hash",
    );
    assertIsoDate(input.createdAt, "scope workspace creation time");
    assertIsoDate(input.updatedAt, "scope workspace update time");
    if (!["mutable", "dormant", "retired"].includes(input.state)) {
      throw new TypeError("Scope workspace state is invalid");
    }
    const run = this.readRun();
    const {
      lineageHash,
      generationAnchorHash,
      roots,
      ...workspaceInput
    } = input;
    const body = { ...workspaceInput, runId: run.runId };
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
        || current.generationId !== record.generationId
        || current.objectId !== record.objectId
        || current.forkCheckpointId !== record.forkCheckpointId
        || current.currentCheckpointId !== record.currentCheckpointId
        || current.authorityHash !== record.authorityHash
        || current.createdAt !== record.createdAt
      ) {
        throw state("Scope workspace changed durable identity");
      }
      return current;
    }
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.database.prepare(`
        INSERT INTO scope_workspaces(
          scope_id, run_id, generation_id, object_id, fork_checkpoint_id,
          current_checkpoint_id, state, authority_hash,
          created_at, updated_at, record_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.scopeId,
        record.runId,
        record.generationId,
        record.objectId,
        record.forkCheckpointId ?? null,
        record.currentCheckpointId ?? null,
        record.state,
        record.authorityHash,
        record.createdAt,
        record.updatedAt,
        record.recordHash,
      );
      this.insertWorkspaceGeneration({
        generationId: record.generationId,
        scopeId: record.scopeId,
        objectId: record.objectId,
        storageName: record.objectId,
        state: "active",
        authorityHash: record.authorityHash,
        lineageHash,
        generationAnchorHash,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        roots,
      });
      if (record.forkCheckpointId) {
        if (!scope.parentScopeId || !scope.ownerOperationId) {
          throw state("Forked scope workspace lacks structural ownership");
        }
        const edgeId = `edge_${stableHash({
          format: "pi-workflow-branch-fork-edge",
          operationId: scope.ownerOperationId,
          parentScopeId: scope.parentScopeId,
          childScopeId: scope.scopeId,
          checkpointId: record.forkCheckpointId,
        }).slice(7, 39)}`;
        const edgeBody = {
          edgeId,
          runId: record.runId,
          kind: "fork" as const,
          operationId: scope.ownerOperationId,
          parentScopeId: scope.parentScopeId,
          childScopeId: scope.scopeId,
          sourceCheckpointId: record.forkCheckpointId,
          createdAt: record.createdAt,
        };
        this.database.prepare(`
          INSERT INTO workspace_edges(
            edge_id, run_id, kind, operation_id, parent_scope_id,
            child_scope_id, source_checkpoint_id, target_checkpoint_id,
            created_at, edge_hash
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
        `).run(
          edgeBody.edgeId,
          edgeBody.runId,
          edgeBody.kind,
          edgeBody.operationId,
          edgeBody.parentScopeId,
          edgeBody.childScopeId,
          edgeBody.sourceCheckpointId,
          edgeBody.createdAt,
          stableHash({
            format: "pi-workflow-workspace-edge",
            ...edgeBody,
          }),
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

  private insertWorkspaceGeneration(input: {
    generationId: string;
    scopeId: string;
    objectId: string;
    storageName: string;
    sourceCheckpointId?: string;
    state: WorkflowWorkspaceGenerationRecord["state"];
    authorityHash: string;
    lineageHash: string;
    generationAnchorHash: string;
    createdAt: string;
    updatedAt: string;
    roots: Array<Omit<
      WorkflowWorkspaceGenerationRootRecord,
      "generationId" | "ordinal" | "rootHash"
    >>;
  }): WorkflowWorkspaceGenerationRecord {
    for (const [value, label] of [
      [input.generationId, "workspace generation id"],
      [input.scopeId, "workspace generation scope id"],
      [input.objectId, "workspace generation object id"],
      [input.storageName, "workspace generation storage name"],
    ] as const) {
      assertIdentifier(value, label);
    }
    if (!["active", "staged", "displaced", "retired"].includes(input.state)) {
      throw new TypeError("Workspace generation state is invalid");
    }
    if (input.sourceCheckpointId) {
      assertIdentifier(
        input.sourceCheckpointId,
        "workspace generation checkpoint id",
      );
    }
    for (const [value, label] of [
      [input.authorityHash, "workspace generation authority hash"],
      [input.lineageHash, "workspace generation lineage hash"],
      [
        input.generationAnchorHash,
        "workspace generation anchor hash",
      ],
    ] as const) {
      assertHash(value, label);
    }
    assertIsoDate(input.createdAt, "workspace generation creation time");
    assertIsoDate(input.updatedAt, "workspace generation update time");
    if (input.roots.length < 1 || input.roots.length > 64) {
      throw new TypeError("Workspace generation roots exceed their bounds");
    }
    const roots = input.roots.map((root, ordinal) => {
      assertText(root.semanticPath, "workspace generation semantic path", 4_096);
      assertText(root.projectRelative, "workspace generation project path", 4_096);
      assertHash(root.authorityHash, "workspace generation root authority hash");
      if (
        !path.isAbsolute(root.objectParent)
        || path.resolve(root.objectParent) !== root.objectParent
      ) {
        throw new TypeError("Workspace generation root changed authority");
      }
      canonicalJsonValue(root.inspection, jsonLimits());
      const body = {
        generationId: input.generationId,
        ordinal,
        ...root,
      };
      return {
        ...body,
        rootHash: stableHash({
          format: "pi-workflow-workspace-generation-root",
          ...body,
        }),
      };
    });
    if (
      roots[0]?.semanticPath !== "."
      || new Set(roots.map(root => root.semanticPath)).size !== roots.length
    ) {
      throw new TypeError("Workspace generation root set is invalid");
    }
    const run = this.readRun();
    const body = {
      generationId: input.generationId,
      runId: run.runId,
      scopeId: input.scopeId,
      objectId: input.objectId,
      storageName: input.storageName,
      ...(input.sourceCheckpointId
        ? { sourceCheckpointId: input.sourceCheckpointId }
        : {}),
      state: input.state,
      authorityHash: input.authorityHash,
      lineageHash: input.lineageHash,
      generationAnchorHash: input.generationAnchorHash,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
    };
    const record: WorkflowWorkspaceGenerationRecord = {
      ...body,
      recordHash: stableHash({
        format: "pi-workflow-workspace-generation",
        ...body,
      }),
      roots,
    };
    const existing = this.readWorkspaceGeneration(input.generationId);
    if (existing) {
      if (stableJson(existing) !== stableJson(record)) {
        throw state("Workspace generation changed durable identity");
      }
      return existing;
    }
    this.database.prepare(`
      INSERT INTO workspace_generations(
        generation_id, run_id, scope_id, object_id, storage_name,
        source_checkpoint_id, state, authority_hash, lineage_hash,
        generation_anchor_hash, created_at, updated_at, record_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.generationId,
      record.runId,
      record.scopeId,
      record.objectId,
      record.storageName,
      record.sourceCheckpointId ?? null,
      record.state,
      record.authorityHash,
      record.lineageHash,
      record.generationAnchorHash,
      record.createdAt,
      record.updatedAt,
      record.recordHash,
    );
    const insertRoot = this.database.prepare(`
      INSERT INTO workspace_generation_roots(
        generation_id, ordinal, semantic_path, object_parent,
        project_relative, inspection_json, authority_hash, root_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const root of roots) {
      insertRoot.run(
        root.generationId,
        root.ordinal,
        root.semanticPath,
        root.objectParent,
        root.projectRelative,
        json(root.inspection),
        root.authorityHash,
        root.rootHash,
      );
    }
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
      generationId: current.generationId,
      objectId: current.objectId,
      ...(current.forkCheckpointId
        ? { forkCheckpointId: current.forkCheckpointId }
        : {}),
      ...(current.currentCheckpointId
        ? { currentCheckpointId: current.currentCheckpointId }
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

  resumeScopeWorkspaceAtJoin(input: {
    scopeId: string;
    operationId: string;
    forkCheckpointId: string;
    at: string;
  }): WorkflowScopeWorkspaceRecord {
    this.assertOpen();
    assertIdentifier(input.scopeId, "join workspace scope id");
    assertIdentifier(input.operationId, "join workspace operation id");
    assertIdentifier(
      input.forkCheckpointId,
      "join workspace fork checkpoint id",
    );
    assertIsoDate(input.at, "join workspace resume time");
    const workspace = this.readScopeWorkspace(input.scopeId);
    const operation = this.readOperation(input.operationId);
    const checkpoint = this.readPhysicalWorkspaceCheckpoint(
      input.forkCheckpointId,
    );
    if (
      !workspace
      || !operation
      || operation.scopeId !== workspace.scopeId
      || !checkpoint
      || checkpoint.scopeId !== workspace.scopeId
      || checkpoint.runId !== workspace.runId
      || (workspace.state !== "dormant" && workspace.state !== "mutable")
    ) {
      throw state("Join workspace resume changed authority");
    }
    const edgeId = `edge_${stableHash({
      format: "pi-workflow-join-resume-edge",
      operationId: input.operationId,
      parentScopeId: workspace.scopeId,
      checkpointId: checkpoint.checkpointId,
    }).slice(7, 39)}`;
    if (workspace.state === "mutable") {
      // A recovered join can run after later parent operations have advanced
      // the workspace checkpoint. The durable join edge, not the current
      // checkpoint, is the idempotency authority in that state.
      const existing = this.database.prepare(
        "SELECT * FROM workspace_edges WHERE edge_id = ?",
      ).get(edgeId) as SqlRow | undefined;
      if (!existing) {
        throw state("Join workspace resume lost its durable edge");
      }
      const edge = workspaceEdgeFromRow(existing);
      if (
        edge.kind !== "join"
        || edge.operationId !== operation.operationId
        || edge.parentScopeId !== workspace.scopeId
        || edge.sourceCheckpointId !== checkpoint.checkpointId
        || edge.targetCheckpointId !== undefined
      ) {
        throw state("Join workspace resume edge changed identity");
      }
      return workspace;
    }
    if (workspace.currentCheckpointId !== checkpoint.checkpointId) {
      throw state("Join workspace resume changed authority");
    }
    const body = {
      scopeId: workspace.scopeId,
      runId: workspace.runId,
      generationId: workspace.generationId,
      objectId: workspace.objectId,
      ...(workspace.forkCheckpointId
        ? { forkCheckpointId: workspace.forkCheckpointId }
        : {}),
      currentCheckpointId: checkpoint.checkpointId,
      state: "mutable" as const,
      authorityHash: workspace.authorityHash,
      createdAt: workspace.createdAt,
      updatedAt: input.at,
    };
    const recordHash = stableHash({
      format: "pi-workflow-scope-workspace",
      ...body,
    });
    const edgeBody = {
      edgeId,
      runId: workspace.runId,
      kind: "join" as const,
      operationId: operation.operationId,
      parentScopeId: workspace.scopeId,
      sourceCheckpointId: checkpoint.checkpointId,
      createdAt: input.at,
    };
    this.database.exec("BEGIN IMMEDIATE");
    try {
      assertOneChange(this.database.prepare(`
        UPDATE scope_workspaces
        SET state = 'mutable', updated_at = ?, record_hash = ?
        WHERE scope_id = ? AND state = 'dormant' AND record_hash = ?
      `).run(
        input.at,
        recordHash,
        workspace.scopeId,
        workspace.recordHash,
      ), "join workspace resume");
      this.database.prepare(`
        INSERT INTO workspace_edges(
          edge_id, run_id, kind, operation_id, parent_scope_id,
          child_scope_id, source_checkpoint_id, target_checkpoint_id,
          created_at, edge_hash
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)
      `).run(
        edgeBody.edgeId,
        edgeBody.runId,
        edgeBody.kind,
        edgeBody.operationId,
        edgeBody.parentScopeId,
        edgeBody.sourceCheckpointId,
        edgeBody.createdAt,
        stableHash({
          format: "pi-workflow-workspace-edge",
          ...edgeBody,
        }),
      );
      this.database.exec("COMMIT");
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw normalizeConstraint(error);
    }
    return { ...body, recordHash };
  }

  beginWorkspaceReplacement(input: {
    scopeId: string;
    operationId: string;
    sourceCheckpointId: string;
    targetCheckpointId: string;
    at: string;
  }): WorkflowWorkspaceReplacementRecord {
    this.assertOpen();
    assertIdentifier(input.scopeId, "workspace replacement scope id");
    assertIdentifier(input.operationId, "workspace replacement operation id");
    assertIdentifier(input.sourceCheckpointId, "workspace replacement source");
    assertIdentifier(input.targetCheckpointId, "workspace replacement target");
    assertIsoDate(input.at, "workspace replacement time");
    const workspace = this.readScopeWorkspace(input.scopeId);
    const operation = this.readOperation(input.operationId);
    const source = this.readPhysicalWorkspaceCheckpoint(
      input.sourceCheckpointId,
    );
    const target = this.readPhysicalWorkspaceCheckpoint(
      input.targetCheckpointId,
    );
    const prior = this.listWorkspaceReplacements().find(record =>
      record.operationId === input.operationId);
    if (prior) {
      if (
        prior.scopeId !== input.scopeId
        || prior.sourceCheckpointId !== input.sourceCheckpointId
        || prior.targetCheckpointId !== input.targetCheckpointId
      ) {
        throw state("Workspace replacement changed durable identity");
      }
      return prior;
    }
    if (
      !workspace
      || !operation
      || (
        operation.scopeId !== workspace.scopeId
        && operation.kind !== "record-experiment"
      )
      || !source
      || !target
      || source.scopeId !== workspace.scopeId
      || target.scopeId !== workspace.scopeId
      || source.runId !== workspace.runId
      || target.runId !== workspace.runId
      || workspace.currentCheckpointId !== source.checkpointId
      || workspace.state !== "mutable"
    ) {
      throw state("Workspace replacement changed semantic authority");
    }
    const identity = {
      format: "pi-workflow-workspace-replacement",
      runId: workspace.runId,
      scopeId: workspace.scopeId,
      operationId: input.operationId,
      sourceCheckpointId: source.checkpointId,
      targetCheckpointId: target.checkpointId,
    };
    const replacementId = `replacement_${
      stableHash(identity).slice(7, 39)
    }`;
    const newGenerationId = `generation_${stableHash({
      ...identity,
      kind: "generation",
    }).slice(7, 39)}`;
    const newObjectId = `obj_${stableHash({
      ...identity,
      kind: "object",
    }).slice(7, 39)}`;
    const body = {
      replacementId,
      runId: workspace.runId,
      scopeId: workspace.scopeId,
      operationId: input.operationId,
      sourceCheckpointId: source.checkpointId,
      targetCheckpointId: target.checkpointId,
      oldGenerationId: workspace.generationId,
      oldObjectId: workspace.objectId,
      oldAuthorityHash: workspace.authorityHash,
      newGenerationId,
      newObjectId,
      state: "pending" as const,
      createdAt: input.at,
      updatedAt: input.at,
    };
    const record: WorkflowWorkspaceReplacementRecord = {
      ...body,
      recordHash: stableHash({
        format: "pi-workflow-workspace-replacement-record",
        ...body,
      }),
    };
    const existing = this.readWorkspaceReplacement(replacementId);
    if (existing) {
      if (
        existing.scopeId !== record.scopeId
        || existing.operationId !== record.operationId
        || existing.sourceCheckpointId !== record.sourceCheckpointId
        || existing.targetCheckpointId !== record.targetCheckpointId
        || existing.oldGenerationId !== record.oldGenerationId
        || existing.oldObjectId !== record.oldObjectId
        || existing.oldAuthorityHash !== record.oldAuthorityHash
        || existing.newGenerationId !== record.newGenerationId
        || existing.newObjectId !== record.newObjectId
      ) {
        throw state("Workspace replacement changed durable identity");
      }
      return existing;
    }
    this.database.prepare(`
      INSERT INTO workspace_replacements(
        replacement_id, run_id, scope_id, operation_id,
        source_checkpoint_id, target_checkpoint_id,
        old_generation_id, old_object_id, old_authority_hash,
        new_generation_id, new_object_id, state,
        created_at, updated_at, record_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.replacementId,
      record.runId,
      record.scopeId,
      record.operationId,
      record.sourceCheckpointId,
      record.targetCheckpointId,
      record.oldGenerationId,
      record.oldObjectId,
      record.oldAuthorityHash,
      record.newGenerationId,
      record.newObjectId,
      record.state,
      record.createdAt,
      record.updatedAt,
      record.recordHash,
    );
    return record;
  }

  prepareWorkspaceReplacement(input: {
    replacementId: string;
    authorityHash: string;
    lineageHash: string;
    generationAnchorHash: string;
    at: string;
    oldRoots: Array<Omit<
      WorkflowWorkspaceGenerationRootRecord,
      "generationId" | "ordinal" | "rootHash"
    >>;
    roots: Array<Omit<
      WorkflowWorkspaceGenerationRootRecord,
      "generationId" | "ordinal" | "rootHash"
    >>;
  }): WorkflowWorkspaceReplacementRecord {
    this.assertOpen();
    assertIdentifier(input.replacementId, "workspace replacement id");
    assertHash(input.authorityHash, "replacement authority hash");
    const replacement = this.readWorkspaceReplacement(input.replacementId);
    if (!replacement) throw state("Workspace replacement intent is absent");
    const generation = this.readWorkspaceGeneration(
      replacement.newGenerationId,
    );
    if (replacement.state !== "pending") {
      if (
        !generation
        || generation.objectId !== replacement.oldObjectId
        || (
          replacement.state === "prepared"
          && generation.storageName !== replacement.newObjectId
        )
        || generation.authorityHash !== input.authorityHash
      ) {
        throw state("Prepared workspace replacement changed authority");
      }
      return replacement;
    }
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const oldGeneration = this.readWorkspaceGeneration(
        replacement.oldGenerationId,
      );
      if (
        !oldGeneration
        || oldGeneration.roots.length !== input.oldRoots.length
      ) {
        throw state("Workspace replacement lost its old generation");
      }
      const updateOldRoot = this.database.prepare(`
        UPDATE workspace_generation_roots
        SET inspection_json = ?, authority_hash = ?, root_hash = ?
        WHERE generation_id = ? AND ordinal = ? AND semantic_path = ?
      `);
      for (let ordinal = 0; ordinal < input.oldRoots.length; ordinal++) {
        const root = input.oldRoots[ordinal]!;
        const prior = oldGeneration.roots[ordinal];
        if (
          !prior
          || prior.semanticPath !== root.semanticPath
          || prior.objectParent !== root.objectParent
          || prior.projectRelative !== root.projectRelative
          || prior.authorityHash !== root.authorityHash
        ) {
          throw state("Workspace replacement changed old root authority");
        }
        const rootBody = {
          generationId: replacement.oldGenerationId,
          ordinal,
          ...root,
        };
        assertOneChange(updateOldRoot.run(
          json(root.inspection),
          root.authorityHash,
          stableHash({
            format: "pi-workflow-workspace-generation-root",
            ...rootBody,
          }),
          replacement.oldGenerationId,
          ordinal,
          root.semanticPath,
        ), "workspace replacement old-root refresh");
      }
      const refreshedOldGeneration = workspaceGenerationRecord({
        ...oldGeneration,
        updatedAt: input.at,
        roots: input.oldRoots.map((root, ordinal) => {
          const body = {
            generationId: oldGeneration.generationId,
            ordinal,
            ...root,
          };
          return {
            ...body,
            rootHash: stableHash({
              format: "pi-workflow-workspace-generation-root",
              ...body,
            }),
          };
        }),
      });
      assertOneChange(this.database.prepare(`
        UPDATE workspace_generations
        SET updated_at = ?, record_hash = ?
        WHERE generation_id = ? AND record_hash = ?
      `).run(
        input.at,
        refreshedOldGeneration.recordHash,
        oldGeneration.generationId,
        oldGeneration.recordHash,
      ), "workspace replacement old-generation refresh");
      this.insertWorkspaceGeneration({
        generationId: replacement.newGenerationId,
        scopeId: replacement.scopeId,
        objectId: replacement.oldObjectId,
        storageName: replacement.newObjectId,
        sourceCheckpointId: replacement.targetCheckpointId,
        state: "staged",
        authorityHash: input.authorityHash,
        lineageHash: input.lineageHash,
        generationAnchorHash: input.generationAnchorHash,
        createdAt: replacement.createdAt,
        updatedAt: input.at,
        roots: input.roots,
      });
      const updated = replacementRecord({
        ...replacement,
        state: "prepared",
        updatedAt: input.at,
      });
      assertOneChange(this.database.prepare(`
        UPDATE workspace_replacements
        SET state = 'prepared', updated_at = ?, record_hash = ?
        WHERE replacement_id = ? AND state = 'pending' AND record_hash = ?
      `).run(
        updated.updatedAt,
        updated.recordHash,
        updated.replacementId,
        replacement.recordHash,
      ), "workspace replacement preparation");
      this.database.exec("COMMIT");
      return updated;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw normalizeConstraint(error);
    }
  }

  activateWorkspaceReplacement(input: {
    replacementId: string;
    at: string;
  }): {
    workspace: WorkflowScopeWorkspaceRecord;
    replacement: WorkflowWorkspaceReplacementRecord;
  } {
    this.assertOpen();
    assertIdentifier(input.replacementId, "workspace replacement id");
    assertIsoDate(input.at, "workspace replacement activation time");
    const replacement = this.readWorkspaceReplacement(input.replacementId);
    if (!replacement) throw state("Workspace replacement intent is absent");
    const workspace = this.readScopeWorkspace(replacement.scopeId);
    const generation = this.readWorkspaceGeneration(
      replacement.newGenerationId,
    );
    if (!workspace || !generation) {
      throw state("Workspace replacement lost its generation");
    }
    if (replacement.state === "active" || replacement.state === "retired") {
      if (
        workspace.generationId !== replacement.newGenerationId
        || workspace.objectId !== replacement.oldObjectId
        || workspace.authorityHash !== generation.authorityHash
        || workspace.currentCheckpointId !== replacement.targetCheckpointId
      ) {
        throw state("Active workspace replacement changed authority");
      }
      return { workspace, replacement };
    }
    if (
      replacement.state !== "prepared"
      || workspace.generationId !== replacement.oldGenerationId
      || workspace.objectId !== replacement.oldObjectId
      || workspace.authorityHash !== replacement.oldAuthorityHash
      || workspace.currentCheckpointId !== replacement.sourceCheckpointId
      || generation.state !== "staged"
      || generation.objectId !== replacement.oldObjectId
      || generation.storageName !== replacement.newObjectId
      || generation.sourceCheckpointId !== replacement.targetCheckpointId
    ) {
      throw state("Workspace replacement activation changed authority");
    }
    const workspaceBody = {
      scopeId: workspace.scopeId,
      runId: workspace.runId,
      generationId: generation.generationId,
      objectId: workspace.objectId,
      ...(workspace.forkCheckpointId
        ? { forkCheckpointId: workspace.forkCheckpointId }
        : {}),
      currentCheckpointId: replacement.targetCheckpointId,
      state: workspace.state,
      authorityHash: generation.authorityHash,
      createdAt: workspace.createdAt,
      updatedAt: input.at,
    };
    const activeWorkspace: WorkflowScopeWorkspaceRecord = {
      ...workspaceBody,
      recordHash: stableHash({
        format: "pi-workflow-scope-workspace",
        ...workspaceBody,
      }),
    };
    const replay = Boolean(
      this.readPhysicalWorkspaceCheckpointImport(
        replacement.targetCheckpointId,
      ),
    );
    const edgeBody = {
      edgeId: `edge_${stableHash({
        format: replay
          ? "pi-workflow-replay-edge"
          : "pi-workflow-restore-edge",
        replacementId: replacement.replacementId,
      }).slice(7, 39)}`,
      runId: workspace.runId,
      kind: replay ? "replay" as const : "restore" as const,
      operationId: replacement.operationId,
      parentScopeId: workspace.scopeId,
      sourceCheckpointId: replacement.sourceCheckpointId,
      targetCheckpointId: replacement.targetCheckpointId,
      createdAt: input.at,
    };
    this.database.exec("BEGIN IMMEDIATE");
    try {
      assertOneChange(this.database.prepare(`
        UPDATE scope_workspaces
        SET generation_id = ?, current_checkpoint_id = ?,
            authority_hash = ?, updated_at = ?, record_hash = ?
        WHERE scope_id = ? AND record_hash = ?
      `).run(
        activeWorkspace.generationId,
        activeWorkspace.currentCheckpointId,
        activeWorkspace.authorityHash,
        input.at,
        activeWorkspace.recordHash,
        workspace.scopeId,
        workspace.recordHash,
      ), "workspace replacement activation");
      const oldGeneration = this.readWorkspaceGeneration(
        replacement.oldGenerationId,
      );
      if (!oldGeneration) {
        throw state("Workspace replacement lost its old generation");
      }
      const displacedGeneration = workspaceGenerationRecord({
        ...oldGeneration,
        storageName: replacement.newObjectId,
        state: "displaced",
        updatedAt: input.at,
      });
      assertOneChange(this.database.prepare(`
        UPDATE workspace_generations
        SET storage_name = ?, state = 'displaced', updated_at = ?,
            record_hash = ?
        WHERE generation_id = ? AND state = 'active'
      `).run(
        displacedGeneration.storageName,
        input.at,
        displacedGeneration.recordHash,
        replacement.oldGenerationId,
      ), "workspace generation displacement");
      const activeGeneration = workspaceGenerationRecord({
        ...generation,
        storageName: replacement.oldObjectId,
        state: "active",
        updatedAt: input.at,
      });
      assertOneChange(this.database.prepare(`
        UPDATE workspace_generations
        SET storage_name = ?, state = 'active', updated_at = ?,
            record_hash = ?
        WHERE generation_id = ? AND state = 'staged'
      `).run(
        activeGeneration.storageName,
        input.at,
        activeGeneration.recordHash,
        generation.generationId,
      ), "workspace generation activation");
      this.database.prepare(`
        INSERT INTO workspace_edges(
          edge_id, run_id, kind, operation_id, parent_scope_id,
          child_scope_id, source_checkpoint_id, target_checkpoint_id,
          created_at, edge_hash
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
      `).run(
        edgeBody.edgeId,
        edgeBody.runId,
        edgeBody.kind,
        edgeBody.operationId,
        edgeBody.parentScopeId,
        edgeBody.sourceCheckpointId,
        edgeBody.targetCheckpointId,
        edgeBody.createdAt,
        stableHash({
          format: "pi-workflow-workspace-edge",
          ...edgeBody,
        }),
      );
      const activeReplacement = replacementRecord({
        ...replacement,
        state: "active",
        updatedAt: input.at,
      });
      assertOneChange(this.database.prepare(`
        UPDATE workspace_replacements
        SET state = 'active', updated_at = ?, record_hash = ?
        WHERE replacement_id = ? AND state = 'prepared' AND record_hash = ?
      `).run(
        input.at,
        activeReplacement.recordHash,
        replacement.replacementId,
        replacement.recordHash,
      ), "workspace replacement activation record");
      this.database.exec("COMMIT");
      return {
        workspace: activeWorkspace,
        replacement: activeReplacement,
      };
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw normalizeConstraint(error);
    }
  }

  retireWorkspaceReplacement(input: {
    replacementId: string;
    at: string;
  }): WorkflowWorkspaceReplacementRecord {
    this.assertOpen();
    assertIdentifier(input.replacementId, "workspace replacement id");
    assertIsoDate(input.at, "workspace replacement retirement time");
    const replacement = this.readWorkspaceReplacement(input.replacementId);
    if (!replacement) throw state("Workspace replacement intent is absent");
    if (replacement.state === "retired") return replacement;
    if (replacement.state !== "active") {
      throw state("Workspace replacement is not active");
    }
    const updated = replacementRecord({
      ...replacement,
      state: "retired",
      updatedAt: input.at,
    });
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const oldGeneration = this.readWorkspaceGeneration(
        replacement.oldGenerationId,
      );
      if (!oldGeneration || oldGeneration.state !== "displaced") {
        throw state("Workspace replacement lost its displaced generation");
      }
      const retiredGeneration = workspaceGenerationRecord({
        ...oldGeneration,
        state: "retired",
        updatedAt: input.at,
      });
      assertOneChange(this.database.prepare(`
        UPDATE workspace_generations
        SET state = 'retired', updated_at = ?, record_hash = ?
        WHERE generation_id = ? AND state = 'displaced'
      `).run(
        input.at,
        retiredGeneration.recordHash,
        replacement.oldGenerationId,
      ), "workspace generation retirement");
      assertOneChange(this.database.prepare(`
        UPDATE workspace_replacements
        SET state = 'retired', updated_at = ?, record_hash = ?
        WHERE replacement_id = ? AND state = 'active' AND record_hash = ?
      `).run(
        input.at,
        updated.recordHash,
        replacement.replacementId,
        replacement.recordHash,
      ), "workspace replacement retirement");
      this.database.exec("COMMIT");
      return updated;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw normalizeConstraint(error);
    }
  }

  recordPhysicalWorkspaceCheckpoint(input: Omit<
    WorkflowPhysicalWorkspaceCheckpointRecord,
    "runId" | "roots"
  > & {
    roots: Array<Omit<
      WorkflowPhysicalWorkspaceCheckpointRootRecord,
      "checkpointId" | "ordinal" | "rootHash"
    >>;
    advanceWorkspace?: boolean;
    replaySource?: Omit<
      WorkflowPhysicalWorkspaceCheckpointImportRecord,
      "checkpointId" | "runId" | "importHash"
    >;
  }): WorkflowPhysicalWorkspaceCheckpointRecord {
    this.assertOpen();
    for (const [value, label] of [
      [input.checkpointId, "checkpoint id"],
      [input.ownerOperationId, "owner operation id"],
      [input.operationId, "operation id"],
      [input.scopeId, "scope id"],
      [input.generationId, "generation id"],
      [input.objectId, "object id"],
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
    const laneCheckpoint = input.operationId.startsWith(
      `${input.ownerOperationId}:lane-`,
    );
    if (
      !operation
      || !scope
      || operation.runId !== run.runId
      || (
        operation.scopeId !== scope.scopeId
        && !(
          laneCheckpoint
          && (operation.kind === "parallel" || operation.kind === "map")
          && scope.ownerOperationId === operation.operationId
          && scope.parentScopeId === operation.scopeId
          && input.operationId === `${operation.operationId}:lane-${
            scope.scopeId.slice("scope_".length)
          }`
        )
      )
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
      checkpointId: input.checkpointId,
      runId: run.runId,
      ownerOperationId: input.ownerOperationId,
      operationId: input.operationId,
      scopeId: input.scopeId,
      generationId: input.generationId,
      objectId: input.objectId,
      stateHash: input.stateHash,
      inventoryHash: input.inventoryHash,
      changedPaths: [...input.changedPaths],
      createdAt: input.createdAt,
      checkpointHash: input.checkpointHash,
      roots,
    };
    const imported = input.replaySource
      ? normalizePhysicalWorkspaceCheckpointImport({
          checkpointId: record.checkpointId,
          runId: run.runId,
          ...input.replaySource,
        })
      : undefined;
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
          checkpoint_operation_id, scope_id, generation_id, object_id,
          state_hash, inventory_hash, changed_paths_json,
          created_at, checkpoint_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.checkpointId,
        record.runId,
        record.ownerOperationId,
        record.operationId,
        record.scopeId,
        record.generationId,
        record.objectId,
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
      if (imported) {
        this.database.prepare(`
          INSERT INTO workspace_checkpoint_imports(
            checkpoint_id, run_id, source_run_id, source_checkpoint_id,
            source_checkpoint_hash, source_operation_id, source_scope_path,
            source_roots_json, imported_at, import_hash
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          imported.checkpointId,
          imported.runId,
          imported.sourceRunId,
          imported.sourceCheckpointId,
          imported.sourceCheckpointHash,
          imported.sourceOperationId,
          imported.sourceScopePath,
          json(imported.sourceRoots as unknown as JsonObject[]),
          imported.importedAt,
          imported.importHash,
        );
      }
      const workspaceRow = this.database.prepare(
        "SELECT * FROM scope_workspaces WHERE scope_id = ?",
      ).get(record.scopeId) as SqlRow | undefined;
      if (!workspaceRow) {
        throw state("Physical checkpoint scope has no mutable workspace");
      }
      const workspace = scopeWorkspaceFromRow(workspaceRow);
      if (workspace.generationId !== record.generationId) {
        throw state("Physical checkpoint changed workspace generation");
      }
      const edgeId = `edge_${stableHash({
        format: "pi-workflow-sequential-checkpoint-edge",
        ownerOperationId: record.ownerOperationId,
        checkpointId: record.checkpointId,
        scopeId: record.scopeId,
        previousCheckpointId: workspace.currentCheckpointId ?? null,
      }).slice(7, 39)}`;
      const edgeBody = {
        edgeId,
        runId: record.runId,
        kind: "sequential" as const,
        operationId: record.ownerOperationId,
        parentScopeId: record.scopeId,
        ...(workspace.currentCheckpointId
          ? { sourceCheckpointId: workspace.currentCheckpointId }
          : {}),
        targetCheckpointId: record.checkpointId,
        createdAt: record.createdAt,
      };
      this.database.prepare(`
        INSERT INTO workspace_edges(
          edge_id, run_id, kind, operation_id, parent_scope_id,
          child_scope_id, source_checkpoint_id, target_checkpoint_id,
          created_at, edge_hash
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
      `).run(
        edgeBody.edgeId,
        edgeBody.runId,
        edgeBody.kind,
        edgeBody.operationId,
        edgeBody.parentScopeId,
        edgeBody.sourceCheckpointId ?? null,
        edgeBody.targetCheckpointId,
        edgeBody.createdAt,
        stableHash({
          format: "pi-workflow-workspace-edge",
          ...edgeBody,
        }),
      );
      const advanceWorkspace = input.advanceWorkspace ?? true;
      const workspaceBody = {
        scopeId: workspace.scopeId,
        runId: workspace.runId,
        generationId: workspace.generationId,
        objectId: workspace.objectId,
        ...(workspace.forkCheckpointId
          ? { forkCheckpointId: workspace.forkCheckpointId }
          : {}),
        ...(advanceWorkspace
          ? { currentCheckpointId: record.checkpointId }
          : workspace.currentCheckpointId
            ? { currentCheckpointId: workspace.currentCheckpointId }
            : {}),
        state: workspace.state,
        authorityHash: workspace.authorityHash,
        createdAt: workspace.createdAt,
        updatedAt: record.createdAt,
      };
      const workspaceHash = stableHash({
        format: "pi-workflow-scope-workspace",
        ...workspaceBody,
      });
      if (advanceWorkspace) {
        assertOneChange(this.database.prepare(`
          UPDATE scope_workspaces
          SET current_checkpoint_id = ?, updated_at = ?, record_hash = ?
          WHERE scope_id = ? AND record_hash = ?
        `).run(
          record.checkpointId,
          record.createdAt,
          workspaceHash,
          workspace.scopeId,
          workspace.recordHash,
        ), "scope workspace current checkpoint");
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
    if (input.kind === "join-evidence") {
      if (
        !input.childScopeId
        || !input.sourceCheckpointId
        || input.targetCheckpointId
        || !input.laneTerminalKey
        || !input.laneOutcome
      ) {
        throw new TypeError(
          "Workspace join-evidence edge requires one terminal lane",
        );
      }
      assertHash(
        input.laneTerminalKey,
        "workspace join-evidence terminal key",
      );
      if (
        !new Set(["success", "failure", "cancelled"]).has(
          input.laneOutcome,
        )
      ) {
        throw new TypeError("Workspace join-evidence outcome is invalid");
      }
    } else if (
      input.laneTerminalKey !== undefined
      || input.laneOutcome !== undefined
    ) {
      throw new TypeError(
        "Only workspace join-evidence edges bind lane outcomes",
      );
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
        lane_terminal_key, lane_outcome, created_at, edge_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.edgeId,
      record.runId,
      record.kind,
      record.operationId,
      record.parentScopeId,
      record.childScopeId ?? null,
      record.sourceCheckpointId ?? null,
      record.targetCheckpointId ?? null,
      record.laneTerminalKey ?? null,
      record.laneOutcome ?? null,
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
        database.prepare(`
          INSERT INTO run_database_metadata(
            singleton, format, format_version, created_at
          ) VALUES (1, 'pi-workflow-run-database', ?, ?)
        `).run(
          WORKFLOW_RUN_DATABASE_FORMAT_VERSION,
          options.createdAt,
        );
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
      result.assertBasicIdentity();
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
        summary: "Workflow is waiting for a human response",
        retryable: true,
        interactionId: input.interactionId,
      }), operation.operationId, nextRevision, input.at, run.revision), "workflow waiting run");
      return { interactionId: input.interactionId };
    });
    return this.readHumanInteraction(input.interactionId)!;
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
        const activeWorklists = requiredNumber(this.database.prepare(`
          SELECT count(*) AS value FROM worklist_groups
          WHERE run_id = ? AND status = 'active'
        `).get(run.runId) as SqlRow, "value");
        if (activeWorklists !== 0) {
          throw state("Workflow completion has active worklists");
        }
      } else if (input.status === "failed" || input.status === "stopped") {
        this.terminateActiveExecution(run.runId, input.status, input.reason, input.at);
        const settledWorklists = this.terminateActiveWorklists(
          run.runId,
          input.at,
        );
        eventPayload = {
          ...eventPayload,
          settledWorklists,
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

  registerWorklist(
    input: RegisterWorkflowWorklistInput,
  ): WorkflowWorklistState {
    assertPositiveRevision(input.expectedRevision);
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      assertExpectedRevision(run.revision, input.expectedRevision);
      const existingRecord = this.readWorklistBySite(
        input.sourceSite,
        input.occurrence,
      );
      const existing = existingRecord
        ? worklistState(
            existingRecord,
            this.listWorklistItems(existingRecord.worklistId),
          )
        : undefined;
      const proposed = registerWorkflowWorklist({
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
          `Workflow worklist cannot start while run is ${run.status}`,
        );
      }
      const worklistCount = requiredNumber(this.database.prepare(
        "SELECT count(*) AS value FROM worklist_groups WHERE run_id = ?",
      ).get(run.runId) as SqlRow, "value");
      if (worklistCount >= WORKFLOW_WORKLIST_LIMITS.worklistsPerRun) {
        throw state(
          `Workflow worklist limit ${WORKFLOW_WORKLIST_LIMITS.worklistsPerRun} was reached`,
        );
      }
      this.database.prepare(`
        INSERT INTO worklist_groups(
          worklist_id, run_id, source_site, occurrence, manifest_hash, title,
          status, item_count, settled_count, active_ordinal, next_ordinal,
          created_at, updated_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        proposed.worklistId,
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
          INSERT INTO worklist_items(
            worklist_id, ordinal, item_key, label, status, updated_at, ended_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          proposed.worklistId,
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
        type: "worklist-registered",
        payload: {
          worklistId: proposed.worklistId,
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

  startWorklistItem(
    input: StartWorkflowWorklistItemInput,
  ): WorkflowWorklistState {
    return this.transitionWorklist(
      input.expectedRevision,
      input.worklistId,
      input.at,
      current => startWorkflowWorklistItem(
        current,
        input.key,
        input.at,
      ),
      next => ({
        type: "worklist-item-active",
        payload: { worklistId: next.worklistId, key: input.key },
      }),
    );
  }

  settleWorklistItem(
    input: SettleWorkflowWorklistItemInput,
  ): WorkflowWorklistState {
    return this.transitionWorklist(
      input.expectedRevision,
      input.worklistId,
      input.at,
      current => settleWorkflowWorklistItem(
        current,
        input.key,
        input.status,
        input.at,
      ),
      next => ({
        type: `worklist-item-${input.status}`,
        payload: { worklistId: next.worklistId, key: input.key },
      }),
    );
  }

  settleWorklist(
    input: SettleWorkflowWorklistInput,
  ): WorkflowWorklistState {
    return this.transitionWorklist(
      input.expectedRevision,
      input.worklistId,
      input.at,
      current => settleWorkflowWorklist(
        current,
        input.status,
        input.at,
      ),
      next => ({
        type: `worklist-${input.status}`,
        payload: {
          worklistId: next.worklistId,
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
          "SELECT call_key FROM operations WHERE scope_id = ? AND cursor = ?",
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
          ownerKind: owner.kind as "parallel" | "map",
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
        payload: {
          count: created.length,
          keys: created.map(scope => scope.laneKey!),
        },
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
      assertOneChange(this.database.prepare(`
        UPDATE operations
        SET settlement_semantic_key = ?,
            settlement_completion_authority = ?,
            settlement_replay_policy = ?, settlement_outcome = ?,
            result_json = ?,
            failure_json = ?, settled_at = ?, updated_at = ?
        WHERE operation_id = ? AND settlement_outcome IS NULL
      `).run(
        input.semanticKey,
        input.completionAuthority,
        input.replayPolicy,
        input.outcome,
        input.outcome === "success" ? json(input.result!) : null,
        input.outcome === "failure" ? json(input.failure!) : null,
        input.at,
        input.at,
        operation.operationId,
      ), "workflow operation effect settlement");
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
  writeEffectProgress(
    inputValue: WriteWorkflowEffectProgressInput,
  ): WorkflowEffectProgressRecord {
    this.assertOpen();
    const input = normalizeEffectProgressInput(inputValue);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      const operation = this.readOperation(input.operationId);
      if (
        !operation
        || operation.runId !== run.runId
        || !HOST_EFFECT_KINDS.has(operation.kind)
        || (
          operation.status !== "running"
          && operation.status !== "waiting"
        )
        || this.readEffectSettlement(operation.operationId)
      ) {
        throw state(
          "Workflow effect progress requires an active host effect",
        );
      }
      const previous = this.readEffectProgress(operation.operationId);
      if (
        previous
        && Date.parse(input.at) < Date.parse(previous.updatedAt)
      ) {
        throw state("Workflow effect progress time moved backwards");
      }
      this.database.prepare(`
        INSERT INTO effect_progress(
          operation_id, run_id, message, current, total, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(operation_id) DO UPDATE SET
          message = excluded.message,
          current = excluded.current,
          total = excluded.total,
          updated_at = excluded.updated_at
      `).run(
        operation.operationId,
        run.runId,
        input.message ?? null,
        input.current ?? null,
        input.total ?? null,
        input.at,
      );
      this.database.exec("COMMIT");
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw normalizeConstraint(error);
    }
    return this.readEffectProgress(input.operationId)!;
  }

  writeAgentTelemetry(
    input: WriteWorkflowAgentTelemetryInput,
  ): WorkflowAgentTelemetryRecord {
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
    return this.readAgentTelemetry(input.state.attemptId)!;
  }

  startCoordinatorTelemetry(
    input: StartWorkflowCoordinatorTelemetryInput,
  ): void {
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
  }

  heartbeatCoordinatorTelemetry(
    input: StartWorkflowCoordinatorTelemetryInput,
  ): void {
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
  }

  finishCoordinatorTelemetry(input: {
    unit: string;
    pid: number;
    state: "settled" | "exited";
    at: string;
  }): void {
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
      if (input.ownerKind === "workspace"
        && (input.targetRole !== "workspace"
          || input.ownerId !== run.rootScopeId
          || input.sourceObjectId !== this.readProjectBinding()?.launchObjectId)) {
        throw state("Btrfs root workspace action differs from its root scope");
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
      if (input.outcome === "failure" && input.replayPolicy !== "never") {
        throw state("Failed calls require a never replay policy");
      }
      if (input.replay && (
        input.replay.sourceRunId === run.runId
        || input.replay.sourceCallKey !== input.callKey
        || (
          input.outcome === "success"
            ? input.replayPolicy === "never"
            : input.replayPolicy !== "never"
        )
      )) {
        throw state("Cross-run replay evidence does not retain an eligible source call key");
      }
      const terminalValue = input.outcome === "success" ? input.result! : input.failure!;
      let checkpointId = operation.kind === "parallel"
        || operation.kind === "map"
        ? this.readScopeWorkspace(operation.scopeId)?.currentCheckpointId
        : undefined;
      if (
        (operation.kind === "agent" || operation.kind === "measure")
        && input.outcome === "success"
      ) {
        const result = input.result;
        if (
          !result
          || typeof result !== "object"
          || Array.isArray(result)
        ) {
          throw state("Checkpointed operation lacks a structured result");
        }
        let agentHandoff: WorkflowAgentHandoffRecord | undefined;
        if (operation.kind === "agent") {
          const handoffRow = this.database.prepare(
            "SELECT * FROM agent_handoffs WHERE operation_id = ?",
          ).get(operation.operationId) as SqlRow | undefined;
          if (!handoffRow) {
            throw state("Agent completion lacks its durable handoff");
          }
          const handoff = agentHandoffFromRow(handoffRow);
          agentHandoff = handoff;
          if (
            stableHash((result as JsonObject).output)
              !== handoff.outputHash
            || (result as JsonObject).handoff !== handoff.handoff
          ) {
            throw state("Agent completion differs from its durable handoff");
          }
        }
        const checkpoint = (result as JsonObject).checkpoint;
        if (
          (operation.kind === "agent" || operation.kind === "measure")
          && checkpoint === undefined
        ) {
          throw state(
            `${operation.kind === "agent" ? "Agent" : "Measurement"} completion lacks its physical checkpoint`,
          );
        }
        if (checkpoint !== undefined) {
          if (
            !checkpoint
            || typeof checkpoint !== "object"
            || Array.isArray(checkpoint)
            || typeof (checkpoint as JsonObject).checkpointId !== "string"
          ) {
            throw state("Operation completion checkpoint is malformed");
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
              "Operation completion lacks its exact physical checkpoint",
            );
          }
          checkpointId = (checkpoint as JsonObject).checkpointId as string;
        }
        if (
          agentHandoff
          && agentHandoff.checkpointId !== checkpointId
        ) {
          throw state(
            "Agent completion differs from its handoff checkpoint",
          );
        }
      }
      const settlement = this.readEffectSettlement(operation.operationId);
      if (!join && !input.replay && !settlement) {
        throw state(
          `Operation ${operation.path} lacks its durable effect settlement`,
        );
      }
      if (settlement && (
        settlement.semanticKey !== input.semanticKey
        || settlement.outcome !== input.outcome
        || settlement.completionAuthority !== input.completionAuthority
        || settlement.replayPolicy !== input.replayPolicy
        || workflowCausalResultHash(
          settlement.outcome === "success"
            ? settlement.result!
            : settlement.failure!,
        ) !== workflowCausalResultHash(terminalValue)
      )) {
        throw state(`Operation ${operation.path} differs from its durable effect settlement`);
      }
      const resultHash = workflowCausalResultHash(terminalValue);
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
      const status = input.outcome === "success" ? "completed" : "failed";
      assertOneChange(this.database.prepare(`
        UPDATE operations
        SET status = ?, result_present = ?, result_json = ?, failure_json = ?,
          previous_call_key = ?, semantic_key = ?, call_key = ?,
          completion_authority = ?, replay_policy = ?, result_hash = ?,
          checkpoint_id = ?,
          replay_source_run_id = ?, replay_source_operation_id = ?,
          replay_source_scope_path = ?, replay_source_cursor = ?,
          replay_source_call_key = ?, updated_at = ?, ended_at = ?
        WHERE operation_id = ? AND status IN ('running', 'waiting')
      `).run(
        status,
        input.outcome === "success" ? 1 : 0,
        input.outcome === "success" ? json(input.result!) : null,
        input.outcome === "failure" ? json(input.failure!) : null,
        input.previousCallKey,
        input.semanticKey,
        input.callKey,
        input.completionAuthority,
        input.replayPolicy,
        resultHash,
        checkpointId ?? null,
        input.replay?.sourceRunId ?? null,
        input.replay?.sourceOperationId ?? null,
        input.replay?.sourceScopePath ?? null,
        input.replay?.sourceCursor ?? null,
        input.replay?.sourceCallKey ?? null,
        input.at,
        input.at,
        operation.operationId,
      ), "workflow operation boundary");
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
      const expectedKey = child.laneKey;
      if (lane.laneKey !== expectedKey || seenKeys.has(lane.laneKey)) {
        throw state(`Structural join ${operation.path} has duplicate or mismatched lane ${lane.laneKey}`);
      }
      seenKeys.add(lane.laneKey);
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
      this.terminateActiveExecution(run.runId, "stopped", reason, at);
      this.terminateActiveWorklists(run.runId, at);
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
    if (interaction.kind !== "ask") {
      throw state("Workflow human interaction kind differs from its control request");
    }
    if (request.value === undefined) {
      throw state("Workflow ask response is missing its value");
    }
    const responseSchema = interaction.request.responseSchema;
    if (
      !responseSchema
      || typeof responseSchema !== "object"
      || Array.isArray(responseSchema)
    ) {
      throw corrupt("Workflow ask interaction lost its response schema");
    }
    let validate: ReturnType<Ajv["compile"]>;
    try {
      validate = new Ajv({ strict: true, allErrors: true })
        .compile(responseSchema as JsonSchema);
    } catch {
      throw corrupt("Workflow ask interaction has an invalid response schema");
    }
    if (!validate(request.value)) {
      throw state(
        `Workflow ask response does not match its reviewed schema: ${
          new Ajv().errorsText(validate.errors).slice(0, 1_000)
        }`,
      );
    }
    assertOneChange(this.database.prepare(`
      UPDATE human_interactions SET status = ?, response_json = ?, resolved_at = ?
      WHERE interaction_id = ? AND status = 'waiting'
    `).run(
      "answered",
      json(request.value!),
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
        payload: { ...event.payload, ...payload },
        at: event.at,
      });
      this.database.exec("COMMIT");
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
  }

  private transitionWorklist(
    expectedRevision: number,
    worklistId: string,
    at: string,
    transition: (
      current: WorkflowWorklistState,
    ) => WorkflowWorklistState,
    event: (
      next: WorkflowWorklistState,
    ) => { type: string; payload: JsonObject },
  ): WorkflowWorklistState {
    assertPositiveRevision(expectedRevision);
    assertIdentifier(worklistId, "workflow worklist id");
    assertIsoDate(at, "workflow worklist transition time");
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const run = this.readRun();
      assertExpectedRevision(run.revision, expectedRevision);
      const current = this.readWorklistState(worklistId);
      if (!current) {
        throw state(`Unknown workflow worklist ${worklistId}`);
      }
      const next = transition(current);
      if (next === current) {
        this.database.exec("COMMIT");
        return current;
      }
      if (run.status !== "running") {
        throw state(
          `Workflow worklist cannot change while run is ${run.status}`,
        );
      }
      this.persistWorklistState(current, next);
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

  private persistWorklistState(
    current: WorkflowWorklistState,
    next: WorkflowWorklistState,
  ): void {
    if (current.worklistId !== next.worklistId
      || current.manifestHash !== next.manifestHash
      || current.items.length !== next.items.length) {
      throw state("Workflow worklist transition changed immutable identity");
    }
    assertOneChange(this.database.prepare(`
      UPDATE worklist_groups
      SET status = ?, settled_count = ?, active_ordinal = ?, next_ordinal = ?,
        updated_at = ?, ended_at = ?
      WHERE worklist_id = ?
    `).run(
      next.status,
      next.settledCount,
      next.activeOrdinal ?? null,
      next.nextOrdinal ?? null,
      next.updatedAt,
      next.endedAt ?? null,
      next.worklistId,
    ), "workflow worklist transition");
    for (let ordinal = 0; ordinal < next.items.length; ordinal++) {
      const before = current.items[ordinal]!;
      const after = next.items[ordinal]!;
      if (before.key !== after.key || before.label !== after.label
        || before.ordinal !== after.ordinal) {
        throw state("Workflow worklist transition changed item identity");
      }
      if (before.status === after.status
        && before.updatedAt === after.updatedAt
        && before.endedAt === after.endedAt) {
        continue;
      }
      assertOneChange(this.database.prepare(`
        UPDATE worklist_items
        SET status = ?, updated_at = ?, ended_at = ?
        WHERE worklist_id = ? AND ordinal = ?
      `).run(
        after.status,
        after.updatedAt,
        after.endedAt ?? null,
        next.worklistId,
        ordinal,
      ), "workflow worklist item transition");
    }
  }

  private setRunRevisionOnly(expected: number, next: number, at: string): void {
    this.bumpRunRevision(expected, next, at, this.readRun().currentOperationId ?? null);
  }

  private terminateActiveWorklists(runId: string, at: string): number {
    const worklists = this.database.prepare(`
      SELECT worklist_id FROM worklist_groups
      WHERE run_id = ? AND status = 'active'
      ORDER BY created_at, worklist_id
    `).all(runId) as SqlRow[];
    for (const row of worklists) {
      const worklistId = requiredString(row, "worklist_id");
      this.database.prepare(`
        UPDATE worklist_items
        SET status = CASE status WHEN 'active' THEN 'failed' ELSE 'skipped' END,
          updated_at = ?, ended_at = ?
        WHERE worklist_id = ? AND status IN ('pending', 'active')
      `).run(at, at, worklistId);
      assertOneChange(this.database.prepare(`
        UPDATE worklist_groups
        SET status = 'failed', settled_count = item_count,
          active_ordinal = NULL, next_ordinal = NULL,
          updated_at = ?, ended_at = ?
        WHERE worklist_id = ? AND status = 'active'
      `).run(at, at, worklistId), "workflow terminal worklist");
    }
    return worklists.length;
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
        `SELECT call_key FROM operations
         WHERE scope_id = ? AND call_key IS NOT NULL
         ORDER BY cursor DESC LIMIT 1`,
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
  initialSource: ProposalSettlementReservation["source"];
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
  | "selection"
  | "selection-objects"
  | "publication-manifest"
  | "publication-receipt"
  | "final-inspection"
  | "verification"
  | "process-absence"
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
            selection_policy_hash, settlement_policy_hash,
            live_apply_policy_hash, created_at
          ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          WORKFLOW_PROPOSAL_DATABASE_FORMAT,
          WORKFLOW_PROPOSAL_DATABASE_FORMAT_VERSION,
          PROPOSAL_PHYSICAL_POLICY_HASH,
          PROPOSAL_SELECTION_POLICY_HASH,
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
        "Proposal database could not checkpoint settlement state",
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

  reserveProposalSettlement(
    input: ProposalSettlementReservation,
  ): ProposalSettlementState {
    this.assertOpen();
    const reservation = normalizeProposalSettlementReservation(input);
    if (reservation.policyHash !== PROPOSAL_PHYSICAL_POLICY_HASH) {
      throw proposalState("Proposal reservation uses another policy");
    }
    const initial = createProposalSettlementState(reservation);
    return this.proposalTransaction(() => {
      const existing = this.readProposalSettlement(reservation.transitionId);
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
        SELECT transition_id, status FROM proposal_settlement_states
        WHERE project_id = ? AND status IN (
          'preparing', 'proposal-ready', 'projecting', 'physical-ready'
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
        INSERT INTO proposal_settlement_states(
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

  readProposalSettlement(
    transitionId: string,
  ): ProposalSettlementState | undefined {
    this.assertOpen();
    assertProposalDatabaseTransitionId(transitionId);
    const row = this.proposalDatabase.prepare(
      "SELECT * FROM proposal_settlement_states WHERE transition_id = ?",
    ).get(transitionId) as SqlRow | undefined;
    return row ? this.proposalStateFromRow(row) : undefined;
  }

  listProposalSettlements(options: {
    projectId?: string;
    limit?: number;
  } = {}): ProposalSettlementState[] {
    this.assertOpen();
    const limit = proposalPageLimit(options.limit);
    if (options.projectId) {
      assertProposalDatabaseProjectId(options.projectId);
      return (this.proposalDatabase.prepare(`
        SELECT * FROM proposal_settlement_states
        WHERE project_id = ?
        ORDER BY reserved_at, transition_id LIMIT ?
      `).all(options.projectId, limit) as SqlRow[])
        .map(row => this.proposalStateFromRow(row));
    }
    return (this.proposalDatabase.prepare(`
      SELECT * FROM proposal_settlement_states
      ORDER BY reserved_at, transition_id LIMIT ?
    `).all(limit) as SqlRow[]).map(row => this.proposalStateFromRow(row));
  }

  readProposalSettlementSummary(
    transitionId: string,
  ): WorkflowProposalSettlementSummary | undefined {
    const state = this.readProposalSettlement(transitionId);
    if (!state) return undefined;
    return {
      reservation: state.reservation,
      status: state.status,
      revision: state.revision,
      stateHash: state.stateHash,
      inventoryHash: state.inventory?.inventoryHash ?? null,
      protectedSetHash: state.protectedSet?.protectedSetHash ?? null,
      currentSelection: state.selection,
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

  applyProposalSettlementCommand(
    input: WorkflowProposalSettlementMutationInput,
  ): WorkflowProposalSettlementMutation {
    this.assertOpen();
    const attempt = normalizeProposalSettlementAttempt(input.attempt);
    if (attempt.command.kind === "settle") {
      throw proposalState(
        "Proposal settlement requires the atomic settlement boundary",
      );
    }
    return this.proposalTransaction(() => {
      const current = this.readProposalSettlement(
        attempt.command.transitionId,
      );
      if (!current) {
        throw proposalState(
          `Unknown proposal transition ${attempt.command.transitionId}`,
        );
      }
      const reduced = reduceProposalSettlement(current, attempt);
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

  commitProposalSettlement(
    input: WorkflowProposalSettlementInput,
  ): WorkflowProposalSettlementApplication {
    this.assertOpen();
    const attempt = normalizeProposalSettlementAttempt(input.attempt);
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
      const current = this.readProposalSettlement(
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
        const prior = this.listProposalSettlementCommands(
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
      const acceptedBefore = this.readAcceptedLineage(
        current.reservation.projectId,
      );
      if (!acceptedBefore) {
        throw proposalCorrupt("Proposal settlement lost prior accepted lineage");
      }
      const reduced = reduceProposalSettlement(current, attempt);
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
      });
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
    const state = this.readProposalSettlement(transitionId);
    if (
      !state
      || state.status !== "accepted"
      || state.stateHash !== record.acceptedStateHash
      || state.settlement?.settlementHash
        !== record.proposalSettlementHash
      || state.settlement?.acceptedObjectId !== record.acceptedObjectId
      || state.inventory?.inventoryHash !== record.inventoryHash
      || state.protectedSet?.protectedSetHash !== record.protectedSetHash
      || state.selection?.selectionHash !== record.selectionHash
      || state.verifications.find(entry =>
        entry.selectionId === record.selectionId)?.profileHash
          !== record.verificationProfileHash
    ) {
      throw proposalCorrupt(
        `Successful proposal settlement ${transitionId} lost exact evidence`,
      );
    }
    return record;
  }

  ensureProposalLiveApplication(
    input: WorkflowProposalLiveApplicationInput,
  ): WorkflowProposalLiveApplicationRecord {
    this.assertOpen();
    assertProposalDatabaseTransitionId(input.transitionId);
    const state = this.readProposalSettlement(input.transitionId);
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
    const selection = state.selection;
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
      FROM proposal_settlement_states WHERE transition_id = ?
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

  listProposalSettlementCommands(
    transitionId: string,
    options: { kind?: ProposalSettlementCommandAttempt["command"]["kind"]; limit?: number } = {},
  ): Array<{ attempt: ProposalSettlementCommandAttempt; result: ProposalSettlementCommandResult }> {
    this.assertOpen();
    assertProposalDatabaseTransitionId(transitionId);
    if (!this.proposalDatabase.prepare(`
      SELECT 1 AS value FROM proposal_settlement_states
      WHERE transition_id = ?
    `).get(transitionId)) {
      throw proposalState(`Unknown proposal transition ${transitionId}`);
    }
    const limit = proposalPageLimit(options.limit);
    const rows = options.kind
      ? this.proposalDatabase.prepare(`
          SELECT * FROM proposal_settlement_commands
          WHERE transition_id = ? AND kind = ?
          ORDER BY ordinal LIMIT ?
        `).all(transitionId, options.kind, limit)
      : this.proposalDatabase.prepare(`
          SELECT * FROM proposal_settlement_commands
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
      settlements: this.readAllProposalSettlements(),
      liveApplications: this.listProposalLiveApplications(),
    };
  }

  reconcileProposalStartup(
    observation: WorkflowProposalStartupObservation,
    classifiedAt: string,
  ): WorkflowProposalStartupReconciliation {
    this.assertOpen();
    assertIsoDate(classifiedAt, "proposal startup reconciliation time");
    const states = this.readAllProposalSettlements();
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
    const groups = new Map<string, WorkflowProposalStartupObservation["settlements"][number]>();
    const seenObjectIds = new Set<string>();
    for (const group of observation.settlements) {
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
          ? this.readProposalSettlement(transitionId)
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
    for (const state of this.readAllProposalSettlements()) {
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
  }

  private proposalStateFromRow(row: SqlRow): ProposalSettlementState {
    const transitionId = requiredString(row, "transition_id");
    try {
      const reservation = normalizeProposalSettlementReservation(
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
      const singleton = <T>(family: ProposalStateRecordFamily): T | null => {
        const entries = records<T>(family);
        if (entries.length > 1) {
          throw proposalCorrupt(
            `Proposal ${transitionId} has multiple ${family} records`,
          );
        }
        return entries[0] ?? null;
      };
      const settlementRow = this.proposalDatabase.prepare(`
        SELECT * FROM proposal_settlements WHERE transition_id = ?
      `).get(transitionId) as SqlRow | undefined;
      const attempts = (this.proposalDatabase.prepare(`
        SELECT * FROM proposal_settlement_commands
        WHERE transition_id = ? ORDER BY ordinal
      `).all(transitionId) as SqlRow[]).map(
        attemptRow => proposalCommandAttemptFromRow(attemptRow).result,
      );
      const state = normalizeProposalSettlementState({
        format: "pi-workflow-proposal-settlement-state",
        formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
        reservation,
        status: requiredString(row, "status"),
        revision: requiredNumber(row, "semantic_revision"),
        transitions: records("status-transition"),
        objectReceipts: records("object-receipt"),
        inventory,
        protectedSet,
        selection: singleton("selection"),
        selectionObjects: singleton("selection-objects"),
        publicationManifests: records("publication-manifest"),
        publicationReceipts: records("publication-receipt"),
        finalInspections: records("final-inspection"),
        verifications: records("verification"),
        processAbsenceEvidence: records("process-absence"),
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
      return state;
    } catch (error) {
      if (error instanceof WorkflowProposalDatabaseCorruptionError) throw error;
      throw proposalCorrupt(
        `Proposal transition ${transitionId} is corrupt`,
        error,
      );
    }
  }

  private readAllProposalSettlements(): ProposalSettlementState[] {
    return (this.proposalDatabase.prepare(`
      SELECT * FROM proposal_settlement_states
      ORDER BY reserved_at, transition_id
    `).all() as SqlRow[]).map(row => this.proposalStateFromRow(row));
  }

  private persistProposalReduction(
    previous: ProposalSettlementState,
    next: ProposalSettlementState,
    attempt: ProposalSettlementCommandAttempt,
    result: ProposalSettlementCommandResult,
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
      "selection",
      previous.selection ? [previous.selection] : [],
      next.selection ? [next.selection] : [],
      attempt.attemptedAt,
    );
    this.appendProposalStateRecords(
      transitionId,
      "selection-objects",
      previous.selectionObjects ? [previous.selectionObjects] : [],
      next.selectionObjects ? [next.selectionObjects] : [],
      attempt.attemptedAt,
    );
    if (!previous.selection && next.selection && next.selectionObjects) {
      const selection = next.selection;
      const objects = next.selectionObjects;
      insertProposalObjectBinding(
        this.proposalDatabase,
        objects.curatedObject,
        selection.createdAt,
      );
      insertProposalObjectBinding(
        this.proposalDatabase,
        objects.finalObject,
        selection.createdAt,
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
      INSERT INTO proposal_settlement_commands(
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
      FROM proposal_settlement_states WHERE transition_id = ?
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
      UPDATE proposal_settlement_states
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
    const stored = this.readProposalSettlement(transitionId);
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
    previous: ProposalSettlementState;
    accepted: ProposalSettlementState;
    acceptedBefore: WorkflowAcceptedLineageRecord;
  }): WorkflowProposalWorkflowSettlementRecord {
    const { previous, accepted } = input;
    const settlement = accepted.settlement;
    const inventory = accepted.inventory;
    const protectedSet = accepted.protectedSet;
    const selection = accepted.selection;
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
    const artifactRow = this.proposalDatabase.prepare(`
      SELECT inventory_artifact_digest, protected_artifact_digest
      FROM proposal_settlement_states WHERE transition_id = ?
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
      || !artifactRow
    ) {
      throw proposalCorrupt(
        "Successful workflow settlement lacks exact current evidence",
      );
    }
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
      selectionId: selection.selectionId,
      selectionHash: selection.selectionHash,
      manifestHash: settlement.manifestHash,
      publicationReceiptHash: publication.receiptHash,
      finalInspectionHash: inspection.inspectionHash,
      verificationResultHash: verification.resultHash,
      verificationProfileHash: verification.profileHash,
      processAbsenceHash: processAbsence.processAbsenceHash,
      settledAt: settlement.settledAt,
    });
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
      this.listProposalSettlements({ projectId, limit: 1_024 }).map(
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
      PROPOSAL_PHYSICAL_LIMITS.retention.maximumAgeDays * 86_400_000;
    const atMilliseconds = Date.parse(at);
    const tooOld = retained.some(entry =>
      atMilliseconds - Date.parse(entry.createdAt)
        > maximumAgeMilliseconds);
    if (
      proposalCount
        >= PROPOSAL_PHYSICAL_LIMITS.retention.maximumProposalsPerProject
      || rejectedFinalCount
        >= PROPOSAL_PHYSICAL_LIMITS.retention
          .maximumRejectedFinalsPerProject
      || orphanCount
        >= PROPOSAL_PHYSICAL_LIMITS.retention.maximumOrphansPerProject
      || retainedBytes
        >= BigInt(
          PROPOSAL_PHYSICAL_LIMITS.retention.maximumRetainedBytesPerProject,
        )
      || tooOld
    ) {
      throw new WorkflowProposalStorageExhaustedError(
        "Proposal retention limit blocks a new mutation epoch",
      );
    }
  }

  private advanceAcceptedLineage(state: ProposalSettlementState): void {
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

  private assertStoredObjectBindings(state: ProposalSettlementState): void {
    const expected = proposalStateBindings(state);
    const rows = this.proposalDatabase.prepare(`
      SELECT * FROM proposal_object_bindings
      WHERE transition_id = ?
      ORDER BY CASE role WHEN 'W' THEN 0 WHEN 'P' THEN 1
        WHEN 'C' THEN 2 ELSE 3 END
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
      if (
        !expectedBinding
        || stableJson(binding) !== stableJson(expectedBinding)
        || requiredString(row, "transition_id")
          !== expectedBinding.transitionId
        || requiredString(row, "role") !== expectedBinding.role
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
        "Refusing database without the proposal-settlement format; rebuild it",
        { cause: error },
      );
    }
    if (
      !row
      || requiredString(row, "format") !== WORKFLOW_PROPOSAL_DATABASE_FORMAT
      || requiredNumber(row, "format_version")
        !== WORKFLOW_PROPOSAL_DATABASE_FORMAT_VERSION
      || requiredString(row, "policy_hash") !== PROPOSAL_PHYSICAL_POLICY_HASH
      || requiredString(row, "selection_policy_hash")
        !== PROPOSAL_SELECTION_POLICY_HASH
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
  input: ProposalSettlementReservation["source"],
): ProposalSettlementReservation["source"] {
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
  ) as unknown as ProposalSettlementReservation["source"];
}

function createManagedProjectRecord(input: {
  projectId: string;
  initialSource: ProposalSettlementReservation["source"];
  registeredAt: string;
}): WorkflowManagedProjectRecord {
  const body = {
    format: "pi-workflow-managed-project" as const,
    formatVersion: 1 as const,
    projectId: input.projectId,
    initialSource: input.initialSource,
    policyHash: PROPOSAL_PHYSICAL_POLICY_HASH,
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
    || value.policyHash !== PROPOSAL_PHYSICAL_POLICY_HASH
  ) {
    throw proposalCorrupt("Managed project record has another format");
  }
  assertProposalDatabaseProjectId(value.projectId);
  assertIsoDate(value.registeredAt, "managed project registration time");
  const expected = createManagedProjectRecord({
    projectId: value.projectId,
    initialSource: normalizeProposalDatabaseSource(
      value.initialSource as ProposalSettlementReservation["source"],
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
    policyHash: PROPOSAL_PHYSICAL_POLICY_HASH,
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
    policyHash: PROPOSAL_PHYSICAL_POLICY_HASH,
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
    || value.policyHash !== PROPOSAL_PHYSICAL_POLICY_HASH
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
  reservation: ProposalSettlementReservation,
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
      object_id, transition_id, role, selection_id, source_object_id,
      expected_read_only, policy_hash, binding_hash, binding_json, bound_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    binding.objectId,
    binding.transitionId,
    binding.role,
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
    selection: "selectionId",
    "selection-objects": "selectionId",
    "publication-manifest": "manifestHash",
    "publication-receipt": "publicationAttemptId",
    "final-inspection": "inspectionId",
    verification: "verificationId",
    "process-absence": "processAbsenceHash",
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

function proposalStateBindings(
  state: ProposalSettlementState,
): ProposalPhysicalObjectBinding[] {
  return [
    state.reservation.writableObject,
    state.reservation.proposalObject,
    ...(state.selectionObjects
      ? [
          state.selectionObjects.curatedObject,
          state.selectionObjects.finalObject,
        ]
      : []),
  ];
}

function assertProposalStateAppendOnly(
  previous: ProposalSettlementState,
  next: ProposalSettlementState,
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
    || previous.selection
    && proposalJson(previous.selection) !== proposalJson(next.selection)
    || previous.selectionObjects
    && proposalJson(previous.selectionObjects)
      !== proposalJson(next.selectionObjects)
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

function proposalCommandAttemptFromRow(row: SqlRow): {
  attempt: ProposalSettlementCommandAttempt;
  result: ProposalSettlementCommandResult;
} {
  const attempt = normalizeProposalSettlementAttempt(parseProposalRowJson(
    row,
    "attempt_json",
    "proposal command attempt",
  ));
  const result = parseProposalRowJson(
    row,
    "result_json",
    "proposal command result",
  ) as unknown as ProposalSettlementCommandResult;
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
  states: ProposalSettlementState[];
  recoveries: ProposalRecoveryRecord[];
  acceptedLineages: WorkflowAcceptedLineageRecord[];
  acceptedRecoveries: WorkflowProposalAcceptedObjectRecovery[];
  acceptedObservationByProject: Map<
    string,
    WorkflowProposalAcceptedObjectObservation
  >;
  groups: Map<string, WorkflowProposalStartupObservation["settlements"][number]>;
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
  state: ProposalSettlementState,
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
      storage_policy_hash,
      launch_authority, launch_origin_kind, launch_mode, launch_session_id, launch_project_root,
      launch_schedule_id, launch_schedule_definition_hash, launch_occurrence_id,
      launch_triggered_at, launch_nominal_trigger_at,
      exposure, policy_hash, project_trusted, status,
      safety_concurrency, safety_maximum_agent_launches, safety_memory_bytes, safety_tasks,
      safety_cpu_quota_percent, safety_cpu_weight, safety_output_bytes, safety_command_timeout_ms,
      root_scope_id, result_present, created_at, updated_at
    ) VALUES (
      1, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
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
    WORKFLOW_STORAGE_POLICY_HASH,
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
  for (const capsule of options.capsules ?? []) {
    const inputPath = `/resources/${capsule.capsuleId}`;
    const resourceId = workflowResourceId(
      inputPath,
      capsule.bindingHash,
    );
    database.prepare(`
      INSERT INTO invocation_resources(
        resource_id, run_id, kind, input_path, selector, snapshot_hash,
        binding_hash, resource_json
      ) VALUES (?, ?, 'agent-capsule', ?, ?, ?, ?, ?)
    `).run(
      resourceId,
      options.runId,
      inputPath,
      capsule.capsuleId,
      capsule.capsuleHash,
      capsule.bindingHash,
      json(capsule.manifest as unknown as JsonValue),
    );
  }
}

function insertEvent(database: DatabaseSync, event: WorkflowRunEvent): void {
  assertEvent(event);
  database.prepare(`
    INSERT INTO events(
      run_id, sequence, revision, type, operation_id, scope_id,
      payload_json, at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    event.runId,
    event.sequence,
    event.revision,
    event.type,
    event.operationId ?? null,
    event.scopeId ?? null,
    json(event.payload),
    event.at,
  );
}

function resourceFromRow(row: SqlRow): WorkflowInvocationResourceRecord {
  const resource = (jsonColumnRequired<JsonValue>(row, "resource_json") as unknown) as WorkflowInvocationResourceRecord["resource"];
  return {
    resourceId: requiredString(row, "resource_id"),
    runId: requiredString(row, "run_id"),
    kind: requiredString(row, "kind") as WorkflowInvocationResourceRecord["kind"],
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
    payload: jsonColumnRequired<JsonObject>(row, "payload_json"),
    at: requiredString(row, "at"),
  };
}

function worklistFromRow(
  row: SqlRow,
): WorkflowWorklistRecord {
  return {
    worklistId: requiredString(row, "worklist_id"),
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
    ) as WorkflowWorklistRecord["status"],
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

function worklistItemFromRow(
  row: SqlRow,
): WorkflowWorklistItemRecord {
  return {
    worklistId: requiredString(row, "worklist_id"),
    ordinal: requiredNumber(row, "ordinal"),
    key: requiredString(row, "item_key"),
    label: requiredString(row, "label"),
    status: requiredString(
      row,
      "status",
    ) as WorkflowWorklistItemRecord["status"],
    updatedAt: requiredString(row, "updated_at"),
    ...(optionalString(row, "ended_at")
      ? { endedAt: optionalString(row, "ended_at")! }
      : {}),
  };
}

function worklistState(
  worklist: WorkflowWorklistRecord,
  items: readonly WorkflowWorklistItemRecord[],
): WorkflowWorklistState {
  if (items.length !== worklist.itemCount) {
    throw corrupt(
      `Workflow worklist ${worklist.worklistId} has an invalid item count`,
    );
  }
  return {
    worklistId: worklist.worklistId,
    runId: worklist.runId,
    sourceSite: worklist.sourceSite,
    occurrence: worklist.occurrence,
    manifestHash: worklist.manifestHash,
    ...(worklist.title !== undefined ? { title: worklist.title } : {}),
    status: worklist.status,
    items: items.map(item => ({
      key: item.key,
      label: item.label,
      ordinal: item.ordinal,
      status: item.status,
      updatedAt: item.updatedAt,
      ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
    })),
    settledCount: worklist.settledCount,
    ...(worklist.activeOrdinal !== undefined
      ? { activeOrdinal: worklist.activeOrdinal }
      : {}),
    ...(worklist.nextOrdinal !== undefined
      ? { nextOrdinal: worklist.nextOrdinal }
      : {}),
    createdAt: worklist.createdAt,
    updatedAt: worklist.updatedAt,
    ...(worklist.endedAt !== undefined ? { endedAt: worklist.endedAt } : {}),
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
  const status = requiredString(
    row,
    "status",
  ) as WorkflowOperationRecord["status"];
  const result = requiredNumber(row, "result_present") === 1
    ? jsonColumnRequired<JsonValue>(row, "result_json")
    : undefined;
  const failure = status === "failed"
    ? jsonColumnRequired<JsonObject>(row, "failure_json")
    : undefined;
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
    status,
    ...(result !== undefined ? { result } : {}),
    ...(failure ? { failure } : {}),
    ...(optionalString(row, "previous_call_key")
      ? { previousCallKey: optionalString(row, "previous_call_key")! }
      : {}),
    ...(optionalString(row, "semantic_key")
      ? { semanticKey: optionalString(row, "semantic_key")! }
      : {}),
    ...(optionalString(row, "call_key") ? { callKey: optionalString(row, "call_key")! } : {}),
    ...(optionalString(row, "completion_authority")
      ? {
          completionAuthority: optionalString(
            row,
            "completion_authority",
          ) as NonNullable<WorkflowOperationRecord["completionAuthority"]>,
        }
      : {}),
    ...(optionalString(row, "replay_policy")
      ? {
          replayPolicy: optionalString(
            row,
            "replay_policy",
          ) as NonNullable<WorkflowOperationRecord["replayPolicy"]>,
        }
      : {}),
    ...(optionalString(row, "result_hash")
      ? { resultHash: optionalString(row, "result_hash")! }
      : {}),
    ...(optionalString(row, "checkpoint_id")
      ? { checkpointId: optionalString(row, "checkpoint_id")! }
      : {}),
    ...(optionalString(row, "replay_source_run_id")
      ? {
          replay: {
            sourceRunId: optionalString(row, "replay_source_run_id")!,
            sourceOperationId: requiredString(
              row,
              "replay_source_operation_id",
            ),
            sourceScopePath: requiredString(
              row,
              "replay_source_scope_path",
            ),
            sourceCursor: requiredNumber(row, "replay_source_cursor"),
            sourceCallKey: requiredString(
              row,
              "replay_source_call_key",
            ),
          },
        }
      : {}),
    ...(optionalString(row, "settlement_outcome")
      ? { settlement: effectSettlementFromOperationRow(row) }
      : {}),
    createdAt: requiredString(row, "created_at"),
    updatedAt: requiredString(row, "updated_at"),
    ...(optionalString(row, "ended_at") ? { endedAt: optionalString(row, "ended_at")! } : {}),
  };
}

function operationBoundaryFromRow(
  row: SqlRow,
): WorkflowOperationBoundaryRecord {
  const sourceRunId = optionalString(row, "replay_source_run_id");
  return {
    operationId: requiredString(row, "operation_id"),
    runId: requiredString(row, "run_id"),
    scopeId: requiredString(row, "scope_id"),
    cursor: requiredNumber(row, "cursor"),
    previousCallKey: requiredString(row, "previous_call_key"),
    semanticKey: requiredString(row, "semantic_key"),
    callKey: requiredString(row, "call_key"),
    outcome: requiredString(row, "status") === "completed"
      ? "success"
      : "failure",
    completionAuthority: requiredString(row, "completion_authority") as WorkflowOperationBoundaryRecord["completionAuthority"],
    replayPolicy: requiredString(row, "replay_policy") as WorkflowOperationBoundaryRecord["replayPolicy"],
    resultHash: requiredString(row, "result_hash"),
    ...(optionalString(row, "checkpoint_id") ? {
      checkpointId: optionalString(row, "checkpoint_id")!,
    } : {}),
    ...(sourceRunId ? {
      replay: {
        sourceRunId,
        sourceOperationId: requiredString(
          row,
          "replay_source_operation_id",
        ),
        sourceScopePath: requiredString(
          row,
          "replay_source_scope_path",
        ),
        sourceCursor: requiredNumber(row, "replay_source_cursor"),
        sourceCallKey: requiredString(row, "replay_source_call_key"),
      },
    } : {}),
    committedAt: requiredString(row, "ended_at"),
  };
}

function effectSettlementFromOperationRow(
  row: SqlRow,
): WorkflowEffectSettlementRecord {
  const outcome = requiredString(
    row,
    "settlement_outcome",
  ) as WorkflowEffectSettlementRecord["outcome"];
  return {
    operationId: requiredString(row, "operation_id"),
    runId: requiredString(row, "run_id"),
    semanticKey: requiredString(row, "settlement_semantic_key"),
    outcome,
    completionAuthority: requiredString(
      row,
      "settlement_completion_authority",
    ) as WorkflowEffectSettlementRecord["completionAuthority"],
    replayPolicy: requiredString(
      row,
      "settlement_replay_policy",
    ) as WorkflowEffectSettlementRecord["replayPolicy"],
    ...(outcome === "success"
      ? {
          result: jsonColumnRequired<JsonValue>(
            row,
            "result_json",
          ),
        }
      : {}),
    ...(outcome === "failure"
      ? {
          failure: jsonColumnRequired<JsonObject>(
            row,
            "failure_json",
          ),
        }
      : {}),
    settledAt: requiredString(row, "settled_at"),
  };
}

function effectProgressFromRow(
  row: SqlRow,
): WorkflowEffectProgressRecord {
  const message = optionalString(row, "message");
  const current = row.current === null || row.current === undefined
    ? undefined
    : requiredNumber(row, "current");
  const total = row.total === null || row.total === undefined
    ? undefined
    : requiredNumber(row, "total");
  const result: WorkflowEffectProgressRecord = {
    operationId: requiredString(row, "operation_id"),
    runId: requiredString(row, "run_id"),
    ...(message !== undefined ? { message } : {}),
    ...(current !== undefined ? { current } : {}),
    ...(total !== undefined ? { total } : {}),
    updatedAt: requiredString(row, "updated_at"),
  };
  assertIdentifier(
    result.operationId,
    "workflow effect progress operation id",
  );
  assertIdentifier(result.runId, "workflow effect progress run id");
  if (
    result.message !== undefined
    && sanitizeEffectProgressMessage(result.message) !== result.message
  ) {
    throw corrupt("Workflow effect progress message is corrupt");
  }
  if (result.current !== undefined) {
    assertNonNegativeInteger(
      result.current,
      "workflow effect progress current",
    );
  }
  if (result.total !== undefined) {
    assertNonNegativeInteger(
      result.total,
      "workflow effect progress total",
    );
  }
  if (
    result.current !== undefined
    && result.total !== undefined
    && result.current > result.total
  ) {
    throw corrupt("Workflow effect progress exceeds its total");
  }
  assertIsoDate(
    result.updatedAt,
    "workflow effect progress update time",
  );
  return result;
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
    evidenceBoundaryHash: requiredString(row, "evidence_boundary_hash"),
    checkpointId: requiredString(row, "checkpoint_id"),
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
    generationId: requiredString(row, "generation_id"),
    objectId: requiredString(row, "object_id"),
    ...(optionalString(row, "fork_checkpoint_id")
      ? { forkCheckpointId: optionalString(row, "fork_checkpoint_id")! }
      : {}),
    ...(optionalString(row, "current_checkpoint_id")
      ? {
          currentCheckpointId:
            optionalString(row, "current_checkpoint_id")!,
        }
      : {}),
    state: requiredString(row, "state") as WorkflowScopeWorkspaceRecord["state"],
    authorityHash: requiredString(row, "authority_hash"),
    createdAt: requiredString(row, "created_at"),
    updatedAt: requiredString(row, "updated_at"),
    recordHash: requiredString(row, "record_hash"),
  };
}

function workspaceReplacementFromRow(
  row: SqlRow,
): WorkflowWorkspaceReplacementRecord {
  return {
    replacementId: requiredString(row, "replacement_id"),
    runId: requiredString(row, "run_id"),
    scopeId: requiredString(row, "scope_id"),
    operationId: requiredString(row, "operation_id"),
    sourceCheckpointId: requiredString(row, "source_checkpoint_id"),
    targetCheckpointId: requiredString(row, "target_checkpoint_id"),
    oldGenerationId: requiredString(row, "old_generation_id"),
    oldObjectId: requiredString(row, "old_object_id"),
    oldAuthorityHash: requiredString(row, "old_authority_hash"),
    newGenerationId: requiredString(row, "new_generation_id"),
    newObjectId: requiredString(row, "new_object_id"),
    state: requiredString(row, "state") as
      WorkflowWorkspaceReplacementRecord["state"],
    createdAt: requiredString(row, "created_at"),
    updatedAt: requiredString(row, "updated_at"),
    recordHash: requiredString(row, "record_hash"),
  };
}

function replacementRecord(
  input: Omit<WorkflowWorkspaceReplacementRecord, "recordHash"> & {
    recordHash?: string;
  },
): WorkflowWorkspaceReplacementRecord {
  const { recordHash: _recordHash, ...body } = input;
  return {
    ...body,
    recordHash: stableHash({
      format: "pi-workflow-workspace-replacement-record",
      ...body,
    }),
  };
}

function workspaceGenerationFromRow(
  database: DatabaseSync,
  row: SqlRow,
): WorkflowWorkspaceGenerationRecord {
  const generationId = requiredString(row, "generation_id");
  const roots = (database.prepare(`
    SELECT * FROM workspace_generation_roots
    WHERE generation_id = ? ORDER BY ordinal
  `).all(generationId) as SqlRow[]).map(
    (root): WorkflowWorkspaceGenerationRootRecord => ({
      generationId,
      ordinal: requiredNumber(root, "ordinal"),
      semanticPath: requiredString(root, "semantic_path"),
      objectParent: requiredString(root, "object_parent"),
      projectRelative: requiredString(root, "project_relative"),
      inspection: jsonColumnRequired<JsonObject>(root, "inspection_json"),
      authorityHash: requiredString(root, "authority_hash"),
      rootHash: requiredString(root, "root_hash"),
    }),
  );
  return {
    generationId,
    runId: requiredString(row, "run_id"),
    scopeId: requiredString(row, "scope_id"),
    objectId: requiredString(row, "object_id"),
    storageName: requiredString(row, "storage_name"),
    ...(optionalString(row, "source_checkpoint_id")
      ? { sourceCheckpointId: optionalString(row, "source_checkpoint_id")! }
      : {}),
    state: requiredString(row, "state") as
      WorkflowWorkspaceGenerationRecord["state"],
    authorityHash: requiredString(row, "authority_hash"),
    lineageHash: requiredString(row, "lineage_hash"),
    generationAnchorHash: requiredString(
      row,
      "generation_anchor_hash",
    ),
    createdAt: requiredString(row, "created_at"),
    updatedAt: requiredString(row, "updated_at"),
    recordHash: requiredString(row, "record_hash"),
    roots,
  };
}

function workspaceGenerationRecord(
  input: Omit<WorkflowWorkspaceGenerationRecord, "recordHash"> & {
    recordHash?: string;
  },
): WorkflowWorkspaceGenerationRecord {
  const { recordHash: _recordHash, roots, ...body } = input;
  return {
    ...body,
    recordHash: stableHash({
      format: "pi-workflow-workspace-generation",
      ...body,
    }),
    roots,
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
    generationId: requiredString(row, "generation_id"),
    objectId: requiredString(row, "object_id"),
    stateHash: requiredString(row, "state_hash"),
    inventoryHash: requiredString(row, "inventory_hash"),
    changedPaths: jsonColumnRequired<string[]>(row, "changed_paths_json"),
    createdAt: requiredString(row, "created_at"),
    checkpointHash: requiredString(row, "checkpoint_hash"),
    roots,
  };
}

function physicalWorkspaceCheckpointImportFromRow(
  row: SqlRow,
): WorkflowPhysicalWorkspaceCheckpointImportRecord {
  return {
    checkpointId: requiredString(row, "checkpoint_id"),
    runId: requiredString(row, "run_id"),
    sourceRunId: requiredString(row, "source_run_id"),
    sourceCheckpointId: requiredString(row, "source_checkpoint_id"),
    sourceCheckpointHash: requiredString(row, "source_checkpoint_hash"),
    sourceOperationId: requiredString(row, "source_operation_id"),
    sourceScopePath: requiredString(row, "source_scope_path"),
    sourceRoots: jsonColumnRequired<JsonObject[]>(
      row,
      "source_roots_json",
    ) as unknown as WorkflowPhysicalWorkspaceCheckpointImportRootRecord[],
    importedAt: requiredString(row, "imported_at"),
    importHash: requiredString(row, "import_hash"),
  };
}

function normalizePhysicalWorkspaceCheckpointImport(
  input: Omit<
    WorkflowPhysicalWorkspaceCheckpointImportRecord,
    "importHash"
  >,
): WorkflowPhysicalWorkspaceCheckpointImportRecord {
  for (const [value, label] of [
    [input.checkpointId, "checkpoint import id"],
    [input.runId, "checkpoint import run id"],
    [input.sourceRunId, "checkpoint import source run id"],
    [input.sourceCheckpointId, "checkpoint import source id"],
    [input.sourceOperationId, "checkpoint import source operation id"],
  ] as const) {
    assertIdentifier(value, label);
  }
  assertHash(
    input.sourceCheckpointHash,
    "checkpoint import source hash",
  );
  assertScopePath(input.sourceScopePath);
  assertIsoDate(input.importedAt, "checkpoint import time");
  if (
    input.runId === input.sourceRunId
    || input.sourceRoots.length < 1
    || input.sourceRoots.length > 64
  ) {
    throw new TypeError("Physical checkpoint import changed run authority");
  }
  const sourceRoots = input.sourceRoots.map((root, ordinal) => {
    assertText(root.semanticPath, "checkpoint import semantic path", 4_096);
    assertHash(root.authorityHash, "checkpoint import authority hash");
    if (
      root.ordinal !== ordinal
      || !path.isAbsolute(root.objectPath)
      || path.resolve(root.objectPath) !== root.objectPath
    ) {
      throw new TypeError("Physical checkpoint import root is invalid");
    }
    canonicalJsonValue(root.inspection, jsonLimits());
    const body = {
      ordinal,
      semanticPath: root.semanticPath,
      objectPath: root.objectPath,
      inspection: structuredClone(root.inspection),
      authorityHash: root.authorityHash,
    };
    const normalized = {
      ...body,
      rootHash: stableHash({
        format: "pi-workflow-checkpoint-import-source-root",
        ...body,
      }),
    };
    if (root.rootHash !== normalized.rootHash) {
      throw new TypeError(
        "Physical checkpoint import source root changed identity",
      );
    }
    return normalized;
  });
  if (
    sourceRoots[0]?.semanticPath !== "."
    || new Set(sourceRoots.map(root => root.semanticPath)).size
      !== sourceRoots.length
  ) {
    throw new TypeError("Physical checkpoint import root set is invalid");
  }
  const body = {
    checkpointId: input.checkpointId,
    runId: input.runId,
    sourceRunId: input.sourceRunId,
    sourceCheckpointId: input.sourceCheckpointId,
    sourceCheckpointHash: input.sourceCheckpointHash,
    sourceOperationId: input.sourceOperationId,
    sourceScopePath: input.sourceScopePath,
    sourceRoots,
    importedAt: input.importedAt,
  };
  return {
    ...body,
    importHash: stableHash({
      format: "pi-workflow-checkpoint-import",
      ...body,
    }),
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
    ...(optionalString(row, "lane_terminal_key")
      ? {
          laneTerminalKey: optionalString(
            row,
            "lane_terminal_key",
          )!,
        }
      : {}),
    ...(optionalString(row, "lane_outcome")
      ? {
          laneOutcome: optionalString(
            row,
            "lane_outcome",
          ) as WorkflowWorkspaceEdgeRecord["laneOutcome"],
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
    ["storage policy", run.storagePolicyHash],
    ["policy", run.launch.policyHash],
  ] as const) assertHash(value, `workflow ${label} hash`);
  if (run.workflow.runtimeApiHash !== WORKFLOW_RUNTIME_API_HASH) {
    throw corrupt("Workflow run uses another runtime API hash");
  }
  if (run.storagePolicyHash !== WORKFLOW_STORAGE_POLICY_HASH) {
    throw corrupt("Workflow run uses another storage policy");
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
  if (resource.runId !== runId
    || resource.resourceId !== workflowResourceId(resource.inputPath, resource.bindingHash)
  ) {
    throw corrupt(`Workflow resource ${resource.inputPath} identity is corrupt`);
  }
  if (resource.kind === "measurement-profile") {
    const measurement = resource.resource as WorkflowMeasurementResourceBinding;
    if (
      measurement.identity.kind !== resource.kind
      || measurement.inputPath !== resource.inputPath
      || measurement.identity.selector !== resource.selector
      || measurement.identity.snapshotHash !== resource.snapshotHash
      || measurement.bindingHash !== resource.bindingHash
    ) {
      throw corrupt(`Workflow resource ${resource.inputPath} identity is corrupt`);
    }
    const { bindingHash, ...body } = measurement;
    if (stableHash(body) !== bindingHash) {
      throw corrupt(`Workflow resource ${resource.inputPath} binding hash is corrupt`);
    }
    return;
  }
  const manifest = resource.resource as JsonObject;
  let capsule;
  try {
    capsule = assertAgentResourceCapsuleManifest(manifest);
  } catch {
    throw corrupt(`Workflow capsule ${resource.inputPath} manifest is corrupt`);
  }
  if (
    resource.kind !== "agent-capsule"
    || capsule.capsuleHash !== resource.snapshotHash
    || resource.selector !== agentResourceCapsuleId(resource.snapshotHash)
    || resource.inputPath !== `/resources/${resource.selector}`
    || resource.bindingHash === resource.snapshotHash
  ) {
    throw corrupt(`Workflow capsule ${resource.inputPath} identity is corrupt`);
  }
}

function assertClaimInput(input: ClaimWorkflowOperationInput): void {
  assertPositiveRevision(input.expectedRevision);
  assertIdentifier(input.scopeId, "workflow operation scope id");
  assertNonNegativeInteger(input.cursor, "workflow operation cursor");
  if (input.cursor > 999_999) throw new TypeError("Workflow operation cursor exceeds path bound");
  if (!new Set<WorkflowOperationKind>([
    "parallel", "map", "agent", "command", "ask", "measure",
    "record-experiment",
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
    || !new Set(["immutable", "never"]).has(input.replayPolicy)) {
    throw new TypeError("Invalid workflow effect settlement policy");
  }
  if ((input.outcome === "success") !== Object.prototype.hasOwnProperty.call(input, "result")
    || (input.outcome === "failure") !== Object.prototype.hasOwnProperty.call(input, "failure")) {
    throw new TypeError("Workflow settlement requires exactly its success result or failure");
  }
  if (input.outcome === "failure" && input.replayPolicy !== "never") {
    throw new TypeError("Failed workflow settlements must never be replayable");
  }
  canonicalJsonValue(input.outcome === "success" ? input.result! : input.failure!, jsonLimits());
  assertIsoDate(input.at, "workflow effect settlement time");
}

function normalizeEffectProgressInput(
  value: WriteWorkflowEffectProgressInput,
): WriteWorkflowEffectProgressInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Workflow effect progress input is invalid");
  }
  const allowed = new Set([
    "at",
    "current",
    "message",
    "operationId",
    "total",
  ]);
  if (Object.keys(value).some(key => !allowed.has(key))) {
    throw new TypeError("Workflow effect progress input has unknown fields");
  }
  assertIdentifier(value.operationId, "workflow effect progress operation id");
  assertIsoDate(value.at, "workflow effect progress update time");
  if (value.message !== undefined && typeof value.message !== "string") {
    throw new TypeError("Workflow effect progress message is invalid");
  }
  if (value.current !== undefined) {
    assertNonNegativeInteger(
      value.current,
      "workflow effect progress current",
    );
  }
  if (value.total !== undefined) {
    assertNonNegativeInteger(
      value.total,
      "workflow effect progress total",
    );
  }
  if (
    value.current !== undefined
    && value.total !== undefined
    && value.current > value.total
  ) {
    throw new TypeError("Workflow effect progress exceeds its total");
  }
  const message = value.message === undefined
    ? undefined
    : sanitizeEffectProgressMessage(value.message);
  return {
    operationId: value.operationId,
    ...(message ? { message } : {}),
    ...(value.current !== undefined ? { current: value.current } : {}),
    ...(value.total !== undefined ? { total: value.total } : {}),
    at: value.at,
  };
}

function sanitizeEffectProgressMessage(value: string): string {
  let result = "";
  let scalars = 0;
  for (const scalar of value.trim()) {
    if (scalars >= WORKFLOW_EFFECT_PROGRESS_LIMITS.messageScalars) break;
    result += /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u
      .test(scalar)
      ? "�"
      : scalar;
    scalars++;
  }
  return result;
}

function sameEffectSettlement(
  current: WorkflowEffectSettlementRecord,
  input: SettleWorkflowEffectInput,
): boolean {
  return current.semanticKey === input.semanticKey
    && current.outcome === input.outcome
    && current.completionAuthority === input.completionAuthority
    && current.replayPolicy === input.replayPolicy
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
    || !new Set(["immutable", "never"]).has(input.replayPolicy)) {
    throw new TypeError("Invalid workflow call policy");
  }
  if ((input.outcome === "success") !== Object.prototype.hasOwnProperty.call(input, "result")
    || (input.outcome === "failure") !== Object.prototype.hasOwnProperty.call(input, "failure")) {
    throw new TypeError("Workflow call requires exactly its success result or failure");
  }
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
  if (!new Set(["parallel", "map"]).has(input.kind)) {
    throw new TypeError("Invalid workflow join kind");
  }
  assertHash(input.policyHash, "workflow structural policy hash");
  assertHash(input.joinKey, "workflow structural join key");
  if (!Array.isArray(input.outputOrder) || !Array.isArray(input.lanes)) throw new TypeError("Invalid workflow structural lanes");
  for (const key of input.outputOrder) assertLaneKey(key);
  for (const lane of input.lanes) {
    assertLaneKey(lane.laneKey);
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
  if (!new Set(["parallel", "map"]).has(input.kind)) {
    throw new TypeError("Invalid workflow failed join kind");
  }
  assertHash(input.policyHash, "workflow failed structural policy hash");
  assertHash(input.joinKey, "workflow failed structural join key");
  if (!Array.isArray(input.outputOrder) || !Array.isArray(input.lanes)) {
    throw new TypeError("Invalid workflow failed structural lanes");
  }
  for (const key of input.outputOrder) assertLaneKey(key);
  for (const lane of input.lanes) {
    assertLaneKey(lane.laneKey);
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
    if (!new Set(["parallel-branch", "map-item"]).has(spec.kind)) {
      throw new TypeError("Invalid workflow child scope kind");
    }
    if (spec.laneKey === undefined) {
      throw new TypeError("Concurrent child scope requires a lane key");
    }
    assertLaneKey(spec.laneKey);
    if (keys.has(spec.laneKey)) {
      throw new TypeError(`Duplicate workflow child lane ${spec.laneKey}`);
    }
    keys.add(spec.laneKey);
    assertHash(spec.seedKey, "workflow child scope seed");
  }
}

function assertChildKinds(
  ownerKind: WorkflowOperationKind,
  specs: readonly CreateWorkflowChildScopeSpec[],
): void {
  const expected = ownerKind === "parallel"
    ? "parallel-branch"
    : "map-item";
  if (specs.some((spec) => spec.kind !== expected)) {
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
  if (!new Set(["agent", "command"]).has(attempt.effect)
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
    "pause", "resume", "stop", "stop-effect", "ask-response",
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
  if (input.kind !== "ask") {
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
  if (input.ownerKind === "workspace"
    && (input.targetRole !== "workspace" || !input.sourceObjectId)) {
    throw new TypeError("Invalid Btrfs root workspace action identity");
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
  if (action.ownerKind === "workspace"
    && (action.targetRole !== "workspace" || !action.sourceObjectId)) {
    throw new TypeError("Invalid Btrfs root workspace action identity");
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

function assertSourceSite(value: string): void {
  if (typeof value !== "string" || !SOURCE_SITE.test(value)) throw new TypeError("Invalid workflow source site");
}

function assertDisplayTitle(value: string): void {
  if (typeof value !== "string" || !value.trim() || Array.from(value).length > 192
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError("Invalid workflow operation title");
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

function runStorageQuotaFromRow(
  row: SqlRow,
): WorkflowRunStorageQuotaRecord {
  const record: WorkflowRunStorageQuotaRecord = {
    runId: requiredString(row, "run_id"),
    filesystemUuid: requiredString(row, "filesystem_uuid"),
    metadataUuid: requiredString(row, "metadata_uuid"),
    qgroupId: requiredString(row, "qgroup_id"),
    policyHash: requiredString(row, "policy_hash"),
    maximumExclusiveBytes: requiredString(
      row,
      "maximum_exclusive_bytes",
    ),
    state: requiredString(row, "state") as
      WorkflowRunStorageQuotaRecord["state"],
    ...(optionalString(row, "status_flags")
      ? { statusFlags: optionalString(row, "status_flags")! }
      : {}),
    ...(optionalString(row, "referenced_bytes")
      ? { referencedBytes: optionalString(row, "referenced_bytes")! }
      : {}),
    ...(optionalString(row, "exclusive_bytes")
      ? { exclusiveBytes: optionalString(row, "exclusive_bytes")! }
      : {}),
    ...(optionalString(row, "receipt_hash")
      ? { receiptHash: optionalString(row, "receipt_hash")! }
      : {}),
    ...(optionalString(row, "observed_at")
      ? { observedAt: optionalString(row, "observed_at")! }
      : {}),
    updatedAt: requiredString(row, "updated_at"),
  };
  if (
    !BTRFS_UUID.test(record.filesystemUuid)
    || !BTRFS_UUID.test(record.metadataUuid)
    || !BTRFS_UNSIGNED.test(record.qgroupId)
    || !BTRFS_UNSIGNED.test(record.maximumExclusiveBytes)
    || record.policyHash !== WORKFLOW_STORAGE_POLICY_HASH
    || ![
      "pending",
      "active",
      "exceeded",
      "cleanup-pending",
      "removed",
    ].includes(record.state)
    || record.statusFlags !== undefined
      && !BTRFS_UNSIGNED.test(record.statusFlags)
    || record.referencedBytes !== undefined
      && !BTRFS_UNSIGNED.test(record.referencedBytes)
    || record.exclusiveBytes !== undefined
      && !BTRFS_UNSIGNED.test(record.exclusiveBytes)
  ) {
    throw corrupt("Workflow run storage quota changed authority");
  }
  if (record.receiptHash) {
    assertHash(record.receiptHash, "run storage quota receipt hash");
  }
  if (record.observedAt) {
    assertIsoDate(record.observedAt, "run storage quota observation time");
  }
  assertIsoDate(record.updatedAt, "run storage quota update time");
  return record;
}

function runStorageQuotaMemberFromRow(
  row: SqlRow,
): WorkflowRunStorageQuotaMemberRecord {
  const record: WorkflowRunStorageQuotaMemberRecord = {
    filesystemUuid: requiredString(row, "filesystem_uuid"),
    subvolumeId: requiredString(row, "subvolume_id"),
    subvolumeUuid: requiredString(row, "subvolume_uuid"),
    objectPath: requiredString(row, "object_path"),
    authorityHash: requiredString(row, "authority_hash"),
    state: requiredString(row, "state") as
      WorkflowRunStorageQuotaMemberRecord["state"],
    ...(optionalString(row, "assigned_at")
      ? { assignedAt: optionalString(row, "assigned_at")! }
      : {}),
    ...(optionalString(row, "retired_at")
      ? { retiredAt: optionalString(row, "retired_at")! }
      : {}),
  };
  if (
    !BTRFS_UUID.test(record.filesystemUuid)
    || !BTRFS_UUID.test(record.subvolumeUuid)
    || !BTRFS_UNSIGNED.test(record.subvolumeId)
    || !path.isAbsolute(record.objectPath)
    || !["pending", "assigned", "retired"].includes(record.state)
    || record.state === "assigned"
      && (!record.assignedAt || record.retiredAt)
    || record.state === "retired"
      && (!record.assignedAt || !record.retiredAt)
  ) {
    throw corrupt("Workflow run quota member changed authority");
  }
  assertHash(record.authorityHash, "quota member authority hash");
  if (record.assignedAt) {
    assertIsoDate(record.assignedAt, "quota member assignment time");
  }
  if (record.retiredAt) {
    assertIsoDate(record.retiredAt, "quota member retirement time");
  }
  return record;
}

function runStorageObservationFromRow(
  row: SqlRow,
): WorkflowRunStorageObservationRecord {
  const record: WorkflowRunStorageObservationRecord = {
    observationId: requiredString(row, "observation_id"),
    runId: requiredString(row, "run_id"),
    filesystemUuid: requiredString(row, "filesystem_uuid"),
    kind: requiredString(row, "kind") as
      WorkflowRunStorageObservationRecord["kind"],
    capacityBytes: requiredString(row, "capacity_bytes"),
    availableBytes: requiredString(row, "available_bytes"),
    requiredReserveBytes: requiredString(
      row,
      "required_reserve_bytes",
    ),
    ...(optionalString(row, "referenced_bytes")
      ? { referencedBytes: optionalString(row, "referenced_bytes")! }
      : {}),
    ...(optionalString(row, "exclusive_bytes")
      ? { exclusiveBytes: optionalString(row, "exclusive_bytes")! }
      : {}),
    observationHash: requiredString(row, "observation_hash"),
    observedAt: requiredString(row, "observed_at"),
  };
  if (
    !/^storage_observation_[a-f0-9]{32}$/u.test(record.observationId)
    || !BTRFS_UUID.test(record.filesystemUuid)
    || ![
      "admission",
      "mutation",
      "checkpoint",
      "exceeded",
      "cleanup",
    ].includes(record.kind)
    || ![
      record.capacityBytes,
      record.availableBytes,
      record.requiredReserveBytes,
      record.referencedBytes,
      record.exclusiveBytes,
    ].filter((value): value is string => value !== undefined)
      .every(value => BTRFS_UNSIGNED.test(value))
    || BigInt(record.availableBytes) > BigInt(record.capacityBytes)
  ) {
    throw corrupt("Workflow storage observation changed authority");
  }
  assertIdentifier(record.runId, "storage observation run id");
  assertHash(record.observationHash, "storage observation hash");
  assertIsoDate(record.observedAt, "storage observation time");
  const body = {
    runId: record.runId,
    filesystemUuid: record.filesystemUuid,
    kind: record.kind,
    capacityBytes: record.capacityBytes,
    availableBytes: record.availableBytes,
    requiredReserveBytes: record.requiredReserveBytes,
    ...(record.referencedBytes
      ? { referencedBytes: record.referencedBytes }
      : {}),
    ...(record.exclusiveBytes
      ? { exclusiveBytes: record.exclusiveBytes }
      : {}),
    observedAt: record.observedAt,
  };
  if (
    record.observationHash !== stableHash({
      format: "pi-workflow-run-storage-observation",
      ...body,
    })
    || record.observationId
      !== `storage_observation_${record.observationHash.slice(7, 39)}`
  ) {
    throw corrupt("Workflow storage observation changed hash");
  }
  return record;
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

function readAgentEvidenceBoundaryIdentity(
  databasePath: string,
  operationId: string,
): {
  hash: string;
  instructionHash: string;
  outputSchemaHash: string;
  finishSchemaHash: string;
  outputHash: string;
  handoffHash: string;
} {
  const target = path.join(
    path.dirname(path.resolve(databasePath)),
    "evidence",
    "agents",
    operationId,
    "boundary.json",
  );
  let status: fs.Stats;
  let source: string;
  try {
    status = fs.lstatSync(target);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.size < 2
      || status.size > 16 * 1024 * 1024
    ) {
      throw new Error("unsafe file");
    }
    source = fs.readFileSync(target, "utf8");
  } catch (error) {
    throw corrupt(
      `Agent evidence boundary ${operationId} is unavailable: ${
        errorMessage(error)
      }`,
    );
  }
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(source) as Record<string, unknown>;
  } catch {
    throw corrupt(`Agent evidence boundary ${operationId} is invalid JSON`);
  }
  const { hash, ...body } = value;
  const fields = [
    "instructionHash",
    "outputSchemaHash",
    "finishSchemaHash",
    "outputHash",
    "handoffHash",
  ] as const;
  const files = body.files;
  if (
    source !== `${stableJson(value)}\n`
    || body.format !== "pi-workflow-agent-evidence-boundary"
    || body.formatVersion !== 1
    || typeof hash !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(hash)
    || hash !== stableHash(body)
    || !Array.isArray(files)
    || files.length < 11
    || files.length > 2_048
    || fields.some(field =>
      typeof body[field] !== "string"
      || !/^sha256:[a-f0-9]{64}$/u.test(body[field] as string))
  ) {
    throw corrupt(`Agent evidence boundary ${operationId} is invalid`);
  }
  const evidenceRoot = path.dirname(target);
  let previousPath = "";
  let totalBytes = 0;
  let noteBytes = 0;
  const evidencePaths = new Set<string>();
  for (const entry of files) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw corrupt(`Agent evidence boundary ${operationId} has invalid files`);
    }
    const file = entry as Record<string, unknown>;
    if (
      Object.keys(file).sort().join(",") !== "bytes,hash,path"
      || typeof file.path !== "string"
      || !file.path
      || path.isAbsolute(file.path)
      || file.path.split("/").some(component =>
        !component || component === "." || component === "..")
      || file.path <= previousPath
      || file.path === "boundary.json"
      || file.path === "incoming"
      || file.path.startsWith("incoming/")
      || typeof file.bytes !== "number"
      || !Number.isSafeInteger(file.bytes)
      || file.bytes < 0
      || file.bytes > (
        file.path.startsWith("current/notes/")
          ? 16 * 1024 * 1024
          : 64 * 1024 * 1024
      )
      || typeof file.hash !== "string"
      || !/^sha256:[a-f0-9]{64}$/u.test(file.hash)
    ) {
      throw corrupt(`Agent evidence boundary ${operationId} has invalid files`);
    }
    previousPath = file.path;
    evidencePaths.add(file.path);
    totalBytes += file.bytes;
    if (file.path.startsWith("current/notes/")) {
      noteBytes += file.bytes;
    }
    if (
      totalBytes > 192 * 1024 * 1024
      || noteBytes > 64 * 1024 * 1024
    ) {
      throw corrupt(
        `Agent evidence boundary ${operationId} exceeds its byte bound`,
      );
    }
    const filePath = path.resolve(evidenceRoot, ...file.path.split("/"));
    if (!filePath.startsWith(`${evidenceRoot}${path.sep}`)) {
      throw corrupt(`Agent evidence boundary ${operationId} escapes storage`);
    }
    let fileStatus: fs.Stats;
    let bytes: Buffer;
    try {
      fileStatus = fs.lstatSync(filePath);
      bytes = fs.readFileSync(filePath);
    } catch (error) {
      throw corrupt(
        `Agent evidence boundary ${operationId} lost ${file.path}: ${
          errorMessage(error)
        }`,
      );
    }
    if (
      !fileStatus.isFile()
      || fileStatus.isSymbolicLink()
      || fileStatus.size !== file.bytes
      || bytes.length !== file.bytes
      || sha256(bytes) !== file.hash
    ) {
      throw corrupt(
        `Agent evidence boundary ${operationId} changed ${file.path}`,
      );
    }
  }
  for (const required of [
    "activities.json",
    "artifacts/index.json",
    "checkpoint.json",
    "current/instruction.md",
    "current/invocation.json",
    "handoff.md",
    "index.json",
    "resources.json",
    "result.json",
    "tools/index.json",
    "transcript.jsonl",
  ]) {
    if (!evidencePaths.has(required)) {
      throw corrupt(
        `Agent evidence boundary ${operationId} omits ${required}`,
      );
    }
  }
  return {
    hash,
    instructionHash: body.instructionHash as string,
    outputSchemaHash: body.outputSchemaHash as string,
    finishSchemaHash: body.finishSchemaHash as string,
    outputHash: body.outputHash as string,
    handoffHash: body.handoffHash as string,
  };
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
