import type { Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, type Component } from "@earendil-works/pi-tui";
import type {
  WorkflowDefinitionReviewProjection,
  WorkflowOperationProjection,
  WorkflowRunProjection,
} from "../projection/types.js";
import { COORDINATOR_TELEMETRY_LIMITS } from "../runtime/agent-progress-limits.js";
import type { JsonObject, JsonValue } from "../types.js";
import {
  clamp,
  padToWidth,
  sanitizeRenderedLine,
  truncateToWidth,
  visibleWidth,
} from "../utils/truncate.js";
import {
  renderWorkflowFacet,
  type WorkflowFacetDensity,
} from "./workflow-facet-renderer.js";
import {
  humanizeWorkflowName,
  operationLabel as workflowOperationLabel,
  workflowDisplayName,
  workflowProjectionIssueHeadline,
} from "./workflow-run-presentation.js";

const WIDE_LAYOUT_COLUMNS = 110;
const MINIMUM_FRAME_COLUMNS = 32;
const DEFAULT_VIEWPORT_ROWS = 24;
const MINIMUM_VIEWPORT_ROWS = 12;
const MAXIMUM_VIEWPORT_ROWS = 48;
const CONSOLE_FACET_DENSITY: WorkflowFacetDensity = "detailed";
const CONSOLE_FACET_LINE_BUDGET = 96;

export type WorkflowConsoleSection = "runs" | "library" | "attention";
export type WorkflowConsoleTheme = Pick<Theme, "fg" | "bg" | "bold">;

export interface WorkflowConsoleAttention {
  id: string;
  kind: "ask" | "failure" | "blocked";
  title: string;
  summary: string;
  createdAt: string;
  interactionId?: string;
  workflowId?: string;
  runId?: string;
  shortRunId?: string;
  operationTitle?: string;
  facts?: readonly { label: string; value: string }[];
}

/** Cheap, database-only data used by the run list and action routing. */
export interface WorkflowConsoleRunSummary {
  runId: string;
  shortRunId: string;
  workflowId: string;
  workflowName: string;
  title?: string;
  revision: number;
  /** Process-local monotonic token for any observed SQLite commit. */
  databaseVersion: number;
  status: WorkflowRunProjection["status"];
  summary: string;
  requiresAttention: boolean;
  createdAt: string;
  startedAt?: string;
  updatedAt: string;
  endedAt?: string;
}

/** Persistence-independent input for the console component. */
export interface WorkflowConsoleSnapshot {
  projectLabel: string;
  observedAt: string;
  runs: readonly WorkflowConsoleRunSummary[];
  definitions: readonly WorkflowDefinitionReviewProjection[];
  attention: readonly WorkflowConsoleAttention[];
}

/** Stable navigation state retained while authoritative dialogs own the TUI. */
export interface WorkflowConsoleViewState {
  section: WorkflowConsoleSection;
  focus: "list" | "detail";
  narrowDetail: boolean;
  selectedKeys: Readonly<Partial<Record<WorkflowConsoleSection, string>>>;
  selectedAttentionRunId?: string;
  detailOffset: number;
}

export type WorkflowConsoleAction =
  | { kind: "pause" | "resume" | "stop" | "replay"; runId: string }
  | { kind: "launch"; workflowId: string }
  | { kind: "review"; attentionId: string; runId?: string };

export interface WorkflowConsoleOptions {
  snapshot: WorkflowConsoleSnapshot;
  theme: WorkflowConsoleTheme;
  viewportRows?: number;
  initialState?: WorkflowConsoleViewState;
  onAction?: (action: WorkflowConsoleAction) => void;
  onChange?: () => void;
  onClose?: () => void;
  onRunSelection?: (run: WorkflowConsoleRunSummary) => void;
}

interface ConsoleState {
  section: WorkflowConsoleSection;
  focus: "list" | "detail";
  narrowDetail: boolean;
  selected: Record<WorkflowConsoleSection, number>;
  detailOffset: number;
}

type RunDetailState =
  | { state: "idle" }
  | {
      state: "loading";
      runId: string;
      revision: number;
      databaseVersion: number;
    }
  | {
      state: "ready";
      projection: WorkflowRunProjection;
      databaseVersion: number;
    }
  | {
      state: "error";
      runId: string;
      revision: number;
      databaseVersion: number;
      message: string;
    };

interface WorkflowConsoleRenderCacheKey {
  width: number;
  generation: number;
  detailVersion: string;
  density: WorkflowFacetDensity;
  lineBudget: number;
  theme: WorkflowConsoleTheme;
}

/** Keyboard-driven, deterministic master/detail shell. */
export class WorkflowConsoleComponent implements Component {
  private snapshot: WorkflowConsoleSnapshot;
  private readonly theme: WorkflowConsoleTheme;
  private readonly onAction?: (action: WorkflowConsoleAction) => void;
  private readonly onChange?: () => void;
  private readonly onClose?: () => void;
  private readonly onRunSelection?: (run: WorkflowConsoleRunSummary) => void;
  private viewportRows: number;
  private runDetail: RunDetailState = { state: "idle" };
  private state: ConsoleState = {
    section: "runs",
    focus: "list",
    narrowDetail: false,
    selected: { runs: 0, library: 0, attention: 0 },
    detailOffset: 0,
  };
  private cacheGeneration = 0;
  private cachedKey?: WorkflowConsoleRenderCacheKey;
  private cachedLines?: string[];
  private lastWidth = 0;
  private lastListPageSize = 1;
  private lastDetailLineCount = 0;
  private lastDetailPageSize = 1;

  constructor(options: WorkflowConsoleOptions) {
    this.snapshot = options.snapshot;
    this.theme = options.theme;
    this.viewportRows = normalizeRows(options.viewportRows);
    this.onAction = options.onAction;
    this.onChange = options.onChange;
    this.onClose = options.onClose;
    this.onRunSelection = options.onRunSelection;
    if (options.initialState) this.restoreViewState(options.initialState);
    else this.selectFirstAttentionWhenUseful();
  }

  setSnapshot(snapshot: WorkflowConsoleSnapshot): void {
    const previousSection = this.state.section;
    const previousRun = this.selectedRun();
    const attentionRunId = this.state.section === "attention"
      ? this.selectedAttention()?.runId
      : undefined;
    const selectedKeys = {
      runs: this.selectedKey("runs"),
      library: this.selectedKey("library"),
      attention: this.selectedKey("attention"),
    };
    this.snapshot = snapshot;
    for (const section of sections()) {
      const key = selectedKeys[section];
      const keys = this.itemKeys(section);
      const preserved = key === undefined ? -1 : keys.indexOf(key);
      this.state.selected[section] = preserved >= 0
        ? preserved
        : clamp(this.state.selected[section], 0, Math.max(0, keys.length - 1));
    }
    if (this.state.section === "attention"
      && snapshot.attention.length === 0
      && snapshot.runs.length > 0) {
      this.state.section = "runs";
      if (attentionRunId) {
        const runIndex = snapshot.runs.findIndex(run =>
          run.runId === attentionRunId);
        if (runIndex >= 0) this.state.selected.runs = runIndex;
      }
      this.state.focus = "list";
      this.state.narrowDetail = false;
    }
    if (this.itemCount(this.state.section) === 0) {
      this.state.focus = "list";
      this.state.narrowDetail = false;
    }
    const selectedKey = selectedKeys[previousSection];
    if (this.state.section !== previousSection
      || selectedKey === undefined
      || this.selectedKey(previousSection) !== selectedKey) {
      this.state.detailOffset = 0;
    }
    const selectedRun = this.selectedRun();
    this.changed(
      this.state.section === "runs"
      && (
        previousSection !== "runs"
        || previousRun?.runId !== selectedRun?.runId
        || previousRun?.revision !== selectedRun?.revision
        || previousRun?.databaseVersion !== selectedRun?.databaseVersion
      ),
    );
  }

