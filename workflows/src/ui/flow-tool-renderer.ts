import type { Theme } from "@earendil-works/pi-coding-agent";
import type { JsonObject } from "../types.js";
import type { WorkflowRunProjection } from "../projection/types.js";
import { boundedWorkflowProjectionText } from "../projection/run-projection.js";
import {
  sanitizeRenderedLine,
  truncateToWidth,
} from "../utils/truncate.js";
import {
  compileLineBackground,
  StaticTextComponent,
  type ComponentLike,
  type StaticTextOptions,
} from "./simple-components.js";
import type { FlowToolResultDetails } from "./flow-protocol.js";
import {
  activeWorkflowPresentation,
  emphasize,
  formatWorkflowDuration,
  humanizeWorkflowName,
  operationLabel,
  paint,
  statusPresentation,
  workflowRunSignal,
  type WorkflowPresentationTheme,
  type WorkflowRunSignal,
} from "./workflow-run-presentation.js";

export type { FlowToolResultDetails } from "./flow-protocol.js";
export interface NamedWorkflowToolInput { name: string; args: JsonObject; mode?: "await" | "async"; }
export interface FlowToolRenderOptions { expanded?: boolean; isPartial?: boolean; isError?: boolean; }
export interface FlowToolRenderContext {
  isPartial?: boolean;
  isError?: boolean;
  lastComponent?: ComponentLike;
}

export function renderNamedWorkflowCall(
  args: Partial<NamedWorkflowToolInput>,
  theme?: Pick<Theme, "fg" | "bg">,
  context?: FlowToolRenderContext,
): ComponentLike {
  const component = context?.lastComponent instanceof WorkflowCallComponent
    ? context.lastComponent
    : new WorkflowCallComponent();
  component.update(args, theme, toolShellState(context));
  return component;
}

export function renderNamedWorkflowResult(
  result: { details?: FlowToolResultDetails; content?: Array<{ type: string; text?: string }> },
  options: FlowToolRenderOptions = {},
  theme?: Theme,
  context?: FlowToolRenderContext,
): ComponentLike {
  const projection = result.details?.projection;
  if (projection) {
    const component = context?.lastComponent instanceof WorkflowReceiptComponent
      ? context.lastComponent
      : new WorkflowReceiptComponent();
    component.update(
      projection,
      options,
      theme,
      toolShellState(context, options),
    );
    return component;
  }
  const text = safe(
    result.content?.find(entry => entry.type === "text")?.text
      ?? result.details?.error?.message
      ?? "workflow result unavailable",
    2_048,
  );
  const component = context?.lastComponent instanceof WorkflowFallbackComponent
    ? context.lastComponent
    : new WorkflowFallbackComponent();
  component.update(text, theme, toolShellState(context, options));
  return component;
}

export function renderWorkflowToolText(
  projection: WorkflowRunProjection,
  options: FlowToolRenderOptions = {},
  width = 100,
  theme?: WorkflowPresentationTheme,
  now = Date.now(),
): readonly string[] {
  const model = workflowToolDisplayModel(projection, options, now);
  return styleWorkflowToolModel(model, theme).map(line => truncateToWidth(
    line,
    Math.max(1, width),
  ));
}

