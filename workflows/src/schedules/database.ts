import fs from "node:fs";
import path from "node:path";
import { canonicalJsonValue, deepFreezeJson } from "../definition/canonical-json.js";
import {
  assertHash,
  assertIsoDate,
  assertPositiveInteger,
  optionalString,
  requiredNumber,
  requiredString,
  type SqlRow,
} from "../persistence/run-database-codec.js";
import { DatabaseSync } from "../persistence/sqlite.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableJson } from "../utils/stable-json.js";
import {
  WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
  WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
  assertWorkflowScheduleOccurrenceTransition,
  assertWorkflowScheduleTransition,
  assertWorkflowScheduleId,
  assertWorkflowScheduleOccurrenceId,
  normalizeWorkflowScheduleDefinition,
  normalizeWorkflowScheduleOccurrence,
  normalizeWorkflowScheduleState,
} from "./contracts.js";
import {
  WORKFLOW_SCHEDULE_DATABASE_BUSY_TIMEOUT_MS,
  WORKFLOW_SCHEDULE_DATABASE_FORMAT_VERSION,
  WORKFLOW_SCHEDULE_DATABASE_SQL,
} from "./database-schema.js";
import type {
  WorkflowScheduleDefinition,
  WorkflowScheduleId,
  WorkflowScheduleOccurrence,
  WorkflowScheduleOccurrenceId,
  WorkflowScheduleOccurrenceStatus,
  WorkflowScheduleOccurrenceTrigger,
  WorkflowScheduleReason,
  WorkflowScheduleState,
  WorkflowScheduleStatus,
} from "./types.js";

export const WORKFLOW_SCHEDULE_MAXIMUM_DEFINITION_REVISIONS = 256;
const SCHEDULE_JSON_LIMITS = Object.freeze({
  maxBytes: 64 * 1024,
  maxDepth: 16,
  maxNodes: 2_000,
  maxStringScalars: 20_000,
});

export interface WorkflowScheduleDatabaseOpenOptions {
  busyTimeoutMs?: number;
}

export interface WorkflowScheduleDatabaseConfiguration {
  journalMode: string;
  foreignKeys: boolean;
  synchronous: number;
  busyTimeoutMs: number;
  userVersion: number;
}

export interface WorkflowScheduleDefinitionRecord {
  scheduleId: WorkflowScheduleId;
  definitionHash: string;
  templateHash: string;
  definitionCreatedAt: string;
  registeredAt: string;
}

export interface CreateWorkflowScheduleDatabaseOptions {
  definition: WorkflowScheduleDefinition;
  initialStatus: "enabled" | "paused";
}

export interface TransitionWorkflowScheduleStateInput {
  expectedRevision: number;
  status: WorkflowScheduleStatus;
  reason?: WorkflowScheduleReason;
  at: string;
}

export interface CreateWorkflowScheduleOccurrenceInput {
  expectedRevision: number;
  occurrenceId: WorkflowScheduleOccurrenceId;
  trigger: WorkflowScheduleOccurrenceTrigger;
  runId?: string;
  /** Exact reviewed definition required when reserving a run. */
  definition?: WorkflowScheduleDefinition;
  /** Timer delivery must retain the generation captured before waiting. */
  expectedDefinitionHash?: string;
  at: string;
}

export interface FinishWorkflowScheduleOccurrenceInput {
  expectedStateRevision: number;
  expectedOccurrenceRevision: number;
  occurrenceId: WorkflowScheduleOccurrenceId;
  status: Exclude<WorkflowScheduleOccurrenceStatus, "preparing">;
  runId?: string;
  reason?: WorkflowScheduleReason;
  at: string;
}

export interface WorkflowScheduleMutationResult {
  state: WorkflowScheduleState;
  occurrence: WorkflowScheduleOccurrence;
}

export class WorkflowScheduleDatabaseRevisionConflictError extends Error {
  constructor(readonly expected: number, readonly actual: number) {
    super(`Workflow schedule revision changed: expected ${expected}, found ${actual}`);
    this.name = "WorkflowScheduleDatabaseRevisionConflictError";
  }
}

export class WorkflowScheduleDatabaseStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowScheduleDatabaseStateError";
  }
}

export class WorkflowScheduleDatabaseCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowScheduleDatabaseCorruptionError";
  }
}

export class WorkflowScheduleDatabaseReader implements Disposable {
  protected closed = false;

  protected constructor(
    protected readonly database: DatabaseSync,
    readonly databasePath: string,
  ) {}

