import fs from "node:fs";
import path from "node:path";
import { readBoundedTextFile } from "../persistence/safe-paths.js";
import { WorkflowScheduleInboxService } from "../inbox/service.js";
import {
  WorkflowRunCatalog,
  workflowRunPaths,
  type WorkflowRunCatalogEntry,
} from "../persistence/run-catalog.js";
import {
  workflowAgentDirForRunRoot,
  workflowScheduleInboxRoot,
} from "../persistence/paths.js";
import {
  WorkflowRunDatabaseReader,
} from "../persistence/run-database.js";
import type {
  WorkflowRunRecord,
} from "../persistence/run-database-types.js";
import { readWorkflowInvocationSnapshot } from "../persistence/workflow-invocation.js";
import {
  WorkflowCoordinatorAlreadyRunningError,
  WorkflowCoordinatorService,
} from "../runtime/coordinator-service.js";
import {
  materializeWorkflowRun,
} from "../runtime/workflow-run-materializer.js";
import type { JsonObject } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { readWorkflowRunProjectRoot } from "../persistence/run-project-root.js";
import {
  workflowUsesPrivilegedWorkspace,
} from "../proposals/workflow-authority.js";
import {
  assertWorkflowScheduleId,
  newWorkflowScheduleOccurrenceId,
} from "./contracts.js";
import {
  inspectWorkflowScheduleGlobalAdmission,
  isNonterminalScheduledWorkflowRun,
  normalizeWorkflowScheduleGlobalAdmissionLimit,
} from "./admission.js";
import {
  WorkflowScheduleDatabase,
  WorkflowScheduleDatabaseReader,
  WorkflowScheduleDatabaseStateError,
} from "./database.js";
import {
  WorkflowScheduleLogicalError,
  workflowScheduleErrorMessage,
} from "./errors.js";
import {
  WorkflowScheduleStore,
  type StoredWorkflowSchedule,
} from "./store.js";
import {
  WORKFLOW_SCHEDULE_MAXIMUM_GLOBAL_NONTERMINAL_RUNS,
} from "./types.js";
import type {
  WorkflowScheduleId,
  WorkflowScheduleOccurrence,
  WorkflowScheduleOccurrenceId,
  WorkflowScheduleOccurrenceTrigger,
  WorkflowScheduleReason,
  WorkflowScheduleState,
  WorkflowScheduleStatus,
} from "./types.js";

export interface WorkflowScheduleAuthorityValidator {
  validate(
    stored: StoredWorkflowSchedule,
  ): Promise<{ cwd: string }>;
}

export interface WorkflowScheduleCoordinator {
  launch(runDirectory: string): Promise<unknown>;
  inspect?(runDirectory: string): Promise<{ activeState: string }>;
}

export interface WorkflowScheduleRunResult {
  state: WorkflowScheduleState;
  occurrence: WorkflowScheduleOccurrence;
  run?: WorkflowRunRecord;
}

export interface WorkflowScheduleTimerActivation {
  systemdInvocationId: string;
  nominalAt?: string;
}

export interface WorkflowScheduleTimerDelivery extends WorkflowScheduleTimerActivation {
  nominalAt: string;
  definitionHash: string;
}

export interface WorkflowScheduleTimerIgnoredResult {
  state: WorkflowScheduleState;
  ignored: Extract<WorkflowScheduleStatus, "paused" | "blocked" | "expired"> | "stale-delivery";
}

export type WorkflowScheduleTimerRunResult =
  | WorkflowScheduleRunResult
  | WorkflowScheduleTimerIgnoredResult;

export type WorkflowScheduleRecoveryKind =
  | "idle"
  | "preparing-occurrence"
  | "coordinator-launched"
  | "coordinator-already-running"
  | "dispatch-blocked"
  | "nonterminal-dormant";

export interface WorkflowScheduleRecoveryResult {
  state: WorkflowScheduleState;
  recovery: WorkflowScheduleRecoveryKind;
  occurrence?: WorkflowScheduleOccurrence;
  run?: WorkflowRunRecord;
}

export interface WorkflowScheduleRunnerOptions {
  store?: WorkflowScheduleStore;
  catalog?: WorkflowRunCatalog;
  coordinator?: WorkflowScheduleCoordinator;
  now?: () => Date;
  occurrenceId?: () => WorkflowScheduleOccurrenceId;
  materialize?: typeof materializeWorkflowRun;
  admitOrdinaryStorage?: (runId: string) => Promise<void>;
  inbox?: false | {
    recordScheduleMutation(
      stored: StoredWorkflowSchedule,
      state: WorkflowScheduleState,
      occurrence?: WorkflowScheduleOccurrence,
    ): Promise<number>;
  };
  maximumGlobalNonterminalRuns?: number;
}

