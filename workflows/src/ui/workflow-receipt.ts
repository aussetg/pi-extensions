import type {
  WorkflowAttemptProjection,
  WorkflowOperationProjection,
  WorkflowRunProjection,
  WorkflowStructureProjection,
} from "../projection/types.js";
import type { JsonValue } from "../types.js";
import type { PrivateRunReport } from "../runtime/private-run-report.js";
import { boundedWorkflowProjectionText } from "../utils/projection-text.js";
import { sanitizeRenderedLine, truncateToWidth, visibleWidth } from "../utils/truncate.js";
import { getCapabilities, hyperlink, Markdown } from "@earendil-works/pi-tui";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { renderWorkflowFacet } from "./workflow-facet-renderer.js";
import {
  agentActivityText,
  formatWorkflowDuration,
  humanizeWorkflowName,
  operationLabel,
  paint,
  statusPresentation,
  workflowProjectionIssueHeadline,
  workflowRunSignal,
  type WorkflowUiTheme,
} from "./workflow-run-presentation.js";

/**
 * One run, drawn for a person: what happened, what is happening, what came
 * out. Shared by the tool receipt and the console detail pane.
 *
 * Collapsed receipts keep the active work and the head of the result;
 * expanded ones show the whole execution tree and every result field.
 * Every line fits `width`; nothing is cut without a visible marker.
 */
export interface WorkflowReceiptOptions {
  width: number;
  expanded: boolean;
  now: number;
  theme?: WorkflowUiTheme;
  /** The authored result, when the caller holds it. */
  result?: JsonValue;
  /** Hint shown on the last line of a collapsed receipt. */
  expandHint?: string;
  /** False when the host already shows status and totals. */
  header?: boolean;
  /** Filled with the line index of each operation's tree row, in tree order. */
  operationRows?: Map<string, number>;
}

const INDENT = "  ";

export function renderWorkflowReceipt(run: WorkflowRunProjection, options: WorkflowReceiptOptions): string[] {
  const { width, theme } = options;
  const out: string[] = [];
  const push = (line: string) => out.push(fit(line, width));
  const signal = workflowRunSignal(run, options.now);
  const usage = runUsage(run);

  const result = run.status === "completed" ? resultValue(run, options.result) : undefined;
  // A structure only tells the story of a run that returned nothing.
  // While a run is active, only a headline about active work (or something
  // that needs a person) may replace "Running"; a past event may not.
  const semantic = SEMANTIC_HEADLINES.has(signal.source)
    && !(signal.source === "structure" && (ACTIVE.has(run.status) || result !== undefined))
    && !(ACTIVE.has(run.status) && signal.source === "facet" && !ACTIVE_DISPOSITIONS.has(signal.disposition))
    // The attention block below states a failure in full.
    && !((signal.source === "failure" || signal.source === "human-action") && run.attention.length > 0);
  if (options.header !== false) push(header(run, signal, usage, options, semantic));
  // A finished structure's lane titles, or a facet's one-line state.
  if (semantic && signal.source === "structure" && signal.detail && !ACTIVE.has(run.status)) {
    push(`${INDENT}${paint(theme, "muted", clean(signal.detail, 1_024))}`);
  }

  const attention = attentionLines(run, signal, options);
  for (const line of attention) push(line);
  for (const line of projectionIssueLines(run, options)) push(line);

  const tree = executionTree(run, options, signal);
  const facets = run.facets;

  for (const facet of facets) {
    const lines = renderWorkflowFacet(facet, {
      width: Math.max(1, width - INDENT.length),
      // Facets are evidence summaries: open by default, bounded, never silent.
      density: "detailed",
      lineBudget: options.expanded ? 96 : 40,
      ...(theme ? { theme } : {}),
      // The header already states the facet it was chosen from.
      showSummary: !(semantic && signal.facet?.facetId === facet.facetId),
      showEvidence: options.expanded,
    });
    if (lines.length) {
      out.push("");
      for (const line of lines) push(line ? `${INDENT}${line}` : "");
    }
  }
  if (run.worklistFacetOmittedCount > 0) {
    push(`${INDENT}${paint(theme, "dim", `… ${plural(run.worklistFacetOmittedCount, "worklist")} omitted`)}`);
  }

  // Running: the tree is the story. Finished: the result is, and the tree is
  // there on request.
  // With a semantic facet, a collapsed receipt keeps only work in flight.
  const showTree = tree.lines.length > 0 && (options.expanded
    || (facets.length ? ACTIVE.has(run.status) : run.status !== "completed" || result === undefined));
  if (showTree) {
    out.push("");
    const base = out.length;
    for (const [operationId, row] of tree.rows) options.operationRows?.set(operationId, base + row);
    for (const line of tree.lines) push(line);
  } else if (options.expanded && !tree.lines.length && run.privateExecution?.report) {
    out.push("");
    for (const line of reportLines(run.privateExecution.report, options)) push(line);
  }

  if (result !== undefined) {
    out.push("");
    for (const line of renderResult(result, { width, expanded: options.expanded, theme })) push(line);
  }

  const footer = footerLine(run, usage, tree, options, showTree);
  if (footer) {
    out.push("");
    push(footer);
  }
  return out;
}