  captureViewState(): WorkflowConsoleViewState {
    const selectedKeys: Partial<Record<WorkflowConsoleSection, string>> = {};
    for (const section of sections()) {
      const key = this.selectedKey(section);
      if (key !== undefined) selectedKeys[section] = key;
    }
    const selectedAttentionRunId = this.selectedAttention()?.runId;
    return {
      section: this.state.section,
      focus: this.state.focus,
      narrowDetail: this.state.narrowDetail,
      selectedKeys,
      ...(selectedAttentionRunId ? { selectedAttentionRunId } : {}),
      detailOffset: this.state.detailOffset,
    };
  }

  selectedRunForDetail(): WorkflowConsoleRunSummary | undefined {
    return this.state.section === "runs" ? this.selectedRun() : undefined;
  }

  setRunDetailLoading(
    runId: string,
    revision: number,
    databaseVersion: number,
  ): void {
    const selected = this.selectedRunForDetail();
    if (!selected
      || selected.runId !== runId
      || selected.revision !== revision
      || selected.databaseVersion !== databaseVersion) return;
    this.runDetail = {
      state: "loading",
      runId,
      revision,
      databaseVersion,
    };
    this.changed();
  }

  setRunDetail(
    projection: WorkflowRunProjection,
    databaseVersion: number,
  ): void {
    const selected = this.selectedRunForDetail();
    if (!selected
      || selected.runId !== projection.runId
      || projection.revision < selected.revision
      || selected.databaseVersion !== databaseVersion) return;
    this.runDetail = { state: "ready", projection, databaseVersion };
    this.changed();
  }

  setRunDetailError(
    runId: string,
    revision: number,
    databaseVersion: number,
    message: string,
  ): void {
    const selected = this.selectedRunForDetail();
    if (!selected
      || selected.runId !== runId
      || selected.revision !== revision
      || selected.databaseVersion !== databaseVersion) return;
    this.runDetail = {
      state: "error",
      runId,
      revision,
      databaseVersion,
      message: clean(message, 2_000),
    };
    this.changed();
  }

