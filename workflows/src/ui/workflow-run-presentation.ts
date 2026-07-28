import type {
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type {
  WorkflowOperationProjection,
  WorkflowRunProjection,
  WorkflowStructureProjection,
} from "../projection/types.js";
import { boundedWorkflowProjectionText } from "../projection/run-projection.js";

export type WorkflowPresentationTheme = Pick<Theme, "fg" | "bold">;

export interface WorkflowRunSignal {
  run: WorkflowRunProjection;
  title: string;
  glyph: string;
  color: ThemeColor;
  headline: string;
  detail?: string;
  elapsed: string;
  requiresAttention: boolean;
  attentionAt: number;
}

/** Derive one bounded semantic signal shared by tool receipts and ambient UI. */
export function workflowRunSignal(
  run: WorkflowRunProjection,
  now = Date.now(),
): WorkflowRunSignal {
  const current = currentOperation(run);
  const structure = current ? enclosingStructure(run, current) : undefined;
  const interaction = run.humanInteractions.find(value => value.status === "waiting");
  const agentAttempts = run.observability.attempts
    .filter(attempt => attempt.agent && (
      attempt.status === "running" || attempt.status === "waiting"
    ))
    .sort((left, right) =>
      time(right.agent!.updatedAt) - time(left.agent!.updatedAt));
  const agent = agentAttempts[0]?.agent;
  const requiresAttention = run.status === "waiting"
    || run.status === "paused"
    || run.status === "failed"
    || run.attention.length > 0;

  let headline: string;
  if (interaction?.kind === "apply") headline = "approval needed";
  else if (interaction?.kind === "ask") headline = interaction.title
    ? `${clean(interaction.title, 192)} · response needed`
    : "response needed";
  else if (run.status === "paused") headline = current
    ? `paused · ${operationLabel(current)}`
    : "paused";
  else if (run.status === "waiting") headline = clean(
    run.attention[0]?.summary ?? (current ? operationLabel(current) : "waiting"),
    512,
  );
  else if (requiresAttention && run.attention[0]) {
    headline = clean(run.attention[0].summary, 512);
  }
  else if (run.status === "queued") headline = "queued";
  else if (run.status === "running") {
    headline = structure && current
      ? `${structureLabel(structure, current)}${structureProgress(structure)}`
      : current
        ? operationLabel(current)
        : "starting";
  } else headline = run.status;

  let detail: string | undefined;
  if (requiresAttention) {
    detail = candidateAttentionDetail(run)
      ?? distinct(run.attention[0]?.summary, headline);
  } else if (run.status === "running") {
    const parts: string[] = [];
    if (current && structure && operationLabel(current) !== structureLabel(structure, current)) {
      parts.push(operationLabel(current));
    }
    const progress = agentProgress(agent);
    if (progress) parts.push(progress);
    if (agentAttempts.length) {
      parts.push(`${agentAttempts.length} agent${agentAttempts.length === 1 ? "" : "s"}`);
    }
    if (agent?.progress.toolCount) {
      parts.push(`${agent.progress.toolCount} tool${agent.progress.toolCount === 1 ? "" : "s"}`);
    }
    detail = parts.length ? parts.join(" · ") : undefined;
  } else if (run.status === "completed") {
    const operations = operationCount(run);
    detail = operations
      ? `${operations} operation${operations === 1 ? "" : "s"}`
      : undefined;
  } else if (run.status === "failed") {
    detail = distinct(run.attention[0]?.summary, headline);
  }

  return {
    run,
    title: workflowDisplayName(run),
    ...statusPresentation(run.status, requiresAttention),
    headline,
    ...(detail ? { detail: clean(detail, 1_024) } : {}),
    elapsed: formatWorkflowDuration(
      run.startedAt ?? run.createdAt,
      run.endedAt ?? now,
    ),
    requiresAttention,
    attentionAt: interaction?.requestedAt
      ? time(interaction.requestedAt)
      : time(run.updatedAt),
  };
}

export function workflowDisplayName(
  run: Pick<WorkflowRunProjection, "title" | "workflowName" | "workflowId">,
): string {
  if (run.title) return clean(run.title, 192);
  return humanizeWorkflowName(
    run.workflowName
      || run.workflowId.slice(run.workflowId.lastIndexOf(":") + 1),
  );
}

export function humanizeWorkflowName(value: string): string {
  const local = value.slice(value.lastIndexOf(":") + 1);
  return clean(local, 192)
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[-_]+/gu, " ")
    .replace(/(^|\s)\S/gu, part => part.toUpperCase());
}

export function operationLabel(operation: WorkflowOperationProjection): string {
  return clean(
    operation.title
      ?? (operation.descriptor?.binding
        ? humanizeWorkflowName(operation.descriptor.binding)
        : humanizeWorkflowName(operation.kind)),
    256,
  );
}

