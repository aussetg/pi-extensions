import type { Theme } from "@earendil-works/pi-coding-agent";
import type {
  WorkflowAttemptProjection,
  WorkflowOperationProjection,
  WorkflowRunProjection,
} from "../projection/types.js";
import type { JsonValue } from "../types.js";
import { boundedWorkflowProjectionText } from "../utils/projection-text.js";
import { sanitizeRenderedLine, truncateToWidth, visibleWidth } from "../utils/truncate.js";
import { COORDINATOR_TELEMETRY_LIMITS } from "../runtime/agent-progress-limits.js";
import {
  agentActivityText,
  formatWorkflowDuration,
  operationLabel,
  statusPresentation,
  workflowDisplayName,
} from "./workflow-run-presentation.js";
import {
  compact,
  latestAttempts,
  liveUsage,
  money,
  numberField,
  renderResult,
  renderWorkflowReceipt,
  shortModel,
  wrap,
  workflowReceiptTotals,
} from "./workflow-receipt.js";

/**
 * The console's run detail: a short header, then one of three bodies — the
 * run (receipt with its execution tree), its timeline, or one operation.
 * Pure: the component owns the cursor, the open operation and scrolling.
 */
export type ConsoleTheme = Pick<Theme, "fg" | "bg" | "bold">;

export interface ConsoleRunView {
  /** "run" shows the receipt; "timeline" the bars; an ID opens that operation. */
  body: "run" | "timeline" | { operationId: string };
  width: number;
  observedAt: string;
  theme: ConsoleTheme;
}

export interface ConsoleRunRender {
  lines: string[];
  /** Line of each selectable operation, in navigation order. */
  rows: Map<string, number>;
}

export function renderConsoleRun(run: WorkflowRunProjection, view: ConsoleRunView): ConsoleRunRender {
  const { width, theme } = view;
  const now = Date.parse(view.observedAt);
  const lines = header(run, view);
  const rows = new Map<string, number>();
  const body = view.body;
  if (typeof body === "object") {
    lines.push("", ...operationDetail(run, body.operationId, view));
  } else if (body === "timeline") {
    const base = lines.length + 1;
    const timeline = renderTimeline(run, view);
    lines.push("", ...timeline.lines);
    for (const [id, row] of timeline.rows) rows.set(id, base + row);
  } else {
    const local = new Map<string, number>();
    const receipt = renderWorkflowReceipt(run, {
      width, expanded: true, now, theme, header: false, operationRows: local,
    });
    // The receipt opens with a blank line when it has no attention block.
    const skip = receipt[0] === "" ? 1 : 0;
    const base = lines.length + 1 - skip;
    lines.push("", ...receipt.slice(skip));
    for (const [id, row] of local) rows.set(id, base + row);
  }
  return { lines: lines.map(line => truncateToWidth(line, width)), rows };
}

// ── header ───────────────────────────────────────────────────────────────

function header(run: WorkflowRunProjection, view: ConsoleRunView): string[] {
  const { width, theme } = view;
  const state = statusPresentation(run.status);
  const title = `${theme.fg(state.color, state.glyph)} ${theme.bold(theme.fg("text", workflowDisplayName(run)))}`;
  const status = theme.fg(state.color, run.status.toUpperCase());
  const lines = [spread(title, status, width)];
  for (const line of wrap(clean(run.description, 2_000), width).slice(0, 2)) lines.push(theme.fg("muted", line));
  const facts = [
    run.shortRunId,
    run.origin.kind === "schedule" ? "scheduled" : `${run.origin.authority} · ${run.origin.mode}`,
    workflowReceiptTotals(run, Date.parse(view.observedAt)),
    `updated ${age(run.updatedAt, view.observedAt)}`,
  ];
  lines.push(theme.fg("dim", facts.join(" · ")));
  const health = abnormalHealth(run, view.observedAt);
  if (health) lines.push(theme.fg(health.color, health.text));
  return lines;
}

/** Only what needs a look: a stale or vanished coordinator. */
function abnormalHealth(run: WorkflowRunProjection, observedAt: string): { text: string; color: "warning" | "error" } | undefined {
  const coordinator = run.observability.coordinator;
  if (!coordinator || run.privateExecution) return undefined;
  if (coordinator.state === "active") {
    const silence = Date.parse(observedAt) - Date.parse(coordinator.heartbeatAt);
    return silence > COORDINATOR_TELEMETRY_LIMITS.staleMs
      ? { text: `coordinator stale · last heartbeat ${age(coordinator.heartbeatAt, observedAt)}`, color: "warning" }
      : undefined;
  }
  return coordinator.state === "exited" ? { text: "coordinator exited before settlement", color: "error" } : undefined;
}