// ── header ────────────────────────────────────────────────────────────────

function header(
  run: WorkflowRunProjection,
  signal: ReturnType<typeof workflowRunSignal>,
  usage: RunUsage,
  options: WorkflowReceiptOptions,
  semantic: boolean,
): string {
  const { theme } = options;
  // A semantic headline ("Candidate 2 rejected", "Packages 2/2") says more
  // than a lifecycle word; running work is told by the tree below.
  const word = semantic
    ? sentenceCase(signal.headline)
    : STATUS_WORD[run.status];
  const parts = totals(run, signal.elapsed, usage);
  const state = semantic ? signal : statusPresentation(run.status, signal.requiresAttention);
  return `${paint(theme, state.color, state.glyph)} ${bold(theme, paint(theme, state.color, word))}${
    paint(theme, "muted", ` · ${parts.join(" · ")}`)}${paint(theme, "dim", ` · ${run.shortRunId}`)}`;
}

function totals(run: WorkflowRunProjection, elapsed: string, usage: RunUsage): string[] {
  const parts = [elapsed];
  if (usage.agents) {
    parts.push(run.status === "running" && usage.activeAgents
      ? `${usage.activeAgents}/${usage.agents} agents active`
      : plural(usage.agents, "agent"));
  }
  if (usage.cost > 0) parts.push(money(usage.cost));
  return parts;
}

/** `1m34s · 4 agents · $0.066`: the header's facts without its status. */
export function workflowReceiptTotals(run: WorkflowRunProjection, now: number): string {
  return totals(run, workflowRunSignal(run, now).elapsed, runUsage(run)).join(" · ");
}

const ACTIVE_DISPOSITIONS = new Set(["running", "waiting", "queued"]);
const SEMANTIC_HEADLINES = new Set(["facet", "structure", "human-action", "failure", "projection-issue"]);

function sentenceCase(value: string): string {
  return value.replace(/^\p{Ll}/u, letter => letter.toLocaleUpperCase());
}

const STATUS_WORD: Record<WorkflowRunProjection["status"], string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting",
  paused: "Paused",
  completed: "Completed",
  failed: "Failed",
  stopped: "Stopped",
};

// ── attention and failure ────────────────────────────────────────────────

function attentionLines(
  run: WorkflowRunProjection,
  signal: ReturnType<typeof workflowRunSignal>,
  options: WorkflowReceiptOptions,
): string[] {
  const { theme, width } = options;
  const color = run.status === "failed" ? "error" : "warning";
  const out: string[] = [];
  const summaries = run.attention.map(item => clean(item.summary, 2_048)).filter(Boolean);
  if (!summaries.length && signal.requiresAttention && signal.source !== "lifecycle") {
    summaries.push(clean(signal.detail ? `${signal.headline} · ${signal.detail}` : signal.headline, 2_048));
  }
  const limit = options.expanded ? 12 : 3;
  for (const summary of summaries.slice(0, options.expanded ? 4 : 1)) {
    const wrapped = wrap(summary, Math.max(8, width - INDENT.length));
    for (const line of wrapped.slice(0, limit)) out.push(`${INDENT}${paint(theme, color, line)}`);
    if (wrapped.length > limit) out.push(`${INDENT}${paint(theme, "dim", `… ${wrapped.length - limit} more lines`)}`);
  }
  const failing = run.operations.filter(operation => operation.status === "failed" && operation.failure);
  if (run.status === "failed" && failing.length) {
    const operation = failing.at(-1)!;
    out.push(`${INDENT}${paint(theme, "dim", "at")} ${paint(theme, "text", operationTrail(run, operation))}`);
  }
  return out;
}

