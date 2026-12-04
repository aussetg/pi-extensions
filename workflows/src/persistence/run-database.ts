import fs from "node:fs";
import path from "node:path";
import { Ajv } from "ajv";
import { compileSynchronousSchema } from "../utils/synchronous-schema.js";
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
import { assertAgentCheckpoint, type AgentCheckpoint } from "../evidence/agent-checkpoint.js";
import { privateMeasurementAssociation } from "../evidence/private-measurement.js";
import type { WorkflowAgentCompletionRecord, WorkflowRunCompletionIntent } from "./run-database-types.js";
import { agentFinalizationReason } from "../runtime/agent-finalization-wait.js";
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
  WORKFLOW_RUN_DATABASE_BUSY_TIMEOUT_MS,
  WORKFLOW_RUN_DATABASE_FORMAT_VERSION,
  WORKFLOW_RUN_DATABASE_SQL,
} from "./run-database-schema.js";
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

function completionAuthorityHash(run: WorkflowRunRecord): string {
  return stableHash({
    runId: run.runId, workflow: run.workflow, invocationHash: run.invocationHash,
    resourcesHash: run.resourcesHash, projectBindingHash: run.projectBindingHash,
    staticResourcesHash: run.staticResourcesHash, routeSnapshotHash: run.routeSnapshotHash,
    contextIdentityHash: run.contextIdentityHash, storagePolicyHash: run.storagePolicyHash,
    launch: run.launch, origin: run.origin, capabilities: run.capabilities, safety: run.safety,
  });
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
    /** A relocated validation database still refers to the held original run. */
    readonly evidenceRunRoot: string = path.dirname(databasePath),
  ) {}

  static open(
    databasePathInput: string,
    options: WorkflowRunDatabaseOpenOptions & { evidenceRunRoot?: string } = {},
  ): WorkflowRunDatabaseReader {
    const databasePath = path.resolve(databasePathInput);
    if (options.evidenceRunRoot !== undefined && !path.isAbsolute(options.evidenceRunRoot)) {
      throw new TypeError("Workflow evidence run root must be absolute");
    }
    const database = openConnection(databasePath, true, options);
    const reader = new WorkflowRunDatabaseReader(database, databasePath, options.evidenceRunRoot);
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

  readCompletionIntent(): WorkflowRunCompletionIntent | undefined {
    this.assertOpen();
    const row = this.database.prepare("SELECT * FROM run_completion_intents WHERE singleton = 1")
      .get() as SqlRow | undefined;
    if (!row) return undefined;
    const value = jsonColumnRequired<JsonValue>(row, "record_json") as unknown as WorkflowRunCompletionIntent;
    const run = this.readRun();
    const body = {
      runId: run.runId, rootScopeId: run.rootScopeId,
      authorityHash: completionAuthorityHash(run),
      terminalKey: value.terminalKey, result: canonicalJsonValue(value.result, jsonLimits()),
      recordedAt: value.recordedAt,
    };
    assertHash(body.terminalKey, "completion terminal key");
    assertIsoDate(body.recordedAt, "completion intent time");
    const intent = { ...body, intentHash: stableHash(body) };
    if (requiredString(row, "run_id") !== run.runId
      || requiredString(row, "record_hash") !== intent.intentHash
      || stableJson(value) !== stableJson(intent)) {
      throw corrupt("Workflow completion intent changed authority");
    }
    const root = this.readScope(run.rootScopeId);
    if (!root || body.terminalKey !== this.expectedPreviousCallKey(root)
      || (root.status === "completed" && root.terminalKey !== body.terminalKey)
      || (run.status === "completed" && (run.rootTerminalKey !== body.terminalKey
        || stableJson(run.result) !== stableJson(body.result)))) {
      throw corrupt("Workflow completion intent changed its terminal result");
    }
    this.assertCompletionQuiescence();
    return intent;
  }

  protected assertCompletionQuiescence(): void {
    const run = this.readRun();
    const live = requiredNumber(this.database.prepare(`
      SELECT
        (SELECT count(*) FROM scopes WHERE status = 'active' AND scope_id <> ?)
        + (SELECT count(*) FROM operations operation JOIN scopes scope ON scope.scope_id = operation.scope_id
          WHERE operation.status IN ('running', 'waiting', 'stopped')
            OR (operation.status = 'cancelled' AND scope.status <> 'cancelled'))
        + (SELECT count(*) FROM attempts WHERE status IN ('running', 'waiting'))
        + (SELECT count(*) FROM worklist_groups WHERE status = 'active') AS value
    `).get(run.rootScopeId) as SqlRow, "value");
    if (live !== 0) throw state("Workflow completion intent has unsettled semantic work");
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

  readAgentCompletion(operationId: string): WorkflowAgentCompletionRecord | undefined {
    this.assertOpen();
    assertIdentifier(operationId, "agent completion operation id");
    const row = this.database.prepare("SELECT * FROM agent_completions WHERE operation_id = ?")
      .get(operationId) as SqlRow | undefined;
    if (!row) return undefined;
    const value = JSON.parse(requiredString(row, "record_json")) as WorkflowAgentCompletionRecord;
    if (stableHash(value) !== requiredString(row, "record_hash")
      || value.operationId !== operationId || value.attemptId !== requiredString(row, "attempt_id")
      || value.executionId !== requiredString(row, "execution_id")
      || (value.finalization !== undefined && value.finalization !== "scope-local")) {
      throw corrupt("Agent completion changed identity");
    }
    return value;
  }

  hasAgentCompletion(): boolean {
    this.assertOpen();
    return this.database.prepare("SELECT 1 FROM agent_completions LIMIT 1").get() !== undefined;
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
    for (const row of this.database.prepare("SELECT operation_id FROM agent_completions").all() as SqlRow[]) {
      const completion = this.readAgentCompletion(requiredString(row, "operation_id"))!;
      const operation = this.readOperation(completion.operationId);
      const attempt = this.readAttempt(completion.attemptId);
      const artifact = this.readArtifact(completion.sessionArtifactDigest);
      const handoff = this.readAgentHandoff(completion.operationId);
      const continuing = attempt?.status === "completed" && !!handoff;
      const scoped = completion.finalization === "scope-local";
      const settlement = this.readEffectSettlement(completion.operationId);
      if (completion.runId !== run.runId || !operation || operation.kind !== "agent"
        || !attempt || attempt.operationId !== operation.operationId || attempt.executionId !== completion.executionId
        || !artifact || artifact.kind !== "agent-session"
        || (handoff && (handoff.attemptId !== completion.attemptId
          || handoff.executionId !== completion.executionId
          || handoff.toolCallId !== completion.finish.toolCallId
          || handoff.outputHash !== stableHash(completion.finish.value ?? null)
          || handoff.handoff !== completion.finish.handoff
          || handoff.outputSchemaHash !== completion.finish.outputSchemaHash
          || handoff.finishSchemaHash !== completion.finish.schemaHash))
        || (scoped
          ? (!["running", "paused", "waiting", "completed", "failed", "stopped"].includes(run.status)
            || !["running", "completed", "failed", "stopped", "cancelled"].includes(attempt.status)
            || (attempt.status === "running" && (operation.status !== "running" || !!settlement))
            || (attempt.status === "completed" && !handoff)
            || (operation.status === "completed" && (!continuing || settlement?.outcome !== "success"))
            || (attempt.status !== "completed" && !!settlement && settlement.outcome !== "failure"))
          : continuing
          ? (!["running", "paused", "completed", "failed", "stopped", "waiting"].includes(run.status)
            || (run.status === "waiting" && (operation.status !== "completed"
              || !this.readEffectSettlement(operation.operationId)
              || run.currentOperationId === operation.operationId)))
          : (this.readEffectSettlement(operation.operationId)
            || !["waiting", "failed", "stopped"].includes(run.status)
            || (run.status === "waiting" && (operation.status !== "waiting" || attempt.status !== "waiting"
              || run.currentOperationId !== operation.operationId
              || run.reason?.operationId !== operation.operationId
              || run.reason?.code !== "agent-awaiting-finalization"))))) {
        throw corrupt("SDK completion differs from its pending semantic execution");
      }
    }
    const interactions = (this.database.prepare(
      "SELECT * FROM human_interactions ORDER BY requested_at, interaction_id",
    ).all() as SqlRow[]).map(humanInteractionFromRow);
    for (const interaction of interactions) {
      const operation = this.readOperation(interaction.operationId);
      if (interaction.runId !== run.runId || !operation || operation.kind !== interaction.kind
        || interaction.challengeHash !== stableHash(interaction.request)) {
        throw corrupt(`Workflow human interaction ${interaction.interactionId} is corrupt`);
      }
      if (interaction.status === "waiting"
        && ((run.status !== "waiting" && run.status !== "paused") || operation.status !== "waiting")) {
        throw corrupt(`Workflow waiting interaction ${interaction.interactionId} differs from run state`);
      }
      if (interaction.status === "cancelled"
        && (!interaction.resolvedAt || interaction.response !== undefined
          || !["cancelled", "failed", "stopped"].includes(operation.status))) {
        throw corrupt(`Workflow cancelled interaction ${interaction.interactionId} differs from its terminal operation`);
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
    this.readCompletionIntent();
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
      if (operation.kind === "measure" && operation.result && typeof operation.result === "object"
        && !Array.isArray(operation.result) && typeof operation.result.artifactDigest === "string") {
        const artifact = this.readArtifact(operation.result.artifactDigest);
        if (artifact?.metadata.privateMeasurement !== undefined) {
          const association = privateMeasurementAssociation(operation.result);
          if (artifact.kind !== "proposal-measurement" || operation.checkpointId
            || association.operationId !== operation.operationId || association.scopeId !== operation.scopeId
            || stableJson(association) !== stableJson(artifact.metadata.privateMeasurement)) {
            throw corrupt("Private measurement changed its semantic checkpoint association");
          }
        }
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
      ) {
        throw corrupt(
          `Agent handoff ${handoff.operationId} changed authority`,
        );
      }
      const evidence = readAgentEvidenceBoundaryIdentity(
        this.evidenceRunRoot,
        handoff.operationId,
      );
      if (
        evidence.hash !== handoff.evidenceBoundaryHash
        || evidence.checkpoint.checkpointId !== handoff.checkpointId
        || evidence.checkpoint.runId !== handoff.runId
        || evidence.checkpoint.operationId !== handoff.operationId
        || evidence.checkpoint.attemptId !== handoff.attemptId
        || evidence.checkpoint.executionId !== handoff.executionId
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
      this.evidenceRunRoot,
      input.operationId,
    );
    if (
      evidence.hash !== input.evidenceBoundaryHash
      || evidence.checkpoint.checkpointId !== input.checkpointId
      || evidence.checkpoint.runId !== run.runId
      || evidence.checkpoint.operationId !== input.operationId
      || evidence.checkpoint.attemptId !== input.attemptId
      || evidence.checkpoint.executionId !== input.executionId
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

  recordAgentCompletion(input: WorkflowAgentCompletionRecord): WorkflowAgentCompletionRecord {
    canonicalJsonValue(input, jsonLimits());
    for (const id of [input.runId, input.operationId, input.attemptId, input.executionId]) {
      assertIdentifier(id, "agent completion identity");
    }
    assertHash(input.inputIndexHash, "agent completion input index");
    assertHash(input.sessionArtifactDigest, "agent completion session");
    assertIsoDate(input.recordedAt, "agent completion time");
    if (!input.finish || !isAgentToolCallId(input.finish.toolCallId)
      || typeof input.transcriptComplete !== "boolean"
      || (input.finalization !== undefined && input.finalization !== "scope-local")) throw new TypeError("Invalid SDK completion");
    const existing = this.readAgentCompletion(input.operationId);
    if (existing) {
      if (stableJson(existing) !== stableJson(input)) throw state("Agent completion changed on replay");
      return existing;
    }
    this.mutate(this.readRun().revision, {
      type: "agent-awaiting-finalization", operationId: input.operationId,
      payload: { attemptId: input.attemptId, executionId: input.executionId }, at: input.recordedAt,
    }, (run, nextRevision) => {
      const operation = this.requireOperation(input.operationId);
      const attempt = this.readAttempt(input.attemptId);
      const session = this.readArtifact(input.sessionArtifactDigest);
      if (run.status !== "running" || run.runId !== input.runId
        || operation.kind !== "agent" || operation.status !== "running"
        || !attempt || attempt.status !== "running" || attempt.effect !== "agent"
        || attempt.operationId !== operation.operationId || attempt.executionId !== input.executionId
        || !session || session.kind !== "agent-session"
        || this.readAgentHandoff(input.operationId) || this.readEffectSettlement(input.operationId)) {
        throw state("SDK completion requires its own unsettled running agent and stored session");
      }
      this.database.prepare(`
        INSERT INTO agent_completions(operation_id, attempt_id, execution_id, record_json, record_hash)
        VALUES (?, ?, ?, ?, ?)
      `).run(input.operationId, input.attemptId, input.executionId,
        json(canonicalJsonValue(input, jsonLimits())), stableHash(input));
      if (input.finalization === "scope-local") {
        // The independent SDK has drained; its live unprivileged coordinator
        // will finalize this operation. Siblings keep running. A saved record
        // cannot restart the SDK or reconstruct that coordinator's live lease.
        assertOneChange(this.database.prepare(`
          UPDATE attempts SET usage_json = ?, resources_json = ?, updated_at = ?
          WHERE attempt_id = ? AND status = 'running'
        `).run(json(input.usage), input.resources ? json(input.resources) : null,
          input.recordedAt, input.attemptId), "scope-local agent completion");
        assertOneChange(this.database.prepare(`
          UPDATE runs SET revision = ?, updated_at = ?
          WHERE singleton = 1 AND revision = ? AND status = 'running'
        `).run(nextRevision, input.recordedAt, run.revision), "scope-local run progress");
        return {};
      }
      assertOneChange(this.database.prepare(`
        UPDATE operations SET status = 'waiting', updated_at = ?
        WHERE operation_id = ? AND status = 'running'
      `).run(input.recordedAt, input.operationId), "agent awaiting finalization");
      assertOneChange(this.database.prepare(`
        UPDATE attempts SET status = 'waiting', usage_json = ?, resources_json = ?, updated_at = ?
        WHERE attempt_id = ? AND status = 'running'
      `).run(json(input.usage), input.resources ? json(input.resources) : null,
        input.recordedAt, input.attemptId), "agent attempt awaiting finalization");
      assertOneChange(this.database.prepare(`
        UPDATE runs SET status = 'waiting', reason_json = ?, current_operation_id = ?,
          revision = ?, updated_at = ? WHERE singleton = 1 AND revision = ?
      `).run(json(agentFinalizationReason(input.operationId)), input.operationId,
        nextRevision, input.recordedAt, run.revision), "run awaiting agent finalization");
      return {};
    });
    return this.readAgentCompletion(input.operationId)!;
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
      this.database.exec("SAVEPOINT control_application");
      try {
        this.applyControlRequest(run, request, nextRevision, at);
        this.database.exec("RELEASE control_application");
      } catch (error) {
        this.database.exec("ROLLBACK TO control_application");
        this.database.exec("RELEASE control_application");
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

  recordCompletionIntent(input: { terminalKey: string; result: JsonValue; at: string }): WorkflowRunCompletionIntent {
    assertHash(input.terminalKey, "completion terminal key");
    assertIsoDate(input.at, "completion intent time");
    const result = canonicalJsonValue(input.result, jsonLimits());
    const existing = this.readCompletionIntent();
    if (existing) {
      if (existing.terminalKey !== input.terminalKey || stableJson(existing.result) !== stableJson(result)) {
        throw state("Workflow completion intent changed on retry");
      }
      return existing;
    }
    this.mutate(this.readRun().revision, {
      type: "run-completion-intent", payload: {}, at: input.at,
    }, (run, nextRevision) => {
      const root = this.readScope(run.rootScopeId);
      if (run.status !== "running" || root?.status !== "active"
        || input.terminalKey !== this.expectedPreviousCallKey(root)) {
        throw state("Workflow completion intent requires the exact active root terminal key");
      }
      this.assertCompletionQuiescence();
      const body = { runId: run.runId, rootScopeId: run.rootScopeId,
        authorityHash: completionAuthorityHash(run), terminalKey: input.terminalKey,
        result, recordedAt: input.at };
      const intent = { ...body, intentHash: stableHash(body) };
      this.database.prepare(`
        INSERT INTO run_completion_intents(singleton, run_id, record_json, record_hash) VALUES (1, ?, ?, ?)
      `).run(run.runId, json(intent), intent.intentHash);
      this.setRunRevisionOnly(run.revision, nextRevision, input.at);
      return { intentHash: intent.intentHash };
    });
    return this.readCompletionIntent()!;
  }

  transitionRun(expectedRevision: number, input: TransitionWorkflowRunInput): WorkflowRunRecord {
    assertRunTransitionInput(input);
    this.mutate(expectedRevision, {
      type: `run-${input.status}`,
      payload: input.reason ? { reason: input.reason } : {},
      at: input.at,
    }, (run, nextRevision) => {
      const pendingCompletion = this.database.prepare(`
        SELECT 1 FROM agent_completions c JOIN attempts a ON a.attempt_id = c.attempt_id
        LEFT JOIN agent_handoffs h ON h.operation_id = c.operation_id
        WHERE a.status <> 'completed' OR h.operation_id IS NULL LIMIT 1
      `).get();
      if (pendingCompletion && input.status !== "failed" && input.status !== "stopped") {
        throw state("Agent completion requires a private finalizer, not run restart");
      }
      assertRunTransition(run.status, input.status);
      let eventPayload: JsonObject = input.reason ? { reason: input.reason } : {};
      if (input.status === "completed") {
        const intent = this.readCompletionIntent();
        if (intent && (intent.terminalKey !== input.rootTerminalKey
          || stableJson(intent.result) !== stableJson(input.result ?? null))) {
          throw state("Workflow completion differs from its durable intent");
        }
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
      if (this.readCompletionIntent()) throw state("Workflow completion intent fences new worklists");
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
      if (this.readCompletionIntent()) throw state("Workflow completion intent fences new operations");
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
    if (this.readAgentCompletion(attempt.operationId)) throw state("Finished SDK execution cannot restart");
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
      const completion = this.readAgentCompletion(attempt.operationId);
      if (completion) {
        if (completion.finalization !== "scope-local" || run.status !== "running"
          || attempt.status !== "running" || completion.attemptId !== attempt.attemptId
          || completion.executionId !== attempt.executionId) {
          throw state("Agent attempt requires private finalization");
        }
        if (input.status === "completed") {
          const handoff = this.readAgentHandoff(attempt.operationId);
          if (!handoff || !completion.transcriptComplete
            || handoff.attemptId !== attempt.attemptId || handoff.executionId !== attempt.executionId
            || handoff.toolCallId !== completion.finish.toolCallId
            || handoff.outputHash !== stableHash(completion.finish.value ?? null)
            || handoff.handoff !== completion.finish.handoff
            || handoff.outputSchemaHash !== completion.finish.outputSchemaHash
            || handoff.finishSchemaHash !== completion.finish.schemaHash) {
            throw state("Scoped agent attempt lacks its finalized handoff");
          }
          const boundary = readAgentEvidenceBoundaryIdentity(this.evidenceRunRoot, attempt.operationId);
          if (boundary.hash !== handoff.evidenceBoundaryHash
            || boundary.checkpoint.checkpointId !== handoff.checkpointId) {
            throw state("Scoped agent handoff changed captured evidence");
          }
        }
      }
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
            operation.kind === "agent"
              ? "Agent completion lacks its private checkpoint association"
              : "Measurement completion lacks its physical checkpoint",
          );
        }
        if (agentHandoff) {
          const privateCheckpoint = assertAgentCheckpoint(checkpoint);
          const boundary = readAgentEvidenceBoundaryIdentity(this.evidenceRunRoot, operation.operationId);
          if (stableJson(privateCheckpoint) !== stableJson(boundary.checkpoint)
            || privateCheckpoint.checkpointId !== agentHandoff.checkpointId
            || privateCheckpoint.runId !== operation.runId
            || privateCheckpoint.operationId !== operation.operationId
            || privateCheckpoint.attemptId !== agentHandoff.attemptId
            || privateCheckpoint.executionId !== agentHandoff.executionId) {
            throw state("Agent completion changed its private checkpoint association");
          }
          // Agent evidence is not a legacy physical workspace checkpoint.
          // Do not populate operations.checkpoint_id's physical foreign key.
          checkpointId = undefined;
        } else if (operation.kind === "measure"
          && typeof (result as JsonObject).artifactDigest === "string"
          && this.readArtifact((result as JsonObject).artifactDigest as string)?.metadata.privateMeasurement !== undefined) {
          // This is a private semantic association, not a reconstructed legacy
          // physical checkpoint or permission to restore/accept a tree. The
          // live owner independently holds the actual measured object.
          const artifact = this.readArtifact((result as JsonObject).artifactDigest as string)!;
          const association = artifact.metadata.privateMeasurement;
          if (artifact.kind !== "proposal-measurement" || !checkpoint || typeof checkpoint !== "object"
            || Array.isArray(checkpoint)
            || (checkpoint as JsonObject).operationId !== operation.operationId
            || (checkpoint as JsonObject).scopeId !== operation.scopeId
            || stableJson(association) !== stableJson(privateMeasurementAssociation(result))) {
            throw state("Measurement completion changed its private checkpoint association");
          }
          checkpointId = undefined;
        } else if (checkpoint !== undefined) {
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
      if (this.hasAgentCompletion()) throw state("Agent completion requires a private finalizer, not run restart");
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
    const operation = this.requireOperation(interaction.operationId);
    if ((run.status !== "waiting" && run.status !== "paused")
      || operation.status !== "waiting") {
      throw state("Workflow human response requires a waiting operation in an active run");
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
      validate = compileSynchronousSchema(new Ajv({ strict: true, allErrors: true }), responseSchema as JsonSchema);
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
      UPDATE human_interactions SET status = 'cancelled', resolved_at = ?
      WHERE run_id = ? AND status = 'waiting'
    `).run(at, runId);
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
      launch_authority, launch_origin_kind, launch_mode, launch_session_id, launch_project_root, launch_branch_anchor,
      launch_schedule_id, launch_schedule_definition_hash, launch_occurrence_id,
      launch_triggered_at, launch_nominal_trigger_at,
      exposure, policy_hash, project_trusted, status,
      safety_concurrency, safety_maximum_agent_launches, safety_memory_bytes, safety_tasks,
      safety_cpu_quota_percent, safety_cpu_weight, safety_output_bytes, safety_command_timeout_ms,
      safety_run_wall_clock_ms, safety_agent_wall_clock_ms, safety_inference_requests_per_agent,
      safety_inference_cost_stop_cents, safety_inference_timeout_ms,
      root_scope_id, result_present, created_at, updated_at
    ) VALUES (
      1, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?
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
    origin.kind === "interactive" ? origin.branchAnchor ?? null : null,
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
    options.safety.runWallClockMs,
    options.safety.agentWallClockMs,
    options.safety.inferenceRequestsPerAgent,
    options.safety.inferenceCostStopCents,
    options.safety.inferenceTimeoutMs,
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
      ...(optionalString(row, "launch_branch_anchor") ? { branchAnchor: requiredString(row, "launch_branch_anchor") } : {}),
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
    runWallClockMs: requiredNumber(row, "safety_run_wall_clock_ms"),
    agentWallClockMs: requiredNumber(row, "safety_agent_wall_clock_ms"),
    inferenceRequestsPerAgent: requiredNumber(row, "safety_inference_requests_per_agent"),
    inferenceCostStopCents: requiredNumber(row, "safety_inference_cost_stop_cents"),
    inferenceTimeoutMs: requiredNumber(row, "safety_inference_timeout_ms"),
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
  evidenceRunRoot: string,
  operationId: string,
): {
  hash: string;
  instructionHash: string;
  outputSchemaHash: string;
  finishSchemaHash: string;
  outputHash: string;
  handoffHash: string;
  checkpoint: AgentCheckpoint;
} {
  const target = path.join(
    evidenceRunRoot,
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
    || body.formatVersion !== 2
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
  const checkpointFile = path.join(evidenceRoot, "checkpoint.json");
  if (fs.statSync(checkpointFile).size > 65_536) throw corrupt("Private agent checkpoint evidence exceeds bound");
  const checkpointEvidence = JSON.parse(fs.readFileSync(checkpointFile, "utf8"));
  if (checkpointEvidence.format !== "pi-workflow-agent-checkpoint-evidence"
    || checkpointEvidence.formatVersion !== 2) throw corrupt("Invalid private agent checkpoint evidence");
  const checkpoint = assertAgentCheckpoint(checkpointEvidence.checkpoint);
  if (checkpoint.runId !== body.runId || checkpoint.operationId !== operationId
    || checkpoint.operationId !== body.operationId || checkpoint.attemptId !== body.attemptId
    || checkpoint.executionId !== body.executionId || checkpoint.checkpointId !== body.checkpointId
    || checkpoint.checkpointHash !== body.checkpointHash) {
    throw corrupt("Agent evidence changed private checkpoint association");
  }
  return {
    hash,
    checkpoint,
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