// ── timeline ─────────────────────────────────────────────────────────────

/** One bar per operation on the run's time axis, in tree order. */
export function renderTimeline(run: WorkflowRunProjection, view: Pick<ConsoleRunView, "width" | "observedAt" | "theme">): ConsoleRunRender {
  const { width, theme } = view;
  const now = Date.parse(view.observedAt);
  const order = new Map<string, number>();
  renderWorkflowReceipt(run, { width: Math.max(40, width), expanded: true, now, operationRows: order });
  const byId = new Map(run.operations.map(operation => [operation.operationId, operation]));
  const operations = [...order.keys()].flatMap(id => byId.get(id) ? [byId.get(id)!] : []);
  if (!operations.length) return { lines: [theme.fg("dim", "No operations yet.")], rows: new Map() };

  const start = Date.parse(run.startedAt ?? run.createdAt);
  const end = run.endedAt ? Date.parse(run.endedAt) : now;
  const span = Math.max(1_000, end - start);
  const labels = operations.map(operation =>
    `${"  ".repeat(Math.min(operation.depth, 4))}${operation.laneKey ? `${clean(operation.laneKey, 32)} · ` : ""}${operationLabel(operation)}`);
  const labelWidth = Math.min(28, Math.max(8, ...labels.map(label => visibleWidth(label))));
  const durationWidth = 7;
  const barWidth = Math.max(8, width - labelWidth - durationWidth - 3);
  const lines: string[] = [], rows = new Map<string, number>();
  operations.forEach((operation, index) => {
    const from = clampTime(Date.parse(operation.createdAt), start, end);
    const active = operation.status === "running" || operation.status === "waiting";
    const to = clampTime(operation.endedAt ? Date.parse(operation.endedAt) : active ? now : Date.parse(operation.updatedAt), start, end);
    const left = Math.min(barWidth - 1, Math.floor(((from - start) / span) * barWidth));
    const right = Math.max(left + 1, Math.min(barWidth, Math.ceil(((to - start) / span) * barWidth)));
    const state = statusPresentation(operation.status);
    const bar = `${" ".repeat(left)}${theme.fg(state.color, "█".repeat(right - left))}${" ".repeat(barWidth - right)}`;
    const label = truncateToWidth(labels[index]!, labelWidth);
    rows.set(operation.operationId, lines.length);
    lines.push(`${theme.fg(active ? "text" : "muted", label)}${" ".repeat(labelWidth - visibleWidth(label) + 1)}${bar} ${
      theme.fg("dim", formatWorkflowDuration(from, to).padStart(durationWidth - 1))}`);
  });
  const total = formatWorkflowDuration(start, end);
  lines.push(`${" ".repeat(labelWidth + 1)}${theme.fg("dim", `0s${" ".repeat(Math.max(1, barWidth - 2 - total.length))}${total}`)}`);
  return { lines, rows };
}

function clampTime(value: number, start: number, end: number): number {
  return Number.isFinite(value) ? Math.min(end, Math.max(start, value)) : start;
}

// ── one operation ────────────────────────────────────────────────────────