function projectionIssueLines(run: WorkflowRunProjection, options: WorkflowReceiptOptions): string[] {
  const { theme, width } = options;
  const out: string[] = [];
  const shown = options.expanded ? run.projectionIssues : run.projectionIssues.slice(0, 1);
  for (const issue of shown) {
    out.push(`${INDENT}${paint(theme, "error", "×")} ${paint(theme, "error", workflowProjectionIssueHeadline(issue))}${
      paint(theme, "dim", ` · ${clean(issue.code, 128)}`)}`);
    for (const line of wrap(clean(issue.summary, 1_024), Math.max(8, width - 2 * INDENT.length)).slice(0, options.expanded ? 6 : 2)) {
      out.push(`${INDENT}${INDENT}${paint(theme, "muted", line)}`);
    }
    if (options.expanded && issue.operationId) out.push(`${INDENT}${INDENT}${paint(theme, "dim", "operation ·")} ${clean(issue.operationId, 512)}`);
    if (options.expanded && issue.facetId) out.push(`${INDENT}${INDENT}${paint(theme, "dim", "facet ·")} ${clean(issue.facetId, 512)}`);
  }
  if (shown.length < run.projectionIssues.length) {
    out.push(`${INDENT}${paint(theme, "dim", `+ ${plural(run.projectionIssues.length - shown.length, "more evidence issue")}`)}`);
  }
  return out;
}

function operationTrail(run: WorkflowRunProjection, operation: WorkflowOperationProjection): string {
  const byId = new Map(run.operations.map(entry => [entry.operationId, entry]));
  const trail: string[] = [];
  for (let current: WorkflowOperationProjection | undefined = operation; current && trail.length < 6;) {
    trail.unshift(current.laneKey ? `${current.laneKey} ${operationLabel(current)}` : operationLabel(current));
    current = current.parentOperationId ? byId.get(current.parentOperationId) : undefined;
  }
  return trail.join(" › ");
}

// ── execution tree ───────────────────────────────────────────────────────

interface Tree {
  lines: string[];
  /** Operation ID and its row in `lines`, in display order. */
  rows: Array<[string, number]>;
  /** Operations not drawn in a collapsed receipt. */
  hidden: number;
}

const ACTIVE = new Set(["running", "waiting", "queued"]);

