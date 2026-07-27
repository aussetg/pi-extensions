import crypto from "node:crypto";
import path from "node:path";
import {
  canonicalJsonObject,
  deepFreezeJson,
  scalarLength,
  type CanonicalJsonLimits,
} from "../definition/canonical-json.js";
import { FLOW_NAME_PATTERN } from "../definition/limits.js";
import { WORKFLOW_RUNTIME_API_HASH } from "../definition/workflow-language.js";
import {
  WORKFLOW_SCHEDULE_ATTENTION_KINDS,
  WORKFLOW_SCHEDULE_INBOX_FORMAT_VERSION,
} from "../inbox/types.js";
import {
  assertHash,
  assertIsoDate,
  assertNonNegativeInteger,
  assertPositiveInteger,
  assertSafety,
} from "../persistence/run-database-codec.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import {
  WORKFLOW_SCHEDULE_CHALLENGE_ACTIONS,
  WORKFLOW_SCHEDULE_FORMAT_VERSION,
  WORKFLOW_SCHEDULE_LIMITS,
  WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
  WORKFLOW_SCHEDULE_MAXIMUM_GLOBAL_NONTERMINAL_RUNS,
  WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY,
  WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
  WORKFLOW_SCHEDULE_OCCURRENCE_STATUSES,
  WORKFLOW_SCHEDULE_STATUSES,
  type WorkflowScheduleChallenge,
  type WorkflowScheduleChallengeBody,
  type WorkflowScheduleCalendar,
  type WorkflowScheduleDefinition,
  type WorkflowScheduleDefinitionBody,
  type WorkflowScheduleId,
  type WorkflowScheduleOccurrence,
  type WorkflowScheduleOccurrenceId,
  type WorkflowScheduleOccurrenceStatus,
  type WorkflowScheduleProjectBinding,
  type WorkflowScheduleReason,
  type WorkflowScheduleState,
  type WorkflowScheduleStatus,
} from "./types.js";

