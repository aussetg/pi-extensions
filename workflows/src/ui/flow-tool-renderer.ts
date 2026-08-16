import type { Theme } from "@earendil-works/pi-coding-agent";
import type { JsonObject } from "../types.js";
import type {
  WorkflowProjectionIssue,
  WorkflowRunProjection,
} from "../projection/types.js";
import { boundedWorkflowProjectionText } from "../projection/run-projection.js";
import {
  padToWidth,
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
  renderWorkflowFacet,
  type WorkflowFacetDensity,
} from "./workflow-facet-renderer.js";
import {
  humanizeWorkflowName,
  operationLabel,
  paint,
  statusPresentation,
  workflowDisplayFacet,
  workflowProjectionIssueHeadline,
  workflowRunSignal,
  type WorkflowUiTheme,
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

const COLLAPSED_TOOL_LINE_BUDGET = 3;
const EXPANDED_TOOL_LINE_BUDGET = 12;
const SEMANTIC_TOOL_LINE_BUDGET = 48;
const EXPANDED_SEMANTIC_TOOL_LINE_BUDGET = 96;
const FACET_INDENT = "  ";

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

function workflowToolDisplayModel(
  projection: WorkflowRunProjection,
  options: FlowToolRenderOptions,
  now: number,
  backgroundHandoff = false,
): WorkflowToolDisplayModel {
  const operations: WorkflowToolOperationLine[] = [];
  if (options.expanded) {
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
  const facet = workflowDisplayFacet(projection, derived.facet);
  return {
    signal: {
      title: derived.title,
      glyph: derived.glyph,
      color: derived.color,
      headline: derived.headline,
      ...(derived.detail ? { detail: derived.detail } : {}),
      ...(derived.activity ? { activity: derived.activity } : {}),
      elapsed: derived.elapsed,
      requiresAttention: derived.requiresAttention,
      source: derived.source,
      ...(facet ? { facet } : {}),
    },
    shortRunId: projection.shortRunId,
    revision: projection.revision,
    operations,
    facets: projection.facets,
    worklistFacetOmittedCount:
      projection.worklistFacetOmittedCount,
    projectionIssues: projection.projectionIssues,
    operationOmittedCount: projection.operationOmittedCount,
    expanded: Boolean(options.expanded),
    semanticDetailed: (
      projection.facets.length > 0
      || projection.worklistFacetOmittedCount > 0
      || projection.projectionIssues.length > 0
    ) && !backgroundHandoff,
    backgroundHandoff,
  };
}

function styleWorkflowToolModel(
  model: WorkflowToolDisplayModel,
  width: number,
  lineBudget: number,
  density: WorkflowFacetDensity,
  theme?: WorkflowUiTheme,
): readonly string[] {
  if (model.backgroundHandoff) {
    const handoff = [
      truncateToWidth(
        `${paint(theme, "accent", "↗")} ${
          paint(theme, "accent", "handed off")
        } · ${paint(theme, "dim", model.shortRunId)}`,
        width,
      ),
    ];
    const issue = model.projectionIssues[0];
    if (issue && handoff.length < lineBudget) {
      handoff.push(truncateToWidth(
        `${paint(theme, "error", "×")} ${
          paint(theme, "error", workflowProjectionIssueHeadline(issue))
        }`,
        width,
      ));
    }
    if (issue && handoff.length < lineBudget) {
      handoff.push(truncateToWidth(
        paint(
          theme,
          "muted",
          model.projectionIssues.length > 1
            ? `  … ${model.projectionIssues.length - 1} more semantic projection issues`
            : `  ${safe(issue.summary, 1_024)}`,
        ),
        width,
      ));
    }
    return Object.freeze(handoff);
  }
  const { signal } = model;
  const glyph = signal.glyph === "×"
    ? ""
    : `${paint(theme, signal.color, signal.glyph)} `;
  const headlineColor = signal.requiresAttention ? "warning" : "text";
  const headlineText = sentenceCase(signal.headline);
  const headline = theme
    ? theme.bold(theme.fg(headlineColor, headlineText))
    : headlineText;
  const lines = [
    `${glyph}${headline} · ${paint(theme, "dim", model.shortRunId)} · ${
      paint(theme, "dim", signal.elapsed)
    }`,
  ];
  const detail = signal.source === "projection-issue"
    ? undefined
    : model.semanticDetailed && signal.facet
    ? signal.requiresAttention
      ? signal.detail
      : signal.activity
    : signal.detail;
  if (detail) {
    lines.push(`  ${paint(theme, "muted", detail)}`);
  }

  const showEvidenceHint = model.expanded || model.semanticDetailed;
  if (model.projectionIssues.length > 0) {
    lines.push("");
    lines.push(...renderToolProjectionIssues(
      model.projectionIssues,
      model.expanded,
      theme,
    ));
  }
  const facets = orderedToolFacets(model);
  const facetGap = model.semanticDetailed && facets.length > 0 ? 1 : 0;
  const evidenceGap = model.semanticDetailed && showEvidenceHint ? 1 : 0;
  const worklistOmissionLines =
    model.worklistFacetOmittedCount > 0 ? 1 : 0;
  const facetBudget = Math.max(
    0,
    lineBudget
      - lines.length
      - facetGap
      - evidenceGap
      - worklistOmissionLines
      - (showEvidenceHint ? 1 : 0),
  );
  if (facetBudget > 0) {
    if (facetGap) lines.push("");
    let remaining = facetBudget;
    for (let index = 0; index < facets.length && remaining > 0; index++) {
      const facet = facets[index]!;
      const share = Math.max(
        1,
        Math.floor(remaining / (facets.length - index)),
      );
      const rendered = renderWorkflowFacet(facet, {
        width: Math.max(1, width - FACET_INDENT.length),
        density,
        lineBudget: share,
        theme,
        showSummary: facet.facetId !== model.signal.facet?.facetId,
        showEvidence: model.expanded,
      });
      lines.push(...rendered.map(line =>
        line ? `${FACET_INDENT}${line}` : ""));
      remaining -= rendered.length;
    }
  }
  if (model.worklistFacetOmittedCount > 0) {
    const tailReserve = showEvidenceHint ? 1 : 0;
    const available = Math.max(1, lineBudget - tailReserve);
    if (lines.length >= available) {
      lines.length = Math.max(0, available - 1);
    }
    lines.push(paint(
      theme,
      "dim",
      `  … ${model.worklistFacetOmittedCount} ${
        model.worklistFacetOmittedCount === 1
          ? "worklist"
          : "worklists"
      } omitted`,
    ));
  }

  if (model.expanded) {
    for (const operation of model.operations) {
      if (lines.length >= lineBudget - 1) break;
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
    if (
      model.operationOmittedCount
      && lines.length < lineBudget - 1
    ) {
      lines.push(paint(theme, "dim", `  … ${model.operationOmittedCount} operations omitted`));
    }
  }
  if (showEvidenceHint) {
    if (
      evidenceGap
      && lines.length < lineBudget - 1
      && lines.at(-1) !== ""
    ) {
      lines.push("");
    }
    if (lines.length >= lineBudget) lines.length = lineBudget - 1;
    lines.push(paint(
      theme,
      "dim",
      `  evidence · r${model.revision} · /flow open ${model.shortRunId}`,
    ));
  }
  return Object.freeze(lines.slice(0, lineBudget).map(line =>
    truncateToWidth(
      sanitizeRenderedLine(line, 16_384, { preserveAnsi: true }),
      width,
    )));
}

function orderedToolFacets(
  model: WorkflowToolDisplayModel,
): WorkflowRunProjection["facets"] {
  if (!model.expanded && !model.semanticDetailed) {
    if (
      model.signal.source === "facet"
      && model.signal.facet?.kind === "worklist"
    ) return [];
    return model.signal.facet ? [model.signal.facet] : [];
  }
  if (!model.signal.facet) return model.facets;
  return [
    model.signal.facet,
    ...model.facets.filter(facet =>
      facet.facetId !== model.signal.facet!.facetId),
  ];
}

function safe(value: unknown, maximum = 512): string { return boundedWorkflowProjectionText(value, maximum); }

function sentenceCase(value: string): string {
  return value.replace(/^\p{Ll}/u, letter => letter.toLocaleUpperCase());
}

interface WorkflowToolDisplayModel {
  signal: WorkflowToolSignal;
  shortRunId: string;
  revision: number;
  operations: readonly WorkflowToolOperationLine[];
  facets: WorkflowRunProjection["facets"];
  worklistFacetOmittedCount: number;
  projectionIssues: WorkflowRunProjection["projectionIssues"];
  operationOmittedCount: number;
  expanded: boolean;
  semanticDetailed: boolean;
  backgroundHandoff: boolean;
}

type WorkflowToolSignal = Pick<
  WorkflowRunSignal,
  | "title"
  | "glyph"
  | "color"
  | "headline"
  | "detail"
  | "activity"
  | "elapsed"
  | "requiresAttention"
  | "facet"
  | "source"
>;

interface WorkflowToolOperationLine {
  indent: string;
  state: ReturnType<typeof statusPresentation>;
  label: string;
  status: WorkflowRunProjection["operations"][number]["status"];
  replayed: boolean;
}

function renderToolProjectionIssues(
  issues: readonly WorkflowProjectionIssue[],
  expanded: boolean,
  theme?: WorkflowUiTheme,
): string[] {
  const lines: string[] = [];
  for (const issue of issues) {
    lines.push(
      `${FACET_INDENT}${paint(theme, "error", "×")} ${
        paint(theme, "error", workflowProjectionIssueHeadline(issue))
      } · ${paint(theme, "dim", safe(issue.code, 256))}`,
      `${FACET_INDENT}${FACET_INDENT}${
        paint(theme, "muted", safe(issue.summary, 1_024))
      }`,
    );
    if (!expanded) continue;
    if (issue.operationId) {
      lines.push(
        `${FACET_INDENT}${FACET_INDENT}${
          paint(theme, "dim", "operation ·")
        } ${paint(theme, "text", safe(issue.operationId, 512))}`,
      );
    }
    if (issue.facetId) {
      lines.push(
        `${FACET_INDENT}${FACET_INDENT}${
          paint(theme, "dim", "facet ·")
        } ${paint(theme, "text", safe(issue.facetId, 512))}`,
      );
    }
  }
  return lines;
}

type ToolShellState = "pending" | "error" | "success";

class WorkflowCallComponent implements ComponentLike {
  private readonly text = new StaticTextComponent("");
  private name = "workflow";
  private theme?: Pick<Theme, "fg" | "bg">;
  private shell?: ToolShellState;
  private initialized = false;

  update(
    args: Partial<NamedWorkflowToolInput>,
    theme?: Pick<Theme, "fg" | "bg">,
    shell?: ToolShellState,
  ): void {
    const name = safe(args.name ?? "workflow", 192);
    const contentChanged = !this.initialized
      || this.name !== name
      || this.theme !== theme;
    const backgroundChanged = !this.initialized
      || this.theme !== theme
      || this.shell !== shell;
    if (!contentChanged && !backgroundChanged) return;
    this.name = name;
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
    const detail = this.theme?.fg("dim", name) ?? name;
    return `${label} ${detail}`;
  }

  private options(): StaticTextOptions {
    return staticTextOptions(this.theme, this.shell, true);
  }
}

class WorkflowReceiptComponent implements ComponentLike {
  private projection?: WorkflowRunProjection;
  private version?: WorkflowProjectionVersion;
  private expanded = false;
  private backgroundHandoff = false;
  private theme?: Theme;
  private shell?: ToolShellState;
  private cachedKey?: WorkflowReceiptRenderCacheKey;
  private cachedLines?: string[];

  update(
    projection: WorkflowRunProjection,
    options: FlowToolRenderOptions,
    backgroundHandoff: boolean,
    theme?: Theme,
    shell?: ToolShellState,
  ): void {
    const expanded = Boolean(options.expanded);
    const version = projectionVersion(projection);
    const projectionChanged = !sameProjectionVersion(this.version, version)
      || this.expanded !== expanded
      || this.backgroundHandoff !== backgroundHandoff;
    const themeChanged = this.theme !== theme;
    const shellChanged = this.shell !== shell;
    this.projection = projection;
    this.version = version;
    this.expanded = expanded;
    this.backgroundHandoff = backgroundHandoff;
    this.theme = theme;
    this.shell = shell;
    if (projectionChanged || themeChanged || shellChanged) this.invalidate();
  }

  render(width: number): string[] {
    if (!this.projection || width <= 0) return [];
    const safeWidth = Math.max(1, Math.trunc(width));
    const now = this.backgroundHandoff
      ? Date.parse(this.projection.updatedAt)
      : Date.now();
    const semanticDetailed = (
      this.projection.facets.length > 0
      || this.projection.worklistFacetOmittedCount > 0
      || this.projection.projectionIssues.length > 0
    ) && !this.backgroundHandoff;
    const density: WorkflowFacetDensity = semanticDetailed
      ? "detailed"
      : this.expanded
        ? "compact"
        : "headline";
    const lineBudget = semanticDetailed
      ? this.expanded
        ? EXPANDED_SEMANTIC_TOOL_LINE_BUDGET
        : SEMANTIC_TOOL_LINE_BUDGET
      : this.expanded
        ? EXPANDED_TOOL_LINE_BUDGET
        : COLLAPSED_TOOL_LINE_BUDGET;
    const key: WorkflowReceiptRenderCacheKey = {
      projection: this.version!,
      width: safeWidth,
      density,
      lineBudget,
      theme: this.theme,
      shell: this.shell,
      expanded: this.expanded,
      backgroundHandoff: this.backgroundHandoff,
      elapsedSecond: projectionElapsedSecond(this.projection, now),
    };
    if (sameReceiptRenderCacheKey(this.cachedKey, key)) {
      return this.cachedLines!;
    }

    const model = workflowToolDisplayModel(
      this.projection,
      { expanded: this.expanded },
      now,
      this.backgroundHandoff,
    );
    const raw = styleWorkflowToolModel(
      model,
      safeWidth,
      lineBudget,
      density,
      this.theme,
    );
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
  density: WorkflowFacetDensity;
  lineBudget: number;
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
    && left.density === right.density
    && left.lineBudget === right.lineBudget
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