function executionTree(
  run: WorkflowRunProjection,
  options: WorkflowReceiptOptions,
  signal: ReturnType<typeof workflowRunSignal>,
): Tree {
  const { theme, width, expanded } = options;
  const operations = run.operations;
  if (!operations.length) return { lines: [], hidden: 0, rows: [] };
  const ids = new Set(operations.map(operation => operation.operationId));
  // Lane scopes name their owner; structure lanes are the same link, kept
  // for projections that carry only one of the two.
  const laneOwner = new Map<string, string>();
  for (const structure of run.structures) {
    for (const lane of structure.lanes) for (const id of lane.operationIds) laneOwner.set(id, structure.operationId);
  }
  const children = new Map<string | undefined, WorkflowOperationProjection[]>();
  for (const operation of operations) {
    const link = operation.parentOperationId ?? laneOwner.get(operation.operationId);
    const parent = link && ids.has(link) ? link : undefined;
    const list = children.get(parent) ?? [];
    list.push(operation);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort((a, b) => a.ordinal - b.ordinal || a.cursor - b.cursor);
  const attempts = latestAttempts(run.observability.attempts);
  const progress = new Map(run.observability.effectProgress.map(entry => [entry.operationId, entry]));
  const structures = new Map(run.structures.map(structure => [structure.operationId, structure]));

  // Collapsed: only what is in flight or broke, with its ancestors, plus the
  // newest finished top-level step for context.
  const keep = new Set<string>();
  if (!expanded) {
    const byId = new Map(operations.map(operation => [operation.operationId, operation]));
    const mark = (operation: WorkflowOperationProjection) => {
      for (let current: WorkflowOperationProjection | undefined = operation; current; ) {
        if (keep.has(current.operationId)) break;
        keep.add(current.operationId);
        const up: string | undefined = current.parentOperationId ?? laneOwner.get(current.operationId);
        current = up ? byId.get(up) : undefined;
      }
    };
    for (const operation of operations) if (ACTIVE.has(operation.status) || operation.status === "failed") mark(operation);
    const roots = children.get(undefined) ?? [];
    const lastDone = [...roots].reverse().find(operation => !ACTIVE.has(operation.status));
    if (lastDone) keep.add(lastDone.operationId);
    if (run.status !== "running" && run.status !== "waiting") for (const root of roots) keep.add(root.operationId);
  }

  const lines: Array<string | [string, string]> = [];
  const rows: Array<[string, number]> = [];
  let hidden = 0;
  const visit = (operation: WorkflowOperationProjection, depth: number) => {
    if (!expanded && !keep.has(operation.operationId)) {
      hidden += 1 + countDescendants(children, operation.operationId);
      return;
    }
    const indent = INDENT.repeat(depth + 1);
    const attempt = attempts.get(operation.operationId);
    const state = statusPresentation(operation.status);
    const lane = operation.laneKey ? `${paint(theme, "accent", clean(operation.laneKey, 64))}${paint(theme, "dim", " · ")}` : "";
    const left = `${indent}${paint(theme, state.color, state.glyph)} ${lane}${paint(theme, ACTIVE.has(operation.status) ? "text" : "muted", operationLabel(operation))}`;
    rows.push([operation.operationId, lines.length]);
    lines.push([left, paint(theme, "dim", operationMeta(operation, attempt, structures.get(operation.operationId), options.now))]);
    const detailIndent = `${indent}${INDENT}`;
    if (operation.status === "running") {
      // The signal knows the semantics of the current step ("sample 3/7");
      // other steps say what their agent or host effect last reported.
      const effect = progress.get(operation.operationId);
      const activity = attempt?.agent
        ? agentActivity(attempt)
        : operation.operationId === signal.operationId && signal.activity && operation.kind !== "map" && operation.kind !== "parallel"
          ? clean(signal.activity, 512)
          : effect
            ? clean(`${effect.message ?? "progress"}${effect.total ? ` ${effect.current ?? 0}/${effect.total}` : ""}`, 512)
            : undefined;
      if (activity) lines.push(`${detailIndent}${paint(theme, "muted", `↳ ${activity}`)}`);
    }
    if (expanded && operation.status === "completed" && operation.handoff) {
      // What the agent told its successors, in its own words.
      const room = Math.max(8, width - visibleWidth(detailIndent) - 2);
      clip(wrap(clean(operation.handoff, 600, true).replace(/\s*\n+\s*/gu, " "), room), 2, room)
        .forEach((line, row) => lines.push(`${detailIndent}${paint(theme, "dim", row ? "  " : "↳ ")}${paint(theme, "muted", line)}`));
    }
    if (operation.status === "failed" && operation.failure) {
      const summary = failureText(operation.failure);
      if (summary) lines.push(`${detailIndent}${paint(theme, "error", summary)}`);
    }
    for (const child of children.get(operation.operationId) ?? []) visit(child, depth + 1);
  };
  for (const root of children.get(undefined) ?? []) visit(root, 0);
  if (!expanded && hidden > 0) {
    lines.push(`${INDENT}${paint(theme, "dim", `+ ${plural(hidden, "finished step")}`)}`);
  }
  if (run.operationOmittedCount > 0) {
    lines.push(`${INDENT}${paint(theme, "dim", `… ${plural(run.operationOmittedCount, "older operation")} not shown`)}`);
  }
  return { lines: table(lines, width), hidden, rows };
}

function countDescendants(children: Map<string | undefined, WorkflowOperationProjection[]>, id: string): number {
  let total = 0;
  for (const child of children.get(id) ?? []) total += 1 + countDescendants(children, child.operationId);
  return total;
}

export function latestAttempts(attempts: readonly WorkflowAttemptProjection[]): Map<string, WorkflowAttemptProjection> {
  const latest = new Map<string, WorkflowAttemptProjection>();
  for (const attempt of attempts) {
    const current = latest.get(attempt.operationId);
    if (!current || attempt.number > current.number) latest.set(attempt.operationId, attempt);
  }
  return latest;
}

function operationMeta(
  operation: WorkflowOperationProjection,
  attempt: WorkflowAttemptProjection | undefined,
  structure: WorkflowStructureProjection | undefined,
  now: number,
): string {
  const parts: string[] = [];
  if (structure) {
    const settled = structure.lanes.filter(lane => lane.outcome !== "active").length;
    parts.push(`${settled}/${structure.lanes.length} ${structure.lanes.length === 1 ? "lane" : "lanes"}`);
  }
  if (attempt) {
    const agent = attempt.agent;
    if (agent?.model) parts.push(shortModel(agent.model));
    if (operation.status === "running" && agent) {
      if (agent.progress.modelTurn > 0) parts.push(`turn ${agent.progress.modelTurn}`);
      const live = liveUsage(attempt);
      const tokens = tokenCount(live);
      if (tokens > 0) parts.push(`${compact(tokens)} tok`);
      const cost = numberField(live, "cost");
      if (cost > 0) parts.push(money(cost));
    } else {
      // A stopped attempt never settles its usage; its live counter stands.
      const usage = liveUsage(attempt);
      const tokens = tokenCount(usage);
      if (tokens > 0) parts.push(`${compact(tokens)} tok`);
      const cost = numberField(usage, "cost");
      if (cost > 0) parts.push(money(cost));
    }
    if (attempt.number > 1) parts.push(`attempt ${attempt.number}`);
  }
  parts.push(formatWorkflowDuration(operation.createdAt, operation.endedAt ?? (ACTIVE.has(operation.status) ? now : operation.updatedAt)));
  return parts.join(" · ");
}

function agentActivity(attempt: WorkflowAttemptProjection): string | undefined {
  return agentActivityText(attempt.agent!);
}

/** Usage so far: the attempt's settled usage, or the agent's live counter. */
export function liveUsage(attempt: WorkflowAttemptProjection): Record<string, unknown> {
  if (tokenCount(attempt.usage) > 0) return attempt.usage;
  return (attempt.agent?.progress.usage ?? {}) as unknown as Record<string, unknown>;
}

function failureText(failure: Record<string, unknown>): string | undefined {
  const value = failure.summary ?? failure.message ?? failure.code;
  return typeof value === "string" ? clean(value, 512) : undefined;
}

/** A finished private run without a live projection: its published report. */
function reportLines(report: PrivateRunReport, options: WorkflowReceiptOptions): string[] {
  const { theme, width } = options;
  const labels = report.agents.map(agent => {
    const lanes = [...agent.path.matchAll(/item:([^/]+)/gu)].map(match => match[1]!);
    return clean(lanes.length ? lanes.join(" › ") : agent.path, 64);
  });
  const labelWidth = Math.min(24, Math.max(0, ...labels.map(label => visibleWidth(label))));
  const rows: Array<string | [string, string]> = report.agents.map((agent, index) => {
    const state = statusPresentation(agent.status);
    const label = truncateToWidth(labels[index]!, labelWidth, "…");
    const tokens = agent.usage.inputTokens + agent.usage.cacheReadTokens + agent.usage.outputTokens;
    const meta = [agent.model ? shortModel(agent.model) : undefined, tokens ? `${compact(tokens)} tok` : undefined,
      agent.usage.cost ? money(agent.usage.cost) : undefined, formatWorkflowDuration(0, agent.usage.elapsedMs)]
      .filter(Boolean).join(" · ");
    return [`${INDENT}${paint(theme, state.color, state.glyph)} ${paint(theme, "text", label)}`, paint(theme, "dim", meta)];
  });
  if (report.agentOmittedCount) rows.push(`${INDENT}${paint(theme, "dim", `+ ${plural(report.agentOmittedCount, "more agent")}`)}`);
  return table(rows, width);
}

// ── result ───────────────────────────────────────────────────────────────

function resultValue(run: WorkflowRunProjection, held: JsonValue | undefined): JsonValue | undefined {
  if (held !== undefined) return held;
  const preview = run.privateExecution?.resultPreview;
  if (preview === undefined) return undefined;
  try { return JSON.parse(preview) as JsonValue; } catch { return preview; }
}

/** Authored output as fields. Keys are only labels; no field is special. */
export function renderResult(
  value: JsonValue,
  options: { width: number; expanded: boolean; theme?: WorkflowUiTheme },
): string[] {
  const shape: Shape = {
    textLines: options.expanded ? 12 : 3,
    listItems: options.expanded ? 12 : 3,
    fields: options.expanded ? 64 : 6,
    depth: options.expanded ? 3 : 1,
    ...(options.theme ? { theme: options.theme } : {}),
  };
  return valueLines(value, Math.max(8, options.width - INDENT.length), shape, 0).map(line => `${INDENT}${line}`);
}

interface Shape {
  textLines: number;
  listItems: number;
  fields: number;
  /** Nesting drawn as fields; deeper values become one-line summaries. */
  depth: number;
  theme?: WorkflowUiTheme;
}

function valueLines(value: JsonValue, width: number, shape: Shape, depth: number): string[] {
  const { theme } = shape;
  if (value === null) return [paint(theme, "dim", "none")];
  if (typeof value === "boolean") return [paint(theme, value ? "success" : "warning", value ? "yes" : "no")];
  if (typeof value === "number") return [paint(theme, "text", String(value))];
  if (typeof value === "string") {
    if (!value.trim()) return [paint(theme, "dim", "empty")];
    const text = clean(value, 16_384, true);
    const lines = (theme && looksLikeMarkdown(text) ? markdownLines(text, width) : undefined)
      ?? wrapLinked(text, width).map(line => paint(theme, "text", line));
    const head = lines.slice(0, shape.textLines);
    if (lines.length > shape.textLines) head.push(paint(theme, "dim", `… ${plural(lines.length - shape.textLines, "more line")}`));
    return head;
  }
  if (Array.isArray(value)) {
    if (!value.length) return [paint(theme, "dim", "none")];
    const out = [paint(theme, "muted", plural(value.length, "item"))];
    for (const item of value.slice(0, shape.listItems)) {
      const nested = item !== null && typeof item === "object" && depth + 1 < shape.depth
        ? valueLines(item, Math.max(4, width - 2), shape, depth + 1)
        : clip(wrap(summarize(item), Math.max(4, width - 2)), 2, Math.max(4, width - 2)).map(line => paint(theme, "text", line));
      nested.forEach((line, row) => out.push(`${paint(theme, "dim", row ? " " : "·")} ${line}`));
    }
    if (value.length > shape.listItems) out.push(paint(theme, "dim", `+ ${value.length - shape.listItems} more`));
    return out;
  }
  const entries = Object.entries(value);
  if (!entries.length) return [paint(theme, "dim", "empty")];
  if (depth >= shape.depth) return wrap(summarize(value), width).slice(0, shape.textLines).map(line => paint(theme, "text", line));
  const labels = entries.map(([key]) => humanizeKey(key));
  const labelWidth = Math.min(18, Math.max(...labels.map(label => visibleWidth(label))));
  const blank = " ".repeat(labelWidth + 2);
  const out: string[] = [];
  const shown = Math.min(entries.length, shape.fields);
  for (let index = 0; index < shown; index++) {
    const label = truncateToWidth(labels[index]!, labelWidth, "…");
    const gutter = `${paint(theme, "muted", label)}${" ".repeat(labelWidth - visibleWidth(label) + 2)}`;
    const body = valueLines(entries[index]![1], Math.max(8, width - blank.length), shape, depth + 1);
    body.forEach((line, row) => out.push(`${row ? blank : gutter}${line}`));
  }
  if (shown < entries.length) out.push(paint(theme, "dim", `+ ${plural(entries.length - shown, "more field")}`));
  return out;
}

/** At most `rows` lines; a cut ends in an ellipsis, never in a separator. */
function clip(lines: string[], rows: number, width: number): string[] {
  if (lines.length <= rows) return lines;
  const kept = lines.slice(0, rows);
  const last = kept[rows - 1]!.replace(/[\s·,;:]+$/u, "");
  kept[rows - 1] = truncateToWidth(`${last}…`, width);
  return kept;
}

/** One line for a nested value: its strings and numbers, in order. */
function summarize(value: JsonValue): string {
  if (value === null) return "none";
  if (typeof value !== "object") return clean(String(value), 2_048, true);
  if (Array.isArray(value)) return value.length ? `${value.map(summarize).slice(0, 4).join(", ")}${value.length > 4 ? ", …" : ""}` : "none";
  const parts: string[] = [];
  for (const [key, field] of Object.entries(value)) {
    if (field === null || (Array.isArray(field) && !field.length)) continue;
    if (typeof field === "object") {
      parts.push(Array.isArray(field) ? `${humanizeKey(key)}: ${field.length}` : summarize(field));
    } else parts.push(clean(String(field), 2_048, true));
    if (parts.length >= 4) break;
  }
  return parts.join(" · ") || "—";
}

function humanizeKey(key: string): string {
  return clean(key, 64).replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[-_]+/gu, " ").toLowerCase();
}

