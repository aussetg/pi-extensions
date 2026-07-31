import type { WorkflowRunProjection } from "../projection/types.js";
import {
  emphasize,
  paint,
  workflowRunSignal,
  type WorkflowPresentationTheme,
} from "./workflow-run-presentation.js";

export interface FlowUiContextLike {
  mode?: "tui" | "rpc" | "json" | "print";
  hasUI?: boolean;
  ui?: any;
}

const REMOVE_FROM_AMBIENT = new Set(["completed", "stopped"]);

/** Compact footer state for detached active runs and human attention. */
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

function observedAt(run: WorkflowRunProjection): number {
  const value = Date.parse(run.updatedAt);
  return Number.isFinite(value) ? value : Date.now();
}
