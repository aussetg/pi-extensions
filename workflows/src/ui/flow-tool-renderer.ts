import type { Theme } from "@earendil-works/pi-coding-agent";
import type { JsonObject, JsonValue } from "../types.js";
import type { WorkflowRunProjection } from "../projection/types.js";
import { boundedWorkflowProjectionText } from "../utils/projection-text.js";
import { padToWidth, sanitizeRenderedLine, truncateToWidth } from "../utils/truncate.js";
import {
  compileLineBackground,
  StaticTextComponent,
  type ComponentLike,
  type StaticTextOptions,
} from "./simple-components.js";
import type { FlowToolResultDetails } from "./flow-protocol.js";
import {
  humanizeWorkflowName,
  paint,
  workflowProjectionIssueHeadline,
  type WorkflowUiTheme,
} from "./workflow-run-presentation.js";
import { renderWorkflowReceipt } from "./workflow-receipt.js";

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
      result.details?.result,
      options,
      result.details?.handoff === true
        && projection.origin.kind === "interactive"
        && projection.origin.mode === "async",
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

/** A background launch: the widget and the follow-up carry the rest. */
function handoffLines(projection: WorkflowRunProjection, width: number, theme?: WorkflowUiTheme): string[] {
  const lines = [truncateToWidth(
    `${paint(theme, "accent", "↗")} ${paint(theme, "accent", "handed off")} · ${
      paint(theme, "dim", `${projection.shortRunId} · /flow open ${projection.shortRunId}`)}`,
    width,
  )];
  const issue = projection.projectionIssues[0];
  if (issue) {
    lines.push(truncateToWidth(
      `${paint(theme, "error", "×")} ${paint(theme, "error", workflowProjectionIssueHeadline(issue))}`,
      width,
    ));
  }
  return lines;
}

function safe(value: unknown, maximum = 512): string { return boundedWorkflowProjectionText(value, maximum); }

type ToolShellState = "pending" | "error" | "success";

/** `workflow Research  question: What does the POSIX true utility do?` */
class WorkflowCallComponent implements ComponentLike {
  private readonly text = new StaticTextComponent("");
  private name = "workflow";
  private args?: JsonObject;
  private mode?: "await" | "async";
  private theme?: Pick<Theme, "fg" | "bg">;
  private shell?: ToolShellState;
  private initialized = false;

  update(
    args: Partial<NamedWorkflowToolInput>,
    theme?: Pick<Theme, "fg" | "bg">,
    shell?: ToolShellState,
  ): void {
    const name = safe(args.name ?? "workflow", 192);
    const input = args.args && typeof args.args === "object" && !Array.isArray(args.args) ? args.args : undefined;
    const contentChanged = !this.initialized
      || this.name !== name
      || this.args !== input
      || this.mode !== args.mode
      || this.theme !== theme;
    const backgroundChanged = !this.initialized
      || this.theme !== theme
      || this.shell !== shell;
    if (!contentChanged && !backgroundChanged) return;
    this.name = name;
    this.args = input;
    this.mode = args.mode;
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
    return this.text.render(width).map(line => truncateToWidth(line, width));
  }

  invalidate(): void {
    this.text.update(this.content(), this.options());
  }

  private content(): string {
    const fg = (color: Parameters<Theme["fg"]>[0], text: string) => this.theme?.fg(color, text) ?? text;
    const head = `${fg("toolTitle", "workflow")} ${fg("text", humanizeWorkflowName(this.name))}${
      this.mode === "async" ? fg("dim", " · background") : ""}`;
    const args = argumentPreview(this.args);
    return args ? `${head}  ${fg("muted", args)}` : head;
  }

  private options(): StaticTextOptions {
    return staticTextOptions(this.theme, this.shell, true);
  }
}

/** First few scalar arguments, one line. Long values are cut, not wrapped. */
function argumentPreview(args: JsonObject | undefined): string {
  if (!args) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (parts.length >= 3) break;
    const text = scalarPreview(value);
    if (text) parts.push(`${key}: ${text}`);
  }
  return sanitizeRenderedLine(parts.join("  "), 1_024);
}

