import type { Theme } from "@earendil-works/pi-coding-agent";
import type { JsonObject } from "../types.js";
import type { WorkflowRunProjection } from "../projection/types.js";
import { boundedWorkflowProjectionText } from "../projection/run-projection.js";
import {
  sanitizeRenderedLine,
  truncateToWidth,
} from "../utils/truncate.js";
import { StaticTextComponent, type ComponentLike } from "./simple-components.js";
import type { FlowToolResultDetails } from "./flow-protocol.js";
import {
  emphasize,
  humanizeWorkflowName,
  operationLabel,
  paint,
  statusPresentation,
  workflowRunSignal,
  type WorkflowPresentationTheme,
} from "./workflow-run-presentation.js";

export type { FlowToolResultDetails } from "./flow-protocol.js";
export interface NamedWorkflowToolInput { name: string; args: JsonObject; mode?: "await" | "async"; }
export interface FlowToolRenderOptions { expanded?: boolean; isPartial?: boolean; isError?: boolean; }

export function renderNamedWorkflowCall(
  args: Partial<NamedWorkflowToolInput>,
  theme?: Pick<Theme, "fg">,
): ComponentLike {
  const name = humanizeWorkflowName(safe(args.name ?? "workflow", 192));
  const mode = args.mode === "async" ? "background" : "follow";
  const label = theme?.fg("toolTitle", "workflow") ?? "workflow";
  const detail = theme?.fg("dim", `${name} · ${mode}`) ?? `${name} · ${mode}`;
  return new StaticTextComponent(`${label} ${detail}`, { preserveAnsi: true });
}

export function renderNamedWorkflowResult(
  result: { details?: FlowToolResultDetails; content?: Array<{ type: string; text?: string }> },
  options: FlowToolRenderOptions = {},
  theme?: Theme,
  _context?: unknown,
): ComponentLike {
  const projection = result.details?.projection;
  if (projection) return new WorkflowReceiptComponent(projection, options, theme);
  const text = safe(
    result.content?.find(entry => entry.type === "text")?.text
      ?? result.details?.error?.message
      ?? "workflow result unavailable",
    2_048,
  );
  return new StaticTextComponent(text);
}

export function renderWorkflowToolText(
  projection: WorkflowRunProjection,
  options: FlowToolRenderOptions = {},
  width = 100,
  theme?: WorkflowPresentationTheme,
  now = Date.now(),
): readonly string[] {
  const signal = workflowRunSignal(projection, now);
  const lines = [
    `${paint(theme, signal.color, signal.glyph)} ${
      emphasize(theme, signal.title)
    } · ${paint(theme, "dim", projection.shortRunId)} · ${
      paint(theme, signal.requiresAttention ? "warning" : "text", signal.headline)
    } · ${paint(theme, "dim", signal.elapsed)}`,
  ];
  if (signal.detail) lines.push(`  ${paint(theme, "muted", signal.detail)}`);

  if (options.expanded) {
    for (const operation of projection.operations.slice(-6)) {
      const state = statusPresentation(operation.status);
      const indent = "  ".repeat(Math.min(operation.depth + 1, 5));
      const lane = operation.laneKey ? `${safe(operation.laneKey, 128)} · ` : "";
      lines.push(
        `${indent}${paint(theme, state.color, state.glyph)} ${
          paint(theme, "text", `${lane}${operationLabel(operation)}`)
        } · ${paint(theme, "dim", operation.status)}${
          operation.replay ? ` · ${paint(theme, "accent", "replayed")}` : ""
        }`,
      );
    }
    if (projection.operationOmittedCount) {
      lines.push(paint(theme, "dim", `  … ${projection.operationOmittedCount} operations omitted`));
    }
    lines.push(paint(
      theme,
      "dim",
      `  evidence · r${projection.revision} · /flow open ${projection.shortRunId}`,
    ));
  }
  return Object.freeze(lines.slice(0, 12).map(line => truncateToWidth(
    sanitizeRenderedLine(line, 16_384, { preserveAnsi: true }),
    Math.max(1, width),
  )));
}

function safe(value: unknown, maximum = 512): string { return boundedWorkflowProjectionText(value, maximum); }

class WorkflowReceiptComponent implements ComponentLike {
  constructor(
    private readonly projection: WorkflowRunProjection,
    private readonly options: FlowToolRenderOptions,
    private readonly theme?: WorkflowPresentationTheme,
  ) {}

  render(width: number): string[] {
    return [...renderWorkflowToolText(
      this.projection,
      this.options,
      width,
      this.theme,
    )];
  }

  invalidate(): void {}
}
