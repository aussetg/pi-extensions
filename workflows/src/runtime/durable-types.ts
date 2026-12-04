import type { JsonObject, JsonValue } from "../types.js";

export type ReasonCategory =
  | "control"
  | "human-input"
  | "approval"
  | "safety"
  | "agent-protocol"
  | "provider"
  | "infrastructure"
  | "workflow"
  | "effect"
  | "workspace"
  | "replay";

export interface StructuredReason {
  category: ReasonCategory;
  code: string;
  summary: string;
  retryable: boolean;
  operationId?: string;
  evidence?: ArtifactRef[];
  details?: JsonObject;
}

/** Host-owned containment limits; never workflow invocation authority.
 * memoryBytes, tasks and the CPU values bound each sandboxed process group
 * (agent lane, control, command, verifier); the transient unit bounds the sum. */
export interface SafetyConfiguration {
  concurrency: number;
  maximumAgentLaunches: number;
  memoryBytes: number;
  tasks: number;
  cpuQuotaPercent: number;
  cpuWeight: number;
  outputBytes: number;
  commandTimeoutMs: number;
  /** Whole semantic run (the private control process). */
  runWallClockMs: number;
  /** One agent lane, including its tools and inference waits. */
  agentWallClockMs: number;
  inferenceRequestsPerAgent: number;
  /** Run-wide estimated provider cost after which no new request starts. */
  inferenceCostStopCents: number;
  /** One provider request. */
  inferenceTimeoutMs: number;
}

/** Observed provider and host use. These values never authorize admission. */
export interface UsageMeasurement {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  providerRequests: number;
  cost: number;
  elapsedMs: number;
  complete: boolean;
}

export function zeroUsage(complete = true): UsageMeasurement {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    providerRequests: 0,
    cost: 0,
    elapsedMs: 0,
    complete,
  };
}

export interface ResourceMeasurement {
  cpuUsec?: number;
  ioReadBytes?: number;
  ioWriteBytes?: number;
  memoryCurrentBytes?: number;
  memoryPeakBytes?: number;
  tasksCurrent?: number;
  tasksPeak?: number;
  cpuPressure?: number;
  ioPressure?: number;
  memoryPressure?: number;
}

export interface ArtifactRef {
  digest: string;
  kind: string;
  mediaType: "text/plain; charset=utf-8" | "application/json" | "application/octet-stream";
  bytes: number;
}

export interface WorkspaceRef {
  kind: "checkpoint" | "workspace";
  workspaceId: string;
  objectId: string;
  authorityHash: string;
  generationAnchorHash: string;
  lineageHash?: string;
  writeScopeHash?: string;
}

export type WorkspaceWriteScope =
  | "all-semantic-project-paths"
  | { allow: string[]; deny?: string[] };

export interface ProgressMetric {
  name: string;
  value: number;
  unit?: string;
}

export interface AgentProgress {
  message?: string;
  current?: number;
  total?: number;
  metrics: ProgressMetric[];
  usage: UsageMeasurement;
  modelTurn: number;
  currentTool?: string;
  toolCount: number;
  retries: number;
  resources?: ResourceMeasurement;
  updatedAt: string;
}

/** Durable acknowledgement of the terminating finish_work call. */
export interface AgentFinishRecord {
  toolCallId: string;
  /** Hash of the complete finish_work wrapper schema. */
  schemaHash: string;
  /** Hash of the workflow-authored output schema inside the wrapper. */
  outputSchemaHash: string;
  value?: JsonValue;
  handoff: string;
  artifacts: ArtifactRef[];
  committedAt: string;
}

export type AgentTerminalToolName =
  | "finish_work"
  | "report_progress"
  | "log_result"
  | "publish_artifact";

export type AgentMediatedToolName = "web_search";
export type AgentProtocolToolName = AgentTerminalToolName | AgentMediatedToolName;
