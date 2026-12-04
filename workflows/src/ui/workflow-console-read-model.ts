import fs from "node:fs";
import path from "node:path";
import {
  PROJECT_CONFIG_DIR_NAME,
} from "../persistence/paths.js";
import {
  WorkflowRunCatalog,
  workflowShortRunIds,
  type WorkflowRunCatalogEntry,
} from "../persistence/run-catalog.js";
import {
  WorkflowRunDatabaseReader,
} from "../persistence/run-database.js";
import { readWorkflowRunProjectRoot } from "../persistence/run-project-root.js";
import type {
  WorkflowHumanInteractionRecord,
  WorkflowOperationRecord,
  WorkflowRunRecord,
  WorkflowRunStatus,
} from "../persistence/run-database-types.js";
import {
  readWorkflowInvocationSnapshot,
} from "../persistence/workflow-invocation.js";
import {
  boundedWorkflowProjectionText,
  projectWorkflowDefinitionReview,
  readWorkflowRunProjection,
} from "../projection/run-projection.js";
import type {
  WorkflowDefinitionReviewProjection,
  WorkflowRunProjection,
} from "../projection/types.js";
import type {
  InvalidWorkflowDefinitionRef,
  WorkflowDefinitionRef,
} from "../registry/structured-workflows.js";
import type { JsonObject } from "../types.js";
import { sanitizeRenderedLine } from "../utils/truncate.js";
import { mapWithBoundedConcurrency } from "../schedules/bounded-concurrency.js";
import { workflowUsesPrivilegedWorkspace } from "../proposals/workflow-authority.js";
import type {
  WorkflowConsoleAttention,
  WorkflowConsoleRunSummary,
  WorkflowConsoleSnapshot,
} from "./workflow-console.js";
import {
  humanizeWorkflowName,
  workflowDisplayName,
} from "./workflow-run-presentation.js";

export const WORKFLOW_CONSOLE_READ_LIMITS = Object.freeze({
  catalogEntries: 256,
  runs: 32,
  runBytes: 4 * 1024 * 1024,
  definitions: 128,
  definitionBytes: 1024 * 1024,
  attention: 64,
  attentionBytes: 256 * 1024,
  issues: 32,
  snapshotBytes: 6 * 1024 * 1024,
  projectReads: 8,
} as const);

export interface WorkflowConsoleReadLimits {
  catalogEntries: number;
  runs: number;
  runBytes: number;
  definitions: number;
  definitionBytes: number;
  attention: number;
  attentionBytes: number;
  issues: number;
  projectReads: number;
}

export interface WorkflowConsoleDefinitionSource {
  list(): WorkflowDefinitionRef[];
  listInvalid(): InvalidWorkflowDefinitionRef[];
}

export interface WorkflowConsoleReadModelOptions {
  registry: WorkflowConsoleDefinitionSource;
  catalog?: WorkflowRunCatalog;
  /** Production opens run detail through the workflow caller, which adds the
   * published report of private runs. Statuses come from the catalog. */
  presentation?: {
    open(runId: string): Promise<WorkflowRunProjection>;
  };
  now?: () => Date;
  /** Tests and small hosts may lower, but never raise, the hard limits. */
  limits?: Partial<WorkflowConsoleReadLimits>;
}

export interface WorkflowConsoleReadRequest {
  projectRoot: string;
  projectTrusted: boolean;
  projectLabel?: string;
}

export interface WorkflowConsoleReadIssue {
  source: "definition" | "run";
  reference: string;
  summary: string;
}

export interface WorkflowConsoleReadCoverage {
  catalog: {
    available: number;
    scanned: number;
    omitted: number;
    unavailable: number;
  };
  runs: {
    matched: number;
    included: number;
    omitted: number;
    unreadable: number;
    bytes: number;
  };
  definitions: {
    available: number;
    included: number;
    omitted: number;
    invalid: number;
    unreadable: number;
    bytes: number;
  };
  attention: {
    available: number;
    included: number;
    omitted: number;
    bytes: number;
  };
  snapshotBytes: number;
}

export interface WorkflowConsoleReadSnapshot extends WorkflowConsoleSnapshot {
  coverage: WorkflowConsoleReadCoverage;
  issues: readonly WorkflowConsoleReadIssue[];
}

interface ScopedCatalogEntry extends WorkflowRunCatalogEntry {
  run: WorkflowRunRecord;
}