  setViewportRows(rows: number): void {
    const normalized = normalizeRows(rows);
    if (normalized === this.viewportRows) return;
    this.viewportRows = normalized;
    this.changed();
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.backOrClose();
      return;
    }
    if (matchesKey(data, "1")) {
      this.changeSection("runs");
      return;
    }
    if (matchesKey(data, "2")) {
      this.changeSection("library");
      return;
    }
    if (matchesKey(data, "3")) {
      this.changeSection("attention");
      return;
    }
    if (matchesKey(data, Key.tab) && this.isWide()) {
      this.state.focus = this.state.focus === "list" ? "detail" : "list";
      this.changed();
      return;
    }
    if (matchesKey(data, Key.left)) {
      if (this.detailHasFocus()) this.backToList();
      else this.cycleSection(-1);
      return;
    }
    if (matchesKey(data, Key.right)) {
      if (!this.detailHasFocus()) this.cycleSection(1);
      return;
    }
    if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
      this.move(-1);
      return;
    }
    if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
      this.move(1);
      return;
    }
    if (matchesKey(data, Key.pageUp)) {
      this.movePage(-1);
      return;
    }
    if (matchesKey(data, Key.pageDown)) {
      this.movePage(1);
      return;
    }
    if (matchesKey(data, Key.home)) {
      this.moveToBoundary("start");
      return;
    }
    if (matchesKey(data, Key.end)) {
      this.moveToBoundary("end");
      return;
    }
    if (matchesKey(data, Key.enter)) {
      this.enter();
      return;
    }
    if (matchesKey(data, "l")) {
      const definition = this.state.section === "library"
        ? this.selectedDefinition()
        : undefined;
      if (definition) this.onAction?.({ kind: "launch", workflowId: definition.workflowId });
      return;
    }
    if (matchesKey(data, "a")) {
      const attention = this.selectedAttentionForAction();
      if (attention) this.emitReview(attention);
      return;
    }
    if (matchesKey(data, Key.space)) {
      if (this.state.section === "runs") this.emitPauseOrResume();
      return;
    }
    if (matchesKey(data, "x")) {
      const run = this.state.section === "runs" ? this.selectedRun() : undefined;
      if (run && !isTerminal(run.status)) this.onAction?.({ kind: "stop", runId: run.runId });
      return;
    }
    if (matchesKey(data, "r")) {
      const run = this.state.section === "runs" ? this.selectedRun() : undefined;
      if (run && isTerminal(run.status)) this.onAction?.({ kind: "replay", runId: run.runId });
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.trunc(width));
    this.lastWidth = safeWidth;
    const key: WorkflowConsoleRenderCacheKey = {
      width: safeWidth,
      generation: this.cacheGeneration,
      detailVersion: consoleDetailVersion(this.runDetail),
      density: CONSOLE_FACET_DENSITY,
      lineBudget: CONSOLE_FACET_LINE_BUDGET,
      theme: this.theme,
    };
    if (sameConsoleRenderCacheKey(this.cachedKey, key)) {
      return this.cachedLines!;
    }

    const lines = safeWidth < MINIMUM_FRAME_COLUMNS
      ? this.renderTiny(safeWidth)
      : this.renderFrame(safeWidth);
    this.cachedKey = key;
    this.cachedLines = lines;
    return lines;
  }

  invalidate(): void {
    this.cacheGeneration++;
    this.cachedKey = undefined;
    this.cachedLines = undefined;
  }

  private renderFrame(width: number): string[] {
    const bodyRows = this.viewportRows - 6;
    const lines = [
      topBorder(width, this.topTitle(), this.theme),
      frameLine(this.renderTabs(width - 2), width, this.theme),
      this.isWide(width)
        ? splitBorder(width, this.theme)
        : middleBorder(width, this.theme),
      ...(this.isWide(width)
        ? this.renderWideBody(width, bodyRows)
        : this.renderSingleBody(width, bodyRows)),
      middleBorder(width, this.theme),
      frameLine(this.renderActionBar(width - 2), width, this.theme),
      bottomBorder(width, this.theme),
    ];
    return lines.map(line => truncateToWidth(line, width, ""));
  }

  private renderTiny(width: number): string[] {
    const item = this.selectedItemLabel();
    const tabs = `1 Runs ${this.snapshot.runs.length}  2 Library ${this.snapshot.definitions.length}  3 !${this.snapshot.attention.length}`;
    const lines = [
      this.theme.fg("accent", this.theme.bold("WORKFLOWS")),
      this.theme.fg("dim", clean(this.snapshot.projectLabel, 128)),
      tabs,
      "",
      this.theme.fg("text", item || "No items"),
      this.theme.fg("dim", "1–3 section · Esc close"),
    ];
    while (lines.length < this.viewportRows) lines.push("");
    return lines.slice(0, this.viewportRows)
      .map(line => padToWidth(truncateToWidth(line, width, ""), width));
  }

  private renderWideBody(width: number, height: number): string[] {
    const innerWidth = width - 2;
    const leftWidth = clamp(Math.floor(innerWidth * 0.36), 34, 44);
    const rightWidth = innerWidth - leftWidth - 1;
    const left = this.renderListPane(leftWidth, height, this.state.focus === "list");
    const right = this.renderDetailPane(rightWidth, height, this.state.focus === "detail");
    const divider = this.theme.fg("borderMuted", "│");
    return Array.from({ length: height }, (_, index) =>
      `${divider}${padToWidth(left[index] ?? "", leftWidth)}${divider}${padToWidth(right[index] ?? "", rightWidth)}${divider}`);
  }

  private renderSingleBody(width: number, height: number): string[] {
    const innerWidth = width - 2;
    const detail = this.state.narrowDetail;
    const pane = detail
      ? this.renderDetailPane(innerWidth, height, true)
      : this.renderListPane(innerWidth, height, true);
    return pane.map(line => frameLine(line, width, this.theme));
  }

  private renderListPane(width: number, height: number, focused: boolean): string[] {
    const section = this.state.section;
    const count = this.itemCount(section);
    const selected = this.state.selected[section];
    const itemHeight = 2;
    const itemRows = Math.max(0, height - 1);
    const pageSize = Math.max(1, Math.floor(itemRows / itemHeight));
    this.lastListPageSize = pageSize;
    const start = windowStart(selected, count, pageSize);
    const header = paneHeader(
      `${sectionLabel(section).toUpperCase()} · ${count}`,
      focused,
      width,
      this.theme,
    );
    const lines = [header];

    if (!count) {
      lines.push(this.theme.fg("dim", `  No ${sectionLabel(section).toLowerCase()}.`));
    } else {
      for (let index = start; index < Math.min(count, start + pageSize); index++) {
        const selectedItem = index === selected;
        const itemLines = this.renderListItem(section, index, width, selectedItem);
        lines.push(...itemLines);
      }
      if (count > pageSize && lines.length < height) {
        const end = Math.min(count, start + pageSize);
        lines.push(this.theme.fg("dim", `  ${start + 1}–${end} of ${count}`));
      }
    }
    return fill(lines, height, width);
  }

  private renderDetailPane(width: number, height: number, focused: boolean): string[] {
    const detail = this.renderDetail(width);
    const pageSize = Math.max(1, height - 1);
    this.lastDetailLineCount = detail.length;
    this.lastDetailPageSize = pageSize;
    const maximumOffset = Math.max(0, detail.length - pageSize);
    this.state.detailOffset = clamp(this.state.detailOffset, 0, maximumOffset);
    const range = detail.length > pageSize
      ? `${this.state.detailOffset + 1}–${Math.min(detail.length, this.state.detailOffset + pageSize)}/${detail.length}`
      : undefined;
    const header = paneHeader(
      this.detailTitle(),
      focused,
      width,
      this.theme,
      range,
    );
    return fill([
      header,
      ...detail.slice(this.state.detailOffset, this.state.detailOffset + pageSize),
    ], height, width);
  }

  private renderListItem(
    section: WorkflowConsoleSection,
    index: number,
    width: number,
    selected: boolean,
  ): string[] {
    const marker = selected ? this.theme.fg("accent", "›") : " ";
    let lines: [string, string];
    if (section === "runs") {
      const run = this.snapshot.runs[index]!;
      const title = runTitle(run);
      const duration = formatDuration(run.startedAt ?? run.createdAt, run.endedAt ?? this.snapshot.observedAt);
      lines = [
        columns(
          `${marker} ${statusGlyph(run.status, this.theme)} ${this.theme.fg("text", title)}`,
          this.theme.fg("dim", duration),
          width,
        ),
        truncateToWidth(`    ${this.theme.fg(attentionColor(run), runSummary(run))}`, width),
      ];
    } else if (section === "library") {
      const definition = this.snapshot.definitions[index]!;
      const title = definition.title ?? humanizeWorkflowName(definition.name);
      lines = [
        columns(
          `${marker} ${this.theme.fg("text", clean(title, 192))}`,
          this.theme.fg("dim", definition.exposure),
          width,
        ),
        truncateToWidth(`    ${this.theme.fg("muted", authoritySummary(definition))}`, width),
      ];
    } else {
      const attention = this.snapshot.attention[index]!;
      const color = attention.kind === "failure" ? "error" : "warning";
      lines = [
        columns(
          `${marker} ${this.theme.fg(color, attention.kind === "failure" ? "×" : "!")} ${this.theme.fg("text", clean(attention.title, 192))}`,
          this.theme.fg("dim", formatAge(attention.createdAt, this.snapshot.observedAt)),
          width,
        ),
        truncateToWidth(`    ${this.theme.fg("muted", clean(attention.summary, 512))}`, width),
      ];
    }
    return selected
      ? lines.map(line => this.theme.bg("selectedBg", padToWidth(line, width)))
      : lines;
  }

  private renderDetail(width: number): string[] {
    if (this.state.section === "runs") {
      const run = this.selectedRun();
      if (!run) return [this.theme.fg("dim", "No run selected.")];
      if (this.runDetail.state === "ready"
        && this.runDetail.projection.runId === run.runId
        && this.runDetail.projection.revision >= run.revision
        && this.runDetail.databaseVersion === run.databaseVersion) {
        return this.renderRunDetail(this.runDetail.projection, width);
      }
      if (this.runDetail.state === "error"
        && this.runDetail.runId === run.runId
        && this.runDetail.revision === run.revision
        && this.runDetail.databaseVersion === run.databaseVersion) {
        return [
          this.theme.fg("error", "Unable to load run details."),
          this.theme.fg("muted", this.runDetail.message),
        ];
      }
      return [this.theme.fg("dim", "Loading run details…")];
    }
    if (this.state.section === "library") {
      const definition = this.selectedDefinition();
      return definition
        ? this.renderDefinitionDetail(definition, width)
        : [this.theme.fg("dim", "No definition selected.")];
    }
    const attention = this.selectedAttention();
    return attention
      ? this.renderAttentionDetail(attention, width)
      : [this.theme.fg("dim", "Nothing needs attention.")];
  }

  private renderRunDetail(run: WorkflowRunProjection, width: number): string[] {
    const current = currentOperation(run);
    const currentProgress = current
      ? run.observability.effectProgress.find(progress =>
          progress.operationId === current.operationId)
      : undefined;
    const observedUsage = aggregateUsage(run);
    const observedResources = aggregateResources(run);
    const facetLines = renderConsoleFacets(run, width, this.theme);
    const projectionIssueLines = renderConsoleProjectionIssues(
      run,
      this.theme,
    );
    const lines = [
      columns(
        `${statusGlyph(run.status, this.theme)} ${this.theme.bold(this.theme.fg("text", runTitle(run)))}`,
        this.theme.fg(statusColor(run.status), run.status.toUpperCase()),
        width,
      ),
      this.theme.fg("muted", clean(run.description, 2_000)),
      field("run", `${run.shortRunId} · ${originLabel(run)} · updated ${formatAge(run.updatedAt, this.snapshot.observedAt)}`, this.theme),
      field(
        "limits",
        `concurrency ${run.safety.concurrency} · max ${run.safety.maximumAgentLaunches} agents · ${sumOperations(run)} admitted`,
        this.theme,
      ),
      ...coordinatorHealthLines(run, this.snapshot.observedAt, this.theme),
      ...(observedUsage ? [field("usage", usageSummary(observedUsage), this.theme)] : []),
      ...(observedResources ? [field("resources", observedResources, this.theme)] : []),
      ...(current ? [field(
        "current",
        `${operationLabel(current)}${
          currentProgress ? ` · ${effectProgressSummary(currentProgress)}` : ""
        }`,
        this.theme,
      )] : []),
      ...(projectionIssueLines.length
        ? [
            "",
            sectionHeading("Semantic integrity", this.theme),
            ...projectionIssueLines,
          ]
        : []),
      ...(facetLines.length
        ? [
            "",
            sectionHeading("Semantics", this.theme),
            ...facetLines,
          ]
        : []),
      "",
      sectionHeading("Execution", this.theme),
      ...run.operations.map(operation => renderOperation(operation, this.snapshot.observedAt, width, this.theme)),
      ...(run.operationOmittedCount
        ? [this.theme.fg("dim", `  … ${run.operationOmittedCount} operations omitted`)]
        : []),
    ];

    if (run.observability.effectProgress.length) {
      lines.push("", sectionHeading("Live host effects", this.theme));
      for (const progress of run.observability.effectProgress) {
        const operation = run.operations.find(value =>
          value.operationId === progress.operationId);
        lines.push(columns(
          `${statusGlyph("running", this.theme)} ${
            this.theme.fg(
              "text",
              operation ? operationLabel(operation) : "Host effect",
            )
          }`,
          this.theme.fg("dim", effectProgressSummary(progress)),
          width,
        ));
        lines.push(field(
          "updated",
          formatAge(progress.updatedAt, this.snapshot.observedAt),
          this.theme,
        ));
      }
    }

    const liveAgents = run.observability.attempts.filter(attempt =>
      attempt.agent && ["running", "waiting"].includes(attempt.status));
    if (liveAgents.length) {
      lines.push("", sectionHeading("Live agents", this.theme));
      for (const attempt of liveAgents) {
        const agent = attempt.agent!;
        const operation = run.operations.find(value =>
          value.operationId === attempt.operationId);
        lines.push(columns(
          `${statusGlyph("running", this.theme)} ${this.theme.fg("text", operation ? operationLabel(operation) : "Agent")}`,
          this.theme.fg("dim", agent.phase),
          width,
        ));
        if (agent.model) lines.push(field(
          "model",
          `${agent.model} · turn ${agent.progress.modelTurn}`,
          this.theme,
        ));
        if (agent.progress.currentTool) {
          lines.push(field("tool", agent.progress.currentTool, this.theme));
        }
        if (agent.progress.message) {
          const counter = agent.progress.current !== undefined
            && agent.progress.total !== undefined
            ? ` · ${agent.progress.current}/${agent.progress.total}`
            : "";
          lines.push(field("progress", `${agent.progress.message}${counter}`, this.theme));
        }
        lines.push(field(
          "activity",
          `${agent.progress.toolCount} tools · ${agent.progress.retries} retries · updated ${formatAge(agent.updatedAt, this.snapshot.observedAt)}`,
          this.theme,
        ));
        lines.push(field("usage", usageSummary(agent.progress.usage), this.theme));
        for (const activity of agent.recentActivity.slice(-4)) {
          lines.push(`  ${this.theme.fg("dim", formatAge(activity.at, this.snapshot.observedAt))}  ${this.theme.fg("muted", clean(activity.summary, 512))}`);
        }
        if (agent.activityOmittedCount) {
          lines.push(this.theme.fg("dim", `  … ${agent.activityOmittedCount} earlier activities omitted`));
        }
      }
    }

    if (run.attention.length) {
      lines.push("", sectionHeading("Attention", this.theme));
      const summaries = new Map<string, number>();
      for (const attention of run.attention) {
        const summary = clean(attention.summary, 1_024);
        summaries.set(summary, (summaries.get(summary) ?? 0) + 1);
      }
      for (const [summary, count] of summaries) {
        lines.push(
          `${this.theme.fg("warning", "!")} ${
            this.theme.fg("text", summary)
          }${count > 1 ? this.theme.fg("dim", ` ×${count}`) : ""}`,
        );
      }
    }
    const failed = run.operations.find(operation => operation.failure);
    if (failed?.failure) {
      lines.push("", sectionHeading("Failure", this.theme));
      lines.push(...failureLines(failed.failure, this.theme));
    }
    return lines.map(line => truncateToWidth(line, width));
  }

  private renderDefinitionDetail(
    definition: WorkflowDefinitionReviewProjection,
    width: number,
  ): string[] {
    const title = definition.title ?? humanizeWorkflowName(definition.name);
    const concurrency = definition.concurrency ?? 1;
    const lines = [
      columns(
        this.theme.bold(this.theme.fg("text", clean(title, 192))),
        this.theme.fg(definition.exposure === "model" ? "warning" : "muted", definition.exposure.toUpperCase()),
        width,
      ),
      this.theme.fg("muted", clean(definition.description, 2_000)),
      field("id", definition.workflowId, this.theme),
      field("limits", `concurrency ${concurrency}`, this.theme),
      "",
      sectionHeading("Authority", this.theme),
      `  ${definition.authority.capabilities.length
        ? definition.authority.capabilities.map(capabilityLabel).join(" · ")
        : "No effects"}`,
      "",
      sectionHeading("Workers", this.theme),
      ...(definition.authority.descriptors.length
        ? definition.authority.descriptors.map(descriptor =>
          `  ${humanizeWorkflowName(descriptor.binding)} · ${descriptor.profile} · ${
            descriptor.kind === "agent-task"
              ? `${descriptor.access} · network ${descriptor.network}`
              : descriptor.effect
          }`)
        : [this.theme.fg("dim", "  No agent or command descriptors.")]),
      "",
      sectionHeading("Input", this.theme),
      ...schemaLines(definition.inputSchema, this.theme),
    ];
    return lines.map(line => truncateToWidth(line, width));
  }

  private renderAttentionDetail(
    attention: WorkflowConsoleAttention,
    width: number,
  ): string[] {
    const color = attention.kind === "failure" ? "error" : "warning";
    const lines = [
      columns(
        this.theme.bold(this.theme.fg("text", clean(attention.title, 192))),
        this.theme.fg(color, attention.kind.toUpperCase()),
        width,
      ),
      this.theme.fg("text", clean(attention.summary, 2_000)),
      "",
      ...(attention.workflowId ? [field("workflow", attention.workflowId, this.theme)] : []),
      ...(attention.shortRunId ? [field("run", attention.shortRunId, this.theme)] : []),
      ...(attention.operationTitle ? [field("operation", attention.operationTitle, this.theme)] : []),
      field(
        attention.kind === "failure" ? "failed" : "waiting",
        formatAge(attention.createdAt, this.snapshot.observedAt),
        this.theme,
      ),
      ...(attention.facts?.length
        ? ["", sectionHeading("Facts", this.theme), ...attention.facts.map(fact =>
          field(fact.label, clean(fact.value, 2_000), this.theme))]
        : []),
      "",
      this.theme.fg(
        "dim",
        attention.kind === "failure"
          ? "This run is terminal. Replay starts a new durable run."
          : "Closing the console leaves this durable item waiting.",
      ),
    ];
    return lines.map(line => truncateToWidth(line, width));
  }

  private renderTabs(width: number): string {
    const compact = width < 64;
    const labels: Array<[WorkflowConsoleSection, string]> = compact
      ? [
          ["runs", `1 Runs ${this.snapshot.runs.length}`],
          ["library", `2 Library ${this.snapshot.definitions.length}`],
          ["attention", `3 !${this.snapshot.attention.length}`],
        ]
      : [
          ["runs", `1 Runs ${this.snapshot.runs.length}`],
          ["library", `2 Library ${this.snapshot.definitions.length}`],
          ["attention", `3 Attention ${this.snapshot.attention.length}`],
        ];
    const rendered = labels.map(([section, label]) => {
      if (section === this.state.section) return this.theme.fg("accent", this.theme.bold(label));
      if (section === "attention" && this.snapshot.attention.length) return this.theme.fg("warning", label);
      return this.theme.fg("muted", label);
    }).join(this.theme.fg("dim", "  ·  "));
    return truncateToWidth(` ${rendered}`, width);
  }

  private renderActionBar(width: number): string {
    const hints: string[] = [];
    if (this.detailHasFocus()) {
      if (this.state.section === "library") hints.push("l launch");
      if (this.state.section === "attention") {
        hints.push(this.selectedAttention()?.kind === "failure"
          ? "Enter replay"
          : "Enter review");
      }
      hints.push("↑↓ scroll", "← back", "Esc back");
    } else {
      if (this.state.section === "runs") {
        const run = this.selectedRun();
        if (run?.status === "running" || run?.status === "queued") hints.push("Space pause");
        if (run?.status === "paused") hints.push("Space resume");
        if (run?.status === "waiting" && this.attentionForRun(run.runId)) hints.push("a review");
        if (run && !isTerminal(run.status)) hints.push("x stop");
        if (run && isTerminal(run.status)) hints.push("r replay");
      }
      if (this.state.section === "library") hints.push("l launch");
      if (this.state.section === "attention") {
        hints.push(this.selectedAttention()?.kind === "failure"
          ? "a replay"
          : "a review");
      }
      hints.push("↑↓ select", "Enter inspect", "←→ section", "Esc close");
    }
    return this.theme.fg("dim", fitHints(hints, width));
  }

  private topTitle(): string {
    return `${this.theme.fg("accent", this.theme.bold("WORKFLOWS"))} ${this.theme.fg("dim", `· ${clean(this.snapshot.projectLabel, 256)}`)}`;
  }

  private detailTitle(): string {
    const suffix = this.state.section === "runs"
      ? this.selectedRun()?.shortRunId
      : this.state.section === "library"
        ? this.selectedDefinition()?.workflowId
        : this.selectedAttention()?.kind;
    return `DETAIL${suffix ? ` · ${clean(suffix, 128)}` : ""}`;
  }

  private selectedItemLabel(): string {
    if (this.state.section === "runs") {
      const run = this.selectedRun();
      return run ? `${run.status} · ${runTitle(run)}` : "";
    }
    if (this.state.section === "library") {
      const definition = this.selectedDefinition();
      return definition
        ? definition.title ?? humanizeWorkflowName(definition.name)
        : "";
    }
    return this.selectedAttention()?.title ?? "";
  }

  private selectFirstAttentionWhenUseful(): void {
    if (!this.snapshot.attention.length) return;
    this.state.section = "attention";
  }

  private restoreViewState(viewState: WorkflowConsoleViewState): void {
    this.state.section = viewState.section;
    this.state.focus = viewState.focus;
    this.state.narrowDetail = viewState.narrowDetail;
    this.state.detailOffset = Number.isSafeInteger(viewState.detailOffset)
      && viewState.detailOffset >= 0
      ? viewState.detailOffset
      : 0;
    for (const section of sections()) {
      const key = viewState.selectedKeys[section];
      const index = key === undefined ? -1 : this.itemKeys(section).indexOf(key);
      this.state.selected[section] = Math.max(0, index);
    }

    if (this.state.section === "attention"
      && this.snapshot.attention.length === 0
      && this.snapshot.runs.length > 0) {
      this.state.section = "runs";
      const runIndex = viewState.selectedAttentionRunId
        ? this.snapshot.runs.findIndex(run =>
            run.runId === viewState.selectedAttentionRunId)
        : -1;
      if (runIndex >= 0) this.state.selected.runs = runIndex;
    }
    if (this.itemCount(this.state.section) === 0) {
      const fallback = sections().find(section => this.itemCount(section) > 0);
      if (fallback) this.state.section = fallback;
      this.state.focus = "list";
      this.state.narrowDetail = false;
      this.state.detailOffset = 0;
    }
  }

  private backOrClose(): void {
    if (this.detailHasFocus()) {
      this.backToList();
      return;
    }
    this.onClose?.();
  }

  private backToList(): void {
    this.state.focus = "list";
    this.state.narrowDetail = false;
    this.state.detailOffset = 0;
    this.changed();
  }

  private changeSection(section: WorkflowConsoleSection): void {
    if (this.state.section === section && !this.detailHasFocus()) return;
    this.state.section = section;
    this.state.focus = "list";
    this.state.narrowDetail = false;
    this.state.detailOffset = 0;
    this.changed(section === "runs");
  }

  private cycleSection(direction: -1 | 1): void {
    const all = sections();
    const index = all.indexOf(this.state.section);
    this.changeSection(all[(index + direction + all.length) % all.length]!);
  }

  private move(direction: -1 | 1): void {
    if (this.detailHasFocus()) {
      this.scrollDetail(direction);
      return;
    }
    const count = this.itemCount(this.state.section);
    if (!count) return;
    const current = this.state.selected[this.state.section];
    const next = clamp(current + direction, 0, count - 1);
    if (next === current) return;
    this.state.selected[this.state.section] = next;
    this.state.detailOffset = 0;
    this.changed(this.state.section === "runs");
  }

  private movePage(direction: -1 | 1): void {
    if (this.detailHasFocus()) {
      this.scrollDetail(direction * this.lastDetailPageSize);
      return;
    }
    const count = this.itemCount(this.state.section);
    if (!count) return;
    const current = this.state.selected[this.state.section];
    const next = clamp(current + direction * this.lastListPageSize, 0, count - 1);
    if (next === current) return;
    this.state.selected[this.state.section] = next;
    this.state.detailOffset = 0;
    this.changed(this.state.section === "runs");
  }

  private moveToBoundary(boundary: "start" | "end"): void {
    if (this.detailHasFocus()) {
      const next = boundary === "start"
        ? 0
        : Math.max(0, this.lastDetailLineCount - this.lastDetailPageSize);
      if (next !== this.state.detailOffset) {
        this.state.detailOffset = next;
        this.changed();
      }
      return;
    }
    const count = this.itemCount(this.state.section);
    if (!count) return;
    const next = boundary === "start" ? 0 : count - 1;
    if (next === this.state.selected[this.state.section]) return;
    this.state.selected[this.state.section] = next;
    this.state.detailOffset = 0;
    this.changed(this.state.section === "runs");
  }

  private scrollDetail(delta: number): void {
    const maximum = Math.max(0, this.lastDetailLineCount - this.lastDetailPageSize);
    const next = clamp(this.state.detailOffset + delta, 0, maximum);
    if (next === this.state.detailOffset) return;
    this.state.detailOffset = next;
    this.changed();
  }

  private enter(): void {
    if (!this.itemCount(this.state.section)) return;
    if (!this.detailHasFocus()) {
      if (this.isWide()) this.state.focus = "detail";
      else this.state.narrowDetail = true;
      this.state.detailOffset = 0;
      this.changed();
      return;
    }
    if (this.state.section === "library") {
      const definition = this.selectedDefinition();
      if (definition) this.onAction?.({ kind: "launch", workflowId: definition.workflowId });
    } else if (this.state.section === "attention") {
      const attention = this.selectedAttention();
      if (attention) this.emitReview(attention);
    }
  }

  private emitPauseOrResume(): void {
    const run = this.selectedRun();
    if (!run) return;
    if (run.status === "running" || run.status === "queued") {
      this.onAction?.({ kind: "pause", runId: run.runId });
    } else if (run.status === "paused") {
      this.onAction?.({ kind: "resume", runId: run.runId });
    }
  }

  private emitReview(attention: WorkflowConsoleAttention): void {
    this.onAction?.({
      kind: "review",
      attentionId: attention.id,
      ...(attention.runId ? { runId: attention.runId } : {}),
    });
  }

  private selectedAttentionForAction(): WorkflowConsoleAttention | undefined {
    if (this.state.section === "attention") return this.selectedAttention();
    if (this.state.section === "runs") {
      const run = this.selectedRun();
      return run ? this.attentionForRun(run.runId) : undefined;
    }
    return undefined;
  }

  private attentionForRun(runId: string): WorkflowConsoleAttention | undefined {
    return this.snapshot.attention.find(attention => attention.runId === runId);
  }

  private detailHasFocus(): boolean {
    return this.isWide() ? this.state.focus === "detail" : this.state.narrowDetail;
  }

  private isWide(width = this.lastWidth): boolean {
    return width >= WIDE_LAYOUT_COLUMNS;
  }

  private selectedRun(): WorkflowConsoleRunSummary | undefined {
    return this.snapshot.runs[this.state.selected.runs];
  }

  private selectedDefinition(): WorkflowDefinitionReviewProjection | undefined {
    return this.snapshot.definitions[this.state.selected.library];
  }

  private selectedAttention(): WorkflowConsoleAttention | undefined {
    return this.snapshot.attention[this.state.selected.attention];
  }

  private itemCount(section: WorkflowConsoleSection): number {
    if (section === "runs") return this.snapshot.runs.length;
    if (section === "library") return this.snapshot.definitions.length;
    return this.snapshot.attention.length;
  }

  private selectedKey(section: WorkflowConsoleSection): string | undefined {
    return this.itemKeys(section)[this.state.selected[section]];
  }

  private itemKeys(section: WorkflowConsoleSection): string[] {
    if (section === "runs") return this.snapshot.runs.map(run => run.runId);
    if (section === "library") return this.snapshot.definitions.map(definition => definition.workflowId);
    return this.snapshot.attention.map(attention => attention.id);
  }

  private changed(runSelectionChanged = false): void {
    this.invalidate();
    this.onChange?.();
    if (runSelectionChanged) {
      const run = this.selectedRunForDetail();
      if (run) this.onRunSelection?.(run);
    }
  }
}

