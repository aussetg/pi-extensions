import type { PrivateRunReport } from "../runtime/private-run-report.js";
import type { WorkflowCapability } from "../definition/workflow-types.js";
import type {
  WorkflowArtifactRecord,
  WorkflowOperationKind,
  WorkflowOperationStatus,
  WorkflowRunStatus,
  WorkflowScopeKind,
} from "../persistence/run-database-types.js";
import type {
  AgentProgress,
} from "../runtime/durable-types.js";
import type {
  WorkflowAgentTelemetryPhase,
} from "../persistence/run-database-types.js";
import type {
  WorkflowLaunchAuthority,
  WorkflowLaunchOrigin,
} from "../persistence/workflow-launch-origin.js";
import type {
  MetricAggregate,
  MetricDirection,
  MetricGuardrail,
  MetricImprovement,
  MetricRepresentation,
  MetricRole,
  MetricSampling,
  MetricTarget,
} from "../measurements/metric-definition.js";
import type { JsonObject, JsonSchema, JsonValue } from "../types.js";

export const WORKFLOW_PROJECTION_LIMITS = Object.freeze({
  overviewOperations: 128,
  overviewArtifacts: 32,
  overviewAttempts: 64,
  overviewAgentActivities: 8,
  overviewEffectProgress: 64,
  facetWorklists: 8,
  facetWorklistItems: 6,
  facetExperimentMetrics: 32,
  facetExperimentSamplesPerMetric: 8,
  facetExperimentEntries: 16,
  facetExperimentReportFieldScalars: 1_024,
  facetExperimentEvaluationSummaryScalars: 1_024,
  facetExperimentEvaluationViolations: 8,
  facetExperimentEvaluationViolationScalars: 512,
  facetBytes: 128 * 1024,
  projectionIssues: 16,
  projectionIssueScalars: 1_024,
  pageEntries: 64,
  pageBytes: 256 * 1024,
  projectionBytes: 256 * 1024,
  textScalars: 2_048,
} as const);

export interface WorkflowArtifactProjection {
  digest: string;
  kind: string;
  mediaType: WorkflowArtifactRecord["mediaType"];
  bytes: number;
  createdAt: string;
}