interface ProjectScopeResult {
  entry?: ScopedCatalogEntry;
  unavailable: boolean;
}

interface RunDatabaseTracker {
  databasePath: string;
  databaseVersion: number;
  recordFingerprint: string;
  revision: number;
  reader?: WorkflowRunDatabaseReader;
  sqliteDataVersion?: number;
  unavailable: boolean;
}

interface CachedRunPresentation {
  databaseVersion: number;
  shortRunId: string;
  title?: string;
  summary: WorkflowConsoleRunSummary;
  attention: readonly WorkflowConsoleAttention[];
  attentionIssue?: string;
}

interface WorkflowConsoleChangeWatch {
  watcher: fs.FSWatcher;
  names?: ReadonlySet<string>;
}

/**
 * Detached, project-scoped adapter from durable evidence to the console shell.
 *
 * The registry is intentionally not refreshed here. Its owner decides project
 * trust and refresh cadence; this reader only consumes the resulting catalog.
 */
export class WorkflowConsoleReadModel {
  private readonly registry: WorkflowConsoleDefinitionSource;
  private readonly catalog: WorkflowRunCatalog;
  private readonly presentation?: WorkflowConsoleReadModelOptions["presentation"];
  private readonly now: () => Date;
  private readonly limits: WorkflowConsoleReadLimits;
  private readonly runDatabases = new Map<string, RunDatabaseTracker>();
  private readonly runPresentations = new Map<string, CachedRunPresentation>();
  /** Invocation inputs never change, so each run's subject is read once. */
  private readonly subjects = new Map<string, string | undefined>();
  private readonly changeListeners = new Set<() => void>();
  private readonly changeWatches =
    new Map<string, WorkflowConsoleChangeWatch>();
  private closed = false;

  constructor(options: WorkflowConsoleReadModelOptions) {
    this.registry = options.registry;
    this.catalog = options.catalog ?? new WorkflowRunCatalog();
    this.presentation = options.presentation;
    this.now = options.now ?? (() => new Date());
    this.limits = normalizeLimits(options.limits);
  }

