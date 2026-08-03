import { describe, expect, it } from "vitest";
import { WORKFLOW_RUNTIME_API_HASH } from "../src/definition/workflow-language.js";
import type { SafetyConfiguration } from "../src/runtime/durable-types.js";
import {
  WORKFLOW_SCHEDULE_FORMAT_VERSION,
  WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
  WORKFLOW_SCHEDULE_MAXIMUM_GLOBAL_NONTERMINAL_RUNS,
  WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY,
  WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
  WORKFLOW_SCHEDULE_RUNTIME_API_DESCRIPTOR,
  WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
  assertWorkflowScheduleOccurrenceTransition,
  assertWorkflowScheduleTransition,
  canTransitionWorkflowSchedule,
  canTransitionWorkflowScheduleOccurrence,
  createWorkflowScheduleChallenge,
  createWorkflowScheduleDefinition,
  isWorkflowScheduleUnitName,
  newWorkflowScheduleId,
  newWorkflowScheduleOccurrenceId,
  normalizeWorkflowScheduleChallenge,
  normalizeWorkflowScheduleDefinition,
  normalizeWorkflowScheduleOccurrence,
  normalizeWorkflowScheduleState,
  parseWorkflowScheduleUnitName,
  workflowScheduleUnitName,
  type WorkflowScheduleDefinitionBody,
} from "../src/schedules/contracts.js";
import { stableHash } from "../src/utils/hashes.js";
import {
  normalizeWorkflowScheduleDeletionIntent,
  workflowScheduleDeletionIntentFor,
} from "../src/schedules/deletion-intent.js";
import {
  normalizeWorkflowScheduleUnitProjectionIntent,
  workflowScheduleUnitProjectionIntentFor,
} from "../src/schedules/unit-projection-intent.js";

const hash = (scalar: string): string => `sha256:${scalar.repeat(64)}`;
const createdAt = "2026-03-10T12:00:00.000Z";
const scheduleId = "schedule_0123456789abcdef0123456789abcdef" as const;
const occurrenceId = "occurrence_fedcba9876543210fedcba9876543210" as const;
const runId = "flow_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