// ── footer ───────────────────────────────────────────────────────────────

function footerLine(
  run: WorkflowRunProjection,
  usage: RunUsage,
  tree: Tree,
  options: WorkflowReceiptOptions,
  treeShown: boolean,
): string | undefined {
  const { theme } = options;
  const parts: string[] = [];
  if (usage.inputTokens || usage.outputTokens) {
    parts.push(`${compact(usage.inputTokens)} in · ${compact(usage.outputTokens)} out`);
  }
  if (usage.requests) parts.push(plural(usage.requests, "request"));
  if (!options.expanded) {
    const more = !treeShown && tree.lines.length > 0 ? "steps" : tree.hidden > 0 ? "all steps" : undefined;
    if (more && options.expandHint) parts.push(`${options.expandHint} for ${more}`);
  }
  // Facets and expanded receipts are bounded summaries: name the drill-down.
  if (options.expanded || run.facets.length || run.projectionIssues.length) parts.push(`/flow open ${run.shortRunId}`);
  return parts.length ? `${INDENT}${paint(theme, "dim", parts.join(" · "))}` : undefined;
}

// ── usage ────────────────────────────────────────────────────────────────

interface RunUsage {
  agents: number;
  activeAgents: number;
  inputTokens: number;
  outputTokens: number;
  requests: number;
  cost: number;
}