function sections(): WorkflowConsoleSection[] {
  return ["runs", "library", "attention"];
}

function renderConsoleFacets(
  run: WorkflowRunProjection,
  width: number,
  theme: WorkflowConsoleTheme,
): string[] {
  const lines: string[] = [];
  let remaining = CONSOLE_FACET_LINE_BUDGET
    - (run.worklistFacetOmittedCount > 0 ? 1 : 0);
  for (let index = 0; index < run.facets.length && remaining > 0; index++) {
    const separator = lines.length > 0 ? 1 : 0;
    if (separator && remaining > 1) {
      lines.push("");
      remaining--;
    }
    const facetsLeft = run.facets.length - index;
    const share = Math.max(1, Math.floor(remaining / facetsLeft));
    const rendered = renderWorkflowFacet(run.facets[index]!, {
      width,
      density: CONSOLE_FACET_DENSITY,
      lineBudget: share,
      theme,
    });
    lines.push(...rendered);
    remaining -= rendered.length;
  }
  if (run.worklistFacetOmittedCount > 0) {
    lines.push(theme.fg(
      "dim",
      `… ${run.worklistFacetOmittedCount} ${
        run.worklistFacetOmittedCount === 1
          ? "worklist"
          : "worklists"
      } omitted`,
    ));
  }
  return lines;
}