  async read(request: WorkflowConsoleReadRequest): Promise<WorkflowConsoleReadSnapshot> {
    this.assertOpen();
    const canonicalProjectRoot = await canonicalDirectory(request.projectRoot);
    const observedAt = timestamp(this.now);
    const issues: WorkflowConsoleReadIssue[] = [];
    const registryDefinitions = this.registry.list();
    const definitionTitles = new Map(
      registryDefinitions.map(ref => [
        definitionIdentity(ref.id, ref.definitionHash),
        ref.title,
      ]),
    );
    const entries = await this.catalog.list();
    const scannedEntries = entries.slice(0, this.limits.catalogEntries);
    const shortIds = workflowShortRunIds(entries.map(entry => entry.runId));
    const scopedResults = await mapWithBoundedConcurrency(
      scannedEntries,
      this.limits.projectReads,
      entry => scopeCatalogEntry(entry, canonicalProjectRoot),
    );
    const scopedEntries = scopedResults
      .flatMap(result => result.entry ? [result.entry] : [])
      .sort(compareRunEntries);
    const catalogUnavailable = scopedResults.filter(result => result.unavailable).length;

    const runs: WorkflowConsoleRunSummary[] = [];
    const runAttention: WorkflowConsoleAttention[] = [];
    let runBytes = 0;
    let unreadableRuns = 0;
    for (const entry of scopedEntries) {
      if (runs.length >= this.limits.runs) break;
      try {
        const shortRunId =
          shortIds.get(entry.runId) ?? entry.runId.slice(5, 13);
        const title = definitionTitles.get(definitionIdentity(
          entry.run.workflow.id,
          entry.run.workflow.definitionHash,
        ));
        const databaseVersion = this.observeRunDatabase(entry);
        let cached = this.runPresentations.get(entry.runId);
        if (
          !cached
          || cached.databaseVersion !== databaseVersion
          || cached.shortRunId !== shortRunId
          || cached.title !== title
        ) {
          const subject = await this.subject(entry);
          const summary = {
            ...projectRunSummary(entry.run, shortRunId, title, databaseVersion),
            ...(subject ? { subject } : {}),
          };
          let attention: readonly WorkflowConsoleAttention[];
          let attentionIssue: string | undefined;
          try {
            attention = readRunAttention(entry, summary);
          } catch (error) {
            attentionIssue = errorText(error);
            attention = summary.status === "waiting"
              ? [blockedRunAttention(summary)]
              : [];
          }
          cached = {
            databaseVersion,
            shortRunId,
            ...(title ? { title } : {}),
            summary,
            attention,
            ...(attentionIssue ? { attentionIssue } : {}),
          };
          this.runPresentations.set(entry.runId, cached);
        }
        const projection = cached.summary;
        if (cached.attentionIssue) {
          pushIssue(issues, this.limits.issues, {
            source: "run",
            reference: entry.runId,
            summary: cached.attentionIssue,
          });
        }
        const itemBytes = jsonBytes(projection);
        if (runBytes + itemBytes > this.limits.runBytes) {
          pushIssue(issues, this.limits.issues, {
            source: "run",
            reference: entry.runId,
            summary: "Run summary exceeds the remaining console read budget",
          });
          continue;
        }
        runs.push(projection);
        runBytes += itemBytes;
        runAttention.push(...cached.attention);
      } catch (error) {
        unreadableRuns++;
        pushIssue(issues, this.limits.issues, {
          source: "run",
          reference: entry.runId,
          summary: errorText(error),
        });
      }
    }
    this.pruneRunCaches(new Set(runs.map(run => run.runId)));

    const definitionRoot = path.join(
      canonicalProjectRoot,
      PROJECT_CONFIG_DIR_NAME,
      "workflows",
    );
    const refs = registryDefinitions.filter(ref =>
      definitionInProjectView(
        ref.namespace,
        ref.path,
        definitionRoot,
        request.projectTrusted,
      ));
    const invalidDefinitions = this.registry.listInvalid().filter(ref =>
      definitionInProjectView(
        ref.namespace,
        ref.path,
        definitionRoot,
        request.projectTrusted,
      ));
    for (const invalid of invalidDefinitions) {
      pushIssue(issues, this.limits.issues, {
        source: "definition",
        reference: `${invalid.namespace}:${invalid.name}`,
        summary: invalid.error,
      });
    }

    const definitions: WorkflowDefinitionReviewProjection[] = [];
    let definitionBytes = 0;
    let unreadableDefinitions = 0;
    for (const ref of refs) {
      if (definitions.length >= this.limits.definitions) break;
      try {
        const projection = projectWorkflowDefinitionReview(ref);
        const itemBytes = jsonBytes(projection);
        if (definitionBytes + itemBytes > this.limits.definitionBytes) {
          pushIssue(issues, this.limits.issues, {
            source: "definition",
            reference: ref.id,
            summary: "Definition review exceeds the remaining console read budget",
          });
          continue;
        }
        definitions.push(projection);
        definitionBytes += itemBytes;
      } catch (error) {
        unreadableDefinitions++;
        pushIssue(issues, this.limits.issues, {
          source: "definition",
          reference: ref.id,
          summary: errorText(error),
        });
      }
    }

    const availableAttention = [...runAttention].sort(compareAttention);
    const attention: WorkflowConsoleAttention[] = [];
    let attentionBytes = 0;
    for (const item of availableAttention) {
      if (attention.length >= this.limits.attention) break;
      const itemBytes = jsonBytes(item);
      if (attentionBytes + itemBytes > this.limits.attentionBytes) continue;
      attention.push(item);
      attentionBytes += itemBytes;
    }

    const coverage: WorkflowConsoleReadCoverage = {
      catalog: {
        available: entries.length,
        scanned: scannedEntries.length,
        omitted: Math.max(0, entries.length - scannedEntries.length),
        unavailable: catalogUnavailable,
      },
      runs: {
        matched: scopedEntries.length,
        included: runs.length,
        omitted: Math.max(0, scopedEntries.length - runs.length),
        unreadable: unreadableRuns,
        bytes: runBytes,
      },
      definitions: {
        available: refs.length,
        included: definitions.length,
        omitted: Math.max(0, refs.length - definitions.length),
        invalid: invalidDefinitions.length,
        unreadable: unreadableDefinitions,
        bytes: definitionBytes,
      },
      attention: {
        available: availableAttention.length,
        included: attention.length,
        omitted: Math.max(0, availableAttention.length - attention.length),
        bytes: attentionBytes,
      },
      snapshotBytes: 0,
    };
    const snapshot: WorkflowConsoleReadSnapshot = {
      projectLabel: boundedLine(
        request.projectLabel
          ?? path.basename(canonicalProjectRoot)
          ?? canonicalProjectRoot,
        256,
      ) || canonicalProjectRoot,
      observedAt,
      runs,
      definitions,
      attention,
      coverage,
      issues,
    };
    for (let index = 0; index < 3; index++) {
      coverage.snapshotBytes = jsonBytes(snapshot);
    }
    if (jsonBytes(snapshot) > WORKFLOW_CONSOLE_READ_LIMITS.snapshotBytes) {
      throw new Error("Workflow console snapshot exceeds its hard byte limit");
    }
    this.reconcileChangeWatches();
    return snapshot;
  }