/** Durable occurrence admission shared by manual and timer entrypoints. */
export class WorkflowScheduleRunner {
  readonly store: WorkflowScheduleStore;
  readonly catalog: WorkflowRunCatalog;
  readonly coordinator: WorkflowScheduleCoordinator;
  readonly maximumGlobalNonterminalRuns: number;
  private readonly now: () => Date;
  private readonly occurrenceId: () => WorkflowScheduleOccurrenceId;
  private readonly materialize: typeof materializeWorkflowRun;
  private readonly admitOrdinaryStorage?: (
    runId: string,
  ) => Promise<void>;
  private readonly inbox:
    | {
        recordScheduleMutation(
          stored: StoredWorkflowSchedule,
          state: WorkflowScheduleState,
          occurrence?: WorkflowScheduleOccurrence,
        ): Promise<number>;
      }
    | undefined;

  constructor(options: WorkflowScheduleRunnerOptions = {}) {
    this.store = options.store ?? new WorkflowScheduleStore();
    this.catalog = options.catalog ?? new WorkflowRunCatalog();
    if (path.dirname(this.store.root) !== path.dirname(this.catalog.root)) {
      throw new TypeError(
        "Workflow schedule and run catalogs must share one admission root",
      );
    }
    this.coordinator = options.coordinator ?? new WorkflowCoordinatorService();
    this.maximumGlobalNonterminalRuns =
      normalizeWorkflowScheduleGlobalAdmissionLimit(
      options.maximumGlobalNonterminalRuns
        ?? WORKFLOW_SCHEDULE_MAXIMUM_GLOBAL_NONTERMINAL_RUNS,
    );
    this.now = options.now ?? (() => new Date());
    this.occurrenceId = options.occurrenceId
      ?? newWorkflowScheduleOccurrenceId;
    this.materialize = options.materialize ?? materializeWorkflowRun;
    this.admitOrdinaryStorage = options.admitOrdinaryStorage;
    this.inbox = options.inbox === false
      ? undefined
      : options.inbox ?? defaultInbox(this.catalog);
  }

  async runManual(
    reference: string,
    authority: WorkflowScheduleAuthorityValidator,
  ): Promise<WorkflowScheduleRunResult> {
    const resolved = await this.store.resolve(reference);
    if (resolved.error || !resolved.state || !resolved.definition) {
      throw new Error(
        resolved.error
          ?? `Workflow schedule ${resolved.scheduleId} is unavailable`,
      );
    }
    const result = await this.store.withScheduleLock(
      resolved.scheduleId,
      async () => await this.runLocked(
        resolved.scheduleId,
        { kind: "manual" },
        authority,
      ),
    );
    if ("ignored" in result) {
      throw new Error("Manual workflow schedule occurrence was unexpectedly ignored");
    }
    return result;
  }

  async runTimer(
    scheduleId: WorkflowScheduleId,
    activationInput: WorkflowScheduleTimerDelivery,
    authority: WorkflowScheduleAuthorityValidator,
  ): Promise<WorkflowScheduleTimerRunResult> {
    assertWorkflowScheduleId(scheduleId);
    const activation = normalizeTimerActivation(activationInput);
    return await this.store.withScheduleLock(
      scheduleId,
      async () => await this.runLocked(
        scheduleId,
        { kind: "timer", activation },
        authority,
      ),
    );
  }

  /**
   * Recover durable work without admitting a new occurrence. This is safe to
   * call repeatedly at user-manager startup: preparing occurrences resume
   * their exact preallocated run, and launched nonterminal runs only reclaim
   * their deterministic coordinator unit.
   */
  async recover(
    scheduleId: WorkflowScheduleId,
    authority: WorkflowScheduleAuthorityValidator,
  ): Promise<WorkflowScheduleRecoveryResult> {
    assertWorkflowScheduleId(scheduleId);
    return await this.store.withScheduleLock(scheduleId, async () => {
      const stored = await this.store.inspect(scheduleId);
      const preparing = readScheduleDatabase(
        stored.paths.database,
        database => database.readPreparingOccurrence(),
      );
      if (preparing) {
        const result = await this.resumePreparing(
          stored,
          preparing,
          authority,
        );
        return Object.freeze({
          state: result.state,
          recovery: "preparing-occurrence",
          occurrence: result.occurrence,
          ...(result.run ? { run: result.run } : {}),
        });
      }

      const linked = await this.findSingleNonterminal(
        stored,
        readAllOccurrences(stored.paths.database),
      );
      if (!linked) {
        await this.publishAttention(stored, stored.state);
        return Object.freeze({
          state: stored.state,
          recovery: "idle",
        });
      }
      if (linked.run.status !== "queued"
        && linked.run.status !== "running") {
        return Object.freeze({
          state: stored.state,
          recovery: "nonterminal-dormant",
          occurrence: linked.occurrence,
          run: linked.run,
        });
      }
      const recovery = await this.dispatchCoordinator(stored, linked.occurrence, linked.paths.root);
      return Object.freeze({
        state: readScheduleDatabase(stored.paths.database, database => database.readState()),
        recovery,
        occurrence: linked.occurrence,
        run: await this.catalog.present(readRun(linked.paths.database)),
      });
    });
  }