describe("workflow schedule contracts", () => {
  it("pins the versioned state, authority, and unit contract", () => {
    expect(WORKFLOW_SCHEDULE_FORMAT_VERSION).toBe(1);
    expect(WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS).toBe(15 * 60_000);
    expect(WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES).toBe(3);
    expect(WORKFLOW_SCHEDULE_MAXIMUM_GLOBAL_NONTERMINAL_RUNS).toBe(4);
    expect(WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY).toBe(4);
    expect(WORKFLOW_SCHEDULE_RUNTIME_API_HASH).toBe(
      "sha256:d3c3b93f52a2ebb5d3b3b242fc16a178fe097dc1a5682a9fcadb2e2596189948",
    );
    expect(WORKFLOW_SCHEDULE_RUNTIME_API_DESCRIPTOR).toMatchObject({
      formatVersion: 1,
      statuses: ["enabled", "paused", "blocked", "expired"],
      occurrenceStatuses: ["preparing", "launched", "skipped", "failed"],
      challengeActions: ["create", "renew", "replace", "delete"],
      inbox: {
        formatVersion: 1,
        projectScoped: true,
        contentAddressed: true,
        sourceLedgersRemainAuthority: true,
        neverInjectsModelTurns: true,
      },
      policy: {
        overlap: "skip",
        maximumGlobalNonterminalRuns: 4,
        finiteLeaseRequired: true,
        renewalCreatesDefinitionRevision: true,
        renewalMayReviveExpiredAsPaused: true,
        creationStartsPaused: true,
        replacementStartsPaused: true,
        renewalStartsPaused: true,
        resumeRevalidatesExactAuthority: true,
        deletionRevokesOnlyFutureLaunches: true,
      },
      units: {
        projectionFormatVersion: 3,
        projectionIntentFormatVersion: 1,
        deletionIntentFormatVersion: 1,
        timerPolicy: {
          persistentFromCatchUpAuthority: true,
          deferReactivation: true,
          wakeSystem: false,
        },
        reconciliationPolicy: {
          userManagerStartup: true,
          bootstrapBeforeSchedulePublication: true,
          repairIncompleteProjections: true,
          resumePreparingOccurrences: true,
          relaunchQueuedOrRunningCoordinators: true,
          relaunchSelfDescribingRunsAfterScheduleRemoval: true,
          maximumConcurrency: 4,
        },
      },
    });
    expect(deeplyFrozen(WORKFLOW_SCHEDULE_RUNTIME_API_DESCRIPTOR)).toBe(true);
  });

  it("binds durable unit projection intent to exact schedule state", () => {
    const definition = createWorkflowScheduleDefinition(definitionBody());
    const state = normalizeWorkflowScheduleState({
      scheduleId,
      definitionHash: definition.definitionHash,
      revision: 7,
      status: "paused",
      launchedRuns: 2,
      consecutiveFailures: 0,
      createdAt,
      updatedAt: "2026-03-10T13:00:00.000Z",
    });
    const intent = workflowScheduleUnitProjectionIntentFor(
      state,
      hash("b"),
    );
    expect(intent).toMatchObject({
      formatVersion: 1,
      scheduleId,
      definitionHash: definition.definitionHash,
      stateRevision: 7,
      stateStatus: "paused",
      desiredTimerState: "disabled",
      projectionHash: hash("b"),
      registeredAt: state.updatedAt,
      intentHash: expect.stringMatching(/^sha256:/u),
    });
    expect(deeplyFrozen(intent)).toBe(true);
    expect(normalizeWorkflowScheduleUnitProjectionIntent(
      structuredClone(intent),
    )).toEqual(intent);

    const tampered = structuredClone(intent);
    tampered.desiredTimerState = "enabled";
    expect(() => normalizeWorkflowScheduleUnitProjectionIntent(tampered))
      .toThrow(/projection state|hash does not match/iu);
  });

  it("binds deletion intent to the exact reviewed schedule state", () => {
    const challenge = createWorkflowScheduleChallenge({
      action: "delete",
      scheduleId,
      definitionHash: hash("a"),
      stateRevision: 7,
      stateStatus: "paused",
      launchedRuns: 2,
    });
    const intent = workflowScheduleDeletionIntentFor(challenge);
    expect(intent).toMatchObject({
      formatVersion: 1,
      challenge,
      intentHash: expect.stringMatching(/^sha256:/u),
    });
    expect(normalizeWorkflowScheduleDeletionIntent(
      structuredClone(intent),
    )).toEqual(intent);
    const tampered = structuredClone(intent);
    tampered.challenge.launchedRuns = 3;
    expect(() => normalizeWorkflowScheduleDeletionIntent(tampered))
      .toThrow(/challenge hash|intent hash/iu);
  });

  it("uses opaque IDs and permits only its two exact unit-name families", () => {
    expect(newWorkflowScheduleId()).toMatch(/^schedule_[a-f0-9]{32}$/u);
    expect(newWorkflowScheduleOccurrenceId()).toMatch(/^occurrence_[a-f0-9]{32}$/u);
    expect(workflowScheduleUnitName("timer", scheduleId))
      .toBe("pi-workflow-schedule@0123456789abcdef0123456789abcdef.timer");
    expect(workflowScheduleUnitName("service", scheduleId))
      .toBe("pi-workflow-schedule@0123456789abcdef0123456789abcdef.service");
    expect(parseWorkflowScheduleUnitName(
      "pi-workflow-schedule@0123456789abcdef0123456789abcdef.timer",
    )).toEqual({ kind: "timer", scheduleId });
    expect(isWorkflowScheduleUnitName(
      "pi-workflow-schedule@0123456789abcdef0123456789abcdef.service",
    )).toBe(true);

    for (const unit of [
      "pi-workflow-schedule@.timer",
      "pi-workflow-schedule@../../evil.timer",
      "pi-workflow-schedule@0123456789ABCDEF0123456789ABCDEF.timer",
      "pi-workflow-schedule@0123456789abcdef0123456789abcdef.path",
      "other@0123456789abcdef0123456789abcdef.timer",
    ]) {
      expect(isWorkflowScheduleUnitName(unit)).toBe(false);
      expect(() => parseWorkflowScheduleUnitName(unit)).toThrow();
    }
  });

  it("creates one deeply frozen, content-addressed standing-authority definition", () => {
    const definition = createWorkflowScheduleDefinition(definitionBody());
    expect(definition.definitionHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(definition.scheduleRuntimeApiHash).toBe(WORKFLOW_SCHEDULE_RUNTIME_API_HASH);
    expect(deeplyFrozen(definition)).toBe(true);
    expect(normalizeWorkflowScheduleDefinition(structuredClone(definition))).toEqual(definition);

    const tampered = structuredClone(definition);
    tampered.calendar.catchUp = "none";
    expect(() => normalizeWorkflowScheduleDefinition(tampered)).toThrow(/hash does not match/i);
  });

  it("rejects mutable policy, ambient timezone, infinite authority, and unsafe project bindings", () => {
    const cases: WorkflowScheduleDefinitionBody[] = [
      { ...definitionBody(), calendar: { onCalendar: "Mon *-*-* 09:00:00", timezone: "UTC", catchUp: "once" } },
      { ...definitionBody(), calendar: { onCalendar: "Mon *-*-* 09:00:00 UTC\nX=1", timezone: "UTC", catchUp: "once" } },
      { ...definitionBody(), calendar: { onCalendar: "Mon *-*-* 09:00:00 UTC", timezone: "local", catchUp: "once" } },
      { ...definitionBody(), execution: { ...definitionBody().execution, lease: {} } },
      { ...definitionBody(), execution: { ...definitionBody().execution, overlap: "skip", minimumSpacingMs: 1 } },
      { ...definitionBody(), execution: { ...definitionBody().execution, maximumConsecutiveFailures: 4 } },
      { ...definitionBody(), project: { ...definitionBody().project, root: "/home/example/../other" } },
      { ...definitionBody(), project: { ...definitionBody().project, cwd: "../other" } },
      { ...definitionBody(), project: { ...definitionBody().project, inode: "0" } },
    ];
    for (const value of cases) expect(() => createWorkflowScheduleDefinition(value)).toThrow();

    expect(() => createWorkflowScheduleDefinition({
      ...definitionBody(),
      execution: {
        ...definitionBody().execution,
        lease: { validUntil: createdAt },
      },
    })).toThrow(/expire after/i);

    expect(() => createWorkflowScheduleDefinition({
      ...definitionBody(),
      creator: { authority: "user", actor: "human\nforged" },
    })).toThrow(/actor/i);
  });

  it("freezes the schedule and occurrence transition graphs", () => {
    expect(canTransitionWorkflowSchedule("enabled", "paused")).toBe(true);
    expect(canTransitionWorkflowSchedule("blocked", "enabled")).toBe(true);
    expect(canTransitionWorkflowSchedule("expired", "enabled")).toBe(false);
    expect(() => assertWorkflowScheduleTransition("expired", "enabled")).toThrow(/expired.*enabled/i);

    expect(canTransitionWorkflowScheduleOccurrence("preparing", "launched")).toBe(true);
    expect(canTransitionWorkflowScheduleOccurrence("preparing", "failed")).toBe(true);
    expect(canTransitionWorkflowScheduleOccurrence("launched", "failed")).toBe(false);
    expect(() => assertWorkflowScheduleOccurrenceTransition("skipped", "preparing"))
      .toThrow(/skipped.*preparing/i);
  });

  it("validates mutable state and occurrence terminal invariants", () => {
    const state = normalizeWorkflowScheduleState({
      scheduleId,
      definitionHash: hash("a"),
      revision: 1,
      status: "enabled",
      launchedRuns: 0,
      consecutiveFailures: 0,
      createdAt,
      updatedAt: createdAt,
    });
    expect(deeplyFrozen(state)).toBe(true);

    expect(() => normalizeWorkflowScheduleState({
      ...state,
      status: "blocked",
    })).toThrow(/requires a reason/i);
    expect(() => normalizeWorkflowScheduleState({
      ...state,
      consecutiveFailures: 4,
    })).toThrow(/circuit breaker/i);
    expect(() => normalizeWorkflowScheduleState({
      ...state,
      reason: { code: "stale", summary: "stale reason", retryable: true },
    })).toThrow(/cannot retain/i);

    const preparing = normalizeWorkflowScheduleOccurrence({
      occurrenceId,
      scheduleId,
      definitionHash: hash("b"),
      revision: 1,
      trigger: { kind: "timer", triggeredAt: createdAt, systemdInvocationId: "c".repeat(32) },
      status: "preparing",
      runId,
      createdAt,
      updatedAt: createdAt,
    });
    expect(preparing.runId).toBe(runId);
    expect(deeplyFrozen(preparing)).toBe(true);

    expect(() => normalizeWorkflowScheduleOccurrence({
      ...preparing,
      status: "launched",
      runId: undefined,
    })).toThrow();
    expect(() => normalizeWorkflowScheduleOccurrence({
      ...preparing,
      status: "skipped",
    })).toThrow(/requires a reason/i);
    expect(() => normalizeWorkflowScheduleOccurrence({
      ...preparing,
      trigger: { kind: "manual", triggeredAt: createdAt, systemdInvocationId: "c".repeat(32) },
    })).toThrow(/manual.*systemd/i);
  });

  it("binds exact creation, replacement, renewal, and deletion challenges", () => {
    const create = createWorkflowScheduleChallenge({
      action: "create",
      scheduleId,
      definitionHash: hash("a"),
      reviewHash: hash("b"),
      nextElapses: [
        "2026-03-11T09:00:00.000Z",
        "2026-03-12T09:00:00.000Z",
      ],
    });
    expect(deeplyFrozen(create)).toBe(true);
    expect(normalizeWorkflowScheduleChallenge(structuredClone(create))).toEqual(create);

    for (const action of ["renew", "replace"] as const) {
      const replacement = createWorkflowScheduleChallenge({
        action,
        scheduleId,
        currentDefinitionHash: hash("a"),
        replacementDefinitionHash: hash("c"),
        currentStateRevision: 4,
        reviewHash: hash("b"),
        nextElapses: ["2026-03-11T09:00:00.000Z"],
      });
      expect(normalizeWorkflowScheduleChallenge(replacement).action).toBe(action);
    }

    const deletion = createWorkflowScheduleChallenge({
      action: "delete",
      scheduleId,
      definitionHash: hash("a"),
      stateRevision: 7,
      stateStatus: "paused",
      launchedRuns: 3,
    });
    expect(normalizeWorkflowScheduleChallenge(deletion).action).toBe("delete");

    expect(() => createWorkflowScheduleChallenge({
      action: "replace",
      scheduleId,
      currentDefinitionHash: hash("a"),
      replacementDefinitionHash: hash("a"),
      currentStateRevision: 4,
      reviewHash: hash("b"),
      nextElapses: ["2026-03-11T09:00:00.000Z"],
    })).toThrow(/changed standing authority/i);

    expect(() => createWorkflowScheduleChallenge({
      action: "create",
      scheduleId,
      definitionHash: hash("a"),
      reviewHash: hash("b"),
      nextElapses: [
        "2026-03-12T09:00:00.000Z",
        "2026-03-11T09:00:00.000Z",
      ],
    })).toThrow(/increasing/i);

    const tampered = structuredClone(create);
    tampered.reviewHash = hash("d");
    expect(() => normalizeWorkflowScheduleChallenge(tampered)).toThrow(/hash does not match/i);
  });
});

function definitionBody(): WorkflowScheduleDefinitionBody {
  const template = {
    workflowId: "builtin:package-audit" as const,
    workflowName: "package-audit",
    sourceHash: hash("1"),
    executableSourceHash: hash("2"),
    definitionHash: hash("3"),
    invocationSnapshotHash: hash("4"),
    inputHash: hash("5"),
    resourcesHash: hash("6"),
    workflowRuntimeApiHash: WORKFLOW_RUNTIME_API_HASH,
    routeSnapshotHash: hash("8"),
    staticResourcesHash: hash("9"),
  };
  return {
    formatVersion: WORKFLOW_SCHEDULE_FORMAT_VERSION,
    scheduleRuntimeApiHash: WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
    scheduleId,
    name: "daily-audit",
    createdAt,
    creator: { authority: "user", actor: "uid:1000" },
    template: { ...template, templateHash: stableHash(template) },
    project: {
      root: "/home/example/project",
      cwd: ".",
      device: "42",
      inode: "256",
      projectTrusted: true,
    },
    calendar: {
      onCalendar: "Mon..Fri *-*-* 09:00:00 Europe/Paris",
      timezone: "Europe/Paris",
      catchUp: "once",
    },
    execution: {
      overlap: "skip",
      minimumSpacingMs: WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
      maximumConsecutiveFailures: WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
      lease: {
        maximumRuns: 30,
        validUntil: "2026-04-10T12:00:00.000Z",
      },
    },
    safety: safety(),
  };
}

function safety(): SafetyConfiguration {
  return {
    concurrency: 2,
    maximumAgentLaunches: 8,
    memoryBytes: 4 * 1024 ** 3,
    tasks: 512,
    cpuQuotaPercent: 400,
    cpuWeight: 100,
    outputBytes: 16 * 1024 * 1024,
    commandTimeoutMs: 60_000,
  };
}

function deeplyFrozen(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(deeplyFrozen);
}