  /** Reconstruct one authority-bound run only when its detail pane needs it. */
  async readRunDetail(
    request: WorkflowConsoleReadRequest,
    runId: string,
    shortRunId = runId.slice(5, 13),
  ): Promise<WorkflowRunProjection> {
    this.assertOpen();
    const canonicalProjectRoot = await canonicalDirectory(request.projectRoot);
    const resolved = await this.catalog.resolve(runId);
    const scoped = await scopeCatalogEntry(resolved, canonicalProjectRoot);
    if (!scoped.entry || scoped.entry.runId !== runId) {
      throw new Error("Workflow run is no longer available in this project console");
    }
    if (this.presentation) return await this.presentation.open(runId);
    return await readRunProjection(
      scoped.entry,
      boundedLine(shortRunId, 64),
    );
  }

  /**
   * Subscribe to Linux filesystem wake edges for catalog and SQLite changes.
   * Durable reads remain authoritative; these edges only replace hot polling.
   */
  subscribeChanges(listener: () => void): () => void {
    this.assertOpen();
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const change of this.changeWatches.values()) {
      change.watcher.close();
    }
    this.changeWatches.clear();
    this.changeListeners.clear();
    for (const tracker of this.runDatabases.values()) {
      tracker.reader?.close();
    }
    this.runDatabases.clear();
    this.runPresentations.clear();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /** The run's longest string input, e.g. the question it researched.
   * A missing or unreadable snapshot just means no subject. */
  private async subject(entry: ScopedCatalogEntry): Promise<string | undefined> {
    if (this.subjects.has(entry.runId)) return this.subjects.get(entry.runId);
    let subject: string | undefined;
    try {
      const { input } = await readWorkflowInvocationSnapshot(entry.paths.root);
      // Inputs are stored with sorted keys; the longest string is the
      // question or objective far more often than the first one.
      const longest = Object.values(input)
        .filter((value): value is string => typeof value === "string" && !!value.trim())
        .sort((a, b) => b.length - a.length)[0];
      if (longest) subject = boundedLine(longest.replace(/\s+/gu, " ").trim(), 160);
    } catch { /* no subject */ }
    if (this.subjects.size > 4_096) this.subjects.clear();
    this.subjects.set(entry.runId, subject);
    return subject;
  }

  private observeRunDatabase(entry: ScopedCatalogEntry): number {
    const existing = this.runDatabases.get(entry.runId);
    if (!existing || existing.databasePath !== entry.paths.database) {
      existing?.reader?.close();
      const tracker: RunDatabaseTracker = {
        databasePath: entry.paths.database,
        databaseVersion: (existing?.databaseVersion ?? 0) + 1,
        recordFingerprint: JSON.stringify(entry.run),
        revision: entry.run.revision,
        unavailable: false,
      };
      try {
        tracker.reader = WorkflowRunDatabaseReader.open(entry.paths.database);
        tracker.sqliteDataVersion = tracker.reader.dataVersion();
      } catch {
        tracker.reader?.close();
        tracker.reader = undefined;
        tracker.unavailable = true;
      }
      this.runDatabases.set(entry.runId, tracker);
      return tracker.databaseVersion;
    }

    const recordFingerprint = JSON.stringify(entry.run);
    let changed = existing.revision !== entry.run.revision
      || existing.recordFingerprint !== recordFingerprint;
    existing.recordFingerprint = recordFingerprint;
    existing.revision = entry.run.revision;
    if (existing.reader) {
      try {
        const dataVersion = existing.reader.dataVersion();
        if (dataVersion !== existing.sqliteDataVersion) changed = true;
        existing.sqliteDataVersion = dataVersion;
      } catch {
        existing.reader.close();
        existing.reader = undefined;
        existing.sqliteDataVersion = undefined;
        existing.unavailable = true;
        changed = true;
      }
    } else {
      try {
        existing.reader = WorkflowRunDatabaseReader.open(entry.paths.database);
        existing.sqliteDataVersion = existing.reader.dataVersion();
        if (existing.unavailable) changed = true;
        existing.unavailable = false;
      } catch {
        existing.reader?.close();
        existing.reader = undefined;
        existing.sqliteDataVersion = undefined;
      }
    }
    if (changed) existing.databaseVersion++;
    return existing.databaseVersion;
  }