  private async runLocked(
    scheduleId: WorkflowScheduleId,
    request: ScheduleRunRequest,
    authority: WorkflowScheduleAuthorityValidator,
  ): Promise<WorkflowScheduleTimerRunResult> {
    const stored = await this.store.inspect(scheduleId);
    if (request.kind === "timer") {
      const delivery = request.activation;
      const existing = mutateScheduleDatabase(stored.paths.database, database => database.retainTimerDelivery(delivery));
      if (existing) {
        // Historical disposition wins even after completion, pause or expiry.
        // Only the same preparing reservation may resume its original run.
        return existing.status === "preparing"
          ? this.resumePreparing(stored, existing, authority)
          : Object.freeze({ state: stored.state, occurrence: existing });
      }
      if (delivery.definitionHash !== stored.definition.definitionHash
        || delivery.nominalAt <= stored.state.updatedAt
        || delivery.nominalAt > this.timestamp()) {
        return Object.freeze({ state: stored.state, ignored: "stale-delivery" });
      }
    }
    const preparing = readScheduleDatabase(
      stored.paths.database,
      database => database.readPreparingOccurrence(),
    );
    if (preparing) {
      return await this.resumePreparing(stored, preparing, authority);
    }
    if (request.kind === "timer" && stored.state.status !== "enabled") {
      await this.publishAttention(stored, stored.state);
      return Object.freeze({
        state: stored.state,
        ignored: stored.state.status,
      });
    }
    if (request.kind === "manual"
      && (stored.state.status === "blocked"
        || stored.state.status === "expired")) {
      throw new WorkflowScheduleDatabaseStateError(
        `Workflow schedule is ${stored.state.status} and cannot run now`,
      );
    }

    const triggeredAt = this.timestamp();
    const trigger = scheduleTrigger(request, triggeredAt);
    const leaseReason = leaseExhaustionReason(
      stored,
      stored.state,
      triggeredAt,
    );
    if (leaseReason) {
      return await this.recordSkip(stored, trigger, leaseReason, true);
    }

    const occurrences = readAllOccurrences(stored.paths.database);
    const overlap = await this.findOverlap(stored, occurrences);
    if (overlap) {
      return await this.recordSkip(stored, trigger, overlap, false);
    }

    const spacing = minimumSpacingReason(stored, occurrences, triggeredAt);
    if (spacing) {
      return await this.recordSkip(stored, trigger, spacing, false);
    }

    const decision = await this.store.withAdmissionLock(async (): Promise<
      | { occurrence: WorkflowScheduleOccurrence }
      | { reason: WorkflowScheduleReason; expire?: boolean }
    > => {
      let admission;
      try {
        admission = await inspectWorkflowScheduleGlobalAdmission({
          store: this.store,
          catalog: this.catalog,
          limit: this.maximumGlobalNonterminalRuns,
        });
      } catch (error) {
        return {
          reason: {
            code: "global-admission-unavailable",
            summary: "Global scheduled workflow admission is unavailable",
            retryable: true,
            details: { error: workflowScheduleErrorMessage(error) },
          },
        };
      }
      if (admission.used >= admission.limit) {
        return {
          reason: {
            code: "global-admission-limit",
            summary:
              "Global scheduled workflow admission limit is reached",
            retryable: true,
            details: {
              limit: admission.limit,
              nonterminalRuns: admission.nonterminalRuns,
              preparingOccurrences: admission.preparingOccurrences,
            },
          },
        };
      }

      // Trigger time is historical. Admission time is sampled only after the
      // serialized global scan, immediately before the durable reservation.
      const admittedAt = this.timestamp();
      const current = readScheduleDatabase(stored.paths.database, database => database.readState());
      const expired = leaseExhaustionReason(stored, current, admittedAt);
      if (expired) return { reason: expired, expire: true };
      const allocation = this.catalog.allocate();
      const created = mutateScheduleDatabase(
        stored.paths.database,
        database => database.createOccurrence({
          expectedRevision: database.readState().revision,
          occurrenceId: this.occurrenceId(),
          trigger,
          runId: allocation.runId,
          definition: stored.definition,
          ...(request.kind === "timer" ? { expectedDefinitionHash: request.activation.definitionHash } : {}),
          at: admittedAt,
        }),
      );
      return { occurrence: created.occurrence };
    });
    if ("reason" in decision) {
      return await this.recordSkip(
        stored,
        trigger,
        decision.reason,
        decision.expire ?? false,
      );
    }
    return await this.resumePreparing(
      stored,
      decision.occurrence,
      authority,
    );
  }

