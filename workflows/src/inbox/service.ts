import path from "node:path";
import { readBoundedTextFile } from "../persistence/safe-paths.js";
import {
  workflowScheduleInboxRoot,
} from "../persistence/paths.js";
import {
  WorkflowRunCatalog,
  type WorkflowRunCatalogEntry,
  workflowRunPaths,
} from "../persistence/run-catalog.js";
import {
  WorkflowRunDatabaseReader,
} from "../persistence/run-database.js";
import type {
  WorkflowHumanInteractionRecord,
  WorkflowRunRecord,
} from "../persistence/run-database-types.js";
import {
  WorkflowScheduleDatabaseReader,
} from "../schedules/database.js";
import {
  WorkflowScheduleStore,
  type StoredWorkflowSchedule,
} from "../schedules/store.js";
import type {
  WorkflowScheduleOccurrence,
  WorkflowScheduleState,
} from "../schedules/types.js";
import type { JsonObject } from "../types.js";
import { stableJson } from "../utils/stable-json.js";
import {
  assertProjectSnapshotManifest,
  type ProjectSnapshotManifest,
} from "../workspaces/project-snapshot.js";
import {
  WorkflowScheduleInboxDatabase,
  type WorkflowScheduleInboxCounts,
} from "./database.js";
import type {
  WorkflowScheduleAttention,
  WorkflowScheduleAttentionInput,
} from "./types.js";

export interface WorkflowScheduleInboxReconciliationFailure {
  source: string;
  error: string;
}

export interface WorkflowScheduleInboxReconciliationReport {
  scanned: number;
  created: number;
  failures: readonly WorkflowScheduleInboxReconciliationFailure[];
}

export interface WorkflowScheduleInboxServiceOptions {
  root?: string;
  catalog?: WorkflowRunCatalog;
  schedules?: WorkflowScheduleStore;
  now?: () => Date;
}

/**
 * Durable attention is a projection of run and schedule evidence. Writers
 * publish eagerly; this reconciler makes every cross-database crash boundary
 * recoverable without making the inbox execution authority.
 */
export class WorkflowScheduleInboxService {
  readonly root: string;
  readonly catalog: WorkflowRunCatalog;
  readonly schedules: WorkflowScheduleStore;
  private readonly now: () => Date;

  constructor(options: WorkflowScheduleInboxServiceOptions = {}) {
    this.root = path.resolve(
      options.root ?? workflowScheduleInboxRoot(),
    );
    this.catalog = options.catalog ?? new WorkflowRunCatalog();
    this.schedules = options.schedules ?? new WorkflowScheduleStore();
    this.now = options.now ?? (() => new Date());
  }

  async reconcile(
    projectRoot?: string,
  ): Promise<WorkflowScheduleInboxReconciliationReport> {
    const filter = projectRoot === undefined
      ? undefined
      : canonicalProjectRoot(projectRoot);
    const database = await WorkflowScheduleInboxDatabase.open(this.root);
    let scanned = 0;
    let created = 0;
    const failures: WorkflowScheduleInboxReconciliationFailure[] = [];
    try {
      for (const entry of await this.schedules.list({
        allowPendingUnitProjection: true,
      })) {
        if (entry.error || !entry.definition) {
          continue;
        }
        if (filter && entry.definition.project.root !== filter) continue;
        try {
          const stored = await this.schedules.inspect(entry.scheduleId, {
            allowPendingUnitProjection: true,
            allowPendingDeletion: true,
          });
          const result = recordStoredSchedule(database, stored);
          scanned += result.scanned;
          created += result.created;
        } catch (error) {
          failures.push(failure(entry.scheduleId, error));
        }
      }
      for (const entry of await this.catalog.list()) {
        if (!entry.run || entry.run.origin.kind !== "schedule") continue;
        try {
          const root = await readRunProjectRoot(entry);
          if (filter && root !== filter) continue;
          const result = recordRun(database, {
            ...entry,
            run: entry.run,
          }, root);
          scanned += result.scanned;
          created += result.created;
        } catch (error) {
          failures.push(failure(entry.runId, error));
        }
      }
      database.validateIntegrity();
    } finally {
      database.close();
    }
    return Object.freeze({
      scanned,
      created,
      failures: Object.freeze(failures.slice(0, 256)),
    });
  }