function renderConsoleProjectionIssues(
  run: WorkflowRunProjection,
  theme: WorkflowConsoleTheme,
): string[] {
  const lines: string[] = [];
  for (const issue of run.projectionIssues) {
    if (lines.length > 0) lines.push("");
    lines.push(
      `${theme.fg("error", "×")} ${
        theme.fg("error", workflowProjectionIssueHeadline(issue))
      }`,
      `  ${theme.fg("muted", clean(issue.summary, 1_024))}`,
      field("code", clean(issue.code, 256), theme),
    );
    if (issue.operationId) {
      lines.push(field(
        "operation",
        clean(issue.operationId, 512),
        theme,
      ));
    }
    if (issue.facetId) {
      lines.push(field(
        "facet",
        clean(issue.facetId, 512),
        theme,
      ));
    }
  }
  return lines;
}

function consoleDetailVersion(detail: RunDetailState): string {
  switch (detail.state) {
    case "idle":
      return "idle";
    case "loading":
    case "error":
      return [
        detail.state,
        detail.runId,
        detail.revision,
        detail.databaseVersion,
      ].join(":");
    case "ready":
      return [
        detail.state,
        detail.projection.runId,
        detail.projection.revision,
        detail.projection.latestEventSequence,
        detail.projection.observability.updateToken,
        detail.databaseVersion,
      ].join(":");
  }
}