export function formatWorkflowDuration(
  start: string | number,
  end: string | number,
): string {
  const started = typeof start === "number" ? start : Date.parse(start);
  const ended = typeof end === "number" ? end : Date.parse(end);
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return "—";
  const seconds = Math.max(0, Math.floor((ended - started) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes < 60) return `${minutes}m${remainder.toString().padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${(minutes % 60).toString().padStart(2, "0")}m`;
}

export function paint(
  theme: WorkflowPresentationTheme | undefined,
  color: ThemeColor,
  text: string,
): string {
  return theme ? theme.fg(color, text) : text;
}

export function emphasize(
  theme: WorkflowPresentationTheme | undefined,
  text: string,
): string {
  return theme ? theme.bold(theme.fg("text", text)) : text;
}

export function statusPresentation(
  status: WorkflowRunProjection["status"] | WorkflowOperationProjection["status"],
  requiresAttention = false,
): { glyph: string; color: ThemeColor } {
  if (requiresAttention) {
    if (status === "failed") return { glyph: "×", color: "error" };
    return status === "paused"
      ? { glyph: "‖", color: "warning" }
      : { glyph: "!", color: "warning" };
  }
  switch (status) {
    case "queued": return { glyph: "○", color: "dim" };
    case "running": return { glyph: "●", color: "accent" };
    case "waiting": return { glyph: "!", color: "warning" };
    case "paused": return { glyph: "‖", color: "warning" };
    case "completed": return { glyph: "✓", color: "success" };
    case "failed": return { glyph: "×", color: "error" };
    case "stopped":
    case "cancelled":
      return { glyph: "■", color: "muted" };
  }
}

function currentOperation(
  run: WorkflowRunProjection,
): WorkflowOperationProjection | undefined {
  const preferred = run.status === "waiting"
    ? ["waiting", "running"]
    : ["running", "waiting"];
  for (const status of preferred) {
    const operation = run.operations
      .filter(value => value.status === status)
      .sort((left, right) =>
        right.depth - left.depth
        || time(right.updatedAt) - time(left.updatedAt)
        || right.ordinal - left.ordinal)[0];
    if (operation) return operation;
  }
  return run.operations.at(-1);
}

function enclosingStructure(
  run: WorkflowRunProjection,
  operation: WorkflowOperationProjection,
): WorkflowStructureProjection | undefined {
  return run.structures
    .filter(structure =>
      structure.status === "running"
      && (
        structure.operationId === operation.operationId
        || structure.lanes.some(lane =>
          lane.scopeId === operation.scopeId
          || lane.operationIds.includes(operation.operationId))
      ))
    .sort((left, right) => {
      const leftDirect = left.operationId === operation.operationId ? 1 : 0;
      const rightDirect = right.operationId === operation.operationId ? 1 : 0;
      return leftDirect - rightDirect;
    })[0];
}

function structureLabel(
  structure: WorkflowStructureProjection,
  operation: WorkflowOperationProjection,
): string {
  return clean(structure.title ?? operationLabel(operation), 256);
}

function structureProgress(structure: WorkflowStructureProjection): string {
  if (!structure.lanes.length) return "";
  const settled = structure.lanes.filter(lane => lane.outcome !== "active").length;
  return ` ${settled}/${structure.lanes.length}`;
}

function agentProgress(
  agent: NonNullable<WorkflowRunProjection["observability"]["attempts"][number]["agent"]> | undefined,
): string | undefined {
  if (!agent) return undefined;
  const progress = agent.progress;
  const counter = progress.current !== undefined && progress.total !== undefined
    ? ` ${progress.current}/${progress.total}`
    : "";
  if (progress.message) return `${clean(progress.message, 512)}${counter}`;
  if (progress.currentTool) return `using ${clean(progress.currentTool, 128)}`;
  const activity = agent.recentActivity.at(-1)?.summary;
  return activity ? clean(activity, 512) : clean(agent.lastEventType.replaceAll("-", " "), 256);
}

function candidateAttentionDetail(
  run: WorkflowRunProjection,
): string | undefined {
  const candidate = run.candidates.find(value => value.state === "pending")
    ?? run.candidates.at(-1);
  if (!candidate) return undefined;
  const parts = [
    `${candidate.changedPathCount} changed path${candidate.changedPathCount === 1 ? "" : "s"}`,
  ];
  if (candidate.verification.length) {
    const passed = candidate.verification.filter(value => value.status === "passed").length;
    parts.push(passed === candidate.verification.length
      ? "checks passed"
      : `${passed}/${candidate.verification.length} checks passed`);
  }
  return parts.join(" · ");
}

function operationCount(run: WorkflowRunProjection): number {
  return Object.values(run.operationCounts)
    .reduce((total, count) => total + (count ?? 0), 0);
}

function distinct(value: string | undefined, other: string): string | undefined {
  if (!value) return undefined;
  const bounded = clean(value, 1_024);
  return bounded.toLocaleLowerCase() === other.toLocaleLowerCase()
    ? undefined
    : bounded;
}

function clean(value: unknown, maximum: number): string {
  return boundedWorkflowProjectionText(value, maximum);
}

function time(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