  async reconcileSchedule(
    stored: StoredWorkflowSchedule,
  ): Promise<WorkflowScheduleInboxReconciliationReport> {
    const database = await WorkflowScheduleInboxDatabase.open(this.root);
    try {
      const result = recordStoredSchedule(database, stored);
      return Object.freeze({
        ...result,
        failures: Object.freeze([]),
      });
    } finally {
      database.close();
    }
  }

  async recordScheduleMutation(
    stored: StoredWorkflowSchedule,
    state: WorkflowScheduleState,
    occurrence?: WorkflowScheduleOccurrence,
  ): Promise<number> {
    const database = await WorkflowScheduleInboxDatabase.open(this.root);
    try {
      let created = 0;
      if (occurrence) {
        created += recordOccurrence(
          database,
          stored,
          occurrence,
        );
      }
      created += recordScheduleHealth(database, stored, state);
      return created;
    } finally {
      database.close();
    }
  }

  async recordRunDirectory(runDirectory: string): Promise<number> {
    const root = path.resolve(runDirectory);
    const entry = runEntry(root);
    if (entry.run.origin.kind !== "schedule") return 0;
    const project = await readRunProjectRoot(entry);
    const database = await WorkflowScheduleInboxDatabase.open(this.root);
    try {
      return recordRun(database, entry, project).created;
    } finally {
      database.close();
    }
  }

  async list(
    projectRoot: string,
    options: { includeSeen?: boolean; limit?: number } = {},
  ): Promise<readonly WorkflowScheduleAttention[]> {
    await this.reconcile(projectRoot);
    const database = await WorkflowScheduleInboxDatabase.open(this.root);
    try {
      return Object.freeze(database.list(projectRoot, {
        includeSeen: options.includeSeen,
        limit: options.limit,
      }));
    } finally {
      database.close();
    }
  }

  async inspect(
    projectRoot: string,
    reference: string,
  ): Promise<WorkflowScheduleAttention> {
    await this.reconcile(projectRoot);
    const database = await WorkflowScheduleInboxDatabase.open(this.root);
    try {
      const attention = database.resolve(projectRoot, reference);
      database.acknowledge(
        projectRoot,
        attention.attentionId,
        timestamp(this.now),
      );
      return database.resolve(projectRoot, attention.attentionId);
    } finally {
      database.close();
    }
  }

  async acknowledge(
    projectRoot: string,
    reference: string | "all",
  ): Promise<number> {
    await this.reconcile(projectRoot);
    const database = await WorkflowScheduleInboxDatabase.open(this.root);
    try {
      return database.acknowledge(
        projectRoot,
        reference,
        timestamp(this.now),
      );
    } finally {
      database.close();
    }
  }

  async clear(
    projectRoot: string,
    reference: string | "all",
  ): Promise<number> {
    await this.reconcile(projectRoot);
    const database = await WorkflowScheduleInboxDatabase.open(this.root);
    try {
      return database.clear(
        projectRoot,
        reference,
        timestamp(this.now),
      );
    } finally {
      database.close();
    }
  }

  async counts(
    projectRoot: string,
  ): Promise<WorkflowScheduleInboxCounts> {
    const database = await WorkflowScheduleInboxDatabase.open(this.root);
    try {
      return database.counts(projectRoot);
    } finally {
      database.close();
    }
  }
}

