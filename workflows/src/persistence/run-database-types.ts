import type { WorkflowMeasurementResourceBinding } from "./workflow-invocation.js";
import type { JsonObject, JsonValue } from "../types.js";
import type {
  AgentProgress,
  SafetyConfiguration,
} from "../runtime/durable-types.js";
import type { MetricCohortDelta, PersistedMetricState } from "../measurements/metrics.js";
import type { MeasurementProfileSnapshot } from "../measurements/profiles.js";
import type {
  WorkflowLaunchAuthority,
  WorkflowLaunchOrigin,
} from "./workflow-launch-origin.js";
import type {
  WorkflowPresentationGroupStatus,
  WorkflowPresentationItemStatus,
} from "../runtime/presentation-contract.js";
import type {
  AnyProposalMessageRecord,
  ProposalCommandAttempt,
  ProposalCommandAttemptResult,
  ProposalMessageDelivery,
  ProposalObservedInventory,
  ProposalPhysicalObservation,
  ProposalProtectedSet,
  ProposalRecoveryRecord,
  ProposalSelectionRevision,
  ProposalSourceCheckpointReference,
  ProposalTransitionReservation,
  ProposalTransitionState,
} from "../proposals/handoff-types.js";
import type {
  AppendProposalCurationToolReceiptInput,
  ProposalCurationToolReceipt,
} from "../proposals/curation-contract.js";
import type { ProposalPublishedArtifacts } from "../proposals/projection.js";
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

export type WorkflowScopeKind = "root" | "parallel-branch" | "map-item" | "candidate-body";
export type WorkflowScopeStatus = "active" | "completed" | "failed" | "cancelled";

export type WorkflowOperationKind =
  | "parallel"
  | "map"
  | "agent"
  | "command"
  | "ask"
  | "measure"
  | "candidate"
  | "verify"
  | "accept"
  | "reject"
  | "record-experiment"
  | "apply";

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
  candidateId?: string;
  payload: JsonObject;
  at: string;
}

