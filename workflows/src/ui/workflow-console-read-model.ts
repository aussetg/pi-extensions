import fs from "node:fs";
import path from "node:path";
import { DEFINITION_LIMITS } from "../definition/limits.js";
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
import type {
  WorkflowRunRecord,
  WorkflowRunStatus,
} from "../persistence/run-database-types.js";
import {
  readBoundedTextFile,
} from "../persistence/safe-paths.js";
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
  WorkflowHumanInteractionProjection,
  WorkflowRunProjection,
} from "../projection/types.js";
import type {
  InvalidWorkflowDefinitionRef,
  WorkflowDefinitionRef,
} from "../registry/structured-workflows.js";
import type { JsonObject } from "../types.js";
import { stableJson } from "../utils/stable-json.js";
import { sanitizeRenderedLine } from "../utils/truncate.js";
import {
  assertProjectSnapshotManifest,
  type ProjectSnapshotManifest,
} from "../workspaces/project-snapshot.js";
import type {
  WorkflowConsoleAttention,
  WorkflowConsoleSnapshot,
} from "./workflow-console.js";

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
  runReads: 4,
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
  runReads: number;
}

export interface WorkflowConsoleDefinitionSource {
  list(): WorkflowDefinitionRef[];
  listInvalid(): InvalidWorkflowDefinitionRef[];
}

export interface WorkflowConsoleReadModelOptions {
  registry: WorkflowConsoleDefinitionSource;
  catalog?: WorkflowRunCatalog;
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

/**
 * Detached, project-scoped adapter from durable evidence to the console shell.
 *
 * The registry is intentionally not refreshed here. Its owner decides project
 * trust and refresh cadence; this reader only consumes the resulting catalog.
 */
export class WorkflowConsoleReadModel {
  private readonly registry: WorkflowConsoleDefinitionSource;
  private readonly catalog: WorkflowRunCatalog;
  private readonly now: () => Date;
  private readonly limits: WorkflowConsoleReadLimits;

  constructor(options: WorkflowConsoleReadModelOptions) {
    this.registry = options.registry;
    this.catalog = options.catalog ?? new WorkflowRunCatalog();
    this.now = options.now ?? (() => new Date());
    this.limits = normalizeLimits(options.limits);
  }

  async read(request: WorkflowConsoleReadRequest): Promise<WorkflowConsoleReadSnapshot> {
    const canonicalProjectRoot = await canonicalDirectory(request.projectRoot);
    const observedAt = timestamp(this.now);
    const issues: WorkflowConsoleReadIssue[] = [];
    const entries = await this.catalog.list();
    const scannedEntries = entries.slice(0, this.limits.catalogEntries);
    const shortIds = workflowShortRunIds(entries.map(entry => entry.runId));
    const scopedResults = await mapConcurrent(
      scannedEntries,
      this.limits.projectReads,
      entry => scopeCatalogEntry(entry, canonicalProjectRoot),
    );
    const scopedEntries = scopedResults
      .flatMap(result => result.entry ? [result.entry] : [])
      .sort(compareRunEntries);
    const catalogUnavailable = scopedResults.filter(result => result.unavailable).length;

    const runs: WorkflowRunProjection[] = [];
    let runBytes = 0;
    let unreadableRuns = 0;
    for (let offset = 0;
      offset < scopedEntries.length && runs.length < this.limits.runs;
      offset += this.limits.runReads) {
      const batch = scopedEntries.slice(offset, offset + this.limits.runReads);
      const projected = await Promise.all(batch.map(async entry => {
        try {
          return {
            entry,
            projection: await readRunProjection(
              entry,
              shortIds.get(entry.runId) ?? entry.runId.slice(5, 13),
            ),
          };
        } catch (error) {
          return { entry, error };
        }
      }));
      for (const result of projected) {
        if ("error" in result) {
          unreadableRuns++;
          pushIssue(issues, this.limits.issues, {
            source: "run",
            reference: result.entry.runId,
            summary: errorText(result.error),
          });
          continue;
        }
        const itemBytes = jsonBytes(result.projection);
        if (runBytes + itemBytes > this.limits.runBytes) {
          pushIssue(issues, this.limits.issues, {
            source: "run",
            reference: result.entry.runId,
            summary: "Run projection exceeds the remaining console read budget",
          });
          continue;
        }
        runs.push(result.projection);
        runBytes += itemBytes;
        if (runs.length >= this.limits.runs) break;
      }
    }

    const definitionRoot = path.join(
      canonicalProjectRoot,
      PROJECT_CONFIG_DIR_NAME,
      "workflows",
    );
    const refs = this.registry.list().filter(ref =>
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

    const availableAttention = runs.flatMap(attentionFromRun).sort(compareAttention);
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
    return snapshot;
  }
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
      : await readScheduledRunProjectRoot(entry.paths.projectManifest);
    return path.resolve(runProject) === projectRoot
      ? { entry: { ...entry, run: entry.run }, unavailable: false }
      : { unavailable: false };
  } catch {
    return { unavailable: true };
  }
}

async function readScheduledRunProjectRoot(manifestPath: string): Promise<string> {
  const source = await readBoundedTextFile(
    manifestPath,
    DEFINITION_LIMITS.projectManifestBytes,
  );
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error("Scheduled run project manifest is not JSON");
  }
  if (source !== `${stableJson(value)}\n`) {
    throw new Error("Scheduled run project manifest is not canonical");
  }
  const manifest = value as ProjectSnapshotManifest;
  assertProjectSnapshotManifest(manifest);
  return manifest.sourceRoot;
}