function recordStoredSchedule(
  database: WorkflowScheduleInboxDatabase,
  stored: StoredWorkflowSchedule,
): { scanned: number; created: number } {
  const reader = WorkflowScheduleDatabaseReader.open(stored.paths.database);
  let scanned = 0;
  let created = 0;
  try {
    reader.validateIntegrity();
    let after:
      | {
          createdAt: string;
          occurrenceId: WorkflowScheduleOccurrence["occurrenceId"];
        }
      | undefined;
    for (;;) {
      const page = reader.listOccurrencesPage({
        ...(after ? { after } : {}),
        limit: 1_024,
      });
      for (const occurrence of page) {
        scanned++;
        created += recordOccurrence(database, stored, occurrence);
      }
      if (page.length < 1_024) break;
      const tail = page.at(-1)!;
      after = {
        createdAt: tail.createdAt,
        occurrenceId: tail.occurrenceId,
      };
    }
    scanned++;
    created += recordScheduleHealth(
      database,
      stored,
      reader.readState(),
    );
    return { scanned, created };
  } finally {
    reader.close();
  }
}

function recordOccurrence(
  database: WorkflowScheduleInboxDatabase,
  stored: StoredWorkflowSchedule,
  occurrence: WorkflowScheduleOccurrence,
): number {
  if (occurrence.status !== "skipped"
    && occurrence.status !== "failed") {
    return 0;
  }
  const reason = occurrence.reason;
  const kind = occurrence.status === "skipped"
    ? "occurrence-skipped"
    : "occurrence-failed";
  return Number(database.record({
    projectRoot: stored.definition.project.root,
    kind,
    scheduleId: occurrence.scheduleId,
    definitionHash: occurrence.definitionHash,
    occurrenceId: occurrence.occurrenceId,
    summary: bounded(reason?.summary
      ?? `Workflow schedule occurrence ended ${occurrence.status}`),
    details: {
      trigger: occurrence.trigger,
      ...(reason ? { reason } : {}),
    } as unknown as JsonObject,
    sourceAt: occurrence.updatedAt,
  }).created);
}

function recordScheduleHealth(
  database: WorkflowScheduleInboxDatabase,
  stored: StoredWorkflowSchedule,
  state: WorkflowScheduleState,
): number {
  if (state.status !== "blocked" && state.status !== "expired") return 0;
  return Number(database.record({
    projectRoot: stored.definition.project.root,
    kind: state.status === "blocked"
      ? "schedule-blocked"
      : "schedule-expired",
    scheduleId: state.scheduleId,
    definitionHash: state.definitionHash,
    summary: bounded(state.reason?.summary
      ?? `Workflow schedule became ${state.status}`),
    details: {
      status: state.status,
      revision: state.revision,
      ...(state.reason ? { reason: state.reason } : {}),
    } as unknown as JsonObject,
    sourceAt: state.updatedAt,
  }).created);
}

function recordRun(
  database: WorkflowScheduleInboxDatabase,
  entry: WorkflowRunCatalogEntry & { run: WorkflowRunRecord },
  projectRoot: string,
): { scanned: number; created: number } {
  const reader = WorkflowRunDatabaseReader.open(entry.paths.database);
  try {
    reader.validateIntegrity();
    const run = reader.readRun();
    if (run.origin.kind !== "schedule"
      || run.runId !== entry.runId
      || stableJson(run) !== stableJson(entry.run)) {
      throw new Error("Scheduled workflow run changed during inbox projection");
    }
    let scanned = 1;
    let created = 0;
    if (run.status === "waiting") {
      for (const interaction of reader.listWaitingHumanInteractions()) {
        scanned++;
        created += recordInteraction(
          database,
          projectRoot,
          run,
          interaction,
        );
      }
    }
    if (run.status === "completed"
      || run.status === "failed"
      || run.status === "stopped") {
      created += Number(database.record({
        ...runBinding(projectRoot, run),
        kind: `run-${run.status}`,
        summary: run.reason && typeof run.reason.summary === "string"
          ? bounded(run.reason.summary)
          : `Scheduled workflow ${run.workflow.name} ended ${run.status}`,
        details: {
          status: run.status,
          revision: run.revision,
          ...(run.reason ? { reason: run.reason } : {}),
          resultAvailable: run.result !== undefined,
        } as unknown as JsonObject,
        sourceAt: run.endedAt ?? run.updatedAt,
      }).created);
    }
    return { scanned, created };
  } finally {
    reader.close();
  }
}