export interface WorkflowPresentationItemRecord {
  groupId: string;
  ordinal: number;
  key: string;
  label: string;
  status: WorkflowPresentationItemStatus;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowPresentationGroupRecord {
  groupId: string;
  runId: string;
  sourceSite: string;
  occurrence: number;
  manifestHash: string;
  title?: string;
  status: WorkflowPresentationGroupStatus;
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
  kind: "ask" | "apply";
  status: "waiting" | "answered" | "approved" | "rejected";
  challengeHash: string;
  request: JsonObject;
  response?: JsonValue;
  requestedAt: string;
  resolvedAt?: string;
}

export interface WorkflowControlRequestRecord {
  requestId: string;
  runId: string;
  kind: "pause" | "resume" | "stop" | "stop-effect" | "ask-response" | "apply-approve" | "apply-reject";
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
  callKey?: string;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowScopeCallRecord {
  operationId: string;
  runId: string;
  scopeId: string;
  cursor: number;
  previousCallKey: string;
  semanticKey: string;
  callKey: string;
  outcome: "success" | "failure";
  completionAuthority: "finish-work" | "host-effect" | "structural-join";
  replayPolicy: "immutable" | "workspace" | "never";
  resultHash: string;
  postWorkspaceCheckpointId?: string;
  replay?: {
    sourceRunId: string;
    sourceOperationId: string;
    sourceScopePath: string;
    sourceCursor: number;
    sourceCallKey: string;
  };
  committedAt: string;
}

/** Durable host settlement consumed before a scope call is committed. */
export interface WorkflowEffectSettlementRecord {
  operationId: string;
  runId: string;
  semanticKey: string;
  outcome: "success" | "failure";
  completionAuthority: Exclude<WorkflowScopeCallRecord["completionAuthority"], "structural-join">;
  replayPolicy: WorkflowScopeCallRecord["replayPolicy"];
  result?: JsonValue;
  failure?: JsonObject;
  postWorkspaceCheckpointId?: string;
  settledAt: string;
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
  kind: "parallel" | "map" | "candidate";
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
  kind: "measurement-profile";
  inputPath: string;
  selector: string;
  snapshotHash: string;
  bindingHash: string;
  resource: WorkflowMeasurementResourceBinding;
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
  effect: "agent" | "command" | "measurement" | "verification" | "apply";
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
  objectId: string;
  forkCheckpointId?: string;
  state: "mutable" | "dormant" | "retired";
  authorityHash: string;
  createdAt: string;
  updatedAt: string;
  recordHash: string;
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
  objectId: string;
  transitionId: string;
  stateHash: string;
  inventoryHash: string;
  changedPaths: string[];
  createdAt: string;
  checkpointHash: string;
  roots: WorkflowPhysicalWorkspaceCheckpointRootRecord[];
}

export interface WorkflowWorkspaceEdgeRecord {
  edgeId: string;
  runId: string;
  kind: "fork" | "derive" | "checkpoint" | "join" | "restore";
  operationId: string;
  parentScopeId: string;
  childScopeId?: string;
  sourceCheckpointId?: string;
  targetCheckpointId?: string;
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
  | "checkpoint"
  | "candidate"
  | "pre-apply"
  | "replay";

export type WorkflowSubvolumeObjectLifecycle =
  | "active"
  | "retained"
  | "delete-pending"
  | "deleted"
  | "quarantined";

export type WorkflowSubvolumeActionOwnerKind =
  | "launch"
  | "operation"
  | "workspace-epoch"
  | "checkpoint"
  | "candidate"
  | "apply"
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

export interface WorkflowWorkspaceCheckpointRecord {
  checkpointId: string;
  runId: string;
  operationId: string;
  workspaceId: string;
  sourceEpoch: number;
  sourceObjectId: string;
  mutationHead: string;
  checkpointObjectId: string;
  lineageHash?: string;
  writeScopeHash?: string;
  createdAt: string;
}

export interface WorkflowCandidateWorkspaceRecord {
  workspaceId: string;
  runId: string;
  candidateOperationId: string;
  bodyScopeId: string;
  parentCandidateId?: string;
  state: "planned" | "mutable" | "frozen" | "abandoned";
  baseObjectId: string;
  baseLineageHash: string;
  inheritedMutationHead: string;
  writeScope: JsonValue;
  writeScopeHash: string;
  initialActionId: string;
  initialObjectId: string;
  failure?: JsonObject;
  createdAt: string;
  endedAt?: string;
}

export interface WorkflowWorkspaceEpochRecord {
  workspaceId: string;
  epoch: number;
  runId: string;
  objectId: string;
  baseObjectId: string;
  inheritedMutationHead: string;
  currentMutationHead: string;
  state: "active" | "retired" | "frozen" | "abandoned";
  failure?: JsonObject;
  createdAt: string;
  endedAt?: string;
}

export interface WorkflowWorkspaceMutationRecord {
  mutationId: string;
  runId: string;
  workspaceId: string;
  epoch: number;
  executionId: string;
  attemptId: string;
  toolCallId: string;
  toolName: "edit" | "write" | "delete_file";
  requestHash: string;
  parentHead: string;
  resultHead: string;
  path: string;
  steps: JsonValue;
  beforeFingerprint: JsonObject;
  beforeFingerprintHash: string;
  afterFingerprint: JsonObject;
  afterFingerprintHash: string;
  postimagePath?: string;
  response: JsonValue;
  responseHash: string;
  state: "pending" | "committed" | "quarantined";
  failure?: JsonObject;
  intentAt: string;
  committedAt?: string;
  quarantinedAt?: string;
}

export interface WorkflowCandidatePathStateRecord {
  ordinal: number;
  path: string;
  launchFingerprint: JsonObject;
  launchFingerprintHash: string;
  finalFingerprint: JsonObject;
  finalFingerprintHash: string;
  lastMutationId: string;
}

export type WorkflowCandidateState =
  | "pending"
  | "accepted"
  | "rejected"
  | "discarded"
  | "abandoned"
  | "applied";

export interface WorkflowCandidateRecord {
  candidateId: string;
  runId: string;
  operationId: string;
  workspaceId: string;
  bodyScopeId: string;
  parentCandidateId?: string;
  finalObjectId: string;
  mutationHead: string;
  lineageHash: string;
  writeScopeHash: string;
  output: JsonValue;
  outputHash: string;
  changedPaths: string[];
  pathStates: WorkflowCandidatePathStateRecord[];
  authorityArtifactDigest: string;
  changesArtifactDigest: string;
  state: WorkflowCandidateState;
  disposition?: WorkflowCandidateDispositionRecord;
  appliedReceiptId?: string;
  frozenAt: string;
}

export interface WorkflowCandidateDispositionRecord {
  candidateId: string;
  runId: string;
  operationId?: string;
  disposition: "accepted" | "rejected" | "discarded" | "abandoned";
  authorityHash: string;
  verificationId?: string;
  measurementId?: string;
  reason?: JsonObject;
  disposedAt: string;
}

export interface WorkflowCandidateMeasurementRecord {
  measurementId: string;
  runId: string;
  candidateId: string;
  operationId: string;
  bindingHash: string;
  status: "pending" | "accepted" | "rejected";
  createdAt: string;
  finalizedAt?: string;
}

export interface WorkflowMetricSetRecord {
  metricSetId: string;
  runId: string;
  authorityId: string;
  sourceSite: string;
  occurrence: number;
  policy: JsonObject;
  policyHash: string;
  sampling: JsonObject;
  samplingHash: string;
  states: PersistedMetricState[];
  stateHash: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowMeasurementSampleRecord {
  ordinal: number;
  kind: "warmup" | "sample";
  sampleIndex: number;
  executionId: string;
  status: "completed" | "timed-out" | "output-limited" | "infrastructure-failure" | "cancelled";
  exitCode: number | null;
  signal?: string;
  timedOut: boolean;
  stdoutArtifactDigest: string;
  stderrArtifactDigest: string;
  resources?: JsonObject;
  startedAt: string;
  endedAt: string;
}

export interface WorkflowMeasurementRecord {
  measurementId: string;
  runId: string;
  operationId: string;
  metricSetId: string;
  profile: MeasurementProfileSnapshot;
  profileHash: string;
  commandHash: string;
  environment: JsonObject;
  environmentHash: string;
  workspaceObjectId: string;
  workspaceAuthorityHash: string;
  candidateId?: string;
  bindingHash: string;
  delta: MetricCohortDelta;
  observations: JsonObject;
  artifactDigest: string;
  diagnosticsArtifactDigest?: string;
  samples: WorkflowMeasurementSampleRecord[];
  createdAt: string;
}

export interface WorkflowExperimentRecord {
  experimentId: string;
  runId: string;
  operationId: string;
  candidateId: string;
  measurementId: string;
  disposition: "accepted" | "rejected";
  learned: string;
  bindingHash: string;
  artifactDigest: string;
  createdAt: string;
}

export interface WorkflowCandidateVerificationRecord {
  verificationId: string;
  runId: string;
  candidateId: string;
  operationId: string;
  status: "passed" | "failed" | "blocked";
  bindingHash: string;
  evidenceHash: string;
  artifactDigest: string;
  createdAt: string;
}

export interface WorkflowCandidateApplyRecord {
  receiptId: string;
  runId: string;
  candidateId: string;
  operationId: string;
  approvalId: string;
  preApplyObjectId: string;
  verificationBindingHash: string;
  authorityHash: string;
  appliedAt: string;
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

export interface WorkflowProposalSelectionDecisionIndexRecord {
  selectionRevision: number;
  ordinal: number;
  kind: "project" | "artifact";
  decisionId: string;
  action:
    | "promote"
    | "discard"
    | "defer"
    | "protected"
    | "publish-artifact";
  scope: "exact" | "prefix";
  path: string;
  changeCount: number;
  decisionHash: string;
}

export interface WorkflowProposalCommandApplication {
  state: ProposalTransitionState;
  attempt: ProposalCommandAttemptResult;
  replayedAttempt: boolean;
}

export interface WorkflowProposalCommandInput {
  attempt: ProposalCommandAttempt;
  inventoryArtifacts?: WorkflowProposalInventoryArtifacts;
}

export interface WorkflowProposalCurationToolApplication {
  receipt: ProposalCurationToolReceipt;
  replayed: boolean;
}

export interface WorkflowProposalCurationToolInput {
  receipt: AppendProposalCurationToolReceiptInput;
}

export interface WorkflowProposalMessageDeliveryRecord {
  transitionId: string;
  delivery: ProposalMessageDelivery;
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
  transitions: Array<{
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
  transitions: ProposalTransitionState[];
  liveApplications: WorkflowProposalLiveApplicationRecord[];
}

export interface WorkflowProposalSettlementInput {
  attempt: ProposalCommandAttempt;
  physicalObjects: ProposalPhysicalObservation[];
  acceptedSource: WorkflowProposalAcceptedObjectObservation;
  storage: WorkflowProposalStorageObservation;
  publishedArtifacts: ProposalPublishedArtifacts;
}

export interface WorkflowProposalSettlementApplication {
  application: WorkflowProposalCommandApplication;
  workflowSettlement: WorkflowProposalWorkflowSettlementRecord;
}

export interface WorkflowProposalInventoryArtifactInput {
  inventory: ProposalObservedInventory;
  protectedSet: ProposalProtectedSet;
  createdAt: string;
}

export interface WorkflowProposalMessagePage {
  messages: AnyProposalMessageRecord[];
  deliveries: ProposalMessageDelivery[];
}

export interface WorkflowProposalTransitionSummary {
  reservation: ProposalTransitionReservation;
  status: ProposalTransitionState["status"];
  revision: number;
  stateHash: string;
  inventoryHash: string | null;
  protectedSetHash: string | null;
  currentSelection: ProposalSelectionRevision | null;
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
  completionAuthority: Exclude<WorkflowScopeCallRecord["completionAuthority"], "structural-join">;
  replayPolicy: WorkflowScopeCallRecord["replayPolicy"];
  result?: JsonValue;
  failure?: JsonObject;
  postWorkspaceCheckpointId?: string;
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
  completionAuthority: WorkflowScopeCallRecord["completionAuthority"];
  replayPolicy: WorkflowScopeCallRecord["replayPolicy"];
  result?: JsonValue;
  failure?: JsonObject;
  postWorkspaceCheckpointId?: string;
  workspaceCheckpoint?: WorkflowWorkspaceCheckpointRecord;
  artifacts?: WorkflowCallArtifactInput[];
  replay?: NonNullable<WorkflowScopeCallRecord["replay"]>;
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
