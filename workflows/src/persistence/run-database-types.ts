import type { WorkflowMeasurementResourceBinding } from "./workflow-invocation.js";
import type { JsonObject, JsonValue } from "../types.js";
import type {
  AgentProgress,
  SafetyConfiguration,
} from "../runtime/durable-types.js";
import type {
  WorkflowLaunchAuthority,
  WorkflowLaunchOrigin,
} from "./workflow-launch-origin.js";
import type {
  WorkflowWorklistStatus,
  WorkflowWorklistItemStatus,
} from "../runtime/worklist-contract.js";
import type {
  ProposalSettlementCommandAttempt,
  ProposalSettlementCommandResult,
  ProposalObservedInventory,
  ProposalPhysicalObservation,
  ProposalProtectedSet,
  ProposalRecoveryRecord,
  ProposalSelection,
  ProposalSourceCheckpointReference,
  ProposalSettlementReservation,
  ProposalSettlementState,
} from "../proposals/settlement-types.js";
import type {
  WorkflowProposalAcceptedObjectObservation,
  WorkflowProposalAcceptedObjectRecovery,
  WorkflowProposalPhysicalAccounting,
  WorkflowProposalStorageObservation,
  WorkflowProposalWorkflowSettlementRecord,
} from "../proposals/settlement.js";
import type {
  WorkflowProposalLiveApplicationRecord,
} from "../proposals/live-apply.js";

export type {
  WorkflowProposalLiveApplicationRecord,
} from "../proposals/live-apply.js";

export type WorkflowRunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "paused"
  | "completed"
  | "failed"
  | "stopped";

export type WorkflowScopeKind = "root" | "parallel-branch" | "map-item";
export type WorkflowScopeStatus = "active" | "completed" | "failed" | "cancelled";

export type WorkflowOperationKind =
  | "parallel"
  | "map"
  | "agent"
  | "command"
  | "ask"
  | "measure"
  | "record-experiment";

export type WorkflowOperationStatus =
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "stopped"
  | "cancelled";