function workflowToolDisplayModel(
  projection: WorkflowRunProjection,
  options: FlowToolRenderOptions,
  now: number,
): WorkflowToolDisplayModel {
  const operations: WorkflowToolOperationLine[] = [];
  const activePresentation = activeWorkflowPresentation(projection);
  const presentation = activePresentation
    ?? (["completed", "failed", "stopped"].includes(projection.status)
      ? projection.presentations.at(-1)
      : undefined);
  const presentationLines: WorkflowToolPresentationLine[] = presentation
    ? presentation.items.map(item => ({
        state: presentationItemState(item.status),
        label: item.key === item.label
          ? safe(item.label, 512)
          : `${safe(item.key, 64)} · ${safe(item.label, 512)}`,
        status: item.status,
      }))
    : [];
  const presentationOmittedCount = presentation
    ? presentation.omittedBefore + presentation.omittedAfter
    : 0;
  if (options.expanded && !presentation) {
    const first = Math.max(0, projection.operations.length - 6);
    for (let index = first; index < projection.operations.length; index++) {
      const operation = projection.operations[index]!;
      operations.push({
        indent: "  ".repeat(Math.min(operation.depth + 1, 5)),
        state: statusPresentation(operation.status),
        label: `${operation.laneKey ? `${safe(operation.laneKey, 128)} · ` : ""}${
          operationLabel(operation)
        }`,
        status: operation.status,
        replayed: Boolean(operation.replay),
      });
    }
  }
  const derived = workflowRunSignal(projection, now);
  return {
    signal: {
      title: derived.title,
      glyph: derived.glyph,
      color: derived.color,
      headline: derived.headline,
      ...(derived.detail ? { detail: derived.detail } : {}),
      elapsed: derived.elapsed,
      requiresAttention: derived.requiresAttention,
    },
    shortRunId: projection.shortRunId,
    revision: projection.revision,
    operations,
    presentationLines,
    presentationOmittedCount,
    operationOmittedCount: projection.operationOmittedCount,
    expanded: Boolean(options.expanded),
  };
}

function styleWorkflowToolModel(
  model: WorkflowToolDisplayModel,
  theme?: WorkflowPresentationTheme,
): readonly string[] {
  const { signal } = model;
  const glyph = signal.glyph === "×"
    ? ""
    : `${paint(theme, signal.color, signal.glyph)} `;
  const lines = [
    `${glyph}${emphasize(theme, signal.title)} · ${
      paint(theme, "dim", model.shortRunId)
    } · ${
      paint(theme, signal.requiresAttention ? "warning" : "text", signal.headline)
    } · ${paint(theme, "dim", signal.elapsed)}`,
  ];
  if (signal.detail) lines.push(`  ${paint(theme, "muted", signal.detail)}`);

  for (const item of model.presentationLines) {
    const itemGlyph = item.state.glyph === "×"
      ? ""
      : `${paint(theme, item.state.color, item.state.glyph)} `;
    lines.push(
      `  ${itemGlyph}${paint(theme, item.state.color, item.label)}`,
    );
  }
  if (model.presentationOmittedCount) {
    lines.push(paint(
      theme,
      "dim",
      `  … ${model.presentationOmittedCount} plan item${
        model.presentationOmittedCount === 1 ? "" : "s"
      } omitted`,
    ));
  }

  if (model.expanded) {
    for (const operation of model.operations) {
      const operationGlyph = operation.state.glyph === "×"
        ? ""
        : `${paint(theme, operation.state.color, operation.state.glyph)} `;
      lines.push(
        `${operation.indent}${operationGlyph}${paint(
          theme,
          "text",
          operation.label,
        )} · ${paint(theme, "dim", operation.status)}${
          operation.replayed ? ` · ${paint(theme, "accent", "replayed")}` : ""
        }`,
      );
    }
    if (model.operationOmittedCount) {
      lines.push(paint(theme, "dim", `  … ${model.operationOmittedCount} operations omitted`));
    }
    lines.push(paint(
      theme,
      "dim",
      `  evidence · r${model.revision} · /flow open ${model.shortRunId}`,
    ));
  }
  return Object.freeze(lines.slice(0, 12).map(line =>
    sanitizeRenderedLine(line, 16_384, { preserveAnsi: true })));
}

function safe(value: unknown, maximum = 512): string { return boundedWorkflowProjectionText(value, maximum); }

interface WorkflowToolDisplayModel {
  signal: WorkflowToolSignal;
  shortRunId: string;
  revision: number;
  operations: readonly WorkflowToolOperationLine[];
  presentationLines: readonly WorkflowToolPresentationLine[];
  presentationOmittedCount: number;
  operationOmittedCount: number;
  expanded: boolean;
}

interface WorkflowToolPresentationLine {
  state: ReturnType<typeof statusPresentation>;
  label: string;
  status: WorkflowRunProjection["presentations"][number]["items"][number]["status"];
}

type WorkflowToolSignal = Pick<
  WorkflowRunSignal,
  | "title"
  | "glyph"
  | "color"
  | "headline"
  | "detail"
  | "elapsed"
  | "requiresAttention"