  private async resumePreparing(
    stored: StoredWorkflowSchedule,
    occurrence: WorkflowScheduleOccurrence,
    authority: WorkflowScheduleAuthorityValidator,
  ): Promise<WorkflowScheduleRunResult> {
    if (!occurrence.runId) {
      const now = this.timestamp();
      const state = readScheduleDatabase(
        stored.paths.database,
        database => database.readState(),
      );
      const lease = leaseExhaustionReason(stored, state, now);
      if (lease) return await this.finishSkip(stored, occurrence, lease, true);
      const occurrences = readAllOccurrences(stored.paths.database)
        .filter(candidate => candidate.occurrenceId !== occurrence.occurrenceId);
      const overlap = await this.findOverlap(stored, occurrences);
      if (overlap) return await this.finishSkip(stored, occurrence, overlap, false);
      const spacing = minimumSpacingReason(stored, occurrences, now);
      if (spacing) return await this.finishSkip(stored, occurrence, spacing, false);
      return await this.finishFailure(stored, occurrence, {
        code: "incomplete-occurrence",
        summary: "Workflow schedule occurrence lost its allocated run identity",
        retryable: false,
      }, true);
    }

    let materialized: WorkflowRunCatalogEntry & { run: WorkflowRunRecord };
    if (await pathExists(workflowRunPaths(
      this.catalog.root,
      occurrence.runId,
    ).root)) {
      materialized = await restorePublishedRun(
        this.catalog,
        stored,
        occurrence,
      );
    } else {
      let validated: { cwd: string };
      try {
        validated = await authority.validate(stored);
        const expectedCwd = stored.definition.project.cwd === "."
          ? stored.definition.project.root
          : path.join(
              stored.definition.project.root,
              stored.definition.project.cwd,
            );
        if (path.resolve(validated.cwd) !== expectedCwd) {
          throw new WorkflowScheduleLogicalError({
            code: "project-binding-drift",
            summary: "Workflow schedule authority returned another project cwd",
            retryable: false,
          }, { blockSchedule: true });
        }
      } catch (error) {
        const logical = logicalFailure(error, "authority-validation-failed",
          "Workflow schedule authority validation failed", true);
        return await this.finishFailure(
          stored,
          occurrence,
          logical.reason,
          logical.blockSchedule,
        );
      }

      try {
        materialized = await this.materialize({
          catalog: this.catalog,
          template: stored.template,
          cwd: validated.cwd,
          origin: scheduleOrigin(stored, occurrence),
          safety: stored.definition.safety,
          runId: occurrence.runId,
          createdAt: occurrence.trigger.triggeredAt,
          ...(this.admitOrdinaryStorage
            ? {
                admitOrdinaryStorage:
                  this.admitOrdinaryStorage,
              }
            : {}),
        });
      } catch (error) {
        if (await pathExists(workflowRunPaths(
          this.catalog.root,
          occurrence.runId,
        ).root)) {
          materialized = await restorePublishedRun(
            this.catalog,
            stored,
            occurrence,
          );
        } else {
          return await this.finishFailure(stored, occurrence, {
            code: "materialization-failed",
            summary: "Workflow schedule run materialization failed",
            retryable: true,
            details: { error: workflowScheduleErrorMessage(error) },
          }, false);
        }
      }
    }

    const finishedAt = this.timestamp();
    const launched = mutateScheduleDatabase(
      stored.paths.database,
      database => {
        const state = database.readState();
        const current = database.readOccurrence(occurrence.occurrenceId);
        if (!current) {
          throw new Error(
            `Unknown workflow schedule occurrence ${occurrence.occurrenceId}`,
          );
        }
        return database.finishOccurrence({
          expectedStateRevision: state.revision,
          expectedOccurrenceRevision: current.revision,
          occurrenceId: current.occurrenceId,
          status: "launched",
          runId: occurrence.runId,
          at: finishedAt,
        });
      },
    );
    const state = this.expireConsumedLease(
      stored,
      launched.state,
      finishedAt,
    );
    await this.publishAttention(stored, state, launched.occurrence);

    await this.dispatchCoordinator(stored, launched.occurrence, materialized.paths.root);
    const run = readRun(materialized.paths.database);
    return Object.freeze({
      state: readScheduleDatabase(stored.paths.database, database => database.readState()),
      occurrence: launched.occurrence,
      run,
    });
  }

