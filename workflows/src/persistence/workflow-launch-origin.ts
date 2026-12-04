import path from "node:path";
import {
  canonicalJsonObject,
  deepFreezeJson,
  type CanonicalJsonLimits,
} from "../definition/canonical-json.js";
import type {
  WorkflowScheduleId,
  WorkflowScheduleOccurrenceId,
} from "../schedules/types.js";
import type { JsonValue } from "../types.js";
import {
  assertHash,
  assertIsoDate,
  assertText,
} from "./run-database-codec.js";

export const WORKFLOW_INTERACTIVE_LAUNCH_AUTHORITIES = [
  "model",
  "user",
  "rpc",
] as const;

export type WorkflowInteractiveLaunchAuthority =
  (typeof WORKFLOW_INTERACTIVE_LAUNCH_AUTHORITIES)[number];

export type WorkflowLaunchAuthority =
  | WorkflowInteractiveLaunchAuthority
  | "schedule";

export interface WorkflowInteractiveLaunchOrigin {
  kind: "interactive";
  authority: WorkflowInteractiveLaunchAuthority;
  mode: "await" | "async";
  sessionId: string;
  projectRoot: string;
  /** Persistent session entry; legacy unanchored runs require manual inspection. */
  branchAnchor?: string;
}

export interface WorkflowScheduleLaunchOrigin {
  kind: "schedule";
  authority: "schedule";
  scheduleId: WorkflowScheduleId;
  scheduleDefinitionHash: string;
  occurrenceId: WorkflowScheduleOccurrenceId;
  triggeredAt: string;
  nominalTriggerAt?: string;
}

export type WorkflowLaunchOrigin =
  | WorkflowInteractiveLaunchOrigin
  | WorkflowScheduleLaunchOrigin;

/** Project root is resolved and bound while materializing an interactive run. */
export type WorkflowLaunchOriginInput =
  | Omit<WorkflowInteractiveLaunchOrigin, "projectRoot">
  | WorkflowScheduleLaunchOrigin;

const ORIGIN_LIMITS: CanonicalJsonLimits = Object.freeze({
  maxBytes: 16 * 1024,
  maxDepth: 4,
  maxNodes: 32,
  maxStringScalars: 4_096,
});

const INTERACTIVE_FIELDS = [
  "kind",
  "authority",
  "mode",
  "sessionId",
  "projectRoot",
  "branchAnchor",
] as const;

const SCHEDULE_FIELDS = [
  "kind",
  "authority",
  "scheduleId",
  "scheduleDefinitionHash",
  "occurrenceId",
  "triggeredAt",
  "nominalTriggerAt",
] as const;

const SCHEDULE_ID = /^schedule_[a-f0-9]{32}$/u;
const OCCURRENCE_ID = /^occurrence_[a-f0-9]{32}$/u;

export function normalizeWorkflowLaunchOrigin(
  value: unknown,
): WorkflowLaunchOrigin {
  const normalized = canonicalJsonObject(value, ORIGIN_LIMITS);
  assertWorkflowLaunchOrigin(normalized);
  return deepFreezeJson(
    normalized as unknown as JsonValue,
  ) as unknown as WorkflowLaunchOrigin;
}

export function bindWorkflowLaunchOrigin(
  input: WorkflowLaunchOriginInput,
  projectRoot: string,
): WorkflowLaunchOrigin {
  return normalizeWorkflowLaunchOrigin(input.kind === "interactive"
    ? { ...input, projectRoot }
    : input);
}

export function assertWorkflowLaunchAuthority(
  value: unknown,
): asserts value is WorkflowLaunchAuthority {
  if (value !== "model" && value !== "user" && value !== "rpc"
    && value !== "schedule") {
    throw new TypeError("Workflow launch authority is invalid");
  }
}

export function assertWorkflowLaunchOrigin(
  value: unknown,
): asserts value is WorkflowLaunchOrigin {
  const origin = plainRecord(value);
  if (origin.kind === "interactive") {
    exactKeys(origin, INTERACTIVE_FIELDS.filter(field =>
      field !== "branchAnchor" || origin.branchAnchor !== undefined), "Interactive workflow launch origin");
    if (!WORKFLOW_INTERACTIVE_LAUNCH_AUTHORITIES.includes(
      origin.authority as WorkflowInteractiveLaunchAuthority,
    )) {
      throw new TypeError("Interactive workflow launch authority is invalid");
    }
    if (origin.mode !== "await" && origin.mode !== "async") {
      throw new TypeError("Interactive workflow launch mode is invalid");
    }
    if (typeof origin.sessionId !== "string") {
      throw new TypeError("Interactive workflow launch session is invalid");
    }
    assertText(origin.sessionId, "workflow launch session", 256);
    if (origin.branchAnchor !== undefined) {
      if (typeof origin.branchAnchor !== "string") throw new TypeError("Workflow launch branch anchor is invalid");
      assertText(origin.branchAnchor, "workflow launch branch anchor", 256);
    }
    if (typeof origin.projectRoot !== "string"
      || !path.isAbsolute(origin.projectRoot)
      || path.resolve(origin.projectRoot) !== origin.projectRoot) {
      throw new TypeError("Interactive workflow launch project root is invalid");
    }
    assertText(origin.projectRoot, "workflow launch project root", 4_096);
    return;
  }

  if (origin.kind !== "schedule") {
    throw new TypeError("Workflow launch origin kind is invalid");
  }
  exactKeys(
    origin,
    SCHEDULE_FIELDS.filter(field =>
      field !== "nominalTriggerAt" || origin.nominalTriggerAt !== undefined),
    "Scheduled workflow launch origin",
  );
  if (origin.authority !== "schedule") {
    throw new TypeError("Scheduled workflow launch authority is invalid");
  }
  if (typeof origin.scheduleId !== "string"
    || !SCHEDULE_ID.test(origin.scheduleId)) {
    throw new TypeError("Scheduled workflow launch schedule id is invalid");
  }
  if (typeof origin.occurrenceId !== "string"
    || !OCCURRENCE_ID.test(origin.occurrenceId)) {
    throw new TypeError("Scheduled workflow launch occurrence id is invalid");
  }
  if (typeof origin.scheduleDefinitionHash !== "string") {
    throw new TypeError("Scheduled workflow launch definition hash is invalid");
  }
  assertHash(
    origin.scheduleDefinitionHash,
    "scheduled workflow launch definition hash",
  );
  if (typeof origin.triggeredAt !== "string") {
    throw new TypeError("Scheduled workflow launch trigger time is invalid");
  }
  assertIsoDate(origin.triggeredAt, "scheduled workflow launch trigger time");
  if (origin.nominalTriggerAt !== undefined) {
    if (typeof origin.nominalTriggerAt !== "string") {
      throw new TypeError(
        "Scheduled workflow launch nominal trigger time is invalid",
      );
    }
    assertIsoDate(
      origin.nominalTriggerAt,
      "scheduled workflow launch nominal trigger time",
    );
  }
}

function plainRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Workflow launch origin must be an object");
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length
    || actual.some((key, index) => key !== wanted[index])) {
    throw new TypeError(`${label} contains unexpected fields`);
  }
}