function recordInteraction(
  database: WorkflowScheduleInboxDatabase,
  projectRoot: string,
  run: WorkflowRunRecord,
  interaction: WorkflowHumanInteractionRecord,
): number {
  if (run.origin.kind !== "schedule") return 0;
  return Number(database.record({
    ...runBinding(projectRoot, run),
    kind: interaction.kind === "ask"
      ? "run-waiting-ask"
      : "run-waiting-apply",
    interactionId: interaction.interactionId,
    summary: interaction.kind === "ask"
      ? `Scheduled workflow ${run.workflow.name} is waiting for an answer`
      : `Scheduled workflow ${run.workflow.name} is waiting for apply approval`,
    details: {
      operationId: interaction.operationId,
      interactionKind: interaction.kind,
    },
    sourceAt: interaction.requestedAt,
  }).created);
}

function runBinding(
  projectRoot: string,
  run: WorkflowRunRecord,
): Pick<
  WorkflowScheduleAttentionInput,
  | "projectRoot"
  | "scheduleId"
  | "definitionHash"
  | "occurrenceId"
  | "runId"
  | "workflowId"
  | "workflowName"
> {
  if (run.origin.kind !== "schedule") {
    throw new Error("Workflow schedule inbox requires a scheduled run");
  }
  return {
    projectRoot,
    scheduleId: run.origin.scheduleId,
    definitionHash: run.origin.scheduleDefinitionHash,
    occurrenceId: run.origin.occurrenceId,
    runId: run.runId,
    workflowId: run.workflow.id,
    workflowName: run.workflow.name,
  };
}

async function readRunProjectRoot(
  entry: WorkflowRunCatalogEntry,
): Promise<string> {
  const source = await readBoundedTextFile(
    entry.paths.projectManifest,
    2 * 1024 * 1024,
  );
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error("Scheduled workflow project manifest is not JSON");
  }
  if (source !== `${stableJson(value)}\n`) {
    throw new Error(
      "Scheduled workflow project manifest is not canonical",
    );
  }
  const manifest = value as ProjectSnapshotManifest;
  assertProjectSnapshotManifest(manifest);
  return canonicalProjectRoot(
    manifest.sourceRoot,
  );
}

function runEntry(
  runDirectory: string,
): WorkflowRunCatalogEntry & { run: WorkflowRunRecord } {
  const reader = WorkflowRunDatabaseReader.open(
    path.join(runDirectory, "run.sqlite"),
  );
  try {
    const run = reader.readRun();
    if (path.basename(runDirectory) !== run.runId) {
      throw new Error("Workflow run directory and inbox identity differ");
    }
    return {
      runId: run.runId,
      paths: workflowRunPaths(path.dirname(runDirectory), run.runId),
      run,
    };
  } finally {
    reader.close();
  }
}

function canonicalProjectRoot(value: string): string {
  if (!path.isAbsolute(value) || path.resolve(value) !== value) {
    throw new TypeError("Invalid workflow schedule inbox project root");
  }
  return value;
}

function timestamp(clock: () => Date): string {
  const value = clock();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("Invalid workflow schedule inbox clock");
  }
  return value.toISOString();
}

function failure(
  source: string,
  error: unknown,
): WorkflowScheduleInboxReconciliationFailure {
  return Object.freeze({
    source: Array.from(source).slice(0, 256).join(""),
    error: bounded(error instanceof Error ? error.message : String(error)),
  });
}

function bounded(value: string): string {
  return Array.from(
    value.replace(/[\u0000-\u001f\u007f]/gu, " "),
  ).slice(0, 512).join("");
}