function sameConsoleRenderCacheKey(
  left: WorkflowConsoleRenderCacheKey | undefined,
  right: WorkflowConsoleRenderCacheKey,
): boolean {
  return Boolean(left
    && left.width === right.width
    && left.generation === right.generation
    && left.detailVersion === right.detailVersion
    && left.density === right.density
    && left.lineBudget === right.lineBudget
    && left.theme === right.theme);
}

function effectProgressSummary(
  progress: WorkflowRunProjection[
    "observability"
  ]["effectProgress"][number],
): string {
  const counter = progress.current !== undefined
    && progress.total !== undefined
    ? `${progress.current}/${progress.total}`
    : progress.current !== undefined
      ? String(progress.current)
      : progress.total !== undefined
        ? `total ${progress.total}`
        : undefined;
  return [
    progress.message ? clean(progress.message, 512) : undefined,
    counter,
  ].filter((value): value is string => Boolean(value)).join(" · ")
    || "working";
}

function sectionLabel(section: WorkflowConsoleSection): string {
  if (section === "runs") return "Runs";
  if (section === "library") return "Library";
  return "Attention";
}

function normalizeRows(rows: number | undefined): number {
  return clamp(
    Math.trunc(rows ?? DEFAULT_VIEWPORT_ROWS),
    MINIMUM_VIEWPORT_ROWS,
    MAXIMUM_VIEWPORT_ROWS,
  );
}

