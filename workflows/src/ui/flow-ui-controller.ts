import type { WorkflowAmbientRun } from "../runtime/named-workflow-types.js";
import {
  emphasize,
  paint,
  statusPresentation,
  workflowDisplayFacet,
  workflowRunSignal,
  type WorkflowUiTheme,
} from "./workflow-run-presentation.js";
import { renderWorkflowFacet } from "./workflow-facet-renderer.js";
import { truncateToWidth } from "../utils/truncate.js";

export interface FlowUiContextLike {
  mode?: "tui" | "rpc" | "json" | "print";
  hasUI?: boolean;
  ui?: any;
}

const REMOVE_FROM_AMBIENT = new Set(["completed", "failed", "stopped"]);
const AMBIENT_WIDGET_RUN_LIMIT = 3;

/** Compact footer state for detached active runs and human attention. */
export class FlowUiController {
  private context?: FlowUiContextLike;
  private readonly active = new Map<string, WorkflowAmbientRun>();
  private readonly observedRevisions = new Map<string, number>();
  private readonly toolOwned = new Set<string>();
  private identity?: string;

  bind(ctx: FlowUiContextLike, identity: { sessionId?: string; projectId?: string } = {}): void {
    const nextIdentity = `${identity.sessionId ?? ""}\u0000${identity.projectId ?? ""}`;
    if (this.context && this.identity !== undefined && this.identity !== nextIdentity) {
      this.clearPresentation(this.context);
      this.active.clear();
      this.observedRevisions.clear();
      this.toolOwned.clear();
    }
    this.context = ctx;
    this.identity = nextIdentity;
    this.render();
  }

  updateRunCandidate(run: WorkflowAmbientRun): void {
    const observed = this.observedRevisions.get(run.runId);
    if (observed !== undefined && run.revision < observed) return;
    if (
      observed === run.revision
      && this.active.get(run.runId)?.projection
      && !run.projection
    ) return;
    this.observedRevisions.set(run.runId, run.revision);
    if (REMOVE_FROM_AMBIENT.has(run.status)) {
      this.active.delete(run.runId);
      this.toolOwned.delete(run.runId);
    }
    else this.active.set(run.runId, structuredClone(run));
    this.render();
  }

  /** Suppress a run while its actively awaited tool card owns live presentation. */
  claimToolRun(runId: string): void {
    this.toolOwned.add(runId);
    this.render();
  }

  /** Hand a waiting tool run back to the ambient live surface. */
  releaseToolRun(runId: string): void {
    this.toolOwned.delete(runId);
    this.render();
  }

  clear(ctx: FlowUiContextLike): void {
    this.active.clear();
    this.observedRevisions.clear();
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
    ctx.ui?.setWidget?.(
      "flow",
      (_tui: unknown, theme: WorkflowUiTheme) => ({
        render: (width: number) =>
          renderWorkflowAmbientWidget(runs, width, theme),
        invalidate() {},
      }),
      { placement: "belowEditor" },
    );
  }

  private clearPresentation(ctx: FlowUiContextLike): void {
    ctx.ui?.setStatus?.("flow", undefined);
    ctx.ui?.setWidget?.("flow", undefined);
  }
}

/** Human attention first (oldest first), then newest active work. */
export function selectWorkflowAmbientRuns(
  runs: readonly WorkflowAmbientRun[],
): WorkflowAmbientRun[] {
  return [...runs].sort((left, right) => {
    if (left.requiresAttention !== right.requiresAttention) {
      return left.requiresAttention ? -1 : 1;
    }
    if (left.requiresAttention) {
      return observedAt(left) - observedAt(right)
        || left.runId.localeCompare(right.runId);
    }
    return observedAt(right) - observedAt(left)
      || left.runId.localeCompare(right.runId);
  });
}

export function renderWorkflowAmbientStatus(
  runs: readonly WorkflowAmbientRun[],
  theme?: WorkflowUiTheme,
): string | undefined {
  if (!runs.length) return undefined;
  const attention = runs.filter(run => run.requiresAttention).length;
  const active = runs.length - attention;
  const parts = [emphasize(theme, "workflow")];
  if (active) parts.push(paint(theme, "accent", `●${active}`));
  if (attention) parts.push(paint(theme, "warning", `!${attention}`));
  return parts.join(" ");
}

/** Stable live surface for detached runs; terminal outcomes use notifications. */
export function renderWorkflowAmbientWidget(
  runs: readonly WorkflowAmbientRun[],
  width: number,
  theme?: WorkflowUiTheme,
): string[] {
  const safeWidth = Math.max(1, Math.trunc(width));
  const selected = selectWorkflowAmbientRuns(runs)
    .slice(0, AMBIENT_WIDGET_RUN_LIMIT);
  const lines: string[] = [];
  for (const run of selected) {
    const projection = run.projection;
    if (!projection) {
      const state = statusPresentation(run.status, run.requiresAttention);
      lines.push(truncateToWidth(
        `${paint(theme, state.color, state.glyph)} ${
          emphasize(theme, "Workflow")
        } · ${paint(theme, "dim", shortRunId(run.runId))} · ${
          paint(theme, state.color, run.status)
        }`,
        safeWidth,
      ));
      continue;
    }
    const signal = workflowRunSignal(projection);
    lines.push(truncateToWidth(
      `${paint(theme, signal.color, signal.glyph)} ${
        emphasize(theme, signal.title)
      } · ${paint(theme, "dim", projection.shortRunId)} · ${
        paint(
          theme,
          signal.requiresAttention ? "warning" : "text",
          signal.headline,
        )
      }`,
      safeWidth,
    ));
    const facet = workflowDisplayFacet(projection, signal.facet);
    const semantic = facet
      ? renderWorkflowFacet(facet, {
          width: Math.max(1, safeWidth - 2),
          density: "headline",
          lineBudget: 1,
          theme,
        })[0]
      : undefined;
    const detail = semantic ?? signal.detail;
    if (detail) {
      lines.push(truncateToWidth(`  ${detail}`, safeWidth));
    }
  }
  if (runs.length > selected.length) {
    lines.push(truncateToWidth(
      paint(
        theme,
        "dim",
        `… ${runs.length - selected.length} more workflow run${
          runs.length - selected.length === 1 ? "" : "s"
        }`,
      ),
      safeWidth,
    ));
  }
  return lines;
}

function shortRunId(runId: string): string {
  return runId.replace(/^flow_/u, "").slice(0, 8);
}

function observedAt(run: WorkflowAmbientRun): number {
  const value = Date.parse(run.updatedAt);
  return Number.isFinite(value) ? value : Date.now();
}