function attentionFromRun(run: WorkflowRunProjection): WorkflowConsoleAttention[] {
  const waiting = run.humanInteractions.filter(interaction =>
    interaction.status === "waiting");
  if (waiting.length) {
    return waiting.map(interaction => interactionAttention(run, interaction));
  }
  if (run.status === "failed") {
    const operation = [...run.operations].reverse().find(value =>
      value.status === "failed");
    return [{
      id: `run-failure:${run.runId}`,
      kind: "failure",
      title: `${runLabel(run)} failed`,
      summary: failureSummary(run, operation?.failure),
      createdAt: run.endedAt ?? run.updatedAt,
      workflowId: run.workflowId,
      runId: run.runId,
      shortRunId: run.shortRunId,
      ...(operation ? { operationTitle: operationLabel(operation) } : {}),
    }];
  }
  if (run.status === "waiting") {
    return [{
      id: `run-blocked:${run.runId}`,
      kind: "blocked",
      title: `${runLabel(run)} is waiting`,
      summary: run.attention[0]?.summary ?? "Workflow is waiting without a readable human interaction",
      createdAt: run.updatedAt,
      workflowId: run.workflowId,
      runId: run.runId,
      shortRunId: run.shortRunId,
    }];
  }
  return [];
}

function interactionAttention(
  run: WorkflowRunProjection,
  interaction: WorkflowHumanInteractionProjection,
): WorkflowConsoleAttention {
  const operation = run.operations.find(value =>
    value.operationId === interaction.operationId);
  const request = interaction.request;
  const requestTitle = stringField(request, "title");
  const title = interaction.kind === "apply"
    ? `Review ${runLabel(run)}`
    : requestTitle ?? operation?.title ?? `${runLabel(run)} needs input`;
  const summary = interaction.kind === "apply"
    ? applySummary(run)
    : stringField(request, "prompt")
      ?? run.attention.find(item => item.operationId === interaction.operationId)?.summary
      ?? "Workflow is waiting for a human response";
  const facts = interaction.kind === "apply" ? applyFacts(run) : [];
  return {
    id: interaction.interactionId
      ?? interaction.approvalId
      ?? `interaction:${run.runId}:${interaction.operationId}`,
    kind: interaction.kind,
    title: boundedLine(title, 192),
    summary: boundedLine(summary, 2_000),
    createdAt: interaction.requestedAt ?? operation?.updatedAt ?? run.updatedAt,
    ...(interaction.interactionId
      ? { interactionId: interaction.interactionId }
      : {}),
    ...(request ? { request: structuredClone(request) } : {}),
    workflowId: run.workflowId,
    runId: run.runId,
    shortRunId: run.shortRunId,
    ...(operation ? { operationTitle: operationLabel(operation) } : {}),
    ...(facts.length ? { facts } : {}),
  };
}

function applySummary(run: WorkflowRunProjection): string {
  const candidate = run.candidates.at(-1);
  if (!candidate) return "Exact candidate apply approval is required";
  const checks = candidate.verification;
  const passed = checks.filter(check => check.status === "passed").length;
  const changed = `${candidate.changedPathCount} changed path${
    candidate.changedPathCount === 1 ? "" : "s"
  }`;
  return checks.length
    ? `${changed} · ${passed}/${checks.length} verification checks passed`
    : changed;
}

function applyFacts(
  run: WorkflowRunProjection,
): Array<{ label: string; value: string }> {
  const candidate = run.candidates.at(-1);
  if (!candidate) return [];
  const facts = [{
    label: "delta",
    value: `${candidate.changedPathCount} changed path${
      candidate.changedPathCount === 1 ? "" : "s"
    }`,
  }];
  if (candidate.changedPathPreview.length) {
    facts.push({
      label: "paths",
      value: candidate.changedPathPreview.slice(0, 3).join(" · "),
    });
  }
  if (candidate.verification.length) {
    const counts = new Map<string, number>();
    for (const verification of candidate.verification) {
      counts.set(
        verification.status,
        (counts.get(verification.status) ?? 0) + 1,
      );
    }
    facts.push({
      label: "checks",
      value: [...counts.entries()]
        .map(([status, count]) => `${count} ${status}`)
        .join(" · "),
    });
  }
  return facts;
}

function failureSummary(
  run: WorkflowRunProjection,
  failure: JsonObject | undefined,
): string {
  const projected = run.attention[0]?.summary;
  if (projected) return boundedLine(projected, 2_000);
  const detail = stringField(failure, "summary")
    ?? stringField(failure, "message");
  return detail
    ? boundedLine(detail, 2_000)
    : "Workflow failed without a readable summary";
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
  if (attention.kind === "ask" || attention.kind === "apply") return 0;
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
    runReads: positiveLoweredLimit(
      "run reads",
      input?.runReads,
      WORKFLOW_CONSOLE_READ_LIMITS.runReads,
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

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  project: (value: T) => Promise<R>,
): Promise<R[]> {
  const result = new Array<R>(values.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, values.length) },
    async () => {
      for (;;) {
        const index = cursor++;
        if (index >= values.length) return;
        result[index] = await project(values[index]!);
      }
    },
  );
  await Promise.all(workers);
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

function runLabel(run: WorkflowRunProjection): string {
  return boundedLine(
    run.title ?? humanize(run.workflowName),
    192,
  );
}

function operationLabel(
  operation: WorkflowRunProjection["operations"][number],
): string {
  return boundedLine(
    operation.title
      ?? operation.descriptor?.binding
      ?? humanize(operation.kind),
    512,
  );
}

function humanize(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[-_]+/gu, " ")
    .replace(/(^|\s)\S/gu, part => part.toUpperCase());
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