  private async recordSkip(
    stored: StoredWorkflowSchedule,
    trigger: WorkflowScheduleOccurrenceTrigger,
    reason: WorkflowScheduleReason,
    expire: boolean,
  ): Promise<WorkflowScheduleRunResult> {
    const at = this.timestamp();
    const created = mutateScheduleDatabase(
      stored.paths.database,
      database => database.createOccurrence({
        expectedRevision: database.readState().revision,
        occurrenceId: this.occurrenceId(),
        trigger,
        ...(trigger.kind === "timer" ? { expectedDefinitionHash: stored.definition.definitionHash } : {}),
        at,
      }),
    );
    return await this.finishSkip(
      stored,
      created.occurrence,
      reason,
      expire,
    );
  }

  private async finishSkip(
    stored: StoredWorkflowSchedule,
    occurrence: WorkflowScheduleOccurrence,
    reason: WorkflowScheduleReason,
    expire: boolean,
  ): Promise<WorkflowScheduleRunResult> {
    const at = this.timestamp();
    const skipped = mutateScheduleDatabase(
      stored.paths.database,
      database => database.finishOccurrence({
        expectedStateRevision: database.readState().revision,
        expectedOccurrenceRevision:
          database.readOccurrence(occurrence.occurrenceId)?.revision
            ?? occurrence.revision,
        occurrenceId: occurrence.occurrenceId,
        status: "skipped",
        reason,
        at,
      }),
    );
    const state = expire
      ? mutateScheduleDatabase(
          stored.paths.database,
          database => database.transitionState({
            expectedRevision: skipped.state.revision,
            status: "expired",
            reason,
            at,
          }),
        )
      : skipped.state;
    await this.publishAttention(stored, state, skipped.occurrence);
    return Object.freeze({ state, occurrence: skipped.occurrence });
  }

  private async finishFailure(
    stored: StoredWorkflowSchedule,
    occurrence: WorkflowScheduleOccurrence,
    reason: WorkflowScheduleReason,
    block: boolean,
  ): Promise<WorkflowScheduleRunResult> {
    const at = this.timestamp();
    const failed = mutateScheduleDatabase(
      stored.paths.database,
      database => database.finishOccurrence({
        expectedStateRevision: database.readState().revision,
        expectedOccurrenceRevision:
          database.readOccurrence(occurrence.occurrenceId)?.revision
            ?? occurrence.revision,
        occurrenceId: occurrence.occurrenceId,
        status: "failed",
        ...(occurrence.runId ? { runId: occurrence.runId } : {}),
        reason,
        at,
      }),
    );
    const state = block && failed.state.status !== "blocked"
      ? mutateScheduleDatabase(
          stored.paths.database,
          database => database.transitionState({
            expectedRevision: failed.state.revision,
            status: "blocked",
            reason,
            at,
          }),
        )
      : failed.state;
    await this.publishAttention(stored, state, failed.occurrence);
    return Object.freeze({ state, occurrence: failed.occurrence });
  }

  private async findOverlap(
    stored: StoredWorkflowSchedule,
    occurrences: readonly WorkflowScheduleOccurrence[],
  ): Promise<WorkflowScheduleReason | undefined> {
    const linked = await this.findSingleNonterminal(stored, occurrences);
    if (!linked) return undefined;
    if (linked.run.status === "queued"
      || linked.run.status === "running") {
      await this.dispatchCoordinator(stored, linked.occurrence, linked.paths.root);
    }
    return {
      code: "overlap",
      summary: "A prior workflow schedule run is still nonterminal",
      retryable: true,
      details: {
        runId: linked.run.runId,
        status: linked.run.status,
      },
    };
  }

  private async findSingleNonterminal(
    stored: StoredWorkflowSchedule,
    occurrences: readonly WorkflowScheduleOccurrence[],
  ): Promise<{
    occurrence: WorkflowScheduleOccurrence;
    run: WorkflowRunRecord;
    paths: ReturnType<typeof workflowRunPaths>;
  } | undefined> {
    const result: {
      occurrence: WorkflowScheduleOccurrence;
      run: WorkflowRunRecord;
      paths: ReturnType<typeof workflowRunPaths>;
    }[] = [];
    for (const occurrence of [...occurrences].reverse()) {
      if (occurrence.status !== "launched" || !occurrence.runId) continue;
      const paths = workflowRunPaths(this.catalog.root, occurrence.runId);
      if (!await pathExists(paths.root)) continue;
      // Private runs keep a queued run.sqlite; their status is published.
      const run = await this.catalog.present(readAndValidateLinkedRun(
        paths.database,
        stored,
        occurrence,
      ));
      if (!isNonterminalScheduledWorkflowRun(run.status)) continue;
      result.push({ occurrence, run, paths });
    }
    if (result.length > 1) {
      throw new Error(
        "Workflow schedule has multiple nonterminal linked runs",
      );
    }
    return result[0];
  }

