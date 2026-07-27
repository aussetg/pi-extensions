import path from "node:path";
import type { WorkflowId } from "../definition/types.js";
import {
  canonicalJsonObject,
  deepFreezeJson,
} from "../definition/canonical-json.js";
import {
  assertHash,
  assertIdentifier,
  assertIsoDate,
  assertText,
} from "../persistence/run-database-codec.js";
import type {
  WorkflowScheduleId,
  WorkflowScheduleOccurrenceId,
} from "../schedules/types.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";

export const WORKFLOW_SCHEDULE_INBOX_FORMAT_VERSION = 1 as const;

export const WORKFLOW_SCHEDULE_ATTENTION_KINDS = [
  "run-waiting-ask",
  "run-waiting-apply",
  "run-completed",
  "run-failed",
  "run-stopped",
  "occurrence-skipped",
  "occurrence-failed",
  "schedule-blocked",
  "schedule-expired",
] as const;

export type WorkflowScheduleAttentionKind =
  (typeof WORKFLOW_SCHEDULE_ATTENTION_KINDS)[number];

export type WorkflowScheduleAttentionId = `attention_${string}`;

export interface WorkflowScheduleAttentionBody {
  formatVersion: typeof WORKFLOW_SCHEDULE_INBOX_FORMAT_VERSION;
  projectRoot: string;
  kind: WorkflowScheduleAttentionKind;
  scheduleId: WorkflowScheduleId;
  definitionHash: string;
  occurrenceId?: WorkflowScheduleOccurrenceId;
  runId?: string;
  interactionId?: string;
  workflowId?: WorkflowId;
  workflowName?: string;
  summary: string;
  details: JsonObject;
  sourceAt: string;
}

export interface WorkflowScheduleAttention
  extends WorkflowScheduleAttentionBody {
  attentionId: WorkflowScheduleAttentionId;
  seenAt?: string;
  clearedAt?: string;
}

export type WorkflowScheduleAttentionInput =
  Omit<WorkflowScheduleAttentionBody, "formatVersion" | "details"> & {
    details?: JsonObject;
  };

const ATTENTION_LIMITS = Object.freeze({
  maxBytes: 128 * 1024,
  maxDepth: 16,
  maxNodes: 4_096,
  maxStringScalars: 64 * 1024,
});
const SCHEDULE_ID = /^schedule_[a-f0-9]{32}$/u;
const OCCURRENCE_ID = /^occurrence_[a-f0-9]{32}$/u;
const RUN_ID = /^flow_[a-f0-9]{32}$/u;
const ATTENTION_ID = /^attention_[a-f0-9]{64}$/u;