  private pruneRunCaches(retained: ReadonlySet<string>): void {
    for (const [runId, tracker] of this.runDatabases) {
      if (retained.has(runId)) continue;
      tracker.reader?.close();
      this.runDatabases.delete(runId);
    }
    for (const runId of this.runPresentations.keys()) {
      if (!retained.has(runId)) this.runPresentations.delete(runId);
    }
  }

  private reconcileChangeWatches(): void {
    const desired = new Map<
      string,
      { names?: ReadonlySet<string> }
    >();
    desired.set(this.catalog.root, {});
    for (const tracker of this.runDatabases.values()) {
      addDatabaseWatch(desired, tracker.databasePath);
    }

    for (const [directory, change] of this.changeWatches) {
      const next = desired.get(directory);
      if (next) {
        change.names = next.names;
        continue;
      }
      change.watcher.close();
      this.changeWatches.delete(directory);
    }
    for (const [directory, target] of desired) {
      if (this.changeWatches.has(directory)) continue;
      try {
        const watcher = fs.watch(
          directory,
          { persistent: false, encoding: "utf8" },
          (_event, filename) => {
            const current = this.changeWatches.get(directory);
            if (!current) return;
            if (filename !== null
              && current.names
              && !current.names.has(filename)) return;
            this.emitChange();
          },
        );
        const change: WorkflowConsoleChangeWatch = {
          watcher,
          ...(target.names ? { names: target.names } : {}),
        };
        this.changeWatches.set(directory, change);
        watcher.on("error", () => {
          if (this.changeWatches.get(directory) !== change) return;
          change.watcher.close();
          this.changeWatches.delete(directory);
        });
      } catch {
        // The adaptive heartbeat retries missing or temporarily unsafe paths.
      }
    }
  }

