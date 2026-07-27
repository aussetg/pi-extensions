import fs from "node:fs";
import path from "node:path";
import {
  canonicalJsonObject,
  deepFreezeJson,
  type CanonicalJsonLimits,
} from "../definition/canonical-json.js";
import { readBoundedTextFile } from "../persistence/safe-paths.js";
import type { JsonObject } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  WORKFLOW_SCHEDULE_UNIT_PROJECTION_INTENT_FORMAT_VERSION,
  assertWorkflowScheduleId,
} from "./contracts.js";
import type {
  WorkflowScheduleDesiredTimerState,
  WorkflowScheduleState,
  WorkflowScheduleStatus,
  WorkflowScheduleUnitProjectionIntent,
  WorkflowScheduleUnitProjectionIntentBody,
} from "./types.js";

const INTENT_BYTES = 64 * 1024;
const INTENT_LIMITS: CanonicalJsonLimits = Object.freeze({
  maxBytes: INTENT_BYTES,
  maxDepth: 4,
  maxNodes: 32,
  maxStringScalars: 4_096,
});
const HASH = /^sha256:[a-f0-9]{64}$/u;
const FIELDS = [
  "definitionHash",
  "desiredTimerState",
  "formatVersion",
  "intentHash",
  "projectionHash",
  "registeredAt",
  "scheduleId",
  "stateRevision",
  "stateStatus",
] as const;
const BODY_FIELDS = FIELDS.filter(field => field !== "intentHash");
const STATUSES = new Set<WorkflowScheduleStatus>([
  "enabled",
  "paused",
  "blocked",
  "expired",
]);

export function desiredWorkflowScheduleTimerState(
  status: WorkflowScheduleStatus,
): WorkflowScheduleDesiredTimerState {
  if (!STATUSES.has(status)) {
    throw new TypeError("Invalid workflow schedule projection status");
  }
  return status === "enabled" ? "enabled" : "disabled";
}

function createWorkflowScheduleUnitProjectionIntent(
  value: WorkflowScheduleUnitProjectionIntentBody,
): WorkflowScheduleUnitProjectionIntent {
  const body = canonicalJsonObject(value, INTENT_LIMITS) as unknown as
    WorkflowScheduleUnitProjectionIntentBody;
  assertIntentBody(body);
  return deepFreezeJson({
    ...body,
    intentHash: stableHash(body),
  } as unknown as JsonObject) as unknown as
    WorkflowScheduleUnitProjectionIntent;
}

export function workflowScheduleUnitProjectionIntentFor(
  state: WorkflowScheduleState,
  projectionHash: string,
): WorkflowScheduleUnitProjectionIntent {
  return createWorkflowScheduleUnitProjectionIntent({
    formatVersion: WORKFLOW_SCHEDULE_UNIT_PROJECTION_INTENT_FORMAT_VERSION,
    scheduleId: state.scheduleId,
    definitionHash: state.definitionHash,
    stateRevision: state.revision,
    stateStatus: state.status,
    desiredTimerState: desiredWorkflowScheduleTimerState(state.status),
    projectionHash,
    registeredAt: state.updatedAt,
  });
}

export function normalizeWorkflowScheduleUnitProjectionIntent(
  value: unknown,
): WorkflowScheduleUnitProjectionIntent {
  const canonical = canonicalJsonObject(value, INTENT_LIMITS);
  assertExactKeys(canonical, FIELDS);
  const { intentHash, ...body } = canonical;
  if (typeof intentHash !== "string" || !HASH.test(intentHash)) {
    throw new TypeError(
      "Invalid workflow schedule unit projection intent hash",
    );
  }
  assertIntentBody(body as unknown as WorkflowScheduleUnitProjectionIntentBody);
  if (stableHash(body) !== intentHash) {
    throw new TypeError(
      "Workflow schedule unit projection intent hash does not match its body",
    );
  }
  return deepFreezeJson(canonical) as unknown as
    WorkflowScheduleUnitProjectionIntent;
}

export async function readWorkflowScheduleUnitProjectionIntent(
  file: string,
): Promise<WorkflowScheduleUnitProjectionIntent | undefined> {
  let source: string;
  try {
    source = await readBoundedTextFile(file, INTENT_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error(
      "Workflow schedule unit projection intent is not JSON",
    );
  }
  if (source !== `${stableJson(value)}\n`) {
    throw new Error(
      "Workflow schedule unit projection intent is not canonical",
    );
  }
  return normalizeWorkflowScheduleUnitProjectionIntent(value);
}

export async function writeWorkflowScheduleUnitProjectionIntent(
  file: string,
  value: WorkflowScheduleUnitProjectionIntent,
): Promise<void> {
  const intent = normalizeWorkflowScheduleUnitProjectionIntent(value);
  const directory = path.dirname(file);
  const existing = await readWorkflowScheduleUnitProjectionIntent(file);
  if (existing) {
    if (existing.intentHash !== intent.intentHash) {
      throw new Error(
        "Another workflow schedule unit projection intent is pending",
      );
    }
    return;
  }
  const handle = await fs.promises.open(file, "wx", 0o600);
  try {
    await handle.writeFile(`${stableJson(intent)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(directory);
}

export async function clearWorkflowScheduleUnitProjectionIntent(
  file: string,
  expectedIntentHash: string,
): Promise<void> {
  if (!HASH.test(expectedIntentHash)) {
    throw new TypeError(
      "Invalid expected workflow schedule unit projection intent hash",
    );
  }
  const existing = await readWorkflowScheduleUnitProjectionIntent(file);
  if (!existing) return;
  if (existing.intentHash !== expectedIntentHash) {
    throw new Error(
      "Workflow schedule unit projection intent changed before completion",
    );
  }
  await fs.promises.rm(file);
  await syncDirectory(path.dirname(file));
}

function assertIntentBody(
  value: WorkflowScheduleUnitProjectionIntentBody,
): void {
  assertExactKeys(value as unknown as JsonObject, BODY_FIELDS);
  if (value.formatVersion
      !== WORKFLOW_SCHEDULE_UNIT_PROJECTION_INTENT_FORMAT_VERSION) {
    throw new TypeError(
      "Unsupported workflow schedule unit projection intent format",
    );
  }
  assertWorkflowScheduleId(value.scheduleId);
  if (!HASH.test(value.definitionHash)
    || !HASH.test(value.projectionHash)) {
    throw new TypeError(
      "Invalid workflow schedule unit projection authority hash",
    );
  }
  if (!Number.isSafeInteger(value.stateRevision)
    || value.stateRevision < 1
    || !STATUSES.has(value.stateStatus)
    || (value.desiredTimerState !== "enabled"
      && value.desiredTimerState !== "disabled")
    || value.desiredTimerState
      !== desiredWorkflowScheduleTimerState(value.stateStatus)) {
    throw new TypeError(
      "Invalid workflow schedule unit projection state",
    );
  }
  if (typeof value.registeredAt !== "string"
    || !Number.isFinite(Date.parse(value.registeredAt))
    || new Date(value.registeredAt).toISOString() !== value.registeredAt) {
    throw new TypeError(
      "Invalid workflow schedule unit projection registration time",
    );
  }
}

function assertExactKeys(
  value: JsonObject,
  expected: readonly string[],
): void {
  if (stableJson(Object.keys(value).sort())
      !== stableJson([...expected].sort())) {
    throw new TypeError(
      "Workflow schedule unit projection intent has unexpected fields",
    );
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(directory, fs.constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