  static open(
    databasePathInput: string,
    options: WorkflowScheduleDatabaseOpenOptions = {},
  ): WorkflowScheduleDatabaseReader {
    const databasePath = checkedExistingDatabasePath(databasePathInput);
    const database = openConnection(databasePath, true, options);
    const reader = new WorkflowScheduleDatabaseReader(database, databasePath);
    try {
      reader.assertBasicIdentity();
      return reader;
    } catch (error) {
      reader.close();
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }

  [Symbol.dispose](): void { this.close(); }

  configuration(): WorkflowScheduleDatabaseConfiguration {
    this.assertOpen();
    return {
      journalMode: pragmaText(this.database, "journal_mode"),
      foreignKeys: pragmaNumber(this.database, "foreign_keys") === 1,
      synchronous: pragmaNumber(this.database, "synchronous"),
      busyTimeoutMs: pragmaNumber(this.database, "busy_timeout"),
      userVersion: pragmaNumber(this.database, "user_version"),
    };
  }

  readState(): WorkflowScheduleState {
    this.assertOpen();
    try {
      const row = this.database.prepare(
        "SELECT * FROM schedule_state WHERE singleton = 1",
      ).get() as SqlRow | undefined;
      if (!row) throw new Error("missing state row");
      const reason = jsonColumn<JsonObject>(row, "reason_json");
      return normalizeWorkflowScheduleState({
        scheduleId: requiredString(row, "schedule_id"),
        definitionHash: requiredString(row, "definition_hash"),
        revision: requiredNumber(row, "revision"),
        status: requiredString(row, "status"),
        launchedRuns: requiredNumber(row, "launched_runs"),
        consecutiveFailures: requiredNumber(row, "consecutive_failures"),
        ...(reason ? { reason } : {}),
        createdAt: requiredString(row, "created_at"),
        updatedAt: requiredString(row, "updated_at"),
      });
    } catch (error) {
      throw asCorruption("Workflow schedule state is corrupt", error);
    }
  }

  readDefinition(
    definitionHash: string,
  ): WorkflowScheduleDefinitionRecord | undefined {
    this.assertOpen();
    assertHash(definitionHash, "workflow schedule definition hash");
    const row = this.database.prepare(
      "SELECT * FROM schedule_definitions WHERE definition_hash = ?",
    ).get(definitionHash) as SqlRow | undefined;
    if (!row) return undefined;
    try {
      return definitionRecordFromRow(row);
    } catch (error) {
      throw asCorruption("Workflow schedule definition record is corrupt", error);
    }
  }

  listDefinitions(): WorkflowScheduleDefinitionRecord[] {
    this.assertOpen();
    try {
      return (this.database.prepare(
        "SELECT * FROM schedule_definitions ORDER BY registered_at, definition_hash",
      ).all() as SqlRow[]).map(definitionRecordFromRow);
    } catch (error) {
      throw asCorruption("Workflow schedule definition records are corrupt", error);
    }
  }

  readOccurrence(
    occurrenceId: WorkflowScheduleOccurrenceId,
  ): WorkflowScheduleOccurrence | undefined {
    this.assertOpen();
    assertWorkflowScheduleOccurrenceId(occurrenceId);
    const row = this.database.prepare(
      "SELECT * FROM schedule_occurrences WHERE occurrence_id = ?",
    ).get(occurrenceId) as SqlRow | undefined;
    if (!row) return undefined;
    try {
      return occurrenceFromRow(row);
    } catch (error) {
      throw asCorruption(`Workflow schedule occurrence ${occurrenceId} is corrupt`, error);
    }
  }

  readPreparingOccurrence(): WorkflowScheduleOccurrence | undefined {
    this.assertOpen();
    const row = this.database.prepare(
      "SELECT * FROM schedule_occurrences WHERE status = 'preparing'",
    ).get() as SqlRow | undefined;
    if (!row) return undefined;
    try {
      return occurrenceFromRow(row);
    } catch (error) {
      throw asCorruption("Preparing workflow schedule occurrence is corrupt", error);
    }
  }

  readTimerDelivery(input: {
    definitionHash: string; systemdInvocationId: string; nominalAt: string;
  }): WorkflowScheduleOccurrence | undefined {
    this.assertOpen();
    assertHash(input.definitionHash, "timer definition hash");
    assertIsoDate(input.nominalAt, "timer nominal time");
    if (!/^[a-f0-9]{32}$/u.test(input.systemdInvocationId)) throw state("Invalid timer invocation");
    const rows = this.database.prepare(`SELECT DISTINCT o.* FROM schedule_occurrences o
      LEFT JOIN schedule_timer_deliveries d ON d.occurrence_id=o.occurrence_id
      WHERE o.trigger_kind='timer' AND
      (o.systemd_invocation_id=? OR d.systemd_invocation_id=? OR (o.definition_hash=? AND o.nominal_at=?))`)
      .all(input.systemdInvocationId, input.systemdInvocationId, input.definitionHash, input.nominalAt) as SqlRow[];
    if (rows.length > 1) throw state("Timer delivery identities disagree");
    const occurrence = rows[0] ? occurrenceFromRow(rows[0]) : undefined;
    if (occurrence && (occurrence.definitionHash !== input.definitionHash
      || occurrence.trigger.nominalAt !== input.nominalAt)) throw state("Timer invocation changed generation or elapse");
    return occurrence;
  }

  listDispatches(occurrenceId: WorkflowScheduleOccurrenceId): Array<{
    outcome: "acknowledged" | "unconfirmed"; reason?: WorkflowScheduleReason; at: string;
  }> {
    assertWorkflowScheduleOccurrenceId(occurrenceId);
    return (this.database.prepare("SELECT * FROM schedule_dispatches WHERE occurrence_id = ? ORDER BY sequence")
      .all(occurrenceId) as SqlRow[]).map(row => ({
        outcome: requiredString(row, "outcome") as "acknowledged" | "unconfirmed",
        ...(row.reason_json ? { reason: jsonColumn<JsonObject>(row, "reason_json") as unknown as WorkflowScheduleReason } : {}),
        at: requiredString(row, "recorded_at"),
      }));
  }

  listOccurrencesPage(options: {
    after?: { createdAt: string; occurrenceId: WorkflowScheduleOccurrenceId };
    limit?: number;
  } = {}): WorkflowScheduleOccurrence[] {
    this.assertOpen();
    const limit = pageLimit(options.limit);
    let rows: SqlRow[];
    if (!options.after) {
      rows = this.database.prepare(`
        SELECT * FROM schedule_occurrences
        ORDER BY created_at, occurrence_id LIMIT ?
      `).all(limit) as SqlRow[];
    } else {
      assertIsoDate(options.after.createdAt, "workflow schedule occurrence cursor time");
      assertWorkflowScheduleOccurrenceId(options.after.occurrenceId);
      rows = this.database.prepare(`
        SELECT * FROM schedule_occurrences
        WHERE created_at > ? OR (created_at = ? AND occurrence_id > ?)
        ORDER BY created_at, occurrence_id LIMIT ?
      `).all(
        options.after.createdAt,
        options.after.createdAt,
        options.after.occurrenceId,
        limit,
      ) as SqlRow[];
    }
    try {
      return rows.map(occurrenceFromRow);
    } catch (error) {
      throw asCorruption("Workflow schedule occurrences are corrupt", error);
    }
  }

  validateIntegrity(): void {
    this.assertOpen();
    const quick = this.database.prepare("PRAGMA quick_check").get() as SqlRow | undefined;
    if (!quick || Object.values(quick)[0] !== "ok") {
      throw corrupt("Workflow schedule SQLite quick_check failed");
    }
    if (this.database.prepare("PRAGMA foreign_key_check").all().length > 0) {
      throw corrupt("Workflow schedule database has broken foreign keys");
    }
    const metadata = this.readMetadata();
    const state = this.readState();
    if (metadata.scheduleId !== state.scheduleId) {
      throw corrupt("Workflow schedule metadata and state identities differ");
    }
    const definitions = this.listDefinitions();
    if (definitions.length < 1
      || definitions.length > WORKFLOW_SCHEDULE_MAXIMUM_DEFINITION_REVISIONS) {
      throw corrupt("Workflow schedule has an invalid definition revision count");
    }
    if (!definitions.some(definition =>
      definition.definitionHash === state.definitionHash)) {
      throw corrupt("Workflow schedule current definition is not registered");
    }
    for (const definition of definitions) {
      if (definition.scheduleId !== state.scheduleId) {
        throw corrupt("Workflow schedule definition belongs to another schedule");
      }
    }
    let launched = 0;
    let after: { createdAt: string; occurrenceId: WorkflowScheduleOccurrenceId } | undefined;
    for (;;) {
      const page = this.listOccurrencesPage({ ...(after ? { after } : {}), limit: 1_024 });
      for (const occurrence of page) {
        if (occurrence.scheduleId !== state.scheduleId
          || !definitions.some(definition =>
            definition.definitionHash === occurrence.definitionHash)) {
          throw corrupt(`Workflow schedule occurrence ${occurrence.occurrenceId} has invalid authority`);
        }
        if (occurrence.status === "launched") launched++;
      }
      if (page.length < 1_024) break;
      const tail = page.at(-1)!;
      after = { createdAt: tail.createdAt, occurrenceId: tail.occurrenceId };
    }
    if (launched !== state.launchedRuns) {
      throw corrupt("Workflow schedule launched-run count differs from its occurrences");
    }
  }

  protected assertBasicIdentity(): void {
    const metadata = this.readMetadata();
    const state = this.readState();
    if (metadata.scheduleId !== state.scheduleId) {
      throw corrupt("Workflow schedule database identity is inconsistent");
    }
  }

  protected readMetadata(): {
    formatVersion: number;
    runtimeApiHash: string;
    scheduleId: WorkflowScheduleId;
  } {
    this.assertOpen();
    try {
      const row = this.database.prepare(
        "SELECT * FROM schedule_metadata WHERE singleton = 1",
      ).get() as SqlRow | undefined;
      if (!row) throw new Error("missing metadata row");
      const formatVersion = requiredNumber(row, "format_version");
      const runtimeApiHash = requiredString(row, "runtime_api_hash");
      const scheduleId = requiredString(row, "schedule_id");
      assertWorkflowScheduleId(scheduleId);
      if (formatVersion !== WORKFLOW_SCHEDULE_DATABASE_FORMAT_VERSION
        || runtimeApiHash !== WORKFLOW_SCHEDULE_RUNTIME_API_HASH
        || pragmaNumber(this.database, "user_version")
          !== WORKFLOW_SCHEDULE_DATABASE_FORMAT_VERSION) {
        throw new Error("unsupported database format");
      }
      return { formatVersion, runtimeApiHash, scheduleId };
    } catch (error) {
      throw asCorruption("Workflow schedule metadata is corrupt", error);
    }
  }

  protected assertOpen(): void {
    if (this.closed) throw new Error("Workflow schedule database is closed");
  }
}

export class WorkflowScheduleDatabase extends WorkflowScheduleDatabaseReader {
  private constructor(database: DatabaseSync, databasePath: string) {
    super(database, databasePath);
  }

