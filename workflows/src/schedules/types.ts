import type { WorkflowId } from "../definition/types.js";
import type { SafetyConfiguration } from "../runtime/durable-types.js";
import type { JsonObject } from "../types.js";

export const WORKFLOW_SCHEDULE_FORMAT_VERSION = 1 as const;

export const WORKFLOW_SCHEDULE_STATUSES = [
  "enabled",
  "paused",
  "blocked",
  "expired",
] as const;

export type WorkflowScheduleStatus = (typeof WORKFLOW_SCHEDULE_STATUSES)[number];

export const WORKFLOW_SCHEDULE_OCCURRENCE_STATUSES = [
  "preparing",
  "launched",
  "skipped",
  "failed",
] as const;

export type WorkflowScheduleOccurrenceStatus =
  (typeof WORKFLOW_SCHEDULE_OCCURRENCE_STATUSES)[number];

export const WORKFLOW_SCHEDULE_CHALLENGE_ACTIONS = [
  "create",
  "renew",
  "replace",
  "delete",
] as const;

export type WorkflowScheduleChallengeAction =
  (typeof WORKFLOW_SCHEDULE_CHALLENGE_ACTIONS)[number];

export const WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS = 15 * 60_000;
export const WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES = 3;
export const WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY = 4;
export const WORKFLOW_SCHEDULE_MAXIMUM_GLOBAL_NONTERMINAL_RUNS = 4;

export const WORKFLOW_SCHEDULE_LIMITS = Object.freeze({
  definitionBytes: 512 * 1024,
  definitionDepth: 32,
  definitionNodes: 20_000,
  definitionStringScalars: 100_000,
  nameScalars: 64,
  actorScalars: 128,
  calendarBytes: 2_048,
  timezoneScalars: 128,
  pathBytes: 4_096,
  leaseRuns: 10_000,
  challengeElapses: 8,
  reasonSummaryScalars: 512,
  reasonDetailsBytes: 64 * 1024,
} as const);

export type WorkflowScheduleId = `schedule_${string}`;
export type WorkflowScheduleOccurrenceId = `occurrence_${string}`;

/**
 * Hashes binding the exact launch template stored beside the schedule.
 * The template files remain the authority; this is their immutable manifest.
 */
export interface WorkflowScheduleLaunchTemplateBinding {
  workflowId: WorkflowId;
  workflowName: string;
  sourceHash: string;
  executableSourceHash: string;
  definitionHash: string;
  invocationSnapshotHash: string;
  inputHash: string;
  resourcesHash: string;
  workflowRuntimeApiHash: string;
  routeSnapshotHash: string;
  staticResourcesHash: string;
  templateHash: string;
}

/** Exact live-project root granted to future occurrences. */
export interface WorkflowScheduleProjectBinding {
  root: string;
  cwd: string;
  device: string;
  inode: string;
  projectTrusted: boolean;
}

export interface WorkflowScheduleCalendar {
  /** Exact systemd OnCalendar value, including the explicit final timezone. */
  onCalendar: string;
  timezone: string;
  catchUp: "once" | "none";
}

/** At least one finite bound must be present. */
export interface WorkflowScheduleLease {
  maximumRuns?: number;
  validUntil?: string;
}

export interface WorkflowScheduleExecutionPolicy {
  overlap: "skip";
  minimumSpacingMs: number;
  maximumConsecutiveFailures: number;
  lease: WorkflowScheduleLease;
}

export interface WorkflowScheduleCreator {
  authority: "user" | "rpc";
  actor: string;
}

export interface WorkflowScheduleDefinitionBody {
  formatVersion: typeof WORKFLOW_SCHEDULE_FORMAT_VERSION;
  scheduleRuntimeApiHash: string;
  scheduleId: WorkflowScheduleId;
  name: string;
  createdAt: string;
  creator: WorkflowScheduleCreator;
  template: WorkflowScheduleLaunchTemplateBinding;
  project: WorkflowScheduleProjectBinding;
  calendar: WorkflowScheduleCalendar;
  execution: WorkflowScheduleExecutionPolicy;
  safety: SafetyConfiguration;
}

/** One immutable, content-addressed standing-authority revision. */
export interface WorkflowScheduleDefinition extends WorkflowScheduleDefinitionBody {
  definitionHash: string;
}

export interface WorkflowScheduleReason {
  code: string;
  summary: string;
  retryable: boolean;
  details?: JsonObject;
}

export interface WorkflowScheduleState {
  scheduleId: WorkflowScheduleId;
  definitionHash: string;
  revision: number;
  status: WorkflowScheduleStatus;
  launchedRuns: number;
  consecutiveFailures: number;
  reason?: WorkflowScheduleReason;
  createdAt: string;
  updatedAt: string;
}

export type WorkflowScheduleDesiredTimerState = "enabled" | "disabled";

export interface WorkflowScheduleUnitProjectionIntentBody {
  formatVersion: 1;
  scheduleId: WorkflowScheduleId;
  definitionHash: string;
  stateRevision: number;
  stateStatus: WorkflowScheduleStatus;
  desiredTimerState: WorkflowScheduleDesiredTimerState;
  projectionHash: string;
  registeredAt: string;
}

/**
 * Durable marker spanning the SQLite/filesystem/systemd transaction. While
 * present, timer admission fails closed until the exact projection completes.
 */
export interface WorkflowScheduleUnitProjectionIntent
  extends WorkflowScheduleUnitProjectionIntentBody {
  intentHash: string;
}

export interface WorkflowScheduleOccurrenceTrigger {
  kind: "timer" | "manual";
  triggeredAt: string;
  nominalAt?: string;
  systemdInvocationId?: string;
}

export interface WorkflowScheduleOccurrence {
  occurrenceId: WorkflowScheduleOccurrenceId;
  scheduleId: WorkflowScheduleId;
  definitionHash: string;
  revision: number;
  trigger: WorkflowScheduleOccurrenceTrigger;
  status: WorkflowScheduleOccurrenceStatus;
  runId?: string;
  reason?: WorkflowScheduleReason;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowScheduleCreateChallengeBody {
  action: "create";
  scheduleId: WorkflowScheduleId;
  definitionHash: string;
  reviewHash: string;
  nextElapses: string[];
}

/** Renewal and replacement publish a new immutable definition revision. */
export interface WorkflowScheduleReplacementChallengeBody {
  action: "renew" | "replace";
  scheduleId: WorkflowScheduleId;
  currentDefinitionHash: string;
  replacementDefinitionHash: string;
  currentStateRevision: number;
  reviewHash: string;
  nextElapses: string[];
}

export interface WorkflowScheduleDeleteChallengeBody {
  action: "delete";
  scheduleId: WorkflowScheduleId;
  definitionHash: string;
  stateRevision: number;
  stateStatus: WorkflowScheduleStatus;
  launchedRuns: number;
}

export type WorkflowScheduleChallengeBody =
  | WorkflowScheduleCreateChallengeBody
  | WorkflowScheduleReplacementChallengeBody
  | WorkflowScheduleDeleteChallengeBody;

export type WorkflowScheduleChallenge = WorkflowScheduleChallengeBody & {
  challengeHash: string;
};