function runUsage(run: WorkflowRunProjection): RunUsage {
  const report = run.privateExecution?.report;
  const agentAttempts = run.observability.attempts.filter(attempt => attempt.effect === "agent");
  const operations = new Set(agentAttempts.map(attempt => attempt.operationId));
  const activeAgents = new Set(agentAttempts.filter(attempt => attempt.status === "running").map(attempt => attempt.operationId)).size;
  let inputTokens = 0, outputTokens = 0, requests = 0, cost = 0;
  for (const attempt of run.observability.attempts) {
    const usage = liveUsage(attempt);
    inputTokens += numberField(usage, "inputTokens") + numberField(usage, "cacheReadTokens");
    outputTokens += numberField(usage, "outputTokens");
    requests += numberField(usage, "providerRequests");
    cost += numberField(usage, "cost");
  }
  // The report covers agents beyond the projected window but only settled
  // usage; live counters cover stopped attempts. Neither undercounts the other.
  if (report) {
    return {
      agents: Math.max(report.agents.length + report.agentOmittedCount, operations.size),
      activeAgents,
      inputTokens: Math.max(report.usage.inputTokens + report.usage.cacheReadTokens, inputTokens),
      outputTokens: Math.max(report.usage.outputTokens, outputTokens),
      requests: Math.max(report.usage.providerRequests, requests),
      cost: Math.max(report.usage.cost, cost),
    };
  }
  return { agents: operations.size, activeAgents, inputTokens, outputTokens, requests, cost };
}