export function createWorkflowScheduleAttention(
  input: WorkflowScheduleAttentionInput,
): WorkflowScheduleAttention {
  const body = normalizeAttentionBody({
    formatVersion: WORKFLOW_SCHEDULE_INBOX_FORMAT_VERSION,
    projectRoot: input.projectRoot,
    kind: input.kind,
    scheduleId: input.scheduleId,
    definitionHash: input.definitionHash,
    ...(input.occurrenceId ? { occurrenceId: input.occurrenceId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.interactionId
      ? { interactionId: input.interactionId }
      : {}),
    ...(input.workflowId ? { workflowId: input.workflowId } : {}),
    ...(input.workflowName
      ? { workflowName: input.workflowName }
      : {}),
    summary: input.summary,
    details: input.details ?? {},
    sourceAt: input.sourceAt,
  });
  return deepFreezeJson({
    ...body,
    attentionId: `attention_${stableHash(body).slice("sha256:".length)}`,
  } as unknown as JsonValue) as unknown as WorkflowScheduleAttention;
}

export function normalizeWorkflowScheduleAttention(
  value: unknown,
): WorkflowScheduleAttention {
  const record = plainRecord(value);
  const expectedKeys = [
    "attentionId",
    "definitionHash",
    "details",
    "formatVersion",
    "kind",
    "projectRoot",
    "scheduleId",
    "sourceAt",
    "summary",
    ...[
      "occurrenceId",
      "runId",
      "interactionId",
      "workflowId",
      "workflowName",
      "seenAt",
      "clearedAt",
    ].filter(key => record[key] !== undefined),
  ].sort();
  const actualKeys = Object.keys(record).sort();
  if (actualKeys.length !== expectedKeys.length
    || actualKeys.some((key, index) => key !== expectedKeys[index])) {
    throw new TypeError(
      "Workflow schedule attention has unexpected fields",
    );
  }
  const body = normalizeAttentionBody(record);
  const expectedId = `attention_${stableHash(body).slice("sha256:".length)}`;
  const suppliedId = requiredString(record.attentionId, "attention id");
  if (suppliedId !== expectedId) {
    throw new TypeError("Workflow schedule attention hash is corrupt");
  }
  const seenAt = optionalIsoDate(record.seenAt, "seen time");
  const clearedAt = optionalIsoDate(record.clearedAt, "cleared time");
  if (clearedAt && !seenAt) {
    throw new TypeError(
      "Cleared workflow schedule attention must already be seen",
    );
  }
  if (seenAt && Date.parse(seenAt) < Date.parse(body.sourceAt)) {
    throw new TypeError(
      "Workflow schedule attention was seen before it existed",
    );
  }
  if (clearedAt && Date.parse(clearedAt) < Date.parse(seenAt!)) {
    throw new TypeError(
      "Workflow schedule attention was cleared before it was seen",
    );
  }
  return deepFreezeJson({
    ...body,
    attentionId: expectedId,
    ...(seenAt ? { seenAt } : {}),
    ...(clearedAt ? { clearedAt } : {}),
  } as unknown as JsonValue) as unknown as WorkflowScheduleAttention;
}

function normalizeAttentionBody(
  record: Record<string, unknown>,
): WorkflowScheduleAttentionBody {
  if (record.formatVersion !== WORKFLOW_SCHEDULE_INBOX_FORMAT_VERSION) {
    throw new TypeError("Workflow schedule attention format is invalid");
  }
  const body: WorkflowScheduleAttentionBody = {
    formatVersion: WORKFLOW_SCHEDULE_INBOX_FORMAT_VERSION,
    projectRoot: requiredString(record.projectRoot, "project root"),
    kind: attentionKind(record.kind),
    scheduleId: scheduleId(record.scheduleId),
    definitionHash: requiredString(
      record.definitionHash,
      "definition hash",
    ),
    ...(record.occurrenceId !== undefined
      ? { occurrenceId: occurrenceId(record.occurrenceId) }
      : {}),
    ...(record.runId !== undefined
      ? { runId: runId(record.runId) }
      : {}),
    ...(record.interactionId !== undefined
      ? {
          interactionId: boundedIdentifier(
            record.interactionId,
            "interaction id",
          ),
        }
      : {}),
    ...(record.workflowId !== undefined
      ? {
          workflowId: boundedIdentifier(
            record.workflowId,
            "workflow id",
          ) as WorkflowId,
        }
      : {}),
    ...(record.workflowName !== undefined
      ? {
          workflowName: boundedText(
            record.workflowName,
            "workflow name",
            256,
          ),
        }
      : {}),
    summary: boundedText(record.summary, "summary", 512),
    details: canonicalJsonObject(record.details, ATTENTION_LIMITS),
    sourceAt: isoDate(record.sourceAt, "source time"),
  };
  assertBody(body);
  return body;
}

export function assertWorkflowScheduleAttentionId(
  value: unknown,
): asserts value is WorkflowScheduleAttentionId {
  if (typeof value !== "string" || !ATTENTION_ID.test(value)) {
    throw new TypeError("Invalid workflow schedule attention id");
  }
}

function assertBody(body: WorkflowScheduleAttentionBody): void {
  if (!path.isAbsolute(body.projectRoot)
    || path.resolve(body.projectRoot) !== body.projectRoot
    || /[\u0000-\u001f\u007f]/u.test(body.projectRoot)) {
    throw new TypeError(
      "Workflow schedule attention project root is invalid",
    );
  }
  assertText(body.projectRoot, "workflow schedule attention project root", 4_096);
  assertHash(body.definitionHash, "workflow schedule attention definition hash");
  const runKind = body.kind.startsWith("run-");
  const occurrenceKind = body.kind.startsWith("occurrence-");
  const waitingKind = body.kind === "run-waiting-ask"
    || body.kind === "run-waiting-apply";
  if (runKind !== Boolean(body.runId)
    || (runKind || occurrenceKind) !== Boolean(body.occurrenceId)
    || runKind !== Boolean(body.workflowId)
    || runKind !== Boolean(body.workflowName)
    || waitingKind !== Boolean(body.interactionId)) {
    throw new TypeError(
      "Workflow schedule attention source binding is invalid",
    );
  }
}

function attentionKind(value: unknown): WorkflowScheduleAttentionKind {
  if (typeof value !== "string"
    || !WORKFLOW_SCHEDULE_ATTENTION_KINDS.includes(
      value as WorkflowScheduleAttentionKind,
    )) {
    throw new TypeError("Invalid workflow schedule attention kind");
  }
  return value as WorkflowScheduleAttentionKind;
}

function scheduleId(value: unknown): WorkflowScheduleId {
  if (typeof value !== "string" || !SCHEDULE_ID.test(value)) {
    throw new TypeError("Invalid workflow schedule attention schedule id");
  }
  return value as WorkflowScheduleId;
}

function occurrenceId(value: unknown): WorkflowScheduleOccurrenceId {
  if (typeof value !== "string" || !OCCURRENCE_ID.test(value)) {
    throw new TypeError("Invalid workflow schedule attention occurrence id");
  }
  return value as WorkflowScheduleOccurrenceId;
}

function runId(value: unknown): string {
  if (typeof value !== "string" || !RUN_ID.test(value)) {
    throw new TypeError("Invalid workflow schedule attention run id");
  }
  return value;
}

function boundedIdentifier(value: unknown, label: string): string {
  const result = requiredString(value, label);
  assertIdentifier(result, `workflow schedule attention ${label}`);
  return result;
}

function boundedText(
  value: unknown,
  label: string,
  maximum: number,
): string {
  const result = requiredString(value, label);
  assertText(result, `workflow schedule attention ${label}`, maximum);
  if (/[\u0000-\u001f\u007f]/u.test(result)) {
    throw new TypeError(`Invalid workflow schedule attention ${label}`);
  }
  return result;
}

function isoDate(value: unknown, label: string): string {
  const result = requiredString(value, label);
  assertIsoDate(result, `workflow schedule attention ${label}`);
  return result;
}

function optionalIsoDate(
  value: unknown,
  label: string,
): string | undefined {
  return value === undefined ? undefined : isoDate(value, label);
}

function plainRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Workflow schedule attention must be an object");
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`Invalid workflow schedule attention ${label}`);
  }
  return value;
}