  static create(
    databasePathInput: string,
    options: CreateWorkflowScheduleDatabaseOptions,
  ): WorkflowScheduleDatabase {
    const databasePath = path.resolve(databasePathInput);
    const definition = normalizeWorkflowScheduleDefinition(options.definition);
    if (options.initialStatus !== "enabled" && options.initialStatus !== "paused") {
      throw new TypeError("A new workflow schedule must be enabled or paused");
    }
    const state = normalizeWorkflowScheduleState({
      scheduleId: definition.scheduleId,
      definitionHash: definition.definitionHash,
      revision: 1,
      status: options.initialStatus,
      launchedRuns: 0,
      consecutiveFailures: 0,
      createdAt: definition.createdAt,
      updatedAt: definition.createdAt,
    });
    let placeholder: number | undefined;
    let database: DatabaseSync | undefined;
    let ownsPath = false;
    try {
      placeholder = fs.openSync(databasePath, "wx", 0o600);
      ownsPath = true;
      fs.closeSync(placeholder);
      placeholder = undefined;
      database = openConnection(databasePath, false, {}, true);
      configureNewConnection(database);
      database.exec("BEGIN IMMEDIATE");
      try {
        database.exec(WORKFLOW_SCHEDULE_DATABASE_SQL);
        database.prepare(`
          INSERT INTO schedule_metadata(
            singleton, format_version, runtime_api_hash, schedule_id
          ) VALUES (1, ?, ?, ?)
        `).run(
          WORKFLOW_SCHEDULE_DATABASE_FORMAT_VERSION,
          WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
          definition.scheduleId,
        );
        insertDefinition(database, {
          scheduleId: definition.scheduleId,
          definitionHash: definition.definitionHash,
          templateHash: definition.template.templateHash,
          definitionCreatedAt: definition.createdAt,
          registeredAt: definition.createdAt,
        });
        insertState(database, state);
        database.exec("COMMIT");
      } catch (error) {
        try { database.exec("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      }
      const result = new WorkflowScheduleDatabase(database, databasePath);
      result.validateIntegrity();
      return result;
    } catch (error) {
      if (placeholder !== undefined) fs.closeSync(placeholder);
      database?.close();
      if (ownsPath) removeDatabaseFiles(databasePath);
      throw error;
    }
  }

  static open(
    databasePathInput: string,
    options: WorkflowScheduleDatabaseOpenOptions = {},
  ): WorkflowScheduleDatabase {
    const databasePath = checkedExistingDatabasePath(databasePathInput);
    const database = openConnection(databasePath, false, options);
    const result = new WorkflowScheduleDatabase(database, databasePath);
    try {
      result.assertBasicIdentity();
      return result;
    } catch (error) {
      result.close();
      throw error;
    }
  }

  transitionState(
    input: TransitionWorkflowScheduleStateInput,
  ): WorkflowScheduleState {
    assertPositiveInteger(input.expectedRevision, "workflow schedule expected revision");
    assertIsoDate(input.at, "workflow schedule state transition time");
    return this.mutate(() => {
      const current = this.readState();
      assertExpectedRevision(current.revision, input.expectedRevision);
      assertWorkflowScheduleTransition(current.status, input.status);
      if (this.readPreparingOccurrence()) {
        throw state("Workflow schedule state cannot change while an occurrence is preparing");
      }
      assertAtOrAfter(input.at, current.updatedAt, "Workflow schedule state transition");
      const { reason: _currentReason, ...stateWithoutReason } = current;
      const next = normalizeWorkflowScheduleState({
        ...stateWithoutReason,
        revision: current.revision + 1,
        status: input.status,
        consecutiveFailures: input.status === "enabled"
          ? 0
          : current.consecutiveFailures,
        ...(input.reason ? { reason: input.reason } : {}),
        updatedAt: input.at,
      });
      updateState(this.database, current.revision, next);
      return next;
    });
  }

  activateDefinition(input: {
    expectedRevision: number;
    expectedDefinitionHash: string;
    definition: WorkflowScheduleDefinition;
    at: string;
    renewExpired?: boolean;
  }): WorkflowScheduleState {
    assertPositiveInteger(input.expectedRevision, "workflow schedule expected revision");
    assertHash(input.expectedDefinitionHash, "workflow schedule expected definition hash");
    assertIsoDate(input.at, "workflow schedule definition registration time");
    const definition = normalizeWorkflowScheduleDefinition(input.definition);
    return this.mutate(() => {
      const current = this.readState();
      if (current.definitionHash === definition.definitionHash
        && current.revision === input.expectedRevision + 1) {
        const existing = this.readDefinition(definition.definitionHash);
        if (!existing || existing.templateHash !== definition.template.templateHash
          || existing.definitionCreatedAt !== definition.createdAt
          || existing.registeredAt !== input.at) {
          throw state("Workflow schedule definition retry differs from registered authority");
        }
        return current;
      }
      assertExpectedRevision(current.revision, input.expectedRevision);
      if (current.definitionHash !== input.expectedDefinitionHash) {
        throw state("Workflow schedule current definition changed");
      }
      if (current.status === "expired" && !input.renewExpired) {
        throw state("An expired workflow schedule cannot publish another definition");
      }
      if (definition.scheduleId !== current.scheduleId
        || definition.definitionHash === current.definitionHash) {
        throw state("Workflow schedule replacement definition has invalid identity");
      }
      if (this.readPreparingOccurrence()) {
        throw state("Workflow schedule definition cannot change while an occurrence is preparing");
      }
      assertAtOrAfter(input.at, current.updatedAt, "Workflow schedule definition registration");
      assertAtOrAfter(input.at, definition.createdAt, "Workflow schedule definition registration");
      if (this.readDefinition(definition.definitionHash)) {
        throw state("Workflow schedule cannot reactivate a historical definition");
      }
      if (this.listDefinitions().length
        >= WORKFLOW_SCHEDULE_MAXIMUM_DEFINITION_REVISIONS) {
        throw state(
          `Workflow schedule exceeds ${WORKFLOW_SCHEDULE_MAXIMUM_DEFINITION_REVISIONS} definition revisions`,
        );
      }
      assertReplacementLeaseIsLive(
        definition,
        current,
        input.at,
      );
      insertDefinition(this.database, {
        scheduleId: definition.scheduleId,
        definitionHash: definition.definitionHash,
        templateHash: definition.template.templateHash,
        definitionCreatedAt: definition.createdAt,
        registeredAt: input.at,
      });
      const {
        reason: _currentReason,
        ...currentWithoutReason
      } = current;
      const next = normalizeWorkflowScheduleState({
        ...currentWithoutReason,
        definitionHash: definition.definitionHash,
        revision: current.revision + 1,
        status: "paused",
        consecutiveFailures: 0,
        updatedAt: input.at,
      });
      updateState(this.database, current.revision, next);
      return next;
    });
  }

  createOccurrence(
    input: CreateWorkflowScheduleOccurrenceInput,
  ): WorkflowScheduleMutationResult {
    assertPositiveInteger(input.expectedRevision, "workflow schedule expected revision");
    assertWorkflowScheduleOccurrenceId(input.occurrenceId);
    assertIsoDate(input.at, "workflow schedule occurrence creation time");
    return this.mutate(() => {
      const current = this.readState();
      if (input.trigger.kind === "timer") {
        if (!input.expectedDefinitionHash || !input.trigger.nominalAt || !input.trigger.systemdInvocationId) {
          throw state("Timer reservation requires exact generation and elapse");
        }
        const existing = this.readTimerDelivery({ definitionHash: input.expectedDefinitionHash,
          nominalAt: input.trigger.nominalAt, systemdInvocationId: input.trigger.systemdInvocationId });
        if (existing) {
          this.rememberTimerInvocation(existing, input.trigger.systemdInvocationId);
          return { state: current, occurrence: existing };
        }
        if (input.expectedDefinitionHash !== current.definitionHash
          || input.trigger.nominalAt <= current.updatedAt) throw state("Timer delivery predates current enabled authority");
      }
      const occurrence = normalizeWorkflowScheduleOccurrence({
        occurrenceId: input.occurrenceId,
        scheduleId: current.scheduleId,
        definitionHash: current.definitionHash,
        revision: 1,
        trigger: input.trigger,
        status: "preparing",
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        createdAt: input.at,
        updatedAt: input.at,
      });
      const existing = this.readOccurrence(input.occurrenceId);
      if (existing) {
        if (stableJson(existing) !== stableJson(occurrence)) {
          throw state(`Workflow schedule occurrence ${input.occurrenceId} changed identity`);
        }
        return { state: current, occurrence: existing };
      }
      assertExpectedRevision(current.revision, input.expectedRevision);
      if (current.status === "blocked" || current.status === "expired"
        || (input.trigger.kind === "timer" && current.status !== "enabled")) {
        throw state(`Workflow schedule is ${current.status} and cannot admit this occurrence`);
      }
      if (this.readPreparingOccurrence()) {
        throw state("Workflow schedule already has a preparing occurrence");
      }
      // Skips may record an expired trigger. Only a run-bearing reservation
      // spends standing authority; already committed reservations replay above.
      if (input.runId) {
        const definition = normalizeWorkflowScheduleDefinition(input.definition);
        if (definition.definitionHash !== current.definitionHash) throw state("Occurrence definition changed authority");
        assertReplacementLeaseIsLive(definition, current, input.at);
      }
      assertAtOrAfter(input.at, current.updatedAt, "Workflow schedule occurrence creation");
      assertAtOrAfter(
        input.at,
        occurrence.trigger.triggeredAt,
        "Workflow schedule occurrence creation",
      );
      if (occurrence.trigger.nominalAt) {
        assertAtOrAfter(
          occurrence.trigger.triggeredAt,
          occurrence.trigger.nominalAt,
          "Workflow schedule timer trigger",
        );
      }
      const nextState = normalizeWorkflowScheduleState({
        ...current,
        revision: current.revision + 1,
        updatedAt: input.at,
      });
      insertOccurrence(this.database, occurrence);
      updateState(this.database, current.revision, nextState);
      return { state: nextState, occurrence };
    });
  }

  /** Persist alternate invocation IDs that delivered an already claimed elapse.
   * They cannot later be reused to mint a different occurrence. */
  retainTimerDelivery(input: {
    definitionHash: string; nominalAt: string; systemdInvocationId: string;
  }): WorkflowScheduleOccurrence | undefined {
    return this.mutate(() => {
      const existing = this.readTimerDelivery(input);
      if (existing) this.rememberTimerInvocation(existing, input.systemdInvocationId);
      return existing;
    });
  }

  private rememberTimerInvocation(occurrence: WorkflowScheduleOccurrence, invocation: string): void {
    if (occurrence.trigger.systemdInvocationId === invocation
      || this.database.prepare("SELECT 1 FROM schedule_timer_deliveries WHERE systemd_invocation_id=?").get(invocation)) return;
    const aliases = this.database.prepare("SELECT count(*) AS total FROM schedule_timer_deliveries WHERE occurrence_id=?")
      .get(occurrence.occurrenceId) as { total: number };
    if (aliases.total >= 64) throw state("Timer delivery alias retention requires reconciliation");
    this.database.prepare("INSERT INTO schedule_timer_deliveries(systemd_invocation_id,occurrence_id) VALUES(?,?)")
      .run(invocation, occurrence.occurrenceId);
  }

  finishOccurrence(
    input: FinishWorkflowScheduleOccurrenceInput,
  ): WorkflowScheduleMutationResult {
    assertPositiveInteger(input.expectedStateRevision, "workflow schedule expected state revision");
    assertPositiveInteger(
      input.expectedOccurrenceRevision,
      "workflow schedule expected occurrence revision",
    );
    assertWorkflowScheduleOccurrenceId(input.occurrenceId);
    assertIsoDate(input.at, "workflow schedule occurrence completion time");
    return this.mutate(() => {
      const currentState = this.readState();
      const current = this.readOccurrence(input.occurrenceId);
      if (!current) throw state(`Unknown workflow schedule occurrence ${input.occurrenceId}`);
      const runId = input.runId ?? current.runId;
      if (current.runId && input.runId && current.runId !== input.runId) {
        throw state(`Workflow schedule occurrence ${input.occurrenceId} changed run identity`);
      }
      if (current.status !== "preparing") {
        if (current.status === input.status
          && current.runId === runId
          && stableJson(current.reason ?? null) === stableJson(input.reason ?? null)
          && current.updatedAt === input.at) {
          return { state: currentState, occurrence: current };
        }
        throw state(`Workflow schedule occurrence ${input.occurrenceId} is already ${current.status}`);
      }
      assertExpectedRevision(currentState.revision, input.expectedStateRevision);
      if (current.revision !== input.expectedOccurrenceRevision) {
        throw new WorkflowScheduleDatabaseRevisionConflictError(
          input.expectedOccurrenceRevision,
          current.revision,
        );
      }
      assertWorkflowScheduleOccurrenceTransition(current.status, input.status);
      assertAtOrAfter(input.at, current.updatedAt, "Workflow schedule occurrence completion");
      assertAtOrAfter(input.at, currentState.updatedAt, "Workflow schedule occurrence completion");
      const {
        runId: _currentRunId,
        reason: _currentReason,
        ...occurrenceWithoutTerminalFields
      } = current;
      const occurrence = normalizeWorkflowScheduleOccurrence({
        ...occurrenceWithoutTerminalFields,
        revision: current.revision + 1,
        status: input.status,
        ...(runId ? { runId } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        updatedAt: input.at,
      });
      const failures = input.status === "failed"
        ? currentState.consecutiveFailures + 1
        : currentState.consecutiveFailures;
      const tripped = failures >= WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES;
      const breakerReason: WorkflowScheduleReason | undefined = tripped ? {
        code: "consecutive-failures",
        summary: "Workflow schedule reached its consecutive failure limit",
        retryable: false,
        details: {
          occurrenceId: current.occurrenceId,
          failure: input.reason as unknown as JsonObject,
        },
      } : undefined;
      const {
        reason: _stateReason,
        ...stateWithoutReason
      } = currentState;
      const nextState = normalizeWorkflowScheduleState({
        ...stateWithoutReason,
        revision: currentState.revision + 1,
        launchedRuns: currentState.launchedRuns + (input.status === "launched" ? 1 : 0),
        consecutiveFailures: failures,
        status: tripped ? "blocked" : currentState.status,
        ...(breakerReason
          ? { reason: breakerReason }
          : {}),
        updatedAt: input.at,
      });
      updateOccurrence(this.database, current.revision, occurrence);
      updateState(this.database, currentState.revision, nextState);
      return { state: nextState, occurrence };
    });
  }

  recordCoordinatorDispatch(input: {
    occurrenceId: WorkflowScheduleOccurrenceId;
    outcome: "acknowledged" | "unconfirmed";
    reason?: WorkflowScheduleReason;
    at: string;
  }): WorkflowScheduleState {
    assertIsoDate(input.at, "workflow schedule dispatch time");
    return this.mutate(() => {
      const current = this.readState(), occurrence = this.readOccurrence(input.occurrenceId);
      if (occurrence?.status !== "launched" || !occurrence.runId) throw state("Dispatch requires one admitted run");
      if (current.status === "blocked") throw state("Workflow schedule dispatch is blocked");
      const failures = input.outcome === "acknowledged" ? 0 : current.consecutiveFailures + 1;
      const tripped = failures >= WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES;
      const { reason: _reason, ...body } = current;
      const next = normalizeWorkflowScheduleState({
        ...body, revision: current.revision + 1, consecutiveFailures: failures,
        status: tripped ? "blocked" : current.status, updatedAt: input.at,
        ...(tripped ? { reason: {
          code: "consecutive-failures", summary: "Workflow schedule reached its dispatch failure limit", retryable: false,
          details: { occurrenceId: input.occurrenceId, runId: occurrence.runId,
            failure: input.reason as unknown as JsonObject },
        } } : current.reason ? { reason: current.reason } : {}),
      });
      assertAtOrAfter(input.at, current.updatedAt, "Workflow schedule dispatch");
      this.database.prepare(`INSERT INTO schedule_dispatches(occurrence_id, outcome, reason_json, recorded_at)
        VALUES (?, ?, ?, ?)`).run(input.occurrenceId, input.outcome,
          input.reason ? stableJson(input.reason) : null, input.at);
      updateState(this.database, current.revision, next);
      return next;
    });
  }

  private mutate<T>(body: () => T): T {
    this.assertOpen();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw normalizeConstraint(error);
    }
  }
}

function insertDefinition(
  database: DatabaseSync,
  definition: WorkflowScheduleDefinitionRecord,
): void {
  assertDefinitionRecord(definition);
  database.prepare(`
    INSERT INTO schedule_definitions(
      schedule_id, definition_hash, template_hash, definition_created_at, registered_at
    ) VALUES (?, ?, ?, ?, ?)
  `).run(
    definition.scheduleId,
    definition.definitionHash,
    definition.templateHash,
    definition.definitionCreatedAt,
    definition.registeredAt,
  );
}

function insertState(database: DatabaseSync, stateValue: WorkflowScheduleState): void {
  const value = normalizeWorkflowScheduleState(stateValue);
  database.prepare(`
    INSERT INTO schedule_state(
      singleton, schedule_id, definition_hash, revision, status,
      launched_runs, consecutive_failures, reason_json, created_at, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    value.scheduleId,
    value.definitionHash,
    value.revision,
    value.status,
    value.launchedRuns,
    value.consecutiveFailures,
    value.reason ? json(value.reason as unknown as JsonValue) : null,
    value.createdAt,
    value.updatedAt,
  );
}

function updateState(
  database: DatabaseSync,
  expectedRevision: number,
  stateValue: WorkflowScheduleState,
): void {
  const value = normalizeWorkflowScheduleState(stateValue);
  const result = database.prepare(`
    UPDATE schedule_state SET
      definition_hash = ?, revision = ?, status = ?, launched_runs = ?,
      consecutive_failures = ?, reason_json = ?, updated_at = ?
    WHERE singleton = 1 AND revision = ?
  `).run(
    value.definitionHash,
    value.revision,
    value.status,
    value.launchedRuns,
    value.consecutiveFailures,
    value.reason ? json(value.reason as unknown as JsonValue) : null,
    value.updatedAt,
    expectedRevision,
  );
  if (Number(result.changes) !== 1) {
    throw state("Workflow schedule state changed during mutation");
  }
}

function insertOccurrence(
  database: DatabaseSync,
  occurrenceValue: WorkflowScheduleOccurrence,
): void {
  const occurrence = normalizeWorkflowScheduleOccurrence(occurrenceValue);
  database.prepare(`
    INSERT INTO schedule_occurrences(
      occurrence_id, schedule_id, definition_hash, revision, trigger_kind,
      triggered_at, nominal_at, systemd_invocation_id, status, run_id,
      reason_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    occurrence.occurrenceId,
    occurrence.scheduleId,
    occurrence.definitionHash,
    occurrence.revision,
    occurrence.trigger.kind,
    occurrence.trigger.triggeredAt,
    occurrence.trigger.nominalAt ?? null,
    occurrence.trigger.systemdInvocationId ?? null,
    occurrence.status,
    occurrence.runId ?? null,
    occurrence.reason ? json(occurrence.reason as unknown as JsonValue) : null,
    occurrence.createdAt,
    occurrence.updatedAt,
  );
}

function updateOccurrence(
  database: DatabaseSync,
  expectedRevision: number,
  occurrenceValue: WorkflowScheduleOccurrence,
): void {
  const occurrence = normalizeWorkflowScheduleOccurrence(occurrenceValue);
  const result = database.prepare(`
    UPDATE schedule_occurrences SET
      revision = ?, status = ?, run_id = ?, reason_json = ?, updated_at = ?
    WHERE occurrence_id = ? AND revision = ?
  `).run(
    occurrence.revision,
    occurrence.status,
    occurrence.runId ?? null,
    occurrence.reason ? json(occurrence.reason as unknown as JsonValue) : null,
    occurrence.updatedAt,
    occurrence.occurrenceId,
    expectedRevision,
  );
  if (Number(result.changes) !== 1) {
    throw state("Workflow schedule occurrence changed during mutation");
  }
}

function definitionRecordFromRow(row: SqlRow): WorkflowScheduleDefinitionRecord {
  const record: WorkflowScheduleDefinitionRecord = {
    scheduleId: requiredString(row, "schedule_id") as WorkflowScheduleId,
    definitionHash: requiredString(row, "definition_hash"),
    templateHash: requiredString(row, "template_hash"),
    definitionCreatedAt: requiredString(row, "definition_created_at"),
    registeredAt: requiredString(row, "registered_at"),
  };
  assertDefinitionRecord(record);
  return Object.freeze(record);
}

function assertDefinitionRecord(record: WorkflowScheduleDefinitionRecord): void {
  assertWorkflowScheduleId(record.scheduleId);
  assertHash(record.definitionHash, "workflow schedule definition hash");
  assertHash(record.templateHash, "workflow schedule template hash");
  assertIsoDate(record.definitionCreatedAt, "workflow schedule definition creation time");
  assertIsoDate(record.registeredAt, "workflow schedule definition registration time");
  assertAtOrAfter(
    record.registeredAt,
    record.definitionCreatedAt,
    "Workflow schedule definition registration",
  );
}

function occurrenceFromRow(row: SqlRow): WorkflowScheduleOccurrence {
  const nominalAt = optionalString(row, "nominal_at");
  const systemdInvocationId = optionalString(row, "systemd_invocation_id");
  const runId = optionalString(row, "run_id");
  const reason = jsonColumn<JsonObject>(row, "reason_json");
  return normalizeWorkflowScheduleOccurrence({
    occurrenceId: requiredString(row, "occurrence_id"),
    scheduleId: requiredString(row, "schedule_id"),
    definitionHash: requiredString(row, "definition_hash"),
    revision: requiredNumber(row, "revision"),
    trigger: {
      kind: requiredString(row, "trigger_kind"),
      triggeredAt: requiredString(row, "triggered_at"),
      ...(nominalAt !== undefined ? { nominalAt } : {}),
      ...(systemdInvocationId !== undefined ? { systemdInvocationId } : {}),
    },
    status: requiredString(row, "status"),
    ...(runId !== undefined ? { runId } : {}),
    ...(reason ? { reason } : {}),
    createdAt: requiredString(row, "created_at"),
    updatedAt: requiredString(row, "updated_at"),
  });
}

function checkedExistingDatabasePath(databasePathInput: string): string {
  const databasePath = path.resolve(databasePathInput);
  let stat: fs.Stats;
  try { stat = fs.lstatSync(databasePath); }
  catch (error) {
    throw new Error(`Workflow schedule database is unavailable: ${databasePath}`, {
      cause: error,
    });
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Unsafe workflow schedule database: ${databasePath}`);
  }
  return databasePath;
}

function openConnection(
  databasePath: string,
  readOnly: boolean,
  options: WorkflowScheduleDatabaseOpenOptions,
  creating = false,
): DatabaseSync {
  const busyTimeoutMs = options.busyTimeoutMs
    ?? WORKFLOW_SCHEDULE_DATABASE_BUSY_TIMEOUT_MS;
  if (!Number.isSafeInteger(busyTimeoutMs)
    || busyTimeoutMs < 1
    || busyTimeoutMs > 60_000) {
    throw new TypeError("Invalid workflow schedule SQLite busy timeout");
  }
  const database = new DatabaseSync(databasePath, {
    readOnly,
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
  });
  try {
    database.exec(
      `PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA synchronous = FULL`,
    );
    if (!creating && pragmaText(database, "journal_mode").toLowerCase() !== "wal") {
      throw corrupt("Workflow schedule database is not in WAL mode");
    }
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function configureNewConnection(database: DatabaseSync): void {
  const row = database.prepare("PRAGMA journal_mode = WAL").get() as SqlRow | undefined;
  if (!row || requiredString(row, "journal_mode").toLowerCase() !== "wal") {
    throw corrupt("SQLite refused workflow schedule WAL mode");
  }
  database.exec("PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL");
}

function pragmaNumber(database: DatabaseSync, name: string): number {
  const row = database.prepare(`PRAGMA ${name}`).get() as SqlRow | undefined;
  const value = row ? Object.values(row)[0] : undefined;
  const number = typeof value === "bigint" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number)) {
    throw corrupt(`Workflow schedule PRAGMA ${name} is invalid`);
  }
  return number;
}

function pragmaText(database: DatabaseSync, name: string): string {
  const row = database.prepare(`PRAGMA ${name}`).get() as SqlRow | undefined;
  const value = row ? Object.values(row)[0] : undefined;
  if (typeof value !== "string") {
    throw corrupt(`Workflow schedule PRAGMA ${name} is invalid`);
  }
  return value;
}

function json(value: JsonValue): string {
  return stableJson(canonicalJsonValue(value, SCHEDULE_JSON_LIMITS));
}

function jsonColumn<T extends JsonValue>(row: SqlRow, key: string): T | undefined {
  const source = optionalString(row, key);
  if (source === undefined) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(source); }
  catch { throw corrupt(`Workflow schedule column ${key} contains invalid JSON`); }
  const canonical = canonicalJsonValue(parsed, SCHEDULE_JSON_LIMITS);
  if (stableJson(canonical) !== source) {
    throw corrupt(`Workflow schedule column ${key} is not canonical JSON`);
  }
  return deepFreezeJson(canonical) as T;
}

function pageLimit(value = 256): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_024) {
    throw new TypeError("Invalid workflow schedule page limit");
  }
  return value;
}

function assertExpectedRevision(actual: number, expected: number): void {
  if (actual !== expected) {
    throw new WorkflowScheduleDatabaseRevisionConflictError(expected, actual);
  }
}

function assertAtOrAfter(value: string, lower: string, label: string): void {
  if (Date.parse(value) < Date.parse(lower)) {
    throw new TypeError(`${label} time precedes durable state`);
  }
}

function assertReplacementLeaseIsLive(
  definition: WorkflowScheduleDefinition,
  stateValue: WorkflowScheduleState,
  at: string,
): void {
  const lease = definition.execution.lease;
  if (lease.maximumRuns !== undefined
    && lease.maximumRuns <= stateValue.launchedRuns) {
    throw state(
      "Workflow schedule replacement lease has no remaining runs",
    );
  }
  if (lease.validUntil !== undefined
    && Date.parse(lease.validUntil) <= Date.parse(at)) {
    throw state(
      "Workflow schedule replacement lease has already expired",
    );
  }
}

function removeDatabaseFiles(databasePath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try { fs.rmSync(`${databasePath}${suffix}`, { force: true }); }
    catch { /* preserve create failure */ }
  }
}

function normalizeConstraint(error: unknown): unknown {
  if (error instanceof WorkflowScheduleDatabaseRevisionConflictError
    || error instanceof WorkflowScheduleDatabaseStateError
    || error instanceof WorkflowScheduleDatabaseCorruptionError
    || error instanceof TypeError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/constraint|foreign key|unique/iu.test(message)) {
    return state(`Workflow schedule database rejected state: ${message}`);
  }
  return error;
}

function asCorruption(
  message: string,
  error: unknown,
): WorkflowScheduleDatabaseCorruptionError {
  if (error instanceof WorkflowScheduleDatabaseCorruptionError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return corrupt(`${message}: ${detail}`);
}

function state(message: string): WorkflowScheduleDatabaseStateError {
  return new WorkflowScheduleDatabaseStateError(message);
}

function corrupt(message: string): WorkflowScheduleDatabaseCorruptionError {
  return new WorkflowScheduleDatabaseCorruptionError(message);
}