export * from "./types.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const SCHEDULE_ID = /^schedule_([a-f0-9]{32})$/u;
const OCCURRENCE_ID = /^occurrence_[a-f0-9]{32}$/u;
const RUN_ID = /^flow_[a-f0-9]{32}$/u;
const SYSTEMD_INVOCATION_ID = /^[a-f0-9]{32}$/u;
const TIMEZONE = /^(?:UTC|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/u;
const DECIMAL_IDENTITY = /^[1-9][0-9]{0,39}$/u;
const REASON_CODE = /^[a-z][a-z0-9-]{0,127}$/u;
const UNIT = /^pi-workflow-schedule@([a-f0-9]{32})\.(service|timer)$/u;
const SCHEDULE_DEFINITION_LIMITS: CanonicalJsonLimits = Object.freeze({
  maxBytes: WORKFLOW_SCHEDULE_LIMITS.definitionBytes,
  maxDepth: WORKFLOW_SCHEDULE_LIMITS.definitionDepth,
  maxNodes: WORKFLOW_SCHEDULE_LIMITS.definitionNodes,
  maxStringScalars: WORKFLOW_SCHEDULE_LIMITS.definitionStringScalars,
});
const SCHEDULE_CHALLENGE_LIMITS: CanonicalJsonLimits = Object.freeze({
  maxBytes: 64 * 1024,
  maxDepth: 8,
  maxNodes: 128,
  maxStringScalars: 8_192,
});

const DEFINITION_BODY_FIELDS = [
  "formatVersion",
  "scheduleRuntimeApiHash",
  "scheduleId",
  "name",
  "createdAt",
  "creator",
  "template",
  "project",
  "calendar",
  "execution",
  "safety",
] as const;
const CREATOR_FIELDS = ["authority", "actor"] as const;
const TEMPLATE_FIELDS = [
  "workflowId",
  "workflowName",
  "sourceHash",
  "executableSourceHash",
  "definitionHash",
  "invocationSnapshotHash",
  "inputHash",
  "resourcesHash",
  "workflowRuntimeApiHash",
  "routeSnapshotHash",
  "staticResourcesHash",
  "templateHash",
] as const;
const PROJECT_FIELDS = ["root", "cwd", "device", "inode", "projectTrusted"] as const;
const CALENDAR_FIELDS = ["onCalendar", "timezone", "catchUp"] as const;
const EXECUTION_FIELDS = [
  "overlap", "minimumSpacingMs", "maximumConsecutiveFailures", "lease",
] as const;
const LEASE_FIELDS = ["maximumRuns", "validUntil"] as const;
const SAFETY_FIELDS = [
  "concurrency",
  "maximumAgentLaunches",
  "memoryBytes",
  "tasks",
  "cpuQuotaPercent",
  "cpuWeight",
  "outputBytes",
  "commandTimeoutMs",
] as const;
const STATE_FIELDS = [
  "scheduleId",
  "definitionHash",
  "revision",
  "status",
  "launchedRuns",
  "consecutiveFailures",
  "reason",
  "createdAt",
  "updatedAt",
] as const;
const OCCURRENCE_FIELDS = [
  "occurrenceId",
  "scheduleId",
  "definitionHash",
  "revision",
  "trigger",
  "status",
  "runId",
  "reason",
  "createdAt",
  "updatedAt",
] as const;
const TRIGGER_FIELDS = ["kind", "triggeredAt", "nominalAt", "systemdInvocationId"] as const;
const REASON_FIELDS = ["code", "summary", "retryable", "details"] as const;
const CREATE_CHALLENGE_FIELDS = [
  "action", "scheduleId", "definitionHash", "reviewHash", "nextElapses",
] as const;
const REPLACEMENT_CHALLENGE_FIELDS = [
  "action",
  "scheduleId",
  "currentDefinitionHash",
  "replacementDefinitionHash",
  "currentStateRevision",
  "reviewHash",
  "nextElapses",
] as const;
const DELETE_CHALLENGE_FIELDS = [
  "action", "scheduleId", "definitionHash", "stateRevision", "stateStatus", "launchedRuns",
] as const;

const SCHEDULE_TRANSITIONS: Readonly<Record<WorkflowScheduleStatus, readonly WorkflowScheduleStatus[]>> =
  Object.freeze({
    enabled: Object.freeze<WorkflowScheduleStatus[]>(["paused", "blocked", "expired"]),
    paused: Object.freeze<WorkflowScheduleStatus[]>(["enabled", "blocked", "expired"]),
    blocked: Object.freeze<WorkflowScheduleStatus[]>(["enabled", "paused", "expired"]),
    expired: Object.freeze<WorkflowScheduleStatus[]>([]),
  });

const OCCURRENCE_TRANSITIONS: Readonly<
  Record<WorkflowScheduleOccurrenceStatus, readonly WorkflowScheduleOccurrenceStatus[]>
> = Object.freeze({
  preparing: Object.freeze<WorkflowScheduleOccurrenceStatus[]>(["launched", "skipped", "failed"]),
  launched: Object.freeze<WorkflowScheduleOccurrenceStatus[]>([]),
  skipped: Object.freeze<WorkflowScheduleOccurrenceStatus[]>([]),
  failed: Object.freeze<WorkflowScheduleOccurrenceStatus[]>([]),
});

export const WORKFLOW_SCHEDULE_SERVICE_TEMPLATE_UNIT = "pi-workflow-schedule@.service";
export const WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT =
  "pi-workflow-schedule-reconcile.service";
export const WORKFLOW_SCHEDULE_SYSTEMD_UNIT_FORMAT_VERSION = 3 as const;
export const WORKFLOW_SCHEDULE_UNIT_PROJECTION_INTENT_FORMAT_VERSION = 1 as const;
export const WORKFLOW_SCHEDULE_DELETION_INTENT_FORMAT_VERSION = 1 as const;

/**
 * Durable schedule-format identity. Changes are compatibility breaks, not
 * migrations: old definitions fail closed until replaced and reviewed.
 */
export const WORKFLOW_SCHEDULE_RUNTIME_API_DESCRIPTOR = deepFreezeJson({
  formatVersion: WORKFLOW_SCHEDULE_FORMAT_VERSION,
  identifiers: {
    schedule: "schedule_<32 lowercase hex>",
    occurrence: "occurrence_<32 lowercase hex>",
  },
  units: {
    service: "pi-workflow-schedule@<32 lowercase hex>.service",
    timer: "pi-workflow-schedule@<32 lowercase hex>.timer",
    reconciler: WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT,
    projectionFormatVersion: WORKFLOW_SCHEDULE_SYSTEMD_UNIT_FORMAT_VERSION,
    projectionIntentFormatVersion:
      WORKFLOW_SCHEDULE_UNIT_PROJECTION_INTENT_FORMAT_VERSION,
    deletionIntentFormatVersion:
      WORKFLOW_SCHEDULE_DELETION_INTENT_FORMAT_VERSION,
    projectionIntent:
      "durable-fail-closed-sqlite-filesystem-systemd-boundary",
    servicePolicy: {
      type: "exec",
      restart: "on-failure",
      maximumRuntime: "15min",
      addressFamilies: ["AF_UNIX"],
      processIdentity: ["exact-service-cgroup", "systemd-invocation-id"],
      triggerMetadata: "best-effort-validated-evidence",
      logicalOutcomesExitSuccessfully: true,
    },
    timerPolicy: {
      persistentFromCatchUpAuthority: true,
      accuracy: "1min",
      randomizedDelay: "0",
      deferReactivation: true,
      wakeSystem: false,
    },
    reconciliationPolicy: {
      userManagerStartup: true,
      bootstrapBeforeSchedulePublication: true,
      timerRaceIsSafeThroughScheduleLocksAndAdmissionChecks: true,
      repairIncompleteProjections: true,
      resumePreparingOccurrences: true,
      relaunchQueuedOrRunningCoordinators: true,
      relaunchSelfDescribingRunsAfterScheduleRemoval: true,
      waitingAndPausedRunsRemainDormant: true,
      scheduleFailuresAreIsolated: true,
      maximumConcurrency:
        WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY,
    },
  },
  statuses: [...WORKFLOW_SCHEDULE_STATUSES],
  occurrenceStatuses: [...WORKFLOW_SCHEDULE_OCCURRENCE_STATUSES],
  challengeActions: [...WORKFLOW_SCHEDULE_CHALLENGE_ACTIONS],
  inbox: {
    formatVersion: WORKFLOW_SCHEDULE_INBOX_FORMAT_VERSION,
    identifier: "attention_<64 lowercase hex>",
    kinds: [...WORKFLOW_SCHEDULE_ATTENTION_KINDS],
    projectScoped: true,
    contentAddressed: true,
    sourceLedgersRemainAuthority: true,
    inspectionAcknowledges: true,
    neverInjectsModelTurns: true,
  },
  fields: {
    definition: [...DEFINITION_BODY_FIELDS, "definitionHash"],
    creator: [...CREATOR_FIELDS],
    template: [...TEMPLATE_FIELDS],
    project: [...PROJECT_FIELDS],
    calendar: [...CALENDAR_FIELDS],
    execution: [...EXECUTION_FIELDS],
    lease: [...LEASE_FIELDS],
    safety: [...SAFETY_FIELDS],
    state: [...STATE_FIELDS],
    occurrence: [...OCCURRENCE_FIELDS],
    trigger: [...TRIGGER_FIELDS],
    reason: [...REASON_FIELDS],
    deletionIntent: ["formatVersion", "challenge", "intentHash"],
    challenges: {
      create: [...CREATE_CHALLENGE_FIELDS, "challengeHash"],
      renew: [...REPLACEMENT_CHALLENGE_FIELDS, "challengeHash"],
      replace: [...REPLACEMENT_CHALLENGE_FIELDS, "challengeHash"],
      delete: [...DELETE_CHALLENGE_FIELDS, "challengeHash"],
    },
  },
  workflowRuntimeApiHash: WORKFLOW_RUNTIME_API_HASH,
  transitions: SCHEDULE_TRANSITIONS,
  occurrenceTransitions: OCCURRENCE_TRANSITIONS,
  policy: {
    creationStartsPaused: true,
    replacementStartsPaused: true,
    renewalStartsPaused: true,
    resumeRevalidatesExactAuthority: true,
    blockedSchedulesRequireRevalidationOrReplacement: true,
    replacementCreatesDefinitionRevision: true,
    deletionRevokesOnlyFutureLaunches: true,
    overlap: "skip",
    minimumSpacingMs: WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
    maximumConsecutiveFailures: WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
    maximumGlobalNonterminalRuns:
      WORKFLOW_SCHEDULE_MAXIMUM_GLOBAL_NONTERMINAL_RUNS,
    finiteLeaseRequired: true,
    renewalCreatesDefinitionRevision: true,
    renewalMayReviveExpiredAsPaused: true,
    manualOccurrencesAllowedWhilePaused: true,
    timerOccurrencesRequireEnabledState: true,
    timerInactiveStatesAreNoop: ["paused", "blocked", "expired"],
    launchedOccurrenceResetsConsecutiveFailures: true,
  },
  calendar: {
    explicitTimezoneRequired: true,
    catchUp: ["once", "none"],
    parser: "systemd-analyze",
    previewTimezone: "UTC",
    subsecondElapsesSupported: false,
  },
  project: {
    identity: ["canonical-root", "relative-cwd", "device", "inode", "trust"],
    freshSnapshotPerOccurrence: true,
    revocationRequiresMatchingRootButNotPriorFilesystemIdentity: true,
  },
  hashing: {
    algorithm: "sha256",
    serialization: "stable-json",
    definition: "definition body without definitionHash",
    template: "template binding without templateHash",
    challenge: "challenge body without challengeHash",
  },
  limits: WORKFLOW_SCHEDULE_LIMITS,
} as unknown as JsonValue);

export const WORKFLOW_SCHEDULE_RUNTIME_API_HASH =
  stableHash(WORKFLOW_SCHEDULE_RUNTIME_API_DESCRIPTOR);

export type WorkflowScheduleUnitKind = "service" | "timer";

export interface WorkflowScheduleUnitIdentity {
  kind: WorkflowScheduleUnitKind;
  scheduleId: WorkflowScheduleId;
}

export function newWorkflowScheduleId(): WorkflowScheduleId {
  return `schedule_${crypto.randomBytes(16).toString("hex")}`;
}

export function newWorkflowScheduleOccurrenceId(): WorkflowScheduleOccurrenceId {
  return `occurrence_${crypto.randomBytes(16).toString("hex")}`;
}

export function assertWorkflowScheduleId(value: unknown): asserts value is WorkflowScheduleId {
  if (typeof value !== "string" || !SCHEDULE_ID.test(value)) {
    throw new TypeError("Invalid workflow schedule id");
  }
}

export function assertWorkflowScheduleOccurrenceId(
  value: unknown,
): asserts value is WorkflowScheduleOccurrenceId {
  if (typeof value !== "string" || !OCCURRENCE_ID.test(value)) {
    throw new TypeError("Invalid workflow schedule occurrence id");
  }
}

export function workflowScheduleUnitName(
  kind: WorkflowScheduleUnitKind,
  scheduleId: WorkflowScheduleId,
): string {
  assertWorkflowScheduleId(scheduleId);
  if (kind !== "service" && kind !== "timer") {
    throw new TypeError("Invalid workflow schedule unit kind");
  }
  return `pi-workflow-schedule@${scheduleId.slice("schedule_".length)}.${kind}`;
}

export function parseWorkflowScheduleUnitName(unit: string): WorkflowScheduleUnitIdentity {
  const match = UNIT.exec(unit);
  if (!match) throw new TypeError("Unit is not a workflow schedule unit");
  return Object.freeze({
    kind: match[2] as WorkflowScheduleUnitKind,
    scheduleId: `schedule_${match[1]}` as WorkflowScheduleId,
  });
}

export function isWorkflowScheduleUnitName(unit: string): boolean {
  return UNIT.test(unit);
}

export function createWorkflowScheduleDefinition(
  value: WorkflowScheduleDefinitionBody,
): WorkflowScheduleDefinition {
  const body = canonicalJsonObject(
    value,
    SCHEDULE_DEFINITION_LIMITS,
  ) as unknown as WorkflowScheduleDefinitionBody;
  assertDefinitionBody(body);
  return deepFreezeJson({
    ...body,
    definitionHash: stableHash(body),
  } as unknown as JsonObject) as unknown as WorkflowScheduleDefinition;
}

export function normalizeWorkflowScheduleDefinition(
  value: unknown,
): WorkflowScheduleDefinition {
  const canonical = canonicalJsonObject(value, SCHEDULE_DEFINITION_LIMITS);
  assertExactKeys(canonical, [
    ...DEFINITION_BODY_FIELDS,
    "definitionHash",
  ], "Workflow schedule definition");
  const { definitionHash, ...body } = canonical;
  assertHashValue(definitionHash, "workflow schedule definition hash");
  assertDefinitionBody(body as unknown as WorkflowScheduleDefinitionBody);
  if (stableHash(body) !== definitionHash) {
    throw new TypeError("Workflow schedule definition hash does not match its body");
  }
  return deepFreezeJson(canonical) as unknown as WorkflowScheduleDefinition;
}

export function normalizeWorkflowScheduleCalendar(
  value: unknown,
): WorkflowScheduleCalendar {
  const calendar = canonicalJsonObject(value, SCHEDULE_DEFINITION_LIMITS);
  assertCalendar(calendar);
  return deepFreezeJson(calendar) as unknown as WorkflowScheduleCalendar;
}

export function normalizeWorkflowScheduleProjectBinding(
  value: unknown,
): WorkflowScheduleProjectBinding {
  const project = canonicalJsonObject(value, SCHEDULE_DEFINITION_LIMITS);
  assertProject(project);
  return deepFreezeJson(project) as unknown as WorkflowScheduleProjectBinding;
}

export function normalizeWorkflowScheduleState(value: unknown): WorkflowScheduleState {
  const state = canonicalJsonObject(value, SCHEDULE_DEFINITION_LIMITS);
  assertExactKeys(state, STATE_FIELDS, "Workflow schedule state", true);
  assertWorkflowScheduleId(state.scheduleId);
  assertHashValue(state.definitionHash, "workflow schedule state definition hash");
  assertPositiveIntegerValue(state.revision, "workflow schedule state revision");
  if (!isScheduleStatus(state.status)) throw new TypeError("Invalid workflow schedule status");
  assertNonNegativeIntegerValue(state.launchedRuns, "workflow schedule launched runs");
  assertNonNegativeIntegerValue(state.consecutiveFailures, "workflow schedule consecutive failures");
  if (state.consecutiveFailures > WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES) {
    throw new TypeError("Workflow schedule consecutive failures exceed the circuit breaker");
  }
  if (state.reason !== undefined) assertReason(state.reason);
  if ((state.status === "blocked" || state.status === "expired") && state.reason === undefined) {
    throw new TypeError(`Workflow schedule ${state.status} state requires a reason`);
  }
  if ((state.status === "enabled" || state.status === "paused") && state.reason !== undefined) {
    throw new TypeError(`Workflow schedule ${state.status} state cannot retain a blocking reason`);
  }
  assertChronology(state.createdAt, state.updatedAt, "workflow schedule state");
  return deepFreezeJson(state) as unknown as WorkflowScheduleState;
}

export function normalizeWorkflowScheduleOccurrence(
  value: unknown,
): WorkflowScheduleOccurrence {
  const occurrence = canonicalJsonObject(value, SCHEDULE_DEFINITION_LIMITS);
  assertExactKeys(occurrence, OCCURRENCE_FIELDS, "Workflow schedule occurrence", true);
  assertWorkflowScheduleOccurrenceId(occurrence.occurrenceId);
  assertWorkflowScheduleId(occurrence.scheduleId);
  assertHashValue(occurrence.definitionHash, "workflow schedule occurrence definition hash");
  assertPositiveIntegerValue(occurrence.revision, "workflow schedule occurrence revision");
  assertOccurrenceTrigger(occurrence.trigger);
  if (!isOccurrenceStatus(occurrence.status)) {
    throw new TypeError("Invalid workflow schedule occurrence status");
  }
  if (occurrence.runId !== undefined
    && (typeof occurrence.runId !== "string" || !RUN_ID.test(occurrence.runId))) {
    throw new TypeError("Invalid workflow schedule occurrence run id");
  }
  if (occurrence.reason !== undefined) assertReason(occurrence.reason);
  if (occurrence.status === "launched" && occurrence.runId === undefined) {
    throw new TypeError("Launched workflow schedule occurrence requires a run id");
  }
  if ((occurrence.status === "skipped" || occurrence.status === "failed")
    && occurrence.reason === undefined) {
    throw new TypeError(`${occurrence.status} workflow schedule occurrence requires a reason`);
  }
  if ((occurrence.status === "preparing" || occurrence.status === "launched")
    && occurrence.reason !== undefined) {
    throw new TypeError(`${occurrence.status} workflow schedule occurrence cannot have a terminal reason`);
  }
  if (occurrence.status === "skipped" && occurrence.runId !== undefined) {
    throw new TypeError("Skipped workflow schedule occurrence cannot allocate a run");
  }
  assertChronology(occurrence.createdAt, occurrence.updatedAt, "workflow schedule occurrence");
  return deepFreezeJson(occurrence) as unknown as WorkflowScheduleOccurrence;
}

export function canTransitionWorkflowSchedule(
  from: WorkflowScheduleStatus,
  to: WorkflowScheduleStatus,
): boolean {
  if (!isScheduleStatus(from) || !isScheduleStatus(to)) return false;
  return from === to || SCHEDULE_TRANSITIONS[from].includes(to);
}

export function assertWorkflowScheduleTransition(
  from: WorkflowScheduleStatus,
  to: WorkflowScheduleStatus,
): void {
  if (!canTransitionWorkflowSchedule(from, to)) {
    throw new TypeError(`Invalid workflow schedule transition ${from} → ${to}`);
  }
}

export function canTransitionWorkflowScheduleOccurrence(
  from: WorkflowScheduleOccurrenceStatus,
  to: WorkflowScheduleOccurrenceStatus,
): boolean {
  if (!isOccurrenceStatus(from) || !isOccurrenceStatus(to)) return false;
  return from === to || OCCURRENCE_TRANSITIONS[from].includes(to);
}

export function assertWorkflowScheduleOccurrenceTransition(
  from: WorkflowScheduleOccurrenceStatus,
  to: WorkflowScheduleOccurrenceStatus,
): void {
  if (!canTransitionWorkflowScheduleOccurrence(from, to)) {
    throw new TypeError(`Invalid workflow schedule occurrence transition ${from} → ${to}`);
  }
}

export function createWorkflowScheduleChallenge<T extends WorkflowScheduleChallengeBody>(
  value: T,
): T & { challengeHash: string } {
  const body = canonicalJsonObject(
    value,
    SCHEDULE_CHALLENGE_LIMITS,
  ) as unknown as WorkflowScheduleChallengeBody;
  assertChallengeBody(body);
  return deepFreezeJson({
    ...body,
    challengeHash: stableHash(body),
  } as unknown as JsonObject) as unknown as T & { challengeHash: string };
}

export function normalizeWorkflowScheduleChallenge(
  value: unknown,
): WorkflowScheduleChallenge {
  const challenge = canonicalJsonObject(value, SCHEDULE_CHALLENGE_LIMITS);
  const action = challenge.action;
  if (action === "create") {
    assertExactKeys(challenge, [
      ...CREATE_CHALLENGE_FIELDS, "challengeHash",
    ], "Workflow schedule creation challenge");
  } else if (action === "renew" || action === "replace") {
    assertExactKeys(challenge, [
      ...REPLACEMENT_CHALLENGE_FIELDS, "challengeHash",
    ], "Workflow schedule replacement challenge");
  } else if (action === "delete") {
    assertExactKeys(challenge, [
      ...DELETE_CHALLENGE_FIELDS, "challengeHash",
    ], "Workflow schedule deletion challenge");
  } else {
    throw new TypeError("Invalid workflow schedule challenge action");
  }
  const { challengeHash, ...body } = challenge;
  assertHashValue(challengeHash, "workflow schedule challenge hash");
  assertChallengeBody(body as unknown as WorkflowScheduleChallengeBody);
  if (stableHash(body) !== challengeHash) {
    throw new TypeError("Workflow schedule challenge hash does not match its body");
  }
  return deepFreezeJson(challenge) as unknown as WorkflowScheduleChallenge;
}

function assertDefinitionBody(body: WorkflowScheduleDefinitionBody): void {
  const value = body as unknown as JsonObject;
  assertExactKeys(value, DEFINITION_BODY_FIELDS, "Workflow schedule definition body");
  if (body.formatVersion !== WORKFLOW_SCHEDULE_FORMAT_VERSION) {
    throw new TypeError("Workflow schedule uses another format version");
  }
  if (body.scheduleRuntimeApiHash !== WORKFLOW_SCHEDULE_RUNTIME_API_HASH) {
    throw new TypeError("Workflow schedule uses another runtime API");
  }
  assertWorkflowScheduleId(body.scheduleId);
  if (typeof body.name !== "string" || !FLOW_NAME_PATTERN.test(body.name)) {
    throw new TypeError("Invalid workflow schedule name");
  }
  assertIsoDateValue(body.createdAt, "workflow schedule creation time");
  assertCreator(body.creator);
  assertTemplate(body.template);
  assertProject(body.project);
  if (body.template.workflowId.startsWith("project:") && !body.project.projectTrusted) {
    throw new TypeError("Scheduled project workflows require project trust");
  }
  assertCalendar(body.calendar);
  assertExecution(body.execution, body.createdAt);
  assertSafetyValue(body.safety);
}

function assertCreator(value: unknown): void {
  const creator = record(value, "Workflow schedule creator");
  assertExactKeys(creator, CREATOR_FIELDS, "Workflow schedule creator");
  if (creator.authority !== "user" && creator.authority !== "rpc") {
    throw new TypeError("Workflow schedules require human launch authority");
  }
  assertSingleLineText(creator.actor, "workflow schedule creator actor", WORKFLOW_SCHEDULE_LIMITS.actorScalars);
}

function assertTemplate(value: unknown): void {
  const template = record(value, "Workflow schedule launch template");
  assertExactKeys(template, TEMPLATE_FIELDS, "Workflow schedule launch template");
  if (typeof template.workflowId !== "string"
    || !/^(?:builtin|user|project):[a-z][a-z0-9_-]{0,63}$/u.test(template.workflowId)) {
    throw new TypeError("Invalid scheduled workflow id");
  }
  const name = template.workflowId.slice(template.workflowId.indexOf(":") + 1);
  if (template.workflowName !== name) {
    throw new TypeError("Scheduled workflow name does not match its id");
  }
  for (const [label, hash] of Object.entries(template)
    .filter(([key]) => key.endsWith("Hash"))) {
    assertHashValue(hash, `workflow schedule template ${label}`);
  }
  if (template.workflowRuntimeApiHash !== WORKFLOW_RUNTIME_API_HASH) {
    throw new TypeError("Scheduled workflow uses another runtime API");
  }
  const { templateHash, ...body } = template;
  if (stableHash(body) !== templateHash) {
    throw new TypeError("Workflow schedule launch template hash does not match its body");
  }
}

function assertProject(value: unknown): void {
  const project = record(value, "Workflow schedule project binding");
  assertExactKeys(project, PROJECT_FIELDS, "Workflow schedule project binding");
  assertAbsoluteCanonicalPath(project.root, "workflow schedule project root");
  assertRelativeCwd(project.cwd);
  if (typeof project.root !== "string" || typeof project.cwd !== "string") {
    throw new TypeError("Invalid workflow schedule project paths");
  }
  const target = project.cwd === "." ? project.root : path.join(project.root, project.cwd);
  const relative = path.relative(project.root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new TypeError("Workflow schedule cwd escapes its project root");
  }
  if (typeof project.device !== "string" || !DECIMAL_IDENTITY.test(project.device)
    || typeof project.inode !== "string" || !DECIMAL_IDENTITY.test(project.inode)) {
    throw new TypeError("Invalid workflow schedule project filesystem identity");
  }
  if (typeof project.projectTrusted !== "boolean") {
    throw new TypeError("Invalid workflow schedule project trust binding");
  }
}

function assertCalendar(value: unknown): void {
  const calendar = record(value, "Workflow schedule calendar");
  assertExactKeys(calendar, CALENDAR_FIELDS, "Workflow schedule calendar");
  assertSingleLineText(calendar.onCalendar, "workflow schedule OnCalendar", 2_048);
  if (typeof calendar.onCalendar !== "string"
    || Buffer.byteLength(calendar.onCalendar, "utf8") > WORKFLOW_SCHEDULE_LIMITS.calendarBytes
    || calendar.onCalendar.includes("%")) {
    throw new TypeError("Invalid workflow schedule OnCalendar value");
  }
  if (typeof calendar.timezone !== "string" || !TIMEZONE.test(calendar.timezone)
    || scalarLength(calendar.timezone) > WORKFLOW_SCHEDULE_LIMITS.timezoneScalars) {
    throw new TypeError("Invalid workflow schedule timezone");
  }
  if (!calendar.onCalendar.endsWith(` ${calendar.timezone}`)) {
    throw new TypeError("Workflow schedule OnCalendar must end with its explicit timezone");
  }
  if (calendar.catchUp !== "once" && calendar.catchUp !== "none") {
    throw new TypeError("Invalid workflow schedule catch-up policy");
  }
}

function assertExecution(value: unknown, createdAt: string): void {
  const execution = record(value, "Workflow schedule execution policy");
  assertExactKeys(execution, EXECUTION_FIELDS, "Workflow schedule execution policy");
  if (execution.overlap !== "skip"
    || execution.minimumSpacingMs !== WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS
    || execution.maximumConsecutiveFailures !== WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES) {
    throw new TypeError("Workflow schedule execution policy is not the fixed host policy");
  }
  const lease = record(execution.lease, "Workflow schedule lease");
  assertExactKeys(lease, LEASE_FIELDS, "Workflow schedule lease", true);
  if (lease.maximumRuns === undefined && lease.validUntil === undefined) {
    throw new TypeError("Workflow schedule requires a finite lease");
  }
  if (lease.maximumRuns !== undefined) {
    assertPositiveIntegerValue(lease.maximumRuns, "workflow schedule lease maximum runs");
    if (lease.maximumRuns > WORKFLOW_SCHEDULE_LIMITS.leaseRuns) {
      throw new TypeError(`Workflow schedule lease exceeds ${WORKFLOW_SCHEDULE_LIMITS.leaseRuns} runs`);
    }
  }
  if (lease.validUntil !== undefined) {
    assertIsoDateValue(lease.validUntil, "workflow schedule lease expiration");
    if (Date.parse(lease.validUntil) <= Date.parse(createdAt)) {
      throw new TypeError("Workflow schedule lease must expire after schedule creation");
    }
  }
}

function assertSafetyValue(value: unknown): void {
  const safety = record(value, "Workflow schedule safety policy");
  assertExactKeys(safety, SAFETY_FIELDS, "Workflow schedule safety policy");
  assertSafety(safety as unknown as Parameters<typeof assertSafety>[0]);
}

function assertOccurrenceTrigger(value: unknown): void {
  const trigger = record(value, "Workflow schedule occurrence trigger");
  assertExactKeys(trigger, TRIGGER_FIELDS, "Workflow schedule occurrence trigger", true);
  if (trigger.kind !== "timer" && trigger.kind !== "manual") {
    throw new TypeError("Invalid workflow schedule occurrence trigger kind");
  }
  assertIsoDateValue(trigger.triggeredAt, "workflow schedule trigger time");
  if (trigger.nominalAt !== undefined) {
    assertIsoDateValue(trigger.nominalAt, "workflow schedule nominal trigger time");
  }
  if (trigger.systemdInvocationId !== undefined
    && (typeof trigger.systemdInvocationId !== "string"
      || !SYSTEMD_INVOCATION_ID.test(trigger.systemdInvocationId))) {
    throw new TypeError("Invalid workflow schedule systemd invocation id");
  }
  if (trigger.kind === "manual"
    && (trigger.nominalAt !== undefined || trigger.systemdInvocationId !== undefined)) {
    throw new TypeError("Manual workflow schedule triggers cannot carry systemd evidence");
  }
}

function assertReason(value: unknown): asserts value is WorkflowScheduleReason {
  const reason = record(value, "Workflow schedule reason");
  assertExactKeys(reason, REASON_FIELDS, "Workflow schedule reason", true);
  if (typeof reason.code !== "string" || !REASON_CODE.test(reason.code)) {
    throw new TypeError("Invalid workflow schedule reason code");
  }
  assertSingleLineText(
    reason.summary,
    "workflow schedule reason summary",
    WORKFLOW_SCHEDULE_LIMITS.reasonSummaryScalars,
  );
  if (typeof reason.retryable !== "boolean") {
    throw new TypeError("Invalid workflow schedule reason retryability");
  }
  if (reason.details !== undefined) {
    canonicalJsonObject(reason.details, {
      maxBytes: WORKFLOW_SCHEDULE_LIMITS.reasonDetailsBytes,
      maxDepth: 16,
      maxNodes: 2_000,
      maxStringScalars: 20_000,
    });
  }
}

function assertChallengeBody(value: WorkflowScheduleChallengeBody): void {
  const body = value as unknown as JsonObject;
  if (value.action === "create") {
    assertExactKeys(body, CREATE_CHALLENGE_FIELDS, "Workflow schedule creation challenge body");
    assertWorkflowScheduleId(value.scheduleId);
    assertHashValue(value.definitionHash, "workflow schedule definition hash");
    assertHashValue(value.reviewHash, "workflow schedule review hash");
    assertNextElapses(value.nextElapses);
    return;
  }
  if (value.action === "renew" || value.action === "replace") {
    assertExactKeys(body, REPLACEMENT_CHALLENGE_FIELDS, "Workflow schedule replacement challenge body");
    assertWorkflowScheduleId(value.scheduleId);
    assertHashValue(value.currentDefinitionHash, "current workflow schedule definition hash");
    assertHashValue(value.replacementDefinitionHash, "replacement workflow schedule definition hash");
    if (value.currentDefinitionHash === value.replacementDefinitionHash) {
      throw new TypeError("Workflow schedule replacement requires changed standing authority");
    }
    assertPositiveInteger(value.currentStateRevision, "current workflow schedule state revision");
    assertHashValue(value.reviewHash, "workflow schedule review hash");
    assertNextElapses(value.nextElapses);
    return;
  }
  if (value.action === "delete") {
    assertExactKeys(body, DELETE_CHALLENGE_FIELDS, "Workflow schedule deletion challenge body");
    assertWorkflowScheduleId(value.scheduleId);
    assertHashValue(value.definitionHash, "workflow schedule definition hash");
    assertPositiveInteger(value.stateRevision, "workflow schedule state revision");
    if (!isScheduleStatus(value.stateStatus)) {
      throw new TypeError("Invalid workflow schedule deletion state");
    }
    assertNonNegativeInteger(value.launchedRuns, "workflow schedule deletion launched runs");
    return;
  }
  throw new TypeError("Invalid workflow schedule challenge action");
}

function assertNextElapses(value: unknown): void {
  if (!Array.isArray(value) || value.length < 1
    || value.length > WORKFLOW_SCHEDULE_LIMITS.challengeElapses) {
    throw new TypeError("Workflow schedule challenge requires bounded calendar previews");
  }
  let prior = Number.NEGATIVE_INFINITY;
  for (const [index, elapsed] of value.entries()) {
    assertIsoDateValue(elapsed, `workflow schedule calendar preview ${index + 1}`);
    const instant = Date.parse(elapsed as string);
    if (instant <= prior) {
      throw new TypeError("Workflow schedule calendar previews must be strictly increasing");
    }
    prior = instant;
  }
}

function assertChronology(createdAt: unknown, updatedAt: unknown, label: string): void {
  assertIsoDateValue(createdAt, `${label} creation time`);
  assertIsoDateValue(updatedAt, `${label} update time`);
  if (Date.parse(updatedAt as string) < Date.parse(createdAt as string)) {
    throw new TypeError(`${label} update time precedes its creation time`);
  }
}

function assertAbsoluteCanonicalPath(value: unknown, label: string): void {
  if (typeof value !== "string" || !path.isAbsolute(value)
    || path.normalize(value) !== value
    || Buffer.byteLength(value, "utf8") > WORKFLOW_SCHEDULE_LIMITS.pathBytes
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertRelativeCwd(value: unknown): void {
  if (typeof value !== "string"
    || Buffer.byteLength(value, "utf8") > WORKFLOW_SCHEDULE_LIMITS.pathBytes
    || /[\u0000-\u001f\u007f]/u.test(value)
    || path.isAbsolute(value)
    || (value !== "." && path.normalize(value) !== value)
    || value === ".."
    || value.startsWith(`..${path.sep}`)) {
    throw new TypeError("Invalid workflow schedule project cwd");
  }
}

function assertSingleLineText(value: unknown, label: string, maximumScalars: number): void {
  if (typeof value !== "string" || value.length === 0 || scalarLength(value) > maximumScalars
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertHashValue(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !HASH.test(value)) throw new TypeError(`Invalid ${label}`);
  assertHash(value, label);
}

function assertIsoDateValue(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string") throw new TypeError(`Invalid ${label}`);
  assertIsoDate(value, label);
}

function assertPositiveIntegerValue(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number") throw new TypeError(`Invalid ${label}`);
  assertPositiveInteger(value, label);
}

function assertNonNegativeIntegerValue(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number") throw new TypeError(`Invalid ${label}`);
  assertNonNegativeInteger(value, label);
}

function record(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as JsonObject;
}

function assertExactKeys(
  value: JsonObject,
  keys: readonly string[],
  label: string,
  optional = false,
): void {
  const expected = new Set(keys);
  const actual = Object.keys(value);
  if (actual.some(key => !expected.has(key))
    || (!optional && (actual.length !== keys.length || keys.some(key => !actual.includes(key))))) {
    throw new TypeError(`${label} has unexpected or missing properties`);
  }
}

function isScheduleStatus(value: unknown): value is WorkflowScheduleStatus {
  return typeof value === "string"
    && (WORKFLOW_SCHEDULE_STATUSES as readonly string[]).includes(value);
}

function isOccurrenceStatus(value: unknown): value is WorkflowScheduleOccurrenceStatus {
  return typeof value === "string"
    && (WORKFLOW_SCHEDULE_OCCURRENCE_STATUSES as readonly string[]).includes(value);
}
