import fs from "node:fs";
import type { WorkflowRunDatabaseReader } from "../persistence/run-database.js";
import type { WorkflowInvocationSnapshot } from "../persistence/workflow-invocation.js";
import { readWorkflowRunProjection } from "../projection/run-projection.js";
import { WORKFLOW_PROJECTION_LIMITS, type WorkflowRunProjection } from "../projection/types.js";
import { stableJson } from "../utils/stable-json.js";
import { stableHash } from "../utils/hashes.js";
import { privateAwait } from "./private-mailbox.js";
import { READ, fd } from "./held.js";
import { STORAGE_UID } from "./identities.js";

/**
 * Live presentation of a private run.
 *
 * The unprivileged control process owns run.sqlite. It projects the run with
 * the ordinary projector, strips every evidence and physical handle, and
 * replaces `/state/presentation/live.json` as the run moves. The root owner
 * relays a validated, re-sanitized copy into the run's root-owned
 * presentation directory, where the caller's session reads it.
 *
 * Presentation only: no status, replay, settlement or acceptance decision
 * reads this record. The published terminal record stays authoritative.
 */
export type PrivateLiveProjection = Omit<WorkflowRunProjection, "privateExecution">;

export const PRIVATE_LIVE_NAME = "live.json";
export const PRIVATE_LIVE_BYTES = 512 * 1024;
const WRITE_INTERVAL_MS = 500;

const RUN_KEYS = [
  "runId", "shortRunId", "workflowId", "workflowName", "title", "description", "revision", "status",
  "launch", "origin", "capabilities", "safety", "operationCounts", "operations", "operationOmittedCount",
  "structures", "facets", "worklistFacetOmittedCount", "projectionIssues", "humanInteractions",
  "observability", "attention", "latestEventSequence", "createdAt", "startedAt", "updatedAt", "endedAt",
] as const;

/** Whitelisted copy without checkpoints, artifacts, resources, replay
 * sources, execution IDs or agent sessions. Facets keep their evidence
 * identities: those are content hashes, not handles. */
export function privateLiveProjection(projection: WorkflowRunProjection | PrivateLiveProjection): PrivateLiveProjection {
  const source = projection as unknown as Record<string, unknown>;
  const value: Record<string, unknown> = {};
  for (const key of RUN_KEYS) if (source[key] !== undefined) value[key] = structuredClone(source[key]);
  const live = value as unknown as PrivateLiveProjection & { resources: []; artifacts: [] };
  live.resources = [];
  live.artifacts = [];
  for (const operation of live.operations) {
    delete operation.checkpoint;
    delete operation.replay;
    operation.outputArtifacts = [];
  }
  for (const attempt of live.observability.attempts) {
    delete attempt.executionId;
    delete attempt.resources;
    if (attempt.agent) delete attempt.agent.agentSessionId;
  }
  return live;
}

/** Shape the renderers rely on. A malformed record is dropped, never shown. */
export function assertPrivateLiveProjection(value: unknown, runId: string): asserts value is PrivateLiveProjection {
  const fail = (what: string): never => { throw new Error(`Private live presentation is malformed: ${what}`); };
  const run = object(value) ?? fail("run");
  if (run.runId !== runId) fail("runId");
  for (const key of ["shortRunId", "workflowId", "workflowName", "description", "status", "createdAt", "updatedAt"]) {
    if (typeof run[key] !== "string") fail(key);
  }
  for (const key of ["revision", "operationOmittedCount", "worklistFacetOmittedCount", "latestEventSequence"]) {
    if (!count(run[key])) fail(key);
  }
  if (!["queued", "running", "waiting", "paused", "completed", "failed", "stopped"].includes(run.status as string)) fail("status");
  const operations = list(run.operations, WORKFLOW_PROJECTION_LIMITS.overviewOperations + 32) ?? fail("operations");
  for (const entry of operations) {
    const operation = object(entry) ?? fail("operation");
    for (const key of ["operationId", "scopeId", "scopePath", "path", "kind", "status", "sourceSite", "createdAt", "updatedAt"]) {
      if (typeof operation[key] !== "string") fail(`operation.${key}`);
    }
    for (const key of ["depth", "cursor", "ordinal"]) if (!count(operation[key])) fail(`operation.${key}`);
    if (!list(operation.outputArtifacts, 64)) fail("operation.outputArtifacts");
  }
  for (const entry of list(run.structures, 256) ?? fail("structures")) {
    const structure = object(entry) ?? fail("structure");
    if (!["parallel", "map"].includes(structure.kind as string) || !list(structure.lanes, 4_096)) fail("structure");
  }
  for (const entry of list(run.facets, 64) ?? fail("facets")) {
    const facet = object(entry) ?? fail("facet");
    if (!["worklist", "experiment-series"].includes(facet.kind as string) || typeof facet.facetId !== "string") fail("facet");
  }
  for (const key of ["projectionIssues", "humanInteractions", "attention", "capabilities"] as const) {
    if (!list(run[key], 256)) fail(key);
  }
  if (!object(run.operationCounts) || !object(run.safety) || !object(run.launch) || !object(run.origin)) fail("run metadata");
  const observability = object(run.observability) ?? fail("observability");
  if (typeof observability.updateToken !== "string" || !count(observability.attemptOmittedCount)
    || !list(observability.effectProgress, 256)) fail("observability");
  for (const entry of list(observability.attempts, WORKFLOW_PROJECTION_LIMITS.overviewAttempts + 32) ?? fail("attempts")) {
    const attempt = object(entry) ?? fail("attempt");
    for (const key of ["attemptId", "operationId", "effect", "status", "createdAt", "updatedAt"]) {
      if (typeof attempt[key] !== "string") fail(`attempt.${key}`);
    }
    if (!count(attempt.number) || !object(attempt.usage)) fail("attempt");
    if (attempt.agent !== undefined) {
      const agent = object(attempt.agent) ?? fail("attempt.agent");
      if (typeof agent.phase !== "string" || !object(agent.progress) || !list(agent.recentActivity, 64)) fail("attempt.agent");
    }
  }
}