  private async launchCoordinator(
    runDirectory: string,
  ): Promise<
    "coordinator-launched" | "coordinator-already-running"
  > {
    try {
      await this.coordinator.launch(runDirectory);
      return "coordinator-launched";
    } catch (error) {
      if (error instanceof WorkflowCoordinatorAlreadyRunningError) {
        return "coordinator-already-running";
      }
      throw error;
    }
  }

  private async dispatchCoordinator(
    stored: StoredWorkflowSchedule, occurrence: WorkflowScheduleOccurrence, runDirectory: string,
  ): Promise<"coordinator-launched" | "coordinator-already-running" | "dispatch-blocked"> {
    const state = readScheduleDatabase(stored.paths.database, database => database.readState());
    if (state.status === "blocked") return "dispatch-blocked";
    let result: "coordinator-launched" | "coordinator-already-running";
    try {
      result = await this.launchCoordinator(runDirectory);
    } catch (error) {
      // A lost response is not proof that launch failed. Inspect the exact
      // deterministic unit before recording an unconfirmed dispatch.
      const active = await this.coordinator.inspect?.(runDirectory).catch(() => undefined);
      if (active && ["active", "activating", "reloading", "deactivating"].includes(active.activeState)) {
        result = "coordinator-already-running";
      } else {
        const next = mutateScheduleDatabase(stored.paths.database, database => database.recordCoordinatorDispatch({
          occurrenceId: occurrence.occurrenceId, outcome: "unconfirmed",
          reason: { code: "coordinator-dispatch-unconfirmed", summary: "Coordinator launch was not acknowledged",
            retryable: true, details: { runId: occurrence.runId!, error: workflowScheduleErrorMessage(error),
              observedState: active?.activeState ?? "unavailable" } }, at: this.timestamp(),
        }));
        await this.publishAttention(stored, next, occurrence);
        throw error;
      }
    }
    const next = mutateScheduleDatabase(stored.paths.database, database => database.recordCoordinatorDispatch({
      occurrenceId: occurrence.occurrenceId, outcome: "acknowledged", at: this.timestamp(),
    }));
    await this.publishAttention(stored, next, occurrence);
    return result;
  }

  private expireConsumedLease(
    stored: StoredWorkflowSchedule,
    state: WorkflowScheduleState,
    at: string,
  ): WorkflowScheduleState {
    const reason = leaseExhaustionReason(stored, state, at);
    if (!reason || state.status === "expired" || state.status === "blocked") {
      return state;
    }
    return mutateScheduleDatabase(
      stored.paths.database,
      database => database.transitionState({
        expectedRevision: state.revision,
        status: "expired",
        reason,
        at,
      }),
    );
  }

  private timestamp(): string {
    const value = this.now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new TypeError("Invalid workflow schedule runner clock");
    }
    return value.toISOString();
  }

  private async publishAttention(
    stored: StoredWorkflowSchedule,
    state: WorkflowScheduleState,
    occurrence?: WorkflowScheduleOccurrence,
  ): Promise<void> {
    await this.inbox?.recordScheduleMutation(
      stored,
      state,
      occurrence,
    ).catch(() => undefined);
  }
}

type ScheduleRunRequest =
  | { kind: "manual" }
  | {
      kind: "timer";
      activation: Readonly<WorkflowScheduleTimerDelivery>;
    };

function normalizeTimerActivation(
  input: WorkflowScheduleTimerDelivery,
): Readonly<WorkflowScheduleTimerDelivery> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Invalid workflow schedule timer activation");
  }
  const keys = Object.keys(input).sort();
  const expected = ["definitionHash", "nominalAt", "systemdInvocationId"];
  if (stableJson(keys) !== stableJson(expected)) {
    throw new TypeError(
      "Workflow schedule timer activation has unexpected fields",
    );
  }
  if (!/^[a-f0-9]{32}$/u.test(input.systemdInvocationId)) {
    throw new TypeError(
      "Invalid workflow schedule timer systemd invocation identity",
    );
  }
  if (typeof input.nominalAt !== "string" || !Number.isFinite(Date.parse(input.nominalAt))
      || new Date(input.nominalAt).toISOString() !== input.nominalAt) {
    throw new TypeError("Invalid workflow schedule timer nominal time");
  }
  if (typeof input.definitionHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(input.definitionHash)) {
    throw new TypeError("Invalid workflow schedule timer definition hash");
  }
  return Object.freeze({
    systemdInvocationId: input.systemdInvocationId,
    nominalAt: input.nominalAt,
    definitionHash: input.definitionHash,
  });
}