export interface WorkflowRunRecord {
  runId: string;
  revision: number;
  workflow: {
    id: `${"builtin" | "user" | "project"}:${string}`;
    name: string;
    sourceHash: string;
    definitionHash: string;
    snapshotHash: string;
    runtimeApiHash: string;
  };
  invocationHash: string;
  resourcesHash: string;
  projectBindingHash: string;
  routeSnapshotHash: string;
  staticResourcesHash: string;
  contextIdentityHash: string;
  storagePolicyHash: string;
  launch: {
    authority: WorkflowLaunchAuthority;
    exposure: "human" | "model";
    policyHash: string;
    projectTrusted: boolean;
  };
  origin: WorkflowLaunchOrigin;
  capabilities: string[];
  safety: SafetyConfiguration;
  status: WorkflowRunStatus;
  reason?: JsonObject;
  rootScopeId: string;
  currentOperationId?: string;
  rootTerminalKey?: string;
  result?: JsonValue;
  createdAt: string;
  startedAt?: string;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowRunEvent {
  runId: string;
  sequence: number;
  revision: number;
  type: string;
  operationId?: string;
  scopeId?: string;
  payload: JsonObject;
  at: string;
}

export interface WorkflowRunStorageQuotaRecord {
  runId: string;
  filesystemUuid: string;
  metadataUuid: string;
  qgroupId: string;
  policyHash: string;
  maximumExclusiveBytes: string;
  state:
    | "pending"
    | "active"
    | "exceeded"
    | "cleanup-pending"
    | "removed";
  statusFlags?: string;
  referencedBytes?: string;
  exclusiveBytes?: string;
  receiptHash?: string;
  observedAt?: string;
  updatedAt: string;
}

export interface WorkflowRunStorageQuotaMemberRecord {
  filesystemUuid: string;
  subvolumeId: string;
  subvolumeUuid: string;
  objectPath: string;
  authorityHash: string;
  state: "pending" | "assigned" | "retired";
  assignedAt?: string;
  retiredAt?: string;
}

export interface WorkflowRunStorageObservationRecord {
  observationId: string;
  runId: string;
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
  observationHash: string;
  observedAt: string;
}

export interface WorkflowWorklistItemRecord {
  worklistId: string;
  ordinal: number;
  key: string;
  label: string;
  status: WorkflowWorklistItemStatus;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowWorklistRecord {
  worklistId: string;
  runId: string;
  sourceSite: string;
  occurrence: number;
  manifestHash: string;
  title?: string;
  status: WorkflowWorklistStatus;
  itemCount: number;
  settledCount: number;
  activeOrdinal?: number;
  nextOrdinal?: number;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowHumanInteractionRecord {
  interactionId: string;
  runId: string;
  operationId: string;
  kind: "ask";
  status: "waiting" | "answered";
  challengeHash: string;
  request: JsonObject;
  response?: JsonValue;
  requestedAt: string;
  resolvedAt?: string;
}

export interface WorkflowControlRequestRecord {
  requestId: string;
  runId: string;
  kind: "pause" | "resume" | "stop" | "stop-effect" | "ask-response";
  targetId?: string;
  challengeHash?: string;
  value?: JsonValue;
  actor: string;
  status: "pending" | "processed" | "rejected";
  reason?: JsonObject;
  requestedAt: string;
  processedAt?: string;
}

export interface WorkflowScopeRecord {
  scopeId: string;
  runId: string;
  parentScopeId?: string;
  ownerOperationId?: string;
  path: string;
  kind: WorkflowScopeKind;
  siblingOrdinal: number;
  laneKey?: string;
  seedKey: string;
  status: WorkflowScopeStatus;
  terminalKey?: string;
  failure?: JsonObject;
  createdAt: string;
  endedAt?: string;
}

export interface WorkflowOperationRecord {
  operationId: string;
  runId: string;
  scopeId: string;
  cursor: number;
  path: string;
  kind: WorkflowOperationKind;
  ordinal: number;
  sourceSite: string;
  descriptorSourceSite?: string;
  title?: string;
  semanticInputHash: string;
  status: WorkflowOperationStatus;
  result?: JsonValue;
  failure?: JsonObject;
  previousCallKey?: string;
  semanticKey?: string;
  callKey?: string;
  completionAuthority?: "finish-work" | "host-effect" | "structural-join";
  replayPolicy?: "immutable" | "never";
  resultHash?: string;
  checkpointId?: string;
  replay?: {
    sourceRunId: string;
    sourceOperationId: string;
    sourceScopePath: string;
    sourceCursor: number;
    sourceCallKey: string;
  };
  settlement?: WorkflowEffectSettlementRecord;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowOperationBoundaryRecord {
  operationId: string;
  runId: string;
  scopeId: string;
  cursor: number;
  previousCallKey: string;
  semanticKey: string;
  callKey: string;
  outcome: "success" | "failure";
  completionAuthority: "finish-work" | "host-effect" | "structural-join";
  replayPolicy: "immutable" | "never";
  resultHash: string;
  checkpointId?: string;
  replay?: {
    sourceRunId: string;
    sourceOperationId: string;
    sourceScopePath: string;
    sourceCursor: number;
    sourceCallKey: string;
  };
  committedAt: string;
}

/** Durable host settlement consumed before its operation boundary commits. */
export interface WorkflowEffectSettlementRecord {
  operationId: string;
  runId: string;
  semanticKey: string;
  outcome: "success" | "failure";
  completionAuthority: Exclude<WorkflowOperationBoundaryRecord["completionAuthority"], "structural-join">;
  replayPolicy: WorkflowOperationBoundaryRecord["replayPolicy"];
  result?: JsonValue;
  failure?: JsonObject;
  settledAt: string;
}

/** Latest revision-neutral observability reported by one active host effect. */
export interface WorkflowEffectProgressRecord {
  operationId: string;
  runId: string;
  message?: string;
  current?: number;
  total?: number;
  updatedAt: string;
}

/** Runtime-owned progress fields accepted by an effect execution context. */
export interface WorkflowEffectProgressUpdate {
  message?: string;
  current?: number;
  total?: number;
}

export interface WorkflowStructuralJoinLaneRecord {
  ordinal: number;
  laneKey: string;
  scopeId: string;
  terminalKey: string;
  outcome: "success" | "failure" | "cancelled";
}

export interface WorkflowStructuralJoinRecord {
  operationId: string;
  runId: string;
  scopeId: string;
  cursor: number;
  kind: "parallel" | "map";
  previousCallKey: string;
  policyHash: string;
  outputOrder: string[];
  joinKey: string;
  lanes: WorkflowStructuralJoinLaneRecord[];
  committedAt: string;
}

export interface WorkflowInvocationResourceRecord {
  resourceId: string;
  runId: string;
  kind: "measurement-profile" | "agent-capsule";
  inputPath: string;
  selector: string;
  snapshotHash: string;
  bindingHash: string;
  resource: WorkflowMeasurementResourceBinding | JsonObject;
}

export interface WorkflowArtifactRecord {
  digest: string;
  runId: string;
  kind: string;
  mediaType: "text/plain; charset=utf-8" | "application/json" | "application/octet-stream";
  bytes: number;
  bodyPath: string;
  metadata: JsonObject;
  createdAt: string;
}

export interface WorkflowOperationArtifactRecord {
  operationId: string;
  role: "input" | "output" | "evidence" | "progress";
  name?: string;
  ordinal: number;
  artifact: WorkflowArtifactRecord;
}

export interface WorkflowCallArtifactInput {
  role: WorkflowOperationArtifactRecord["role"];
  name?: string;
  ordinal: number;
  artifact: WorkflowArtifactRecord;
}

export interface WorkflowAttemptRecord {
  attemptId: string;
  runId: string;
  operationId: string;
  number: number;
  effect: "agent" | "command";
  executionId?: string;
  status: "running" | "waiting" | "completed" | "failed" | "stopped" | "cancelled";
  usage: JsonObject;
  resources?: JsonObject;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowAgentHandoffRecord {
  operationId: string;
  runId: string;
  attemptId: string;
  executionId: string;
  toolCallId: string;
  instructionHash: string;
  outputSchemaHash: string;
  finishSchemaHash: string;
  evidenceBoundaryHash: string;
  checkpointId: string;
  output: JsonObject;
  outputHash: string;
  handoff: string;
  handoffHash: string;
  committedAt: string;
  recordHash: string;
}

export interface WorkflowScopeWorkspaceRecord {
  scopeId: string;
  runId: string;
  generationId: string;
  objectId: string;
  forkCheckpointId?: string;
  currentCheckpointId?: string;
  state: "mutable" | "dormant" | "retired";
  authorityHash: string;
  createdAt: string;
  updatedAt: string;
  recordHash: string;
}

export interface WorkflowWorkspaceReplacementRecord {
  replacementId: string;
  runId: string;
  scopeId: string;
  operationId: string;
  sourceCheckpointId: string;
  targetCheckpointId: string;
  oldGenerationId: string;
  oldObjectId: string;
  oldAuthorityHash: string;
  newGenerationId: string;
  newObjectId: string;
  state: "pending" | "prepared" | "active" | "retired";
  createdAt: string;
  updatedAt: string;
  recordHash: string;
}

export interface WorkflowWorkspaceGenerationRootRecord {
  generationId: string;
  ordinal: number;
  semanticPath: string;
  objectParent: string;
  projectRelative: string;
  inspection: JsonObject;
  authorityHash: string;
  rootHash: string;
}

export interface WorkflowWorkspaceGenerationRecord {
  generationId: string;
  runId: string;
  scopeId: string;
  objectId: string;
  storageName: string;
  sourceCheckpointId?: string;
  state: "active" | "staged" | "displaced" | "retired";
  authorityHash: string;
  lineageHash: string;
  generationAnchorHash: string;
  createdAt: string;
  updatedAt: string;
  recordHash: string;
  roots: WorkflowWorkspaceGenerationRootRecord[];
}

export interface WorkflowPhysicalWorkspaceCheckpointRootRecord {
  checkpointId: string;
  ordinal: number;
  semanticPath: string;
  objectParent: string;
  projectRelative: string;
  objectPath: string;
  inspection: JsonObject;
  authorityHash: string;
  receiptHash: string;
  rootHash: string;
}

export interface WorkflowPhysicalWorkspaceCheckpointRecord {
  checkpointId: string;
  runId: string;
  ownerOperationId: string;
  operationId: string;
  scopeId: string;
  generationId: string;
  objectId: string;
  stateHash: string;
  inventoryHash: string;
  changedPaths: string[];
  createdAt: string;
  checkpointHash: string;
  roots: WorkflowPhysicalWorkspaceCheckpointRootRecord[];
}

export interface WorkflowPhysicalWorkspaceCheckpointImportRootRecord {
  ordinal: number;
  semanticPath: string;
  objectPath: string;
  inspection: JsonObject;
  authorityHash: string;
  rootHash: string;
}

/** Cross-run authority for a target-owned immutable checkpoint derivative. */
export interface WorkflowPhysicalWorkspaceCheckpointImportRecord {
  checkpointId: string;
  runId: string;
  sourceRunId: string;
  sourceCheckpointId: string;
  sourceCheckpointHash: string;
  sourceOperationId: string;
  sourceScopePath: string;
  sourceRoots: WorkflowPhysicalWorkspaceCheckpointImportRootRecord[];
  importedAt: string;
  importHash: string;
}

export interface WorkflowWorkspaceEdgeRecord {
  edgeId: string;
  runId: string;
  kind:
    | "sequential"
    | "fork"
    | "join-evidence"
    | "join"
    | "replay"
    | "restore";
  operationId: string;
  parentScopeId: string;
  childScopeId?: string;
  sourceCheckpointId?: string;
  targetCheckpointId?: string;
  laneTerminalKey?: string;
  laneOutcome?: "success" | "failure" | "cancelled";
  createdAt: string;
  edgeHash: string;
}

export type WorkflowAgentTelemetryPhase =
  | "starting"
  | "idle"
  | "model"
  | "tool"
  | "retrying"
  | "yielded"
  | "stopping"
  | "finished"
  | "failed"
  | "stopped";

export interface WorkflowAgentTelemetryRecord {
  attemptId: string;
  runId: string;
  operationId: string;
  executionId: string;
  phase: WorkflowAgentTelemetryPhase;
  agentSessionId?: string;
  model?: string;
  lastEventType: string;
  progress: AgentProgress;
  activityCount: number;
  omittedActivityCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowAgentActivityRecord {
  attemptId: string;
  ordinal: number;
  sourceSequence: number;
  type: string;
  payload: JsonObject;
  payloadBytes: number;
  at: string;
}

export interface WorkflowCoordinatorTelemetryRecord {
  runId: string;
  state: "active" | "settled" | "exited";
  unit: string;
  pid: number;
  startedAt: string;
  heartbeatAt: string;
  endedAt?: string;
}

export interface WorkflowBtrfsPhysicalAuthorityRecord {
  format: "pi-workflow-btrfs-physical-authority";
  filesystemUuid: string;
  metadataUuid: string;
  subvolumeUuid: string;
  parentUuid: string;
  receivedUuid: string;
  readOnly: boolean;
}

export type WorkflowBtrfsSubvolumeInspectionRecord = Omit<
  WorkflowBtrfsPhysicalAuthorityRecord,
  "format"
> & {
  format: "pi-workflow-btrfs-inspection";
  subvolumeId: string;
  generation: string;
  changeTransaction: string;
  creationTransaction: string;
  rootItemFlags: string;
};

export type WorkflowSubvolumeObjectRole =
  | "launch"
  | "workspace"
  | "checkpoint";

export type WorkflowSubvolumeObjectLifecycle =
  | "active"
  | "retained"
  | "delete-pending"
  | "deleted"
  | "quarantined";

export type WorkflowSubvolumeActionOwnerKind =
  | "launch"
  | "workspace"
  | "operation"
  | "checkpoint"
  | "run-deletion";

/** Durable intent/receipt around one Btrfs namespace operation. */
export interface WorkflowSubvolumeActionRecord {
  actionId: string;
  runId: string;
  objectId: string;
  kind: "snapshot" | "delete";
  state: "pending" | "committed" | "quarantined";
  sourceObjectId?: string;
  sourceAuthority: WorkflowBtrfsPhysicalAuthorityRecord;
  sourceAuthorityHash: string;
  targetRole: WorkflowSubvolumeObjectRole;
  targetLifecycle: Extract<WorkflowSubvolumeObjectLifecycle, "active" | "retained">;
  targetName: string;
  requestedReadOnly: boolean;
  ownerKind: WorkflowSubvolumeActionOwnerKind;
  ownerId: string;
  syscallErrno?: number;
  failure?: JsonObject;
  intentAt: string;
  committedAt?: string;
  quarantinedAt?: string;
}

/** Receipted exact Btrfs object; storage name is only its locator. */
export interface WorkflowSubvolumeObjectRecord {
  objectId: string;
  runId: string;
  role: WorkflowSubvolumeObjectRole;
  lifecycle: WorkflowSubvolumeObjectLifecycle;
  creationActionId: string;
  sourceObjectId?: string;
  authority: WorkflowBtrfsPhysicalAuthorityRecord;
  authorityHash: string;
  bindingHash: string;
  storageName: string;
  inspection: WorkflowBtrfsSubvolumeInspectionRecord;
  createdAt: string;
  deleteActionId?: string;
  deletedAt?: string;
}

export interface WorkflowProjectGitPointerRecord {
  bytesBase64: string;
  hash: string;
  gitDir: string;
}

/**
 * One exact admitted live project and the IDs reserved for its immutable
 * launch snapshot. The live path is a locator; liveAuthority is its identity.
 */
export interface WorkflowProjectBindingRecord {
  runId: string;
  projectId: string;
  canonicalRoot: string;
  cwdRelative: string;
  liveAuthority: WorkflowBtrfsPhysicalAuthorityRecord;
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
  bindingHash: string;
  admittedAt: string;
}

/** Initial immutable Q and policy binding for one managed project. */
export interface WorkflowManagedProjectRecord {
  format: "pi-workflow-managed-project";
  formatVersion: 1;
  projectId: string;
  initialSource: ProposalSourceCheckpointReference;
  policyHash: string;
  registeredAt: string;
  projectHash: string;
}

/** Current accepted pointer. History is retained at every revision. */
export interface WorkflowAcceptedLineageRecord {
  format: "pi-workflow-accepted-lineage";
  formatVersion: 1;
  projectId: string;
  revision: number;
  acceptedObjectId: string;
  acceptedObjectReceiptHash: string;
  acceptedAuthorityHash: string;
  lineageHash: string;
  sourceTransitionId: string | null;
  policyHash: string;
  acceptedAt: string;
  recordHash: string;
}

export type WorkflowProposalArtifactKind =
  | "observed-inventory"
  | "protected-set";

/** Verified content-addressed body kept outside SQLite. */
export interface WorkflowProposalArtifactRecord {
  digest: string;
  kind: WorkflowProposalArtifactKind;
  mediaType: "application/json";
  bytes: number;
  bodyName: string;
  contentHash: string;
  recordHash: string;
  createdAt: string;
  verifiedAt: string;
}

export interface WorkflowProposalArtifactOrphanRecord {
  bodyName: string;
  digest: string;
  bytes: number;
}

export interface WorkflowProposalInventoryArtifacts {
  inventory: WorkflowProposalArtifactRecord;
  protectedSet: WorkflowProposalArtifactRecord;
}

/** Bounded SQLite projection of one immutable inventory entry. */
export interface WorkflowProposalInventoryIndexRecord {
  ordinal: number;
  changeId: string;
  path: string;
  operation: "create" | "delete" | "replace";
  beforeKind:
    | "absent"
    | "directory"
    | "file"
    | "symlink"
    | "unsupported";
  afterKind: WorkflowProposalInventoryIndexRecord["beforeKind"];
  protected: boolean;
  protectionReasons: string[];
  dependencyCount: number;
  changeHash: string;
}

export interface WorkflowProposalInventoryPage {
  entries: WorkflowProposalInventoryIndexRecord[];
  nextOrdinal?: number;
}

export interface WorkflowProposalSettlementMutation {
  state: ProposalSettlementState;
  attempt: ProposalSettlementCommandResult;
  replayedAttempt: boolean;
}

export interface WorkflowProposalSettlementMutationInput {
  attempt: ProposalSettlementCommandAttempt;
  inventoryArtifacts?: WorkflowProposalInventoryArtifacts;
}

export type WorkflowProposalRetentionClassification =
  | "accepted"
  | "active-proposal"
  | "retained-rejected"
  | "unresolved"
  | "orphaned";

export interface WorkflowProposalRetentionRecord {
  classificationId: string;
  transitionId: string | null;
  objectId: string;
  role: "Q" | "W" | "P" | "C" | "F" | null;
  classification: WorkflowProposalRetentionClassification;
  exists: boolean;
  readOnly: boolean | null;
  createdAt: string;
  ageMilliseconds: number;
  logicalBytes: string | null;
  sizeComplete: boolean;
  recoveryHash: string | null;
  classificationHash: string;
  classifiedAt: string;
}

export interface WorkflowProposalStartupObservation {
  settlements: Array<{
    transitionId: string;
    objects: ProposalPhysicalObservation[];
  }>;
  orphanedObjects: ProposalPhysicalObservation[];
  acceptedObjects?: WorkflowProposalAcceptedObjectObservation[];
  accounting?: WorkflowProposalPhysicalAccounting[];
  storage?: WorkflowProposalStorageObservation;
}

export interface WorkflowProposalStartupReconciliation {
  recoveries: ProposalRecoveryRecord[];
  acceptedRecoveries: WorkflowProposalAcceptedObjectRecovery[];
  retention: WorkflowProposalRetentionRecord[];
}

export interface WorkflowProposalDatabaseSnapshot {
  managedProjects: WorkflowManagedProjectRecord[];
  acceptedLineages: WorkflowAcceptedLineageRecord[];
  settlements: ProposalSettlementState[];
  liveApplications: WorkflowProposalLiveApplicationRecord[];
}

export interface WorkflowProposalSettlementInput {
  attempt: ProposalSettlementCommandAttempt;
  physicalObjects: ProposalPhysicalObservation[];
  acceptedSource: WorkflowProposalAcceptedObjectObservation;
  storage: WorkflowProposalStorageObservation;
}

export interface WorkflowProposalSettlementApplication {
  application: WorkflowProposalSettlementMutation;
  workflowSettlement: WorkflowProposalWorkflowSettlementRecord;
}

export interface WorkflowProposalInventoryArtifactInput {
  inventory: ProposalObservedInventory;
  protectedSet: ProposalProtectedSet;
  createdAt: string;
}

export interface WorkflowProposalSettlementSummary {
  reservation: ProposalSettlementReservation;
  status: ProposalSettlementState["status"];
  revision: number;
  stateHash: string;
  inventoryHash: string | null;
  protectedSetHash: string | null;
  currentSelection: ProposalSelection | null;
}

export interface WorkflowProposalLiveApplicationInput {
  transitionId: string;
  acceptedLineageHash: string;
  finalObjectId: string;
  finalObjectReceiptHash: string;
  selectionId: string;
  manifestHash: string;
  changedPaths: string[];
  createdAt: string;
}

export interface WorkflowProposalLiveApplicationUpdate {
  expectedRecordHash: string;
  record: WorkflowProposalLiveApplicationRecord;
}

export interface ClaimWorkflowOperationInput {
  expectedRevision: number;
  scopeId: string;
  cursor: number;
  kind: WorkflowOperationKind;
  sourceSite: string;
  descriptorSourceSite?: string;
  title?: string;
  semanticInputHash: string;
  maximumOperations?: number;
  maximumAgentOperations?: number;
  at: string;
}

export interface SettleWorkflowEffectInput {
  expectedRevision: number;
  operationId: string;
  semanticKey: string;
  outcome: "success" | "failure";
  completionAuthority: Exclude<WorkflowOperationBoundaryRecord["completionAuthority"], "structural-join">;
  replayPolicy: WorkflowOperationBoundaryRecord["replayPolicy"];
  result?: JsonValue;
  failure?: JsonObject;
  at: string;
}

export interface CreateWorkflowChildScopeSpec {
  kind: Exclude<WorkflowScopeKind, "root">;
  laneKey?: string;
  seedKey: string;
}

export interface CompleteWorkflowCallInput {
  expectedRevision: number;
  operationId: string;
  previousCallKey: string;
  semanticKey: string;
  callKey: string;
  outcome: "success" | "failure";
  completionAuthority: WorkflowOperationBoundaryRecord["completionAuthority"];
  replayPolicy: WorkflowOperationBoundaryRecord["replayPolicy"];
  result?: JsonValue;
  failure?: JsonObject;
  artifacts?: WorkflowCallArtifactInput[];
  replay?: NonNullable<WorkflowOperationBoundaryRecord["replay"]>;
  at: string;
}

export interface CompleteWorkflowStructuralJoinInput
  extends Omit<CompleteWorkflowCallInput,
    "completionAuthority" | "outcome" | "replayPolicy" | "failure"> {
  kind: WorkflowStructuralJoinRecord["kind"];
  policyHash: string;
  joinKey: string;
  outputOrder: string[];
  lanes: Array<Omit<WorkflowStructuralJoinLaneRecord, "ordinal">>;
}

export interface CompleteWorkflowStructuralFailureInput
  extends Omit<CompleteWorkflowCallInput,
    "completionAuthority" | "outcome" | "replayPolicy" | "result" | "replay"> {
  kind: WorkflowStructuralJoinRecord["kind"];
  policyHash: string;
  joinKey: string;
  outputOrder: string[];
  lanes: Array<Omit<WorkflowStructuralJoinLaneRecord, "ordinal">>;
  failure: JsonObject;
}
