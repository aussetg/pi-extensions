import type { WorkflowRunProjection } from "../projection/types.js";
import {
  emphasize,
  paint,
  workflowRunSignal,
  type WorkflowPresentationTheme,
  type WorkflowRunSignal,
} from "./workflow-run-presentation.js";
import {
  sanitizeRenderedLine,
  truncateToWidth,
} from "../utils/truncate.js";

export interface FlowUiContextLike {
  mode?: "tui" | "rpc" | "json" | "print";
  hasUI?: boolean;
  ui?: any;
}

const REMOVE_FROM_AMBIENT = new Set(["completed", "stopped"]);
const MAX_AMBIENT_ROWS = 2;

/** Presentation-only alarm strip for detached active runs and human attention. */
export class FlowUiController {
  private context?: FlowUiContextLike;
  private readonly active = new Map<string, WorkflowRunProjection>();
  private readonly toolOwned = new Set<string>();
  private identity?: string;

  bind(ctx: FlowUiContextLike, identity: { sessionId?: string; projectId?: string } = {}): void {
    const nextIdentity = `${identity.sessionId ?? ""}\u0000${identity.projectId ?? ""}`;
    if (this.context && this.identity !== undefined && this.identity !== nextIdentity) {
      this.clearPresentation(this.context);
      this.active.clear();
      this.toolOwned.clear();
    }
    this.context = ctx;
    this.identity = nextIdentity;
    this.render();
  }

  updateRunCandidate(runId: string, projection: WorkflowRunProjection): void {
    if (REMOVE_FROM_AMBIENT.has(projection.status)) {
      this.active.delete(runId);
      this.toolOwned.delete(runId);
    }
    else this.active.set(runId, structuredClone(projection));
    this.render();
  }

  /** Suppress a run while its actively awaited tool card owns live presentation. */
  claimToolRun(runId: string): void {
    this.toolOwned.add(runId);
    this.render();
  }

  /** Hand a settled, waiting, or failed tool run back to the ambient alarm strip. */
  releaseToolRun(runId: string): void {
    this.toolOwned.delete(runId);
    this.render();
  }

  clear(ctx: FlowUiContextLike): void {
    this.active.clear();
    this.toolOwned.clear();
    this.clearPresentation(ctx);
    this.context = undefined;
    this.identity = undefined;
  }

  private render(): void {
    const ctx = this.context;
    if (!ctx?.hasUI || (ctx.mode !== undefined && ctx.mode !== "tui")) return;
    const runs = selectWorkflowAmbientRuns(
      [...this.active.values()].filter(run => !this.toolOwned.has(run.runId)),
    );
    if (!runs.length) {
      this.clearPresentation(ctx);
      return;
    }
    ctx.ui?.setStatus?.(
      "flow",
      renderWorkflowAmbientStatus(runs, ctx.ui?.theme),
    );
    const snapshot = runs.map(run => structuredClone(run));
    ctx.ui?.setWidget?.(
      "flow",
      (_tui: unknown, theme: WorkflowPresentationTheme) =>
        new WorkflowAmbientComponent(snapshot, theme),
      { placement: "aboveEditor" },
    );
  }

  private clearPresentation(ctx: FlowUiContextLike): void {
    ctx.ui?.setStatus?.("flow", undefined);
    ctx.ui?.setWidget?.("flow", undefined);
  }
}

/** Human attention first (oldest first), then newest active work. */
export function selectWorkflowAmbientRuns(
  runs: readonly WorkflowRunProjection[],
): WorkflowRunProjection[] {
  return [...runs].sort((left, right) => {
    const leftSignal = workflowRunSignal(left, observedAt(left));
    const rightSignal = workflowRunSignal(right, observedAt(right));
    if (leftSignal.requiresAttention !== rightSignal.requiresAttention) {
      return leftSignal.requiresAttention ? -1 : 1;
    }
    if (leftSignal.requiresAttention) {
      return leftSignal.attentionAt - rightSignal.attentionAt
        || left.runId.localeCompare(right.runId);
    }
    return observedAt(right) - observedAt(left)
      || left.runId.localeCompare(right.runId);
  });
}

export function renderWorkflowAmbientStatus(
  runs: readonly WorkflowRunProjection[],
  theme?: WorkflowPresentationTheme,
): string | undefined {
  if (!runs.length) return undefined;
  const signals = runs.map(run => workflowRunSignal(run, observedAt(run)));
  const attention = signals.filter(signal => signal.requiresAttention).length;
  const active = signals.length - attention;
  const parts = [emphasize(theme, "workflow")];
  if (active) parts.push(paint(theme, "accent", `●${active}`));
  if (attention) parts.push(paint(theme, "warning", `!${attention}`));
  return parts.join(" ");
}

export function renderWorkflowAmbientRows(
  runs: readonly WorkflowRunProjection[],
  options: {
    width: number;
    now?: number;
    theme?: WorkflowPresentationTheme;
  },
): string[] {
  const width = Math.max(1, Math.trunc(options.width));
  if (!runs.length) return [];
  const sorted = selectWorkflowAmbientRuns(runs);
  const selected = sorted.slice(0, MAX_AMBIENT_ROWS);
  const signals = selected.map(run =>
    workflowRunSignal(run, options.now ?? observedAt(run)));
  const prefix = width < 28 ? "wf " : "workflow  ";
  const continuation = " ".repeat(prefix.length);
  let lines: string[];

  if (signals.length === 1) {
    lines = [ambientSignalLine(signals[0]!, prefix, options.theme)];
    if (signals[0]!.detail) {
      lines.push(`${continuation}${paint(options.theme, "muted", signals[0]!.detail!)}`);
    }
  } else {
    lines = signals.map((signal, index) =>
      ambientSignalLine(
        signal,
        index === 0 ? prefix : continuation,
        options.theme,
      ));
  }

  const omitted = sorted.length - selected.length;
  if (omitted > 0 && lines.length) {
    lines[lines.length - 1] += paint(options.theme, "dim", ` · +${omitted} more`);
  }
  return lines.slice(0, MAX_AMBIENT_ROWS).map(line => truncateToWidth(
    sanitizeRenderedLine(line, 16_384, { preserveAnsi: true }),
    width,
  ));
}

function ambientSignalLine(
  signal: WorkflowRunSignal,
  prefix: string,
  theme?: WorkflowPresentationTheme,
): string {
  return `${paint(theme, "dim", prefix)}${
    paint(theme, signal.color, signal.glyph)
  } ${emphasize(theme, signal.title)} · ${
    paint(theme, "dim", signal.run.shortRunId)
  } · ${paint(
    theme,
    signal.requiresAttention ? "warning" : "text",
    signal.headline,
  )} · ${paint(theme, "dim", signal.elapsed)}`;
}

function observedAt(run: WorkflowRunProjection): number {
  const value = Date.parse(run.updatedAt);
  return Number.isFinite(value) ? value : Date.now();
}

class WorkflowAmbientComponent {
  constructor(
    private readonly runs: readonly WorkflowRunProjection[],
    private readonly theme: WorkflowPresentationTheme,
  ) {}

  render(width: number): string[] {
    return renderWorkflowAmbientRows(this.runs, {
      width,
      now: Date.now(),
      theme: this.theme,
    });
  }

  invalidate(): void {}
}