export function tokenCount(usage: Record<string, unknown>): number {
  return numberField(usage, "inputTokens") + numberField(usage, "cacheReadTokens") + numberField(usage, "outputTokens");
}

export function numberField(value: Record<string, unknown> | undefined, key: string): number {
  const field = value?.[key];
  return typeof field === "number" && Number.isFinite(field) && field > 0 ? field : 0;
}

// ── text ─────────────────────────────────────────────────────────────────

export function shortModel(model: string): string {
  return clean(model.slice(model.lastIndexOf("/") + 1), 64);
}

export function compact(value: number): string {
  if (value < 1_000) return String(Math.round(value));
  if (value < 10_000) return `${(value / 1_000).toFixed(1)}k`;
  if (value < 1_000_000) return `${Math.round(value / 1_000)}k`;
  return `${(value / 1_000_000).toFixed(value < 10_000_000 ? 1 : 0)}M`;
}

export function money(value: number): string {
  if (value > 0 && value < 0.001) return "<$0.001";
  return value >= 1 ? `$${value.toFixed(2)}` : `$${value.toFixed(3)}`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function bold(theme: WorkflowUiTheme | undefined, text: string): string {
  return theme ? theme.bold(text) : text;
}

/** Safe single-line text; `keepBreaks` keeps paragraph breaks for wrapping. */
function clean(value: unknown, maximum: number, keepBreaks = false): string {
  const text = boundedWorkflowProjectionText(value, maximum);
  if (!keepBreaks) return sanitizeRenderedLine(text, maximum * 4);
  return text.split(/\r?\n/u).map(line => sanitizeRenderedLine(line, maximum * 4)).join("\n");
}

/** Markdown an agent wrote: lists, headings, emphasis, code, links. */
function looksLikeMarkdown(text: string): boolean {
  return /(^|\n)\s{0,3}([-*+] |\d+[.)] |#{1,6} |```|> )|\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)/u.test(text);
}

/** Pi's own Markdown renderer at `width`; undefined outside a live theme. */
function markdownLines(text: string, width: number): string[] | undefined {
  try {
    // render() returns Pi's cached array: trim a copy, never the cache.
    const rendered = new Markdown(text, 0, 0, getMarkdownTheme()).render(Math.max(8, width));
    let end = rendered.length;
    while (end && !visibleWidth(rendered[end - 1]!)) end--;
    return end ? rendered.slice(0, end) : undefined;
  } catch { return undefined; }
}

const URL_PATTERN = /^https?:\/\/[\x21-\x7e]+$/u;

/** Like `wrap`, but every piece of a URL, split or not, links to the whole URL
 * when the terminal forwards OSC 8. The visible text is unchanged. */
export function wrapLinked(text: string, width: number): string[] {
  const linking = (() => { try { return getCapabilities().hyperlinks; } catch { return false; } })();
  if (!linking || !/https?:\/\//u.test(text)) return wrap(text, width);
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "", used = 0;
    const flush = () => { out.push(line); line = ""; used = 0; };
    for (const word of paragraph.split(/\s+/u).filter(Boolean)) {
      const url = URL_PATTERN.test(word) ? word : undefined;
      let rest = word;
      if (used && used + 1 + visibleWidth(rest) > width) flush();
      if (used) { line += " "; used += 1; }
      while (rest) {
        const room = width - used;
        if (room <= 0) { flush(); continue; }
        const piece = visibleWidth(rest) <= room ? rest : truncateToWidth(rest, room, "");
        line += url ? hyperlink(piece, url) : piece;
        used += visibleWidth(piece);
        rest = rest.slice(piece.length);
        if (rest) flush();
      }
    }
    flush();
  }
  while (out.length > 1 && out.at(-1) === "") out.pop();
  return out;
}

/** Word wrap on unstyled text. Paragraph breaks survive; long words split. */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/u).filter(Boolean)) {
      if (!line) line = word;
      else if (visibleWidth(line) + 1 + visibleWidth(word) <= width) line += ` ${word}`;
      else { out.push(line); line = word; }
      while (visibleWidth(line) > width) {
        out.push(truncateToWidth(line, width, ""));
        line = line.slice(truncateToWidth(line, width, "").length);
      }
    }
    out.push(line);
  }
  while (out.length > 1 && out.at(-1) === "") out.pop();
  return out;
}