function scheduleTrigger(
  request: ScheduleRunRequest,
  triggeredAt: string,
): WorkflowScheduleOccurrenceTrigger {
  if (request.kind === "manual") {
    return Object.freeze({ kind: "manual", triggeredAt });
  }
  if (request.activation.nominalAt
    && Date.parse(request.activation.nominalAt) > Date.parse(triggeredAt)) {
    throw new TypeError(
      "Workflow schedule timer nominal time follows its actual trigger",
    );
  }
  return Object.freeze({
    kind: "timer",
    triggeredAt,
    ...(request.activation.nominalAt
      ? { nominalAt: request.activation.nominalAt }
      : {}),
    systemdInvocationId: request.activation.systemdInvocationId,
  });
}

function defaultInbox(
  catalog: WorkflowRunCatalog,
): WorkflowScheduleInboxService | undefined {
  const agentDir = workflowAgentDirForRunRoot(catalog.root);
  if (!agentDir) return undefined;
  return new WorkflowScheduleInboxService({
    root: workflowScheduleInboxRoot(agentDir),
  });
}

function scheduleOrigin(
  stored: StoredWorkflowSchedule,
  occurrence: WorkflowScheduleOccurrence,
) {
  return {
    kind: "schedule" as const,
    authority: "schedule" as const,
    scheduleId: stored.definition.scheduleId,
    scheduleDefinitionHash: occurrence.definitionHash,
    occurrenceId: occurrence.occurrenceId,
    triggeredAt: occurrence.trigger.triggeredAt,
    ...(occurrence.trigger.nominalAt
      ? { nominalTriggerAt: occurrence.trigger.nominalAt }
      : {}),
  };
}

function leaseExhaustionReason(
  stored: StoredWorkflowSchedule,
  state: WorkflowScheduleState,
  at: string,
): WorkflowScheduleReason | undefined {
  const lease = stored.definition.execution.lease;
  if (lease.maximumRuns !== undefined
    && state.launchedRuns >= lease.maximumRuns) {
    return {
      code: "lease-exhausted",
      summary: "Workflow schedule reached its maximum run count",
      retryable: false,
      details: {
        launchedRuns: state.launchedRuns,
        maximumRuns: lease.maximumRuns,
      },
    };
  }
  if (lease.validUntil !== undefined
    && Date.parse(at) >= Date.parse(lease.validUntil)) {
    return {
      code: "lease-expired",
      summary: "Workflow schedule lease expired",
      retryable: false,
      details: { validUntil: lease.validUntil },
    };
  }
  return undefined;
}

function minimumSpacingReason(
  stored: StoredWorkflowSchedule,
  occurrences: readonly WorkflowScheduleOccurrence[],
  at: string,
): WorkflowScheduleReason | undefined {
  const previous = [...occurrences].reverse()
    .find(occurrence => occurrence.status === "launched");
  if (!previous) return undefined;
  const elapsed = Date.parse(at) - Date.parse(previous.updatedAt);
  if (elapsed >= stored.definition.execution.minimumSpacingMs) {
    return undefined;
  }
  return {
    code: "minimum-spacing",
    summary: "Workflow schedule minimum launch spacing has not elapsed",
    retryable: true,
    details: {
      previousOccurrenceId: previous.occurrenceId,
      previousLaunchedAt: previous.updatedAt,
      minimumSpacingMs: stored.definition.execution.minimumSpacingMs,
    },
  };
}

function logicalFailure(
  error: unknown,
  code: string,
  summary: string,
  blockSchedule: boolean,
): WorkflowScheduleLogicalError {
  return error instanceof WorkflowScheduleLogicalError
    ? error
    : new WorkflowScheduleLogicalError({
        code,
        summary,
        retryable: !blockSchedule,
        details: { error: workflowScheduleErrorMessage(error) },
      }, { blockSchedule, cause: error });
}