/** Control side: replaces live.json whenever the projection changes. */
export function writePrivateLivePresentation(input: {
  database: WorkflowRunDatabaseReader;
  snapshot: WorkflowInvocationSnapshot;
  directory: string;
}) {
  let last = "", timer: NodeJS.Timeout | undefined, stopped = false;
  const write = () => {
    try {
      const live = privateLiveProjection(readWorkflowRunProjection(input.database, input.snapshot));
      const bytes = Buffer.from(`${stableJson(live)}\n`);
      if (bytes.length > PRIVATE_LIVE_BYTES) return;
      const hash = stableHash(live);
      if (hash === last) return;
      const pending = `${input.directory}/.${PRIVATE_LIVE_NAME}.pending`;
      fs.writeFileSync(pending, bytes, { mode: 0o600 });
      fs.renameSync(pending, `${input.directory}/${PRIVATE_LIVE_NAME}`);
      last = hash;
    } catch { /* presentation only; the next tick retries */ }
  };
  const tick = () => {
    if (stopped) return;
    write();
    timer = setTimeout(tick, WRITE_INTERVAL_MS);
    timer.unref?.();
  };
  tick();
  return {
    /** Final picture, written once after the run settles. */
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      write();
    },
  };
}

let liveListener: ((live: PrivateLiveProjection) => Promise<void>) | undefined;
/** One owner process serves one run, so one listener is enough. */
export function onPrivateLive(listener: typeof liveListener) { liveListener = listener; }

/** Root side: forwards each new validated live.json to the run's publication. */
export function relayPrivateLivePresentation(input: {
  directory: fs.promises.FileHandle;
  runId: string;
}) {
  const controller = new AbortController();
  let last = "";
  const forward = async () => {
    try {
      const live = await readWorkerLive(input.directory, input.runId);
      if (!live) return;
      const hash = stableHash(live);
      if (hash === last) return;
      last = hash;
      await liveListener?.(live);
    } catch (error) {
      process.stderr.write(`Private live presentation was not relayed: ${String(error).slice(0, 512)}\n`);
    }
  };
  const loop = (async () => {
    try {
      // Resolves only on abort; every wake-up forwards the newest picture.
      await privateAwait(fd(input.directory), PRIVATE_LIVE_NAME, async () => {
        await forward();
        return undefined;
      }, controller.signal);
    } catch { /* aborted */ }
  })();
  return {
    async stop() {
      controller.abort();
      await loop;
      await forward();
    },
  };
}

async function readWorkerLive(directory: fs.promises.FileHandle, runId: string): Promise<PrivateLiveProjection | undefined> {
  let file: fs.promises.FileHandle;
  try { file = await fs.promises.open(`${fd(directory)}/${PRIVATE_LIVE_NAME}`, READ); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.uid !== STORAGE_UID
      || before.size < 2 || before.size > PRIVATE_LIVE_BYTES) {
      throw new Error("Private live presentation lost custody or exceeds its bound");
    }
    const bytes = Buffer.alloc(before.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used !== before.size) throw new Error("Private live presentation changed during read");
    const value: unknown = JSON.parse(bytes.subarray(0, used).toString("utf8"));
    assertPrivateLiveProjection(value, runId);
    return privateLiveProjection(value);
  } finally { await file.close(); }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function list(value: unknown, maximum: number): unknown[] | undefined {
  return Array.isArray(value) && value.length <= maximum ? value : undefined;
}

function count(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