function operationDetail(run: WorkflowRunProjection, operationId: string, view: ConsoleRunView): string[] {
  const { width, theme } = view;
  const operation = run.operations.find(entry => entry.operationId === operationId);
  if (!operation) return [theme.fg("dim", "This operation is no longer in the run's window.")];
  const attempts = run.observability.attempts.filter(attempt => attempt.operationId === operationId)
    .sort((a, b) => a.number - b.number);
  const attempt = latestAttempts(attempts).get(operationId);
  const state = statusPresentation(operation.status);
  const lines: string[] = [
    spread(`${theme.fg(state.color, state.glyph)} ${theme.bold(theme.fg("text", `${operation.laneKey ? `${clean(operation.laneKey, 64)} · ` : ""}${operationLabel(operation)}`))}`,
      theme.fg(state.color, operation.status.toUpperCase()), width),
  ];
  const field = (label: string, value: string, color: Parameters<ConsoleTheme["fg"]>[0] = "text") => {
    const gutter = `${theme.fg("dim", label.padEnd(10))} `;
    wrap(value, Math.max(8, width - 11)).forEach((line, row) => lines.push(`${row ? " ".repeat(11) : gutter}${theme.fg(color, line)}`));
  };
  const descriptor = operation.descriptor;
  field("kind", [operation.kind, descriptor?.profile, descriptor?.access, descriptor?.network === "research" ? "web research" : undefined,
    descriptor?.effect].filter(Boolean).join(" · "));
  const agent = attempt?.agent;
  if (agent) {
    const progress = agent.progress;
    field("model", [agent.model ? shortModel(agent.model) : undefined, progress.modelTurn ? `turn ${progress.modelTurn}` : undefined,
      `${progress.toolCount} tool ${progress.toolCount === 1 ? "call" : "calls"}`, progress.retries ? `${progress.retries} retries` : undefined]
      .filter(Boolean).join(" · "));
    if (operation.status === "running") {
      const now = agentActivityText(agent);
      if (now) field("now", now, "accent");
    }
  }
  if (attempt) {
    const usage = liveUsage(attempt);
    const parts = [
      `${compact(numberField(usage, "inputTokens") + numberField(usage, "cacheReadTokens"))} in`,
      `${compact(numberField(usage, "outputTokens"))} out`,
      numberField(usage, "cost") ? money(numberField(usage, "cost")) : undefined,
      numberField(usage, "providerRequests") ? `${numberField(usage, "providerRequests")} requests` : undefined,
    ].filter(Boolean);
    field("usage", parts.join(" · "));
  }
  const ended = operation.endedAt ?? (state.glyph === "●" ? view.observedAt : operation.updatedAt);
  field("time", `started ${age(operation.createdAt, view.observedAt)} · ran ${formatWorkflowDuration(operation.createdAt, ended)}`);
  if (attempts.length > 1) field("attempts", attempts.map(entry => `${entry.number} ${entry.status}`).join(" · "));
  const structure = run.structures.find(entry => entry.operationId === operationId);
  if (structure) {
    field("lanes", structure.lanes.map(lane => `${clean(lane.key, 64)} ${lane.outcome}`).join(" · ") || "none");
  }
  const progress = run.observability.effectProgress.find(entry => entry.operationId === operationId);
  if (progress) {
    field("progress", `${progress.message ? clean(progress.message, 512) : "working"}${
      progress.total ? ` · ${progress.current ?? 0}/${progress.total}` : ""}`);
  }
  if (agent?.recentActivity.length) {
    lines.push("", theme.fg("accent", theme.bold("ACTIVITY")));
    if (agent.activityOmittedCount) lines.push(theme.fg("dim", `  … ${agent.activityOmittedCount} earlier`));
    for (const activity of agent.recentActivity) {
      lines.push(`  ${theme.fg("dim", age(activity.at, view.observedAt).padEnd(12))}${theme.fg("muted", clean(activity.summary, 512))}`);
    }
  }
  if (operation.handoff) {
    lines.push("", theme.fg("accent", theme.bold("HANDOFF")));
    for (const line of wrap(clean(operation.handoff, 600, true), Math.max(8, width - 2))) lines.push(`  ${theme.fg("text", line)}`);
  }
  if (operation.failure) {
    lines.push("", theme.fg("error", theme.bold("FAILURE")));
    lines.push(...renderResult(operation.failure as JsonValue, { width, expanded: true, theme }));
  }
  return lines;
}

// ── result as chat text ──────────────────────────────────────────────────

/** Plain text of a run's result, for the editor. Undefined without one. */
export function consoleResultText(run: WorkflowRunProjection): string | undefined {
  const preview = run.privateExecution?.resultPreview;
  if (preview === undefined) return undefined;
  let value: JsonValue;
  try { value = JSON.parse(preview) as JsonValue; } catch { value = preview; }
  const body = renderResult(value, { width: 100, expanded: true }).map(line => line.trimEnd()).join("\n");
  return `Workflow result (${workflowDisplayName(run)} · ${run.shortRunId}):\n${body}\n`;
}

// ── text ─────────────────────────────────────────────────────────────────

function spread(left: string, right: string, width: number): string {
  const gap = width - visibleWidth(left) - visibleWidth(right);
  return gap >= 1 ? `${left}${" ".repeat(gap)}${right}` : truncateToWidth(left, width);
}

function age(at: string, observedAt: string): string {
  return `${formatWorkflowDuration(at, observedAt)} ago`;
}

function clean(value: unknown, maximum: number, keepBreaks = false): string {
  const text = boundedWorkflowProjectionText(value, maximum);
  if (!keepBreaks) return sanitizeRenderedLine(text, maximum * 4);
  return text.split(/\r?\n/u).map(line => sanitizeRenderedLine(line, maximum * 4)).join("\n");
}

export type { WorkflowAttemptProjection, WorkflowOperationProjection };