function topBorder(width: number, title: string, theme: WorkflowConsoleTheme): string {
  const inner = width - 2;
  const label = truncateToWidth(` ${title} `, inner, "");
  const fillWidth = Math.max(0, inner - visibleWidth(label));
  return `${theme.fg("borderMuted", "┌")}${label}${theme.fg("borderMuted", "─".repeat(fillWidth))}${theme.fg("borderMuted", "┐")}`;
}

function middleBorder(width: number, theme: WorkflowConsoleTheme): string {
  return theme.fg("borderMuted", `├${"─".repeat(Math.max(0, width - 2))}┤`);
}

function splitBorder(width: number, theme: WorkflowConsoleTheme): string {
  const inner = width - 2;
  const left = clamp(Math.floor(inner * 0.36), 34, 44);
  const right = inner - left - 1;
  return theme.fg(
    "borderMuted",
    `├${"─".repeat(left)}┼${"─".repeat(right)}┤`,
  );
}

function bottomBorder(width: number, theme: WorkflowConsoleTheme): string {
  return theme.fg("borderMuted", `└${"─".repeat(Math.max(0, width - 2))}┘`);
}

function frameLine(
  content: string,
  width: number,
  theme: WorkflowConsoleTheme,
): string {
  const edge = theme.fg("borderMuted", "│");
  return `${edge}${padToWidth(content, Math.max(0, width - 2))}${edge}`;
}

function paneHeader(
  label: string,
  focused: boolean,
  width: number,
  theme: WorkflowConsoleTheme,
  range?: string,
): string {
  return columns(
    `${focused ? theme.fg("accent", "▶") : theme.fg("dim", "·")} ${
      focused ? theme.fg("accent", theme.bold(clean(label, 256))) : theme.fg("muted", clean(label, 256))
    }`,
    range ? theme.fg("dim", range) : "",
    width,
  );
}

function fill(lines: string[], height: number, width: number): string[] {
  const bounded = lines.slice(0, height).map(line => truncateToWidth(line, width));
  while (bounded.length < height) bounded.push("");
  return bounded;
}

function windowStart(selected: number, count: number, pageSize: number): number {
  if (count <= pageSize) return 0;
  return clamp(selected - Math.floor(pageSize / 2), 0, count - pageSize);
}

function columns(left: string, right: string, width: number): string {
  if (!right) return truncateToWidth(left, width);
  const rightWidth = visibleWidth(right);
  if (rightWidth + 2 >= width) return truncateToWidth(left, width);
  const leftWidth = width - rightWidth - 1;
  const clippedLeft = truncateToWidth(left, leftWidth);
  return `${clippedLeft}${" ".repeat(Math.max(1, width - visibleWidth(clippedLeft) - rightWidth))}${right}`;
}

function fitHints(hints: readonly string[], width: number): string {
  if (!hints.length) return "";
  const mandatory = hints.at(-1)!;
  const selected: string[] = [];
  for (const hint of hints.slice(0, -1)) {
    const candidate = [...selected, hint, mandatory].join(" · ");
    if (visibleWidth(candidate) > width) break;
    selected.push(hint);
  }
  const result = [...selected, mandatory].join(" · ");
  return truncateToWidth(result, width);
}

function runTitle(
  run: WorkflowConsoleRunSummary | WorkflowRunProjection,
): string {
  return workflowDisplayName(run);
}

function runSummary(run: WorkflowConsoleRunSummary): string {
  return clean(run.summary, 512);
}

function coordinatorHealthLines(
  run: WorkflowRunProjection,
  observedAt: string,
  theme: WorkflowConsoleTheme,
): string[] {
  const coordinator = run.observability.coordinator;
  if (!coordinator) return [field("health", "unobserved", theme, "muted")];
  if (coordinator.state === "active") {
    const age = Math.max(0, Date.parse(observedAt) - Date.parse(coordinator.heartbeatAt));
    return age <= COORDINATOR_TELEMETRY_LIMITS.staleMs
      ? [field("health", `coordinator healthy · heartbeat ${formatAge(coordinator.heartbeatAt, observedAt)}`, theme, "success")]
      : [field("health", `coordinator stale · last heartbeat ${formatAge(coordinator.heartbeatAt, observedAt)}`, theme, "warning")];
  }
  return [field(
    "health",
    coordinator.state === "settled" ? "coordinator settled" : "coordinator exited before settlement",
    theme,
    coordinator.state === "settled" ? "muted" : "error",
  )];
}

function usageSummary(value: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  providerRequests: number;
  cost: number;
}): string {
  const tokens = value.inputTokens + value.outputTokens;
  const tokenText = tokens >= 1_000 ? `${(tokens / 1_000).toFixed(1)}k tok` : `${tokens} tok`;
  const cost = value.cost > 0 ? ` · $${value.cost.toFixed(4).replace(/0+$/u, "").replace(/\.$/u, "")}` : "";
  return `${tokenText} · ${value.providerRequests} requests${cost}`;
}

function aggregateUsage(run: WorkflowRunProjection): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  providerRequests: number;
  cost: number;
} | undefined {
  const total = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    providerRequests: 0,
    cost: 0,
  };
  for (const attempt of run.observability.attempts) {
    const source = attempt.agent && ["running", "waiting"].includes(attempt.status)
      ? attempt.agent.progress.usage as unknown as Record<string, unknown>
      : attempt.usage;
    for (const field of [
      "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens",
      "providerRequests", "cost",
    ] as const) {
      const value = source[field];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        total[field] += value;
      }
    }
  }
  return total.inputTokens || total.outputTokens || total.providerRequests || total.cost
    ? total
    : undefined;
}