>;

interface WorkflowToolOperationLine {
  indent: string;
  state: ReturnType<typeof statusPresentation>;
  label: string;
  status: WorkflowRunProjection["operations"][number]["status"];
  replayed: boolean;
}

function presentationItemState(
  status: WorkflowToolPresentationLine["status"],
): ReturnType<typeof statusPresentation> {
  switch (status) {
    case "pending": return { glyph: "○", color: "dim" };
    case "active": return { glyph: "●", color: "accent" };
    case "completed": return { glyph: "✓", color: "success" };
    case "failed": return { glyph: "×", color: "error" };
    case "skipped": return { glyph: "–", color: "muted" };
  }
}

type ToolShellState = "pending" | "error" | "success";

class WorkflowCallComponent implements ComponentLike {
  private readonly text = new StaticTextComponent("");
  private name = "workflow";
  private mode: "background" | "follow" = "follow";
  private theme?: Pick<Theme, "fg" | "bg">;
  private shell?: ToolShellState;
  private initialized = false;

  update(
    args: Partial<NamedWorkflowToolInput>,
    theme?: Pick<Theme, "fg" | "bg">,
    shell?: ToolShellState,
  ): void {
    const name = safe(args.name ?? "workflow", 192);
    const mode = args.mode === "async" ? "background" : "follow";
    const contentChanged = !this.initialized
      || this.name !== name
      || this.mode !== mode
      || this.theme !== theme;
    const backgroundChanged = !this.initialized
      || this.theme !== theme
      || this.shell !== shell;
    if (!contentChanged && !backgroundChanged) return;
    this.name = name;
    this.mode = mode;
    this.theme = theme;
    this.shell = shell;
    this.initialized = true;
    if (contentChanged && backgroundChanged) {
      this.text.update(this.content(), this.options());
    }
    else if (contentChanged) this.text.setText(this.content());
    else this.text.setOptions(this.options());
  }

  render(width: number): string[] {
    return this.text.render(width);
  }

  invalidate(): void {
    this.text.update(this.content(), this.options());
  }

  private content(): string {
    const name = humanizeWorkflowName(this.name);
    const label = this.theme?.fg("toolTitle", "workflow") ?? "workflow";
    const detailText = `${name} · ${this.mode}`;
    const detail = this.theme?.fg("dim", detailText) ?? detailText;
    return `${label} ${detail}`;
  }

  private options(): StaticTextOptions {
    return staticTextOptions(this.theme, this.shell, true);
  }
}

class WorkflowReceiptComponent implements ComponentLike {
  private readonly text = new StaticTextComponent([]);
  private version?: WorkflowProjectionVersion;
  private model?: WorkflowToolDisplayModel;
  private elapsedSecond?: number;
  private expanded = false;
  private theme?: Theme;
  private shell?: ToolShellState;
  private initialized = false;

  update(
    projection: WorkflowRunProjection,
    options: FlowToolRenderOptions,
    theme?: Theme,
    shell?: ToolShellState,
  ): void {
    const expanded = Boolean(options.expanded);
    const version = projectionVersion(projection);
    const now = Date.now();
    const elapsedSecond = projectionElapsedSecond(projection, now);
    const projectionChanged = !sameProjectionVersion(this.version, version)
      || this.expanded !== expanded;
    const elapsedChanged = this.elapsedSecond !== elapsedSecond;
    const themeChanged = !this.initialized || this.theme !== theme;
    const shellChanged = !this.initialized || this.shell !== shell;
    this.version = version;
    this.elapsedSecond = elapsedSecond;
    this.expanded = expanded;
    this.theme = theme;
    this.shell = shell;
    if (projectionChanged) {
      this.model = workflowToolDisplayModel(projection, options, now);
    }
    else if (elapsedChanged && this.model) {
      this.model = {
        ...this.model,
        signal: {
          ...this.model.signal,
          elapsed: formatWorkflowDuration(
            projection.startedAt ?? projection.createdAt,
            projection.endedAt ?? now,
          ),
        },
      };
    }
    const contentChanged = projectionChanged || elapsedChanged || themeChanged;
    const backgroundChanged = themeChanged || shellChanged;
    if (contentChanged && backgroundChanged) {
      this.text.update(
        [...styleWorkflowToolModel(this.model!, theme)],
        staticTextOptions(theme, shell, true),
      );
    }
    else if (contentChanged) {
      this.text.setText([...styleWorkflowToolModel(this.model!, theme)]);
    }
    else if (backgroundChanged) {
      this.text.setOptions(staticTextOptions(theme, shell, true));
    }
    this.initialized = true;
  }