async function restorePublishedRun(
  catalog: WorkflowRunCatalog,
  stored: StoredWorkflowSchedule,
  occurrence: WorkflowScheduleOccurrence,
): Promise<WorkflowRunCatalogEntry & { run: WorkflowRunRecord }> {
  if (!occurrence.runId) {
    throw new Error("A published workflow schedule run requires a run id");
  }
  const paths = workflowRunPaths(catalog.root, occurrence.runId);
  const stat = await fs.promises.lstat(paths.root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Unsafe published workflow schedule run directory");
  }
  const [snapshot, staticResources, projectRoot] = await Promise.all([
    readWorkflowInvocationSnapshot(paths.root),
    readCanonical<JsonObject>(paths.staticResources),
    readWorkflowRunProjectRoot(paths.root),
  ]);
  const privileged = workflowUsesPrivilegedWorkspace(snapshot.review.capabilities);
  const reader = WorkflowRunDatabaseReader.open(paths.database);
  try {
    reader.validateIntegrity();
    const run = reader.readRun();
    const project = reader.readProjectBinding();
    if (!project) {
      throw new Error("Published workflow schedule project binding is missing");
    }
    const expectedOrigin = scheduleOrigin(stored, occurrence);
    const expectedContextIdentity = stableHash({
      prepared: stored.template.contextIdentityHash,
      projectId: project.projectId,
      ...(privileged ? { projectRoot } : {}),
    });
    const cwd = path.resolve(project.canonicalRoot, project.cwdRelative);
    const projectMatches = privileged
        === (project.bootstrapFormat === "pi-workflow-ancestor-source")
      && projectRoot === stored.definition.project.root
      && (path.relative(projectRoot, cwd) || ".") === stored.definition.project.cwd;
    if (run.runId !== occurrence.runId
      || stableJson(run.origin) !== stableJson(expectedOrigin)
      || run.workflow.snapshotHash !== stored.template.invocation.snapshotHash
      || run.routeSnapshotHash !== stored.template.routeSnapshotHash
      || run.staticResourcesHash !== stored.template.staticResources.hash
      || run.contextIdentityHash !== expectedContextIdentity
      || stableJson(run.safety) !== stableJson(stored.definition.safety)
      || run.createdAt !== occurrence.trigger.triggeredAt
      || stableJson(snapshot) !== stableJson(stored.template.invocation)
      || stableJson(staticResources)
        !== stableJson(stored.template.staticResources)
      || !projectMatches
      || run.projectBindingHash !== project.bindingHash) {
      throw new Error("Published workflow schedule run differs from its occurrence authority");
    }
    const entry: WorkflowRunCatalogEntry & { run: WorkflowRunRecord } = {
      runId: run.runId,
      paths,
      run,
    };
    return entry;
  } finally {
    reader.close();
  }
}

function readAndValidateLinkedRun(
  databasePath: string,
  stored: StoredWorkflowSchedule,
  occurrence: WorkflowScheduleOccurrence,
): WorkflowRunRecord {
  const reader = WorkflowRunDatabaseReader.open(databasePath);
  try {
    reader.validateIntegrity();
    const run = reader.readRun();
    if (!occurrence.runId
      || run.runId !== occurrence.runId
      || run.origin.kind !== "schedule"
      || run.origin.scheduleId !== stored.definition.scheduleId
      || run.origin.scheduleDefinitionHash !== occurrence.definitionHash
      || run.origin.occurrenceId !== occurrence.occurrenceId) {
      throw new Error("Workflow schedule occurrence links another run authority");
    }
    return run;
  } finally {
    reader.close();
  }
}

function readAllOccurrences(
  databasePath: string,
): WorkflowScheduleOccurrence[] {
  const reader = WorkflowScheduleDatabaseReader.open(databasePath);
  try {
    const result: WorkflowScheduleOccurrence[] = [];
    let after:
      | { createdAt: string; occurrenceId: WorkflowScheduleOccurrenceId }
      | undefined;
    for (;;) {
      const page = reader.listOccurrencesPage({
        ...(after ? { after } : {}),
        limit: 1_024,
      });
      result.push(...page);
      if (page.length < 1_024) break;
      const tail = page.at(-1)!;
      after = {
        createdAt: tail.createdAt,
        occurrenceId: tail.occurrenceId,
      };
    }
    return result;
  } finally {
    reader.close();
  }
}

function readRun(databasePath: string): WorkflowRunRecord {
  const reader = WorkflowRunDatabaseReader.open(databasePath);
  try { return reader.readRun(); } finally { reader.close(); }
}

function readScheduleDatabase<T>(
  databasePath: string,
  read: (database: WorkflowScheduleDatabaseReader) => T,
): T {
  const database = WorkflowScheduleDatabaseReader.open(databasePath);
  try { return read(database); } finally { database.close(); }
}

function mutateScheduleDatabase<T>(
  databasePath: string,
  mutate: (database: WorkflowScheduleDatabase) => T,
): T {
  const database = WorkflowScheduleDatabase.open(databasePath);
  try { return mutate(database); } finally { database.close(); }
}

async function readCanonical<T>(file: string): Promise<T> {
  const source = await readBoundedTextFile(file, 16 * 1024 * 1024);
  const value = JSON.parse(source) as T;
  if (source !== `${stableJson(value)}\n`) {
    throw new Error(`Noncanonical workflow schedule run context file ${file}`);
  }
  return value;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