/** Two columns: the second starts after the widest first cell, never at the
 * terminal's far edge. A row that cannot fit keeps its label and cuts the rest. */
export function table(rows: ReadonlyArray<string | readonly [string, string]>, width: number): string[] {
  const cells = rows.filter((row): row is readonly [string, string] => typeof row !== "string");
  const rightWidest = Math.max(0, ...cells.map(([, right]) => visibleWidth(right)));
  const column = Math.min(Math.max(0, ...cells.map(([left]) => visibleWidth(left))) + 2, Math.max(16, width - rightWidest));
  return rows.map(row => {
    if (typeof row === "string") return row;
    const [left, right] = row;
    if (!right) return left;
    // Too narrow for the aligned column: the label wins, the facts are cut.
    if (visibleWidth(left) > column - 2) return fit(`${left}  ${right}`, width);
    return fit(`${left}${" ".repeat(column - visibleWidth(left))}${right}`, width);
  });
}

/** `left` and `right` on one line, right-aligned when both fit. */
export function columns(left: string, right: string, width: number): string {
  const leftWidth = visibleWidth(left), rightWidth = visibleWidth(right);
  if (!right) return fit(left, width);
  if (leftWidth + 2 + rightWidth <= width) return `${left}${" ".repeat(width - leftWidth - rightWidth)}${right}`;
  const room = width - rightWidth - 2;
  if (room >= 16) return `${truncateToWidth(left, room)}  ${right}`;
  return fit(left, width);
}

function fit(line: string, width: number): string {
  return truncateToWidth(sanitizeRenderedLine(line, 16_384, { preserveAnsi: true }), width);
}

export { humanizeWorkflowName };