export interface WorkflowOperationProjection {
  operationId: string;
  parentOperationId?: string;
  scopeId: string;
  scopePath: string;
  scopeKind: WorkflowScopeKind;
  laneKey?: string;
  depth: number;
  cursor: number;
  ordinal: number;
  path: string;
  kind: WorkflowOperationKind;
  status: WorkflowOperationStatus;
  sourceSite: string;
  descriptorSourceSite?: string;
  descriptor?: {
    binding: string;
    kind: "agent-task" | "command-task";
    profile: string;
    access?: "read" | "write";
    network?: "none" | "research";
    effect?: "read-only" | "temporary";
  };
  title?: string;
  /** Start of a completed agent's handoff to its successors. */
  handoff?: string;
  replay?: {
    sourceRunId: string;
    sourceOperationId: string;
    sourceScopePath: string;
    sourceCursor: number;
  };
  outputArtifacts: WorkflowArtifactProjection[];
  checkpoint?: {
    checkpointId: string;
    objectId: string;
    stateHash: string;
    checkpointHash: string;
    changedPathCount: number;
  };
  failure?: JsonObject;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowStructureProjection {
  operationId: string;
  kind: "parallel" | "map";
  path: string;
  title?: string;
  status: WorkflowOperationStatus;
  outputOrder: string[];
  lanes: Array<{
    key: string;
    scopeId: string;
    scopePath: string;
    scopeKind: Exclude<WorkflowScopeKind, "root">;
    outcome: "active" | "success" | "failure" | "cancelled";
    operationIds: string[];
  }>;
}

export interface WorkflowWorklistItemProjection {
  ordinal: number;
  key: string;
  label: string;
  status: "pending" | "active" | "completed" | "failed" | "skipped";
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowWorklistFacetProjection {
  kind: "worklist";
  /** Stable identity derived from the durable worklist authority. */
  facetId: string;
  sourceSite: string;
  occurrence: number;
  title?: string;
  status: "active" | "completed" | "failed";
  settledCount: number;
  totalCount: number;
  activeOrdinal?: number;
  omittedBefore: number;
  omittedAfter: number;
  items: readonly WorkflowWorklistItemProjection[];
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowExperimentMetricProjection {
  output: string;
  title: string;
  role: MetricRole;
  direction: MetricDirection;
  representation: MetricRepresentation;
  aggregation: MetricAggregate;
  sampling: MetricSampling;
  target?: MetricTarget;
  improvement?: MetricImprovement;
  guardrail?: MetricGuardrail;
}

export interface WorkflowExperimentObservationProjection {
  output: string;
  value: number;
  /** Bounded aggregate-input values, not command output or artifact bodies. */
  samples: readonly number[];
  sampleCount: number;
  omittedSamples: number;
}

export interface WorkflowExperimentObservationSetProjection {
  measurementId: string;
  measurementOperationId: string;
  baselineMeasurementId: string;
  referenceMeasurementId: string | null;
  checkpoint: {
    checkpointId: string;
    objectId: string;
    stateHash: string;
    checkpointHash: string;
    changedPathCount: number;
  };
  /** Identity of the complete measurement evidence artifact. */
  artifactDigest: string;
  observations: readonly WorkflowExperimentObservationProjection[];
  measuredAt: string;
}

export interface WorkflowExperimentReportProjection {
  hypothesis?: string;
  intervention?: string;
  conclusion: string;
}

export interface WorkflowExperimentEvaluationProjection {
  acceptable: boolean;
  targetReached: boolean;
  scopeValid: boolean;
  summary: string;
  violations: readonly string[];
  violationCount: number;
  omittedViolations: number;
}

export type WorkflowExperimentEntryState =
  | "accepted"
  | "rejected"
  | "failed"
  | "stopped"
  | "cancelled";

export type WorkflowExperimentEntryDetail =
  | "observations"
  | "report"
  | "evaluation";

export interface WorkflowExperimentEntryProjection {
  ordinal: number;
  state: WorkflowExperimentEntryState;
  measurementId?: string;
  experimentId?: string;
  measurementOperationId: string;
  settlementOperationId?: string;
  observations?: WorkflowExperimentObservationSetProjection;
  report?: WorkflowExperimentReportProjection;
  evaluation?: WorkflowExperimentEvaluationProjection;
  /** Identity of the complete settlement evidence artifact. */
  settlementArtifactDigest?: string;
  restorationReceiptHash?: string;
  failure?: {
    summary: string;
    operationId: string;
  };
  /** Detail removed under byte pressure is always named explicitly. */
  detailOmitted?: readonly WorkflowExperimentEntryDetail[];
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowExperimentActiveProjection {
  ordinal: number;
  state: "measuring" | "awaiting-settlement" | "settling";
  measurementId?: string;
  measurementOperationId: string;
  settlementOperationId?: string;
  completed?: number;
  total?: number;
  startedAt: string;
  updatedAt: string;
}

export interface WorkflowExperimentSeriesFacetProjection {
  kind: "experiment-series";
  /** Stable identity derived from the baseline measurement operation. */
  facetId: string;
  baselineMeasurementOperationId: string;
  status: "active" | "completed" | "failed" | "stopped";
  updatedAt: string;
  metrics: readonly WorkflowExperimentMetricProjection[];
  baseline?: WorkflowExperimentObservationSetProjection;
  best?: WorkflowExperimentObservationSetProjection;
  latest?: WorkflowExperimentObservationSetProjection;
  counts: {
    /** All measurement attempts after the baseline attempt. */
    candidates: number;
    /** Accepted candidates; the accepted baseline is not counted. */
    accepted: number;
    rejected: number;
    failed: number;
    active: 0 | 1;
  };
  /** State of the accepted best, never of a rejected measurement. */
  targetReached: boolean;
  active?: WorkflowExperimentActiveProjection;
  /** Bounded tail of terminal experiment entries. */
  entries: readonly WorkflowExperimentEntryProjection[];
  /** Exact number of terminal entries omitted before the retained tail. */
  omittedBefore: number;
}

/** Closed set of runtime-owned semantic read models for this release. */
export type WorkflowSemanticFacetProjection =
  | WorkflowWorklistFacetProjection
  | WorkflowExperimentSeriesFacetProjection;

export interface WorkflowProjectionIssue {
  facetKind: WorkflowSemanticFacetProjection["kind"];
  code: string;
  summary: string;
  facetId?: string;
  operationId?: string;
}

export interface WorkflowResourceProjection {
  resourceId: string;
  kind: "measurement-profile";
  inputPath: string;
  selector: string;
  snapshotHash: string;
  bindingHash: string;
  outputs: Array<{ operationSite: string; output: string; role: "primary" | "guardrail" | "observe" }>;
}

export interface WorkflowHumanInteractionProjection {
  operationId: string;
  kind: "ask";
  status: WorkflowOperationStatus;
  title?: string;
  interactionId?: string;
  responseId?: string;
  request?: JsonObject;
  requestedAt?: string;
}

export interface WorkflowAgentActivityProjection {
  ordinal: number;
  type: string;
  summary: string;
  at: string;
}

export interface WorkflowAttemptProjection {
  attemptId: string;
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
  agent?: {
    phase: WorkflowAgentTelemetryPhase;
    agentSessionId?: string;
    model?: string;
    lastEventType: string;
    progress: AgentProgress;
    recentActivity: WorkflowAgentActivityProjection[];
    activityOmittedCount: number;
    updatedAt: string;
  };
}

export interface WorkflowEffectProgressProjection {
  operationId: string;
  message?: string;
  current?: number;
  total?: number;
  updatedAt: string;
}

export interface WorkflowObservabilityProjection {
  attempts: WorkflowAttemptProjection[];
  attemptOmittedCount: number;
  effectProgress: WorkflowEffectProgressProjection[];
  /** Changes for revision-neutral observability commits. */
  updateToken: string;
  coordinator?: {
    state: "active" | "settled" | "exited";
    unit: string;
    pid: number;
    startedAt: string;
    heartbeatAt: string;
    endedAt?: string;
  };
}

export interface WorkflowRunProjection {
  /** Run-only presentation; no exported operation rows or physical authority. */
  privateExecution?: {
    disposition: "semantic-result-not-workspace-acceptance";
    /** `published`: the run's live projection replaces the queued image. */
    details: "retained-privately" | "published";
    resultPreview?: string;
    /** Per-agent outcome and usage reported by the finished private run. */
    report?: PrivateRunReport;
  };
  runId: string;
  shortRunId: string;
  workflowId: string;
  workflowName: string;
  title?: string;
  description: string;
  revision: number;
  status: WorkflowRunStatus;
  launch: {
    authority: WorkflowLaunchAuthority;
    exposure: "human" | "model";
    policyHash: string;
    projectTrusted: boolean;
  };
  origin: WorkflowLaunchOrigin;
  capabilities: string[];
  safety: { concurrency: number; maximumAgentLaunches: number };
  operationCounts: Partial<Record<WorkflowOperationStatus, number>>;
  operations: WorkflowOperationProjection[];
  operationOmittedCount: number;
  structures: WorkflowStructureProjection[];
  facets: readonly WorkflowSemanticFacetProjection[];
  /** Exact number of worklist facets outside the retained facet window. */
  worklistFacetOmittedCount: number;
  projectionIssues: readonly WorkflowProjectionIssue[];
  resources: WorkflowResourceProjection[];
  humanInteractions: WorkflowHumanInteractionProjection[];
  artifacts: WorkflowArtifactProjection[];
  observability: WorkflowObservabilityProjection;
  attention: Array<{ code: string; summary: string; operationId?: string }>;
  latestEventSequence: number;
  createdAt: string;
  startedAt?: string;
  updatedAt: string;
  endedAt?: string;
}

export interface WorkflowDefinitionReviewProjection {
  workflowId: string;
  name: string;
  title?: string;
  description: string;
  exposure: "human" | "model";
  policyHash: string;
  definitionHash: string;
  sourceHash: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  concurrency?: number;
  authority: {
    capabilities: WorkflowCapability[];
    descriptors: Array<{
      binding: string;
      kind: "agent-task" | "command-task";
      profile: string;
      access?: "read" | "write";
      network?: "none" | "research";
      effect?: "read-only" | "temporary";
      sourceSite: string;
    }>;
    verificationProfiles: string[];
    measurementProfiles: string[];
    dynamicResources: Array<{
      kind: "measurement-profile";
      inputPath: string;
      operationSite: string;
      metricPolicyPath?: string;
      samplingPath?: string;
    }>;
    humanInteractionSites: string[];
    suspiciousUnboundedLoops: Array<{ line: number; column: number }>;
  };
  launchBinding?: {
    snapshotHash: string;
    authority: WorkflowLaunchAuthority;
    projectTrusted: boolean;
    resources: WorkflowResourceProjection[];
  };
}

export type WorkflowInspectorPageKind =
  | "operations"
  | "worklists"
  | "attempts"
  | "artifacts"
  | "workspaces"
  | "checkpoints"
  | "workspace-edges"
  | "resources"
  | "events";

export interface WorkflowInspectorPage<T = JsonValue> {
  runId: string;
  revision: number;
  kind: WorkflowInspectorPageKind;
  entries: T[];
  nextCursor?: string;
  bytes: number;
}
