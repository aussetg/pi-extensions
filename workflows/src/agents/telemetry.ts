import type {
  WorkflowAgentActivityRecord,
  WorkflowAgentTelemetryRecord,
} from "../persistence/run-database-types.js";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import {
  AGENT_PROGRESS_LIMITS,
  AGENT_TELEMETRY_LIMITS,
} from "../runtime/agent-progress-limits.js";
import {
  zeroUsage,
  type AgentFinishRecord,
  type AgentProgress,
  type ArtifactRef,
  type StructuredReason,
  type UsageMeasurement,
} from "../runtime/durable-types.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import type { AgentEvent, AgentEventSink } from "./executor.js";
import { assertAgentToolCallId } from "./tool-call-id.js";

const IMMEDIATE_AGENT_EVENTS = new Set<AgentEvent["type"]>([
  "execution-start",
  "session-open",
  "model-end",
  "progress",
  "result-log",
  "artifact-published",
  "workspace-change",
  "compaction-end",
  "provider-retry",
  "infrastructure-retry",
  "finish-committed",
  "cancel-requested",
  "termination",
]);

export interface WorkflowAgentTelemetrySinkOptions {
  /** Focused tests may lower, but never raise, the durable activity bounds. */
  limits?: {
    retainedActivities?: number;
    activityBytes?: number;
    activityPayloadBytes?: number;
  };
}

/** Reduces worker events to one state row and a bounded activity window. */
export class WorkflowAgentTelemetrySink implements AgentEventSink {
  private tail: Promise<void> = Promise.resolve();
  private readonly limits: NonNullable<WorkflowAgentTelemetrySinkOptions["limits"]>;
  private readonly states = new Map<string, WorkflowAgentTelemetryRecord>();
  private readonly persistedAt = new Map<string, string>();

  constructor(
    private readonly database: WorkflowRunDatabase,
    options: WorkflowAgentTelemetrySinkOptions = {},
  ) {
    this.limits = {
      retainedActivities: lowered(
        options.limits?.retainedActivities,
        AGENT_TELEMETRY_LIMITS.retainedActivities,
        "retained agent activities",
      ),
      activityBytes: lowered(
        options.limits?.activityBytes,
        AGENT_TELEMETRY_LIMITS.activityBytes,
        "agent activity bytes",
      ),
      activityPayloadBytes: lowered(
        options.limits?.activityPayloadBytes,
        AGENT_TELEMETRY_LIMITS.activityPayloadBytes,
        "agent activity payload bytes",
      ),
    };
  }