function aggregateResources(run: WorkflowRunProjection): string | undefined {
  let cpuUsec = 0;
  let ioBytes = 0;
  let memoryPeak = 0;
  for (const attempt of run.observability.attempts) {
    const resources = attempt.resources;
    if (!resources) continue;
    cpuUsec += numeric(resources.cpuUsec);
    ioBytes += numeric(resources.ioReadBytes) + numeric(resources.ioWriteBytes);
    memoryPeak = Math.max(memoryPeak, numeric(resources.memoryPeakBytes));
  }
  const parts = [
    ...(cpuUsec ? [`cpu ${formatDurationMs(cpuUsec / 1_000)}`] : []),
    ...(memoryPeak ? [`peak ${formatBytes(memoryPeak)}`] : []),
    ...(ioBytes ? [`io ${formatBytes(ioBytes)}`] : []),
  ];
  return parts.length ? parts.join(" · ") : undefined;
}

function numeric(value: JsonValue | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function formatDurationMs(value: number): string {
  if (value < 1_000) return `${Math.round(value)}ms`;
  return `${(value / 1_000).toFixed(1).replace(/\.0$/u, "")}s`;
}

function formatBytes(value: number): string {
  if (value < 1_024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1).replace(/\.0$/u, "")} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1).replace(/\.0$/u, "")} MiB`;
}

function currentOperation(run: WorkflowRunProjection): WorkflowOperationProjection | undefined {
  return [...run.operations].reverse().find(operation =>
    operation.status === "running" || operation.status === "waiting")
    ?? run.operations.at(-1);
}

function operationLabel(operation: WorkflowOperationProjection): string {
  const label = workflowOperationLabel(operation);
  return clean(
    operation.laneKey ? `${operation.laneKey} · ${label}` : label,
    512,
  );
}

function renderOperation(
  operation: WorkflowOperationProjection,
  observedAt: string,
  width: number,
  theme: WorkflowConsoleTheme,
): string {
  const indent = "  ".repeat(Math.min(4, operation.depth + 1));
  const replay = operation.replay ? `${theme.fg("accent", "↻")} ` : "";
  const left = `${indent}${statusGlyph(operation.status, theme)} ${replay}${theme.fg("text", operationLabel(operation))}`;
  const right = theme.fg(
    "dim",
    formatDuration(operation.createdAt, operation.endedAt ?? observedAt),
  );
  return columns(left, right, width);
}

function statusGlyph(
  status: WorkflowRunProjection["status"] | WorkflowOperationProjection["status"],
  theme: WorkflowConsoleTheme,
): string {
  const glyph = status === "queued"
    ? "○"
    : status === "running"
      ? "●"
      : status === "waiting"
        ? "!"
        : status === "paused"
          ? "‖"
          : status === "completed"
            ? "✓"
            : status === "failed"
              ? "×"
              : "■";
  return theme.fg(statusColor(status), glyph);
}

function statusColor(
  status: WorkflowRunProjection["status"] | WorkflowOperationProjection["status"] | "passed",
): "accent" | "success" | "warning" | "error" | "dim" {
  if (status === "running") return "accent";
  if (status === "completed" || status === "passed") return "success";
  if (status === "waiting" || status === "paused") return "warning";
  if (status === "failed") return "error";
  return "dim";
}

function attentionColor(
  run: WorkflowConsoleRunSummary,
): "warning" | "error" | "muted" {
  if (run.status === "failed") return "error";
  if (run.requiresAttention) return "warning";
  return "muted";
}

function originLabel(run: WorkflowRunProjection): string {
  if (run.origin.kind === "schedule") {
    return `schedule ${run.origin.scheduleId.slice("schedule_".length, "schedule_".length + 8)}`;
  }
  return `${run.origin.authority} · ${run.origin.mode}`;
}

function sumOperations(run: WorkflowRunProjection): number {
  return Object.values(run.operationCounts).reduce(
    (total, value) => total + (value ?? 0),
    0,
  );
}

function authoritySummary(definition: WorkflowDefinitionReviewProjection): string {
  const capabilities = definition.authority.capabilities.map(capabilityLabel);
  return capabilities.length ? capabilities.join(" · ") : "No effects";
}

function capabilityLabel(capability: string): string {
  if (capability === "read-project") return "read project";
  if (capability === "proposal-write") return "proposal write";
  if (capability === "host-command") return "commands";
  if (capability === "mediated-network") return "research network";
  if (capability === "human-input") return "human input";
  return humanizeWorkflowName(capability);
}

function schemaLines(
  schema: JsonObject,
  theme: WorkflowConsoleTheme,
): string[] {
  const properties = plainObject(schema.properties);
  if (!properties || !Object.keys(properties).length) {
    return [theme.fg("dim", "  No input fields.")];
  }
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((value): value is string => typeof value === "string")
      : [],
  );
  return Object.entries(properties).map(([name, value]) => {
    const fieldSchema = plainObject(value);
    const type = typeof fieldSchema?.type === "string"
      ? fieldSchema.type
      : Array.isArray(fieldSchema?.enum)
        ? "choice"
        : "value";
    const choices = Array.isArray(fieldSchema?.enum)
      ? ` · ${fieldSchema.enum.map(item => String(item)).join("/")}`
      : "";
    return `  ${theme.fg("text", clean(name, 128))} · ${type}${required.has(name) ? " · required" : ""}${choices}`;
  });
}

function plainObject(value: JsonValue | undefined): JsonObject | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value;
}

function failureLines(
  failure: JsonObject,
  theme: WorkflowConsoleTheme,
): string[] {
  const summary = textValue(failure.summary)
    ?? textValue(failure.message)
    ?? "Workflow effect failed";
  const category = [textValue(failure.category), textValue(failure.code)]
    .filter((value): value is string => value !== undefined)
    .join(" · ");
  const effect = [textValue(failure.effectKind), textValue(failure.name)]
    .filter((value): value is string => value !== undefined)
    .join(" · ");
  return [
    theme.fg("error", clean(summary, 2_000)),
    ...(category ? [field("code", category, theme, "error")] : []),
    ...(effect ? [field("effect", effect, theme)] : []),
    ...(typeof failure.retryable === "boolean"
      ? [field("retryable", failure.retryable ? "yes" : "no", theme)]
      : []),
  ];
}

function textValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function field(
  label: string,
  value: string,
  theme: WorkflowConsoleTheme,
  color: "text" | "muted" | "success" | "warning" | "error" = "text",
): string {
  return `${theme.fg("dim", `${label.padEnd(10)} `)}${theme.fg(color, clean(value, 4_096))}`;
}

function sectionHeading(label: string, theme: WorkflowConsoleTheme): string {
  return theme.fg("accent", theme.bold(label.toUpperCase()));
}

function formatDuration(start: string, end: string): string {
  const milliseconds = Math.max(0, date(end) - date(start));
  const seconds = Math.floor(milliseconds / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d${String(hours % 24).padStart(2, "0")}h`;
}

function formatAge(start: string, end: string): string {
  return `${formatDuration(start, end)} ago`;
}

function date(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isTerminal(status: WorkflowRunProjection["status"]): boolean {
  return status === "completed" || status === "failed" || status === "stopped";
}

function clean(value: unknown, maximum = 4_096): string {
  return sanitizeRenderedLine(value, maximum);
}