function scalarPreview(value: JsonValue | undefined): string | undefined {
  if (typeof value === "string") return value.length > 120 ? `${value.slice(0, 119)}…` : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `${value.length} ${value.length === 1 ? "item" : "items"}`;
  return undefined;
}

class WorkflowReceiptComponent implements ComponentLike {
  private projection?: WorkflowRunProjection;
  private result?: JsonValue;
  private version?: WorkflowProjectionVersion;
  private expanded = false;
  private backgroundHandoff = false;
  private theme?: Theme;
  private shell?: ToolShellState;
  private cachedKey?: WorkflowReceiptRenderCacheKey;
  private cachedLines?: string[];

  update(
    projection: WorkflowRunProjection,
    result: JsonValue | undefined,
    options: FlowToolRenderOptions,
    backgroundHandoff: boolean,
    theme?: Theme,
    shell?: ToolShellState,
  ): void {
    const expanded = Boolean(options.expanded);
    const version = projectionVersion(projection);
    const changed = !sameProjectionVersion(this.version, version)
      || this.result !== result
      || this.expanded !== expanded
      || this.backgroundHandoff !== backgroundHandoff
      || this.theme !== theme
      || this.shell !== shell;
    this.projection = projection;
    this.result = result;
    this.version = version;
    this.expanded = expanded;
    this.backgroundHandoff = backgroundHandoff;
    this.theme = theme;
    this.shell = shell;
    if (changed) this.invalidate();
  }

  render(width: number): string[] {
    if (!this.projection || width <= 0) return [];
    const safeWidth = Math.max(1, Math.trunc(width));
    const now = this.backgroundHandoff
      ? Date.parse(this.projection.updatedAt)
      : Date.now();
    const key: WorkflowReceiptRenderCacheKey = {
      projection: this.version!,
      width: safeWidth,
      theme: this.theme,
      shell: this.shell,
      expanded: this.expanded,
      backgroundHandoff: this.backgroundHandoff,
      elapsedSecond: projectionElapsedSecond(this.projection, now),
    };
    if (sameReceiptRenderCacheKey(this.cachedKey, key)) {
      return this.cachedLines!;
    }

    const raw = this.backgroundHandoff
      ? handoffLines(this.projection, safeWidth, this.theme)
      : renderWorkflowReceipt(this.projection, {
          width: safeWidth,
          expanded: this.expanded,
          now,
          ...(this.theme ? { theme: this.theme } : {}),
          ...(this.result !== undefined ? { result: this.result } : {}),
          expandHint: "ctrl+o",
        });
    const background = staticTextOptions(
      this.theme,
      this.shell,
      true,
    ).background;
    const lines = raw.map(line => {
      const padded = padToWidth(line, safeWidth);
      return background ? background.apply(padded) : padded;
    });
    this.cachedKey = key;
    this.cachedLines = lines;
    return lines;
  }

  invalidate(): void {
    this.cachedKey = undefined;
    this.cachedLines = undefined;
  }
}

interface WorkflowReceiptRenderCacheKey {
  projection: WorkflowProjectionVersion;
  width: number;
  theme?: Theme;
  shell?: ToolShellState;
  expanded: boolean;
  backgroundHandoff: boolean;
  elapsedSecond: number;
}

function sameReceiptRenderCacheKey(
  left: WorkflowReceiptRenderCacheKey | undefined,
  right: WorkflowReceiptRenderCacheKey,
): boolean {
  return Boolean(left
    && sameProjectionVersion(left.projection, right.projection)
    && left.width === right.width
    && left.theme === right.theme
    && left.shell === right.shell
    && left.expanded === right.expanded
    && left.backgroundHandoff === right.backgroundHandoff
    && left.elapsedSecond === right.elapsedSecond);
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
  observabilityUpdateToken: string;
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
    observabilityUpdateToken: projection.observability.updateToken,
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
    && left.observabilityUpdateToken === right.observabilityUpdateToken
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