  emit(event: AgentEvent): Promise<void> {
    const next = this.tail.then(() => this.record(event));
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async record(event: AgentEvent): Promise<void> {
    assertEventBase(event);
    const attempt = this.database.readAttempt(event.attemptId);
    if (!attempt
      || attempt.effect !== "agent"
      || attempt.operationId !== event.operationId
      || attempt.executionId !== event.executionId) {
      throw new Error("Agent event differs from its exact workflow attempt");
    }
    let current = this.states.get(event.attemptId);
    if (!current) {
      const previous = this.database.readAgentTelemetry(event.attemptId);
      current = previous ?? initialState(event, attempt.runId);
      if (previous) {
        this.persistedAt.set(event.attemptId, previous.updatedAt);
      }
    }
    const recordedEvent = Date.parse(event.at) < Date.parse(current.updatedAt)
      ? { ...event, at: current.updatedAt } as AgentEvent
      : event;

    const reduced = reduce(current, recordedEvent);
    if (!shouldPersist(
      recordedEvent,
      this.persistedAt.get(event.attemptId),
    )) {
      this.states.set(event.attemptId, reduced);
      return;
    }
    const payload = activityPayload(recordedEvent);
    const payloadBytes = Buffer.byteLength(stableJson(payload), "utf8");
    if (payloadBytes > this.limits.activityPayloadBytes!) {
      throw new Error("Agent activity payload exceeds its configured bound");
    }
    const activity: WorkflowAgentActivityRecord = {
      attemptId: event.attemptId,
      ordinal: current.activityCount + 1,
      sourceSequence: recordedEvent.sequence,
      type: recordedEvent.type,
      payload,
      payloadBytes,
      at: recordedEvent.at,
    };
    const stored = this.database.writeAgentTelemetry({
      state: {
        ...reduced,
        activityCount: activity.ordinal,
        omittedActivityCount: current.omittedActivityCount,
      },
      activity,
      limits: this.limits,
    });
    // Legacy readers may deliberately omit the observability tables. Keep
    // reducing/coalescing in memory rather than turning advisory telemetry
    // into an authoritative workflow failure.
    this.states.set(event.attemptId, stored ?? reduced);
    this.persistedAt.set(event.attemptId, stored?.updatedAt ?? recordedEvent.at);
  }
}

/**
 * Explicit progress/evidence and lifecycle boundaries are durable immediately.
 * Model/tool chatter is still reduced into the current state, but can cause at
 * most one SQLite transaction per interval.
 */
function shouldPersist(
  event: AgentEvent,
  lastPersistedAt: string | undefined,
): boolean {
  if (IMMEDIATE_AGENT_EVENTS.has(event.type)) return true;
  if (!lastPersistedAt) return true;
  return Date.parse(event.at) - Date.parse(lastPersistedAt)
    >= AGENT_TELEMETRY_LIMITS.persistenceIntervalMs;
}

function initialState(event: AgentEvent, runId: string): WorkflowAgentTelemetryRecord {
  const progress: AgentProgress = {
    metrics: [],
    usage: zeroUsage(),
    modelTurn: 0,
    toolCount: 0,
    retries: 0,
    workspaceChanged: false,
    workspaceChangeCount: 0,
    recentWorkspaceChanges: [],
    updatedAt: event.at,
  };
  return {
    attemptId: event.attemptId,
    runId,
    operationId: event.operationId,
    executionId: event.executionId,
    phase: "starting",
    lastEventType: event.type,
    progress,
    activityCount: 0,
    omittedActivityCount: 0,
    createdAt: event.at,
    updatedAt: event.at,
  };
}

function reduce(
  state: WorkflowAgentTelemetryRecord,
  event: AgentEvent,
): WorkflowAgentTelemetryRecord {
  const progress: AgentProgress = {
    ...state.progress,
    metrics: structuredClone(state.progress.metrics),
    usage: structuredClone(state.progress.usage),
    recentWorkspaceChanges: [...state.progress.recentWorkspaceChanges],
    updatedAt: event.at,
  };
  let phase = state.phase;
  let agentSessionId = state.agentSessionId;
  let model = state.model;

  switch (event.type) {
    case "execution-start":
      if (event.pid !== undefined && (!Number.isSafeInteger(event.pid) || event.pid < 1)) {
        throw new TypeError("Invalid agent execution pid");
      }
      if (event.unit !== undefined) boundedText(event.unit, "agent execution unit", 512);
      phase = "starting";
      delete progress.currentTool;
      break;
    case "session-open":
      agentSessionId = identifier(event.agentSessionId, "agent session id");
      if (typeof event.resumed !== "boolean") throw new TypeError("Invalid agent session resume state");
      phase = "idle";
      break;
    case "model-start":
      model = boundedText(event.model, "agent model", 512);
      progress.modelTurn = nonnegative(event.turn, "agent model turn");
      phase = "model";
      break;
    case "model-end":
      progress.modelTurn = nonnegative(event.turn, "agent model turn");
      if (event.usage) progress.usage = addUsage(progress.usage, usage(event.usage));
      if (event.stopReason !== undefined) boundedText(event.stopReason, "agent stop reason", 256);
      phase = "idle";
      break;
    case "tool-start":
      assertAgentToolCallId(event.toolCallId);
      progress.currentTool = boundedText(event.toolName, "agent tool name", 256);
      progress.toolCount++;
      phase = "tool";
      break;
    case "tool-end":
      assertAgentToolCallId(event.toolCallId);
      boundedText(event.toolName, "agent tool name", 256);
      if (typeof event.isError !== "boolean") throw new TypeError("Invalid agent tool result state");
      delete progress.currentTool;
      phase = "idle";
      break;
    case "progress": {
      const reported = reportedProgress(event.progress);
      if (reported.message !== undefined) progress.message = reported.message;
      else delete progress.message;
      if (reported.current !== undefined) progress.current = reported.current;
      else delete progress.current;
      if (reported.total !== undefined) progress.total = reported.total;
      else delete progress.total;
      progress.metrics = reported.metrics;
      if (reported.resources) progress.resources = reported.resources;
      break;
    }
    case "result-log":
      boundedText(event.message, "agent result log", AGENT_PROGRESS_LIMITS.logScalars);
      if (event.artifact) artifact(event.artifact);
      break;
    case "artifact-published":
      artifact(event.artifact);
      if (event.name !== undefined) boundedText(event.name, "agent artifact name", 128);
      break;
    case "workspace-change": {
      hash(event.mutationHead, "agent workspace mutation head");
      const changed = paths(event.changedPaths);
      progress.workspaceChanged = true;
      progress.workspaceChangeCount++;
      progress.recentWorkspaceChanges = uniqueTail(
        [...progress.recentWorkspaceChanges, ...changed],
        AGENT_PROGRESS_LIMITS.recentWindow,
      );
      break;
    }
    case "compaction-start":
      break;
    case "compaction-end":
      nonnegative(event.summaryBytes, "agent compaction summary bytes");
      break;
    case "provider-retry":
      progress.retries++;
      if (event.delayMs !== undefined) nonnegative(event.delayMs, "agent provider retry delay");
      if (event.message !== undefined) boundedText(event.message, "agent provider retry", 2_000);
      phase = "retrying";
      break;
    case "infrastructure-retry":
      progress.retries++;
      nonnegative(event.failure, "agent infrastructure failure count");
      nonnegative(event.delayMs, "agent infrastructure retry delay");
      reason(event.reason);
      phase = "retrying";
      break;
    case "finish-requested":
      assertAgentToolCallId(event.toolCallId, "agent finish tool call id");
      break;
    case "finish-committed":
      finishPayload(event.finish);
      phase = "idle";
      break;
    case "cancel-requested":
      if (!["run-stop", "scope-failure", "stop-effect", "coordinator-shutdown"].includes(event.reason)) {
        throw new TypeError("Invalid agent cancellation reason");
      }
      phase = "stopping";
      break;
    case "termination":
      if (!["finished", "yielded", "failed", "stopped"].includes(event.outcome)) {
        throw new TypeError("Invalid agent termination outcome");
      }
      if (event.reason) reason(event.reason);
      phase = event.outcome === "failed" && event.reason?.retryable
        ? "retrying"
        : event.outcome;
      delete progress.currentTool;
      break;
  }

  return {
    ...state,
    phase,
    ...(agentSessionId ? { agentSessionId } : {}),
    ...(model ? { model } : {}),
    lastEventType: event.type,
    progress,
    updatedAt: event.at,
  };
}

function activityPayload(
  event: AgentEvent,
): JsonObject {
  switch (event.type) {
    case "execution-start":
      return {
        ...(event.pid !== undefined ? { pid: event.pid } : {}),
        ...(event.unit !== undefined ? { unit: event.unit } : {}),
      };
    case "session-open":
      return { agentSessionId: event.agentSessionId, resumed: event.resumed };
    case "model-start":
      return { model: event.model, turn: event.turn };
    case "model-end":
      return {
        turn: event.turn,
        ...(event.usage ? { usage: usage(event.usage) as unknown as JsonObject } : {}),
        ...(event.stopReason ? { stopReason: event.stopReason } : {}),
      };
    case "tool-start":
      return { toolCallId: event.toolCallId, toolName: event.toolName };
    case "tool-end":
      return {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
      };
    case "progress": {
      const progress = reportedProgress(event.progress);
      return {
        ...(progress.message ? { message: progress.message } : {}),
        ...(progress.current !== undefined ? { current: progress.current } : {}),
        ...(progress.total !== undefined ? { total: progress.total } : {}),
        metrics: progress.metrics as unknown as JsonValue,
      };
    }
    case "result-log":
      return {
        message: event.message,
        ...(event.artifact ? { artifact: artifact(event.artifact) as unknown as JsonObject } : {}),
      };
    case "artifact-published":
      return {
        artifact: artifact(event.artifact) as unknown as JsonObject,
        ...(event.name ? { name: event.name } : {}),
      };
    case "workspace-change":
      return {
        mutationHead: event.mutationHead,
        changedPaths: paths(event.changedPaths),
      };
    case "compaction-start":
      return {};
    case "compaction-end":
      return { summaryBytes: event.summaryBytes };
    case "provider-retry":
      return {
        ...(event.delayMs !== undefined ? { delayMs: event.delayMs } : {}),
        ...(event.message ? { message: event.message } : {}),
      };
    case "infrastructure-retry":
      return {
        failure: event.failure,
        delayMs: event.delayMs,
        reason: reason(event.reason) as unknown as JsonObject,
      };
    case "finish-requested":
      return { toolCallId: event.toolCallId };
    case "finish-committed":
      return finishPayload(event.finish);
    case "cancel-requested":
      return { reason: event.reason };
    case "termination":
      return {
        outcome: event.outcome,
        ...(event.reason ? { reason: reason(event.reason) as unknown as JsonObject } : {}),
      };
  }
}

function reportedProgress(
  value: Extract<AgentEvent, { type: "progress" }>["progress"],
): Pick<
  AgentProgress,
  "message" | "current" | "total" | "metrics" | "resources"
> {
  const result: Pick<AgentProgress, "metrics"> & Partial<Pick<
    AgentProgress,
    "message" | "current" | "total" | "resources"
  >> = { metrics: [] };
  if (value.message !== undefined) {
    result.message = boundedText(value.message, "agent progress message", AGENT_PROGRESS_LIMITS.messageScalars);
  }
  if (value.current !== undefined) result.current = nonnegative(value.current, "agent progress current");
  if (value.total !== undefined) result.total = nonnegative(value.total, "agent progress total");
  if (!Array.isArray(value.metrics) || value.metrics.length > AGENT_PROGRESS_LIMITS.metrics) {
    throw new TypeError("Invalid agent progress metrics");
  }
  result.metrics = value.metrics.map(metric => ({
    name: boundedText(metric.name, "agent progress metric name", AGENT_PROGRESS_LIMITS.metricNameScalars),
    value: finite(metric.value, "agent progress metric"),
    ...(metric.unit !== undefined ? {
      unit: boundedText(metric.unit, "agent progress metric unit", AGENT_PROGRESS_LIMITS.metricUnitScalars),
    } : {}),
  }));
  if (value.resources) result.resources = structuredClone(value.resources);
  return result;
}

function usage(value: UsageMeasurement): UsageMeasurement {
  if (typeof value.complete !== "boolean") {
    throw new TypeError("Invalid agent usage completeness");
  }
  return {
    inputTokens: nonnegative(value.inputTokens, "agent input tokens"),
    outputTokens: nonnegative(value.outputTokens, "agent output tokens"),
    cacheReadTokens: nonnegative(value.cacheReadTokens, "agent cache read tokens"),
    cacheWriteTokens: nonnegative(value.cacheWriteTokens, "agent cache write tokens"),
    providerRequests: nonnegative(value.providerRequests, "agent provider requests"),
    cost: nonnegativeNumber(value.cost, "agent cost"),
    elapsedMs: nonnegative(value.elapsedMs, "agent elapsed milliseconds"),
    complete: value.complete,
  };
}

function addUsage(left: UsageMeasurement, right: UsageMeasurement): UsageMeasurement {
  return {
    inputTokens: safeAdd(left.inputTokens, right.inputTokens, "agent input tokens"),
    outputTokens: safeAdd(left.outputTokens, right.outputTokens, "agent output tokens"),
    cacheReadTokens: safeAdd(left.cacheReadTokens, right.cacheReadTokens, "agent cache read tokens"),
    cacheWriteTokens: safeAdd(left.cacheWriteTokens, right.cacheWriteTokens, "agent cache write tokens"),
    providerRequests: safeAdd(left.providerRequests, right.providerRequests, "agent provider requests"),
    cost: finite(left.cost + right.cost, "agent cost"),
    elapsedMs: safeAdd(left.elapsedMs, right.elapsedMs, "agent elapsed milliseconds"),
    complete: left.complete && right.complete,
  };
}

function finishPayload(value: AgentFinishRecord): JsonObject {
  assertAgentToolCallId(value.toolCallId, "agent finish tool call id");
  hash(value.schemaHash, "agent finish schema hash");
  hash(value.outputSchemaHash, "agent finish output schema hash");
  isoDate(value.committedAt, "agent finish commit time");
  return {
    toolCallId: value.toolCallId,
    schemaHash: value.schemaHash,
    outputSchemaHash: value.outputSchemaHash,
    handoffHash: stableHash(value.handoff),
    artifacts: value.artifacts.map(entry => artifact(entry)) as unknown as JsonValue,
    committedAt: value.committedAt,
  };
}

function reason(value: StructuredReason): StructuredReason {
  if (![
    "control", "human-input", "approval", "safety", "agent-protocol",
    "provider", "infrastructure", "workflow", "effect", "workspace", "replay",
  ].includes(value.category)) {
    throw new TypeError("Invalid agent reason category");
  }
  boundedText(value.code, "agent reason code", 256);
  boundedText(value.summary, "agent reason summary", 2_000);
  if (typeof value.retryable !== "boolean") throw new TypeError("Invalid agent reason retryability");
  return {
    category: value.category,
    code: value.code,
    summary: value.summary,
    retryable: value.retryable,
    ...(value.operationId ? { operationId: identifier(value.operationId, "agent reason operation id") } : {}),
  };
}

function artifact(value: ArtifactRef): ArtifactRef {
  hash(value.digest, "agent artifact digest");
  boundedText(value.kind, "agent artifact kind", 256);
  if (![
    "text/plain; charset=utf-8",
    "application/json",
    "application/octet-stream",
  ].includes(value.mediaType)) {
    throw new TypeError("Invalid agent artifact media type");
  }
  nonnegative(value.bytes, "agent artifact bytes");
  return {
    digest: value.digest,
    kind: value.kind,
    mediaType: value.mediaType,
    bytes: value.bytes,
  };
}

function paths(values: readonly string[]): string[] {
  if (!Array.isArray(values)) throw new TypeError("Invalid agent workspace changes");
  return values.slice(0, AGENT_PROGRESS_LIMITS.recentWorkspacePaths).map(value =>
    boundedText(value, "agent workspace path", AGENT_PROGRESS_LIMITS.workspacePathScalars));
}

function uniqueTail(values: readonly string[], maximum: number): string[] {
  const result: string[] = [];
  for (const value of values) {
    const existing = result.indexOf(value);
    if (existing >= 0) result.splice(existing, 1);
    result.push(value);
  }
  return result.slice(-maximum);
}

function assertEventBase(event: AgentEvent): void {
  if (!event || typeof event !== "object") throw new TypeError("Agent event is missing");
  identifier(event.executionId, "agent event execution id");
  identifier(event.operationId, "agent event operation id");
  identifier(event.attemptId, "agent event attempt id");
  if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) {
    throw new TypeError("Invalid agent event sequence");
  }
  isoDate(event.at, "agent event time");
}