  private emitChange(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {
        // Presentation listeners cannot affect durable workflow state.
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Workflow console reader is closed");
  }
}

function addDatabaseWatch(
  desired: Map<string, { names?: ReadonlySet<string> }>,
  databasePath: string,
): void {
  const resolved = path.resolve(databasePath);
  const directory = path.dirname(resolved);
  const basename = path.basename(resolved);
  const names = new Set([
    basename,
    `${basename}-wal`,
    `${basename}-shm`,
  ]);
  const existing = desired.get(directory);
  if (!existing?.names) {
    desired.set(directory, { names });
    return;
  }
  desired.set(directory, {
    names: new Set([...existing.names, ...names]),
  });
}

async function readRunProjection(
  entry: ScopedCatalogEntry,
  shortRunId: string,
): Promise<WorkflowRunProjection> {
  const snapshot = await readWorkflowInvocationSnapshot(entry.paths.root);
  const reader = WorkflowRunDatabaseReader.open(entry.paths.database);
  try {
    return readWorkflowRunProjection(reader, snapshot, { shortRunId });
  } finally {
    reader.close();
  }
}

async function scopeCatalogEntry(
  entry: WorkflowRunCatalogEntry,
  projectRoot: string,
): Promise<ProjectScopeResult> {
  if (!entry.run) return { unavailable: true };
  try {
    const runProject = entry.run.origin.kind === "interactive"
      ? entry.run.origin.projectRoot
      : await readWorkflowRunProjectRoot(entry.paths.root);
    return path.resolve(runProject) === projectRoot
      ? { entry: { ...entry, run: entry.run }, unavailable: false }
      : { unavailable: false };
  } catch {
    return { unavailable: true };
  }
}

function projectRunSummary(
  run: WorkflowRunRecord,
  shortRunId: string,
  title: string | undefined,
  databaseVersion: number,
): WorkflowConsoleRunSummary {
  return {
    runId: run.runId,
    shortRunId,
    workflowId: run.workflow.id,
    workflowName: run.workflow.name,
    ...(title ? { title: boundedLine(title, 192) } : {}),
    revision: run.revision,
    databaseVersion,
    status: run.status,
    summary: runReasonSummary(run.reason) ?? humanizeWorkflowName(run.status),
    requiresAttention: run.status === "waiting"
      || run.status === "paused"
      || run.status === "failed"
      || run.reason !== undefined,
    ...(workflowUsesPrivilegedWorkspace(run.capabilities) ? { privateExecution: true as const } : {}),
    createdAt: run.createdAt,
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    updatedAt: run.updatedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
  };
}

function readRunAttention(
  entry: ScopedCatalogEntry,
  run: WorkflowConsoleRunSummary,
): WorkflowConsoleAttention[] {
  if (run.status === "waiting") {
    const reader = WorkflowRunDatabaseReader.open(entry.paths.database);
    try {
      const waiting = reader.listWaitingHumanInteractions();
      if (waiting.length) {
        return waiting.map(interaction => interactionAttention(
          run,
          interaction,
          reader.readOperation(interaction.operationId),
        ));
      }
    } finally {
      reader.close();
    }
    return [blockedRunAttention(run)];
  }
  if (run.status === "failed") {
    return [{
      id: `run-failure:${run.runId}`,
      kind: "failure",
      title: `${runLabel(run)} failed`,
      summary: run.summary,
      createdAt: run.endedAt ?? run.updatedAt,
      workflowId: run.workflowId,
      runId: run.runId,
      shortRunId: run.shortRunId,
    }];
  }
  return [];
}

function interactionAttention(
  run: WorkflowConsoleRunSummary,
  interaction: WorkflowHumanInteractionRecord,
  operation: WorkflowOperationRecord | undefined,
): WorkflowConsoleAttention {
  const request = interaction.request;
  const requestTitle = stringField(request, "title");
  const title =
    requestTitle ?? operation?.title ?? `${runLabel(run)} needs input`;
  const summary = stringField(request, "prompt")
    ?? run.summary;
  return {
    id: interaction.interactionId,
    kind: interaction.kind,
    title: boundedLine(title, 192),
    summary: boundedLine(summary, 2_000),
    createdAt: interaction.requestedAt,
    interactionId: interaction.interactionId,
    workflowId: run.workflowId,
    runId: run.runId,
    shortRunId: run.shortRunId,
    ...(operation ? { operationTitle: operationLabel(operation) } : {}),
  };
}

function blockedRunAttention(
  run: WorkflowConsoleRunSummary,
): WorkflowConsoleAttention {
  return {
    id: `run-blocked:${run.runId}`,
    kind: "blocked",
    title: `${runLabel(run)} is waiting`,
    summary: run.summary,
    createdAt: run.updatedAt,
    workflowId: run.workflowId,
    runId: run.runId,
    shortRunId: run.shortRunId,
  };
}

function runReasonSummary(reason: JsonObject | undefined): string | undefined {
  return stringField(reason, "summary")
    ?? stringField(reason, "message")
    ?? stringField(reason, "code");
}

function compareRunEntries(
  left: ScopedCatalogEntry,
  right: ScopedCatalogEntry,
): number {
  return runStatusRank(left.run.status) - runStatusRank(right.run.status)
    || date(right.run.updatedAt) - date(left.run.updatedAt)
    || right.runId.localeCompare(left.runId);
}

function runStatusRank(status: WorkflowRunStatus): number {
  if (status === "waiting") return 0;
  if (status === "running" || status === "queued" || status === "paused") {
    return 1;
  }
  if (status === "failed") return 2;
  return 3;
}

function compareAttention(
  left: WorkflowConsoleAttention,
  right: WorkflowConsoleAttention,
): number {
  return attentionRank(left) - attentionRank(right)
    || date(left.createdAt) - date(right.createdAt)
    || left.id.localeCompare(right.id);
}

function attentionRank(attention: WorkflowConsoleAttention): number {
  if (attention.kind === "ask") return 0;
  if (attention.kind === "failure") return 1;
  return 2;
}

function definitionInProjectView(
  namespace: WorkflowDefinitionRef["namespace"],
  definitionPath: string,
  projectDefinitionRoot: string,
  projectTrusted: boolean,
): boolean {
  if (namespace !== "project") return true;
  return projectTrusted && inside(projectDefinitionRoot, definitionPath);
}

function inside(rootInput: string, childInput: string): boolean {
  const root = path.resolve(rootInput);
  const child = path.resolve(childInput);
  const relative = path.relative(root, child);
  return relative === ""
    || (relative !== ".."
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative));
}

