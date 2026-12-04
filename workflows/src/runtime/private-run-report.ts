import type { WorkflowRunDatabaseReader } from "../persistence/run-database.js";
import type { WorkflowAttemptRecord, WorkflowOperationStatus } from "../persistence/run-database-types.js";
import { zeroUsage, type UsageMeasurement } from "./durable-types.js";
import { stableJson } from "../utils/stable-json.js";

/** Bounded presentation summary of a private run: what each agent did and what
 * it cost. The unprivileged control process builds it from its own SQLite;
 * root and readers only validate this exact shape. It is data, never authority. */
export interface PrivateRunReport {
  agents: PrivateRunAgentReport[];
  /** Agent operations beyond the retained window. Their usage is in `usage`. */
  agentOmittedCount: number;
  /** Sum over every agent attempt, including omitted ones. */
  usage: UsageMeasurement;
  operationCounts: Partial<Record<WorkflowOperationStatus, number>>;
}

export interface PrivateRunAgentReport {
  operationId: string;
  path: string;
  status: WorkflowAttemptRecord["status"];
  attempts: number;
  model?: string;
  usage: UsageMeasurement;
}

export const PRIVATE_RUN_REPORT_BYTES = 64 * 1024;
const AGENTS = 64;
const PATH = 512;
const MODEL = 256;
const STATUSES = new Set(["running", "waiting", "completed", "failed", "stopped", "cancelled"]);
const USAGE_NUMBERS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens",
  "providerRequests", "cost", "elapsedMs"] as const;

export function buildPrivateRunReport(database: WorkflowRunDatabaseReader): PrivateRunReport {
  const agents = new Map<string, PrivateRunAgentReport>();
  const omitted = new Set<string>();
  let usage = zeroUsage();
  let after: { createdAt: string; attemptId: string } | undefined;
  for (;;) {
    const page = database.listAttempts({ ...(after ? { after } : {}), limit: 1_024 });
    for (const attempt of page) {
      if (attempt.effect !== "agent") continue;
      const used = usageOf(attempt.usage);
      usage = addUsage(usage, used);
      let agent = agents.get(attempt.operationId);
      if (!agent) {
        if (agents.size >= AGENTS) { omitted.add(attempt.operationId); continue; }
        const path = database.readOperation(attempt.operationId)?.path ?? attempt.operationId;
        agent = { operationId: attempt.operationId, path: clip(path, PATH), status: attempt.status,
          attempts: 0, usage: zeroUsage() };
        agents.set(attempt.operationId, agent);
      }
      agent.attempts++;
      agent.status = attempt.status;
      agent.usage = addUsage(agent.usage, used);
      const model = database.readAgentTelemetry(attempt.attemptId)?.model;
      if (model) agent.model = clip(model, MODEL);
    }
    if (page.length < 1_024) break;
    const last = page.at(-1)!;
    after = { createdAt: last.createdAt, attemptId: last.attemptId };
  }
  const report = { agents: [...agents.values()], agentOmittedCount: omitted.size, usage,
    operationCounts: database.readOperationCounts() };
  assertPrivateRunReport(report);
  return report;
}

export function assertPrivateRunReport(value: unknown): asserts value is PrivateRunReport {
  const fail = (what: string): never => { throw new Error(`Private run report refused: ${what}`); };
  if (!record(value) || !exact(value, ["agentOmittedCount", "agents", "operationCounts", "usage"])) fail("shape");
  const report = value as Record<string, unknown>;
  if (!count(report.agentOmittedCount)) fail("omitted count");
  assertUsage(report.usage, fail);
  if (!record(report.operationCounts)
    || Object.entries(report.operationCounts).some(([key, n]) => !STATUSES.has(key) || !count(n))) fail("operation counts");
  if (!Array.isArray(report.agents) || report.agents.length > AGENTS) fail("agent window");
  const seen = new Set<string>();
  for (const agent of report.agents as unknown[]) {
    if (!record(agent) || !exact(agent, ["attempts", "operationId", "path", "status", "usage"], ["model"])) fail("agent shape");
    const a = agent as Record<string, unknown>;
    if (typeof a.operationId !== "string" || !/^operation_[a-f0-9]{32}$/u.test(a.operationId) || seen.has(a.operationId)) {
      fail("agent identity");
    }
    seen.add(a.operationId as string);
    if (!text(a.path, PATH) || !STATUSES.has(a.status as string) || !count(a.attempts) || a.attempts === 0
      || (a.model !== undefined && !text(a.model, MODEL))) fail("agent fields");
    assertUsage(a.usage, fail);
  }
  if (Buffer.byteLength(stableJson(value)) > PRIVATE_RUN_REPORT_BYTES) fail("byte bound");
}

function assertUsage(value: unknown, fail: (what: string) => never) {
  if (!record(value) || !exact(value, [...USAGE_NUMBERS, "complete"]) || typeof value.complete !== "boolean"
    || USAGE_NUMBERS.some(key => typeof value[key] !== "number" || !Number.isFinite(value[key]) || (value[key] as number) < 0)) {
    fail("usage");
  }
}

/** Attempt usage is stored as JSON. Anything malformed counts as zero and
 * marks the measurement incomplete instead of failing the report. */
function usageOf(value: unknown): UsageMeasurement {
  const result = zeroUsage(record(value) && value.complete === true);
  if (!record(value)) return { ...result, complete: false };
  for (const key of USAGE_NUMBERS) {
    const n = value[key];
    if (typeof n === "number" && Number.isFinite(n) && n >= 0) result[key] = n;
    else result.complete = false;
  }
  return result;
}

function addUsage(left: UsageMeasurement, right: UsageMeasurement): UsageMeasurement {
  const result = { ...left, complete: left.complete && right.complete };
  for (const key of USAGE_NUMBERS) result[key] = left[key] + right[key];
  return result;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) {
  const keys = Object.keys(value);
  return required.every(key => key in value) && keys.every(key => required.includes(key) || optional.includes(key));
}
function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
function text(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit;
}
function clip(value: string, limit: number) {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}