function identifier(value: string, label: string): string {
  if (typeof value !== "string"
    || value.length > 256
    || !/^[A-Za-z0-9][A-Za-z0-9._:@/+~-]*$/u.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function hash(value: string, label: string): string {
  if (!/^sha256:[a-f0-9]{64}$/u.test(value)) throw new TypeError(`Invalid ${label}`);
  return value;
}

function isoDate(value: string, label: string): string {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function boundedText(value: string, label: string, maximum: number): string {
  if (typeof value !== "string" || value.length === 0
    || Array.from(value).length > maximum
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function nonnegative(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Invalid ${label}`);
  return value;
}

function nonnegativeNumber(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) throw new TypeError(`Invalid ${label}`);
  return value;
}

function finite(value: number, label: string): number {
  if (!Number.isFinite(value)
    || Math.abs(value) > AGENT_PROGRESS_LIMITS.metricAbsoluteValue) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function safeAdd(left: number, right: number, label: string): number {
  const result = left + right;
  if (!Number.isSafeInteger(result) || result < 0) throw new TypeError(`Invalid ${label}`);
  return result;
}

function lowered(value: number | undefined, maximum: number, label: string): number {
  const result = value ?? maximum;
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) {
    throw new TypeError(`${label} must be 1–${maximum}`);
  }
  return result;
}