async function canonicalDirectory(value: string): Promise<string> {
  if (!path.isAbsolute(value)) {
    throw new TypeError("Workflow console project root must be absolute");
  }
  const canonical = await fs.promises.realpath(value);
  const stat = await fs.promises.lstat(canonical);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Workflow console project root is not a real directory");
  }
  return canonical;
}

function timestamp(now: () => Date): string {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("Workflow console clock returned an invalid date");
  }
  return value.toISOString();
}

function normalizeLimits(
  input: Partial<WorkflowConsoleReadLimits> | undefined,
): WorkflowConsoleReadLimits {
  return {
    catalogEntries: loweredLimit(
      "catalog entries",
      input?.catalogEntries,
      WORKFLOW_CONSOLE_READ_LIMITS.catalogEntries,
    ),
    runs: loweredLimit(
      "runs",
      input?.runs,
      WORKFLOW_CONSOLE_READ_LIMITS.runs,
    ),
    runBytes: loweredLimit(
      "run bytes",
      input?.runBytes,
      WORKFLOW_CONSOLE_READ_LIMITS.runBytes,
    ),
    definitions: loweredLimit(
      "definitions",
      input?.definitions,
      WORKFLOW_CONSOLE_READ_LIMITS.definitions,
    ),
    definitionBytes: loweredLimit(
      "definition bytes",
      input?.definitionBytes,
      WORKFLOW_CONSOLE_READ_LIMITS.definitionBytes,
    ),
    attention: loweredLimit(
      "attention",
      input?.attention,
      WORKFLOW_CONSOLE_READ_LIMITS.attention,
    ),
    attentionBytes: loweredLimit(
      "attention bytes",
      input?.attentionBytes,
      WORKFLOW_CONSOLE_READ_LIMITS.attentionBytes,
    ),
    issues: loweredLimit(
      "issues",
      input?.issues,
      WORKFLOW_CONSOLE_READ_LIMITS.issues,
    ),
    projectReads: positiveLoweredLimit(
      "project reads",
      input?.projectReads,
      WORKFLOW_CONSOLE_READ_LIMITS.projectReads,
    ),
  };
}

function loweredLimit(
  label: string,
  value: number | undefined,
  maximum: number,
): number {
  const result = value ?? maximum;
  if (!Number.isSafeInteger(result) || result < 0 || result > maximum) {
    throw new TypeError(`Workflow console ${label} limit must be between 0 and ${maximum}`);
  }
  return result;
}

function positiveLoweredLimit(
  label: string,
  value: number | undefined,
  maximum: number,
): number {
  const result = loweredLimit(label, value, maximum);
  if (result < 1) {
    throw new TypeError(`Workflow console ${label} limit must be positive`);
  }
  return result;
}

function pushIssue(
  issues: WorkflowConsoleReadIssue[],
  limit: number,
  issue: WorkflowConsoleReadIssue,
): void {
  if (issues.length >= limit) return;
  issues.push({
    source: issue.source,
    reference: boundedLine(issue.reference, 512),
    summary: boundedLine(issue.summary, 2_000),
  });
}

function errorText(error: unknown): string {
  return boundedLine(
    error instanceof Error ? error.message : String(error),
    2_000,
  );
}

function runLabel(run: WorkflowConsoleRunSummary): string {
  return workflowDisplayName(run);
}

function operationLabel(
  operation: WorkflowOperationRecord,
): string {
  return boundedLine(
    operation.title
      ?? humanizeWorkflowName(operation.kind),
    512,
  );
}

function definitionIdentity(workflowId: string, definitionHash: string): string {
  return `${workflowId}\0${definitionHash}`;
}

function stringField(
  value: JsonObject | undefined,
  key: string,
): string | undefined {
  const field = value?.[key];
  return typeof field === "string" ? field : undefined;
}

function boundedLine(value: unknown, maximumBytes: number): string {
  return sanitizeRenderedLine(
    boundedWorkflowProjectionText(value, maximumBytes),
    maximumBytes,
  );
}

function date(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
