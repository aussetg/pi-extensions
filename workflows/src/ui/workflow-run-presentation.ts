import type {
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type {
  WorkflowOperationProjection,
  WorkflowPresentationGroupProjection,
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
  const presentation = activePresentation(run);
  const interaction = run.humanInteractions.find(value => value.status === "waiting");
  let activeAgentCount = 0;
  let agent: NonNullable<WorkflowRunProjection["observability"]["attempts"][number]["agent"]>
    | undefined;
  let agentUpdatedAt = Number.NEGATIVE_INFINITY;
  for (const attempt of run.observability.attempts) {
    if (!attempt.agent
      || (attempt.status !== "running" && attempt.status !== "waiting")) {
      continue;
    }
    activeAgentCount++;
    const updatedAt = time(attempt.agent.updatedAt);
    if (!agent || updatedAt > agentUpdatedAt) {
      agent = attempt.agent;
      agentUpdatedAt = updatedAt;
    }
  }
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
    headline = presentation
      ? `${presentationLabel(presentation)}${presentationProgress(presentation)}`
      : structure && current
      ? `${structureLabel(structure, current)}${structureProgress(structure)}`
      : current
        ? operationLabel(current)
        : "starting";
  } else headline = run.status;

  let detail: string | undefined;
  if (interaction?.kind === "apply") {
    detail = [candidateAttentionDetail(run), "/flow to review"]
      .filter((value): value is string => Boolean(value))
      .join(" · ");
  } else if (requiresAttention) {
    detail = candidateAttentionDetail(run)
      ?? distinct(run.attention[0]?.summary, headline);
  } else if (run.status === "running") {
    const parts: string[] = [];
    const item = presentation?.items.find(value => value.status === "active");
    if (item) {
      parts.push(clean(item.label, 512));
    } else if (current && structure && operationLabel(current) !== structureLabel(structure, current)) {
      parts.push(operationLabel(current));
    }
    const progress = agentProgress(agent);
    if (progress) parts.push(progress);
    if (activeAgentCount) {
      parts.push(`${activeAgentCount} agent${activeAgentCount === 1 ? "" : "s"}`);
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

export function activeWorkflowPresentation(
  run: WorkflowRunProjection,
): WorkflowPresentationGroupProjection | undefined {
  return activePresentation(run);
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
  let running: WorkflowOperationProjection | undefined;
  let waiting: WorkflowOperationProjection | undefined;
  for (const operation of run.operations) {
    if (operation.status === "running"
      && (!running || operationRanksAfter(operation, running))) {
      running = operation;
    }
    else if (operation.status === "waiting"
      && (!waiting || operationRanksAfter(operation, waiting))) {
      waiting = operation;
    }
  }
  return run.status === "waiting"
    ? waiting ?? running ?? run.operations.at(-1)
    : running ?? waiting ?? run.operations.at(-1);
}

function operationRanksAfter(
  candidate: WorkflowOperationProjection,
  current: WorkflowOperationProjection,
): boolean {
  if (candidate.depth !== current.depth) return candidate.depth > current.depth;
  const candidateUpdatedAt = time(candidate.updatedAt);
  const currentUpdatedAt = time(current.updatedAt);
  return candidateUpdatedAt > currentUpdatedAt
    || (
      candidateUpdatedAt === currentUpdatedAt
      && candidate.ordinal > current.ordinal
    );
}

function enclosingStructure(
  run: WorkflowRunProjection,
  operation: WorkflowOperationProjection,
): WorkflowStructureProjection | undefined {
  let direct: WorkflowStructureProjection | undefined;
  for (const structure of run.structures) {
    if (structure.status !== "running") continue;
    if (structure.operationId === operation.operationId) {
      direct ??= structure;
      continue;
    }
    for (const lane of structure.lanes) {
      if (lane.scopeId === operation.scopeId
        || lane.operationIds.includes(operation.operationId)) {
        return structure;
      }
    }
  }
  return direct;
}

function structureLabel(
  structure: WorkflowStructureProjection,
  operation: WorkflowOperationProjection,
): string {
  return clean(structure.title ?? operationLabel(operation), 256);
}

function structureProgress(structure: WorkflowStructureProjection): string {
  if (!structure.lanes.length) return "";
  let settled = 0;
  for (const lane of structure.lanes) {
    if (lane.outcome !== "active") settled++;
  }
  return ` ${settled}/${structure.lanes.length}`;
}

function activePresentation(
  run: WorkflowRunProjection,
): WorkflowPresentationGroupProjection | undefined {
  let selected: WorkflowPresentationGroupProjection | undefined;
  for (const presentation of run.presentations) {
    if (presentation.status !== "active") continue;
    if (!selected || time(presentation.updatedAt) >= time(selected.updatedAt)) {
      selected = presentation;
    }
  }
  return selected;
}

function presentationLabel(
  presentation: WorkflowPresentationGroupProjection,
): string {
  return clean(presentation.title ?? "Plan", 256);
}

function presentationProgress(
  presentation: WorkflowPresentationGroupProjection,
): string {
  return presentation.totalCount
    ? ` ${presentation.settledCount}/${presentation.totalCount}`
    : " 0/0";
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
    let passed = 0;
    for (const verification of candidate.verification) {
      if (verification.status === "passed") passed++;
    }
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