  render(width: number): string[] {
    return this.text.render(width);
  }

  invalidate(): void {
    if (!this.model) {
      this.text.invalidate();
      return;
    }
    this.text.update(
      [...styleWorkflowToolModel(this.model, this.theme)],
      staticTextOptions(this.theme, this.shell, true),
    );
  }
}

function projectionElapsedSecond(
  projection: WorkflowRunProjection,
  now: number,
): number {
  const start = Date.parse(projection.startedAt ?? projection.createdAt);
  const end = projection.endedAt ? Date.parse(projection.endedAt) : now;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return -1;
  return Math.max(0, Math.floor((end - start) / 1_000));
}

class WorkflowFallbackComponent implements ComponentLike {
  private readonly text = new StaticTextComponent("");
  private value = "";
  private theme?: Pick<Theme, "bg">;
  private shell?: ToolShellState;
  private initialized = false;

  update(
    value: string,
    theme?: Pick<Theme, "bg">,
    shell?: ToolShellState,
  ): void {
    const contentChanged = !this.initialized || this.value !== value;
    const backgroundChanged = !this.initialized
      || this.theme !== theme
      || this.shell !== shell;
    if (!contentChanged && !backgroundChanged) return;
    this.value = value;
    this.theme = theme;
    this.shell = shell;
    this.initialized = true;
    if (contentChanged && backgroundChanged) {
      this.text.update(this.value, this.options());
    }
    else if (contentChanged) this.text.setText(this.value);
    else this.text.setOptions(this.options());
  }

  render(width: number): string[] {
    return this.text.render(width);
  }

  invalidate(): void {
    this.text.update(this.value, this.options());
  }

  private options(): StaticTextOptions {
    return staticTextOptions(this.theme, this.shell);
  }
}

interface WorkflowProjectionVersion {
  runId: string;
  revision: number;
  latestEventSequence: number;
  status: WorkflowRunProjection["status"];
  updatedAt: string;
  endedAt?: string;
}

function projectionVersion(
  projection: WorkflowRunProjection,
): WorkflowProjectionVersion {
  return {
    runId: projection.runId,
    revision: projection.revision,
    latestEventSequence: projection.latestEventSequence,
    status: projection.status,
    updatedAt: projection.updatedAt,
    ...(projection.endedAt ? { endedAt: projection.endedAt } : {}),
  };
}

function sameProjectionVersion(
  left: WorkflowProjectionVersion | undefined,
  right: WorkflowProjectionVersion,
): boolean {
  return Boolean(left
    && left.runId === right.runId
    && left.revision === right.revision
    && left.latestEventSequence === right.latestEventSequence
    && left.status === right.status
    && left.updatedAt === right.updatedAt
    && left.endedAt === right.endedAt);
}

function toolShellState(
  context?: FlowToolRenderContext,
  options?: FlowToolRenderOptions,
): ToolShellState | undefined {
  if (!context && options?.isPartial === undefined && options?.isError === undefined) {
    return undefined;
  }
  if (context?.isPartial ?? options?.isPartial) return "pending";
  if (context?.isError ?? options?.isError) return "error";
  return "success";
}

function staticTextOptions(
  theme?: Pick<Theme, "bg">,
  shell?: ToolShellState,
  preserveAnsi = false,
): StaticTextOptions {
  const color = shell === "pending"
    ? "toolPendingBg"
    : shell === "error"
      ? "toolErrorBg"
      : shell === "success"
        ? "toolSuccessBg"
        : undefined;
  return {
    ...(preserveAnsi ? { preserveAnsi: true } : {}),
    ...(theme && color
      ? {
          background: compileLineBackground(text => theme.bg(color, text)),
        }
      : {}),
  };
}
