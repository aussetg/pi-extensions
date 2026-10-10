import path from "node:path";
import { hasPatchChildren } from "../patch-bridge/records.ts";
import { renderPatchChildren } from "../patch-bridge/render.ts";
import { DEFAULT_MAX_BYTES, formatSize, keyHint } from "@earendil-works/pi-coding-agent";
import {
  sliceByColumn,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";
import {
  querySharedSyntaxCaptures,
  treeSitterColumnToStringIndex,
  type TreeSitterCapture,
} from "../pierre/syntax-service.ts";
import { conservativeShellAnalysis } from "../shell-analysis/analyze.ts";
import {
  cachedShellAnalysis,
  requestShellAnalyses,
} from "../shell-analysis/service.ts";
import {
  normalizeExecutedShellEvents,
  normalizeShellEvents,
  shellEventCwd,
} from "../shell-analysis/normalize.ts";
import {
  canCoalesceShellAnalysis,
  canSummarizeShellAnalysis,
  canSuppressShellOutput,
} from "../shell-analysis/policy.ts";
import type {
  DynamicShellValue,
  LineRange,
  ListEvent,
  ListFilters,
  ReadEvent,
  ResultRecordSelection,
  SearchEvent,
  SearchFilters,
  SearchPattern,
  SearchScope,
  ShellAnalysis,
  ShellControlFlowNode,
  ShellEvent,
  ShellPath,
} from "../shell-analysis/types.ts";
import {
  binaryBashLineNotice,
  cleanShellPtyArtifacts,
  isBinaryLikeBashLine,
  stripBashModelExitStatusForDisplay,
  visualizeShellControlChars,
} from "./bash-model-output.ts";
import { ansiEscapePattern, stripAnsiEscapes } from "./shell-ansi.ts";
import { explicitBashTimeoutSeconds } from "./bash-timeout.ts";
import {
  isRecord,
  isToolError,
  normalizeLineEndings,
  textContent,
  type ShellContextLike,
  type ThemeLike,
  type ToolResultLike,
} from "./util.ts";

type RenderOptions = { expanded: boolean; isPartial: boolean };
type BashCallLine = string | TreeCallLine | PlainCommandCallLine;
type TreeCallLine = {
  type: "tree";
  branch: string;
  continuation: string;
  body: string;
  backgroundColor?: string;
};
type PlainCommandCallLine = {
  type: "plain_command";
  command: string;
  active: boolean;
  documentId?: string;
  timeout?: number;
  timing?: BashTiming;
};
type TimerHandle = ReturnType<typeof setInterval> & { unref?: () => void };
type SyntaxCategory =
  | "constant"
  | "comment"
  | "keyword"
  | "function"
  | "variable"
  | "string"
  | "number"
  | "type"
  | "operator"
  | "punctuation";

const BASH_PREVIEW_LINES = 5;
const BASH_INPUT_PREVIEW_LINES = 12;
const BASH_INPUT_PREVIEW_SOURCE_LINES = 12;
const BASH_INPUT_PREVIEW_CHARS = 3000;
const BASH_OUTPUT_SKIPPED_COUNT_MAX_CHARS = 256 * 1024;
const BASH_STATUS_GAP = 2;
const BASH_STATUS_MIN_COMMAND_WIDTH = 12;
const BASH_TIMING_VISIBILITY_THRESHOLD_MS = 30_000;
const MAX_REMEMBERED_ANSI_OUTPUTS = 200;
const MAX_REMEMBERED_BASH_CALLS = 500;
const rememberedAnsiOutputByToolCallId = new Map<string, string>();

// Pure UI bookkeeping for live-session coalescing. These maps never modify the
// persisted session, tool results, or model context; they only let later bash
// rows render visually inside the first adjacent exploratory bash row.
const bashCallRecordById = new Map<string, BashCallRecord>();
const bashCallGroupById = new Map<string, BashCallGroup>();
let activeBashGroupId: string | undefined;
let bashGroupSequence = 0;
let bashCoalescingGeneration = 0;
let bashCoalescingActive = false;
let currentAssistantStartGroupId: string | undefined;
// toolCallId → what the finished output proves about the call's `cd` commands.
type CdOutcome = "confirmed" | "unknown" | "failed";
const bashCdOutcomeById = new Map<string, CdOutcome>();

type BashCallRecord = {
  toolCallId: string;
  args: unknown;
  command: string;
  analysis: ShellAnalysis;
  analysisCwd: string;
  summarizable: boolean;
  coalescible: boolean;
  groupId?: string;
  generation: number;
  done: boolean;
  isError: boolean;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  hasPatchOperations?: boolean;
};

type BashCallGroup = {
  id: string;
  ids: string[];
  leaderId: string;
  generation: number;
  invalidate?: () => void;
};

type BashSummary = {
  command: string;
  analysis: ShellAnalysis;
  analysisCwd: string;
  summarizable: boolean;
  coalescible: boolean;
};

type BashTiming = {
  active: boolean;
  durationMs: number;
};

type ExploringAction = {
  event: ShellEvent;
  isError: boolean;
};

type ExploringTreeNode =
  | {
    kind: "action";
    action: ExploringAction;
    children: ExploringTreeNode[];
  }
  | {
    kind: "condition";
    operator: "&&" | "||";
    leftCommand: string;
    showCommand: boolean;
    isError: boolean;
    children: ExploringTreeNode[];
  };

type WrappedBashCallLine = {
  text: string;
  backgroundColor?: string;
};

type BashOutputPreview = {
  lines: string[];
  collapsed: boolean;
  skipped?: BashSkippedOutput;
};

type BashSkippedOutput = {
  lines: number;
  exact: boolean;
};

export function rememberBashAnsiOutput(toolCallId: string, output: string | undefined): void {
  rememberedAnsiOutputByToolCallId.delete(toolCallId);
  if (output === undefined) return;

  rememberedAnsiOutputByToolCallId.set(toolCallId, cleanShellPtyArtifacts(output));
  while (rememberedAnsiOutputByToolCallId.size > MAX_REMEMBERED_ANSI_OUTPUTS) {
    const oldest = rememberedAnsiOutputByToolCallId.keys().next().value;
    if (typeof oldest !== "string") break;
    rememberedAnsiOutputByToolCallId.delete(oldest);
  }
}

export function clearBashCoalescingState(): void {
  activeBashGroupId = undefined;
  currentAssistantStartGroupId = undefined;
  bashCoalescingActive = false;
  bashCoalescingGeneration = 0;
  bashCallRecordById.clear();
  bashCallGroupById.clear();
  bashCdOutcomeById.clear();
}

/**
 * Pi's bash tool feeds stdout and stderr into one buffer, and a failed `cd`
 * always prints `…: cd: …` there: summarized commands never redirect a cd's
 * stderr. Complete output without such a line therefore proves every `cd`
 * succeeded. Truncated output may have lost the line, and a binary-output
 * notice may have swallowed it with the stdout text it was appended to.
 *
 * A failed call whose paths depended on a `cd` leaves its exploration group
 * and keeps its output visible: the summary is wrong and the error explains
 * by how much. Parallel calls may already sit in the group behind it; those
 * move to a new group below it so no row merges across the failure.
 */
export function rememberBashCdOutcome(
  toolCallId: string,
  output: string,
  details: unknown,
): { detached: boolean; tailGroupId?: string } {
  const outcome: CdOutcome = /\bcd: /.test(output)
    ? "failed"
    : hasStructuredBashTruncationNotice(details) || output.includes("[Binary output omitted:")
    ? "unknown"
    : "confirmed";
  bashCdOutcomeById.delete(toolCallId);
  bashCdOutcomeById.set(toolCallId, outcome);
  while (bashCdOutcomeById.size > MAX_REMEMBERED_BASH_CALLS) {
    const oldest = bashCdOutcomeById.keys().next().value;
    if (typeof oldest !== "string") break;
    bashCdOutcomeById.delete(oldest);
  }

  const record = bashCallRecordById.get(toolCallId);
  if (outcome !== "failed" || !record || cdAssumptions(record.analysis).length === 0) {
    return { detached: false };
  }
  record.coalescible = false;
  const group = record.groupId ? bashCallGroupById.get(record.groupId) : undefined;
  if (!group) return { detached: true };

  const index = group.ids.indexOf(toolCallId);
  const tailIds = index < 0 ? [] : group.ids.slice(index + 1);
  const wasActive = activeBashGroupId === group.id;
  removeBashRecordFromGroup(toolCallId, group);
  record.groupId = undefined;

  let tail: BashCallGroup | undefined;
  if (tailIds.length > 0) {
    tail = createBashCallGroup(tailIds[0]!, group.generation);
    for (const id of tailIds) {
      const tailRecord = bashCallRecordById.get(id);
      if (tailRecord) moveBashRecordToGroup(tailRecord, tail);
    }
  }
  if (wasActive) activeBashGroupId = tail?.id;
  group.invalidate?.();
  return { detached: true, tailGroupId: tail?.id };
}

function cdAssumptions(analysis: ShellAnalysis): string[] {
  return [...new Set(analysis.events.flatMap((event) =>
    event.kind === "read" || event.kind === "search" || event.kind === "list"
      ? event.assumes ?? []
      : []
  ))];
}

/** `cd` commands that displayed paths of a finished call still assume. */
function unconfirmedCdAssumptions(analysis: ShellAnalysis, toolCallId: string | undefined): string[] {
  if (toolCallId !== undefined && bashCdOutcomeById.get(toolCallId) === "confirmed") return [];
  return cdAssumptions(analysis);
}

function cdFailedFor(analysis: ShellAnalysis, toolCallId: string | undefined): boolean {
  return toolCallId !== undefined &&
    bashCdOutcomeById.get(toolCallId) === "failed" &&
    cdAssumptions(analysis).length > 0;
}

function cdAssumptionNote(
  commands: string[],
  failed: boolean,
  theme: ThemeLike,
): string | undefined {
  const unique = [...new Set(commands)];
  if (unique.length === 0) return undefined;
  const list = unique.map(displayControlCommand).join(", ");
  if (failed) {
    return theme.fg(
      "warning",
      unique.length === 1
        ? `   ${list} failed: paths after it are wrong`
        : `   a cd failed: paths after ${list} may be wrong`,
    );
  }
  const subject = unique.length === 1 ? "it" : "one";
  return theme.fg("dim", `   paths after ${list} may be wrong if ${subject} failed`);
}

export function startBashCoalescingRun(): void {
  closeActiveBashGroup();
  currentAssistantStartGroupId = undefined;
  bashCoalescingActive = true;
  bashCoalescingGeneration += 1;
}

export function endBashCoalescingRun(): void {
  currentAssistantStartGroupId = undefined;
  bashCoalescingActive = false;
  closeActiveBashGroup();
}

export function beginBashCoalescingAssistantMessage(): void {
  currentAssistantStartGroupId = activeBashGroupId;
}

export function syncBashCoalescingAssistantMessage(
  message: unknown,
  finalized = false,
  cwd?: string,
): void | Promise<void> {
  if (!bashCoalescingActive || !isAssistantMessage(message)) return;
  const pending = prepareAssistantBashAnalyses(message.content, cwd);
  if (pending) {
    return pending.then(() => {
      syncPreparedBashCoalescingAssistantMessage(message, finalized, cwd);
    });
  }
  syncPreparedBashCoalescingAssistantMessage(message, finalized, cwd);
}

function syncPreparedBashCoalescingAssistantMessage(
  message: { role: "assistant"; content: unknown[] },
  finalized: boolean,
  cwd: string | undefined,
): void {
  const startGroupId = currentAssistantStartGroupId;
  const previousGroupId = activeBashGroupId;
  activeBashGroupId = scanAssistantBashCoalescing(
    message.content,
    startGroupId,
    bashCoalescingGeneration,
    false,
    finalized,
    cwd,
  );
  if (previousGroupId && previousGroupId !== activeBashGroupId) {
    bashCallGroupById.get(previousGroupId)?.invalidate?.();
  }
  if (finalized) currentAssistantStartGroupId = undefined;
}

export function restoreBashCoalescingGroupsFromMessages(
  messages: unknown[],
  cwd?: string,
): void | Promise<void> {
  const pending = prepareMessageBashAnalyses(messages, cwd);
  if (pending) {
    return pending.then(() => {
      restorePreparedBashCoalescingGroupsFromMessages(messages, cwd);
    });
  }
  restorePreparedBashCoalescingGroupsFromMessages(messages, cwd);
}

function restorePreparedBashCoalescingGroupsFromMessages(
  messages: unknown[],
  cwd: string | undefined,
): void {
  activeBashGroupId = undefined;
  currentAssistantStartGroupId = undefined;
  bashCoalescingActive = false;
  bashCoalescingGeneration += 1;

  let groupId: string | undefined;
  const finishGroup = () => {
    groupId = undefined;
  };

  for (const message of messages) {
    if (!isRecord(message)) continue;

    if (message.role === "user") {
      finishGroup();
      continue;
    }

    if (isAssistantMessage(message)) {
      groupId = scanAssistantBashCoalescing(
        message.content,
        groupId,
        bashCoalescingGeneration,
        true,
        true,
        cwd,
      );
      continue;
    }

    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      const record = bashCallRecordById.get(message.toolCallId);
      if (record) {
        record.done = true;
        record.isError ||= message.isError === true;
        const cd = rememberBashCdOutcome(message.toolCallId, messageText(message.content), message.details);
        if (cd.detached) groupId = cd.tailGroupId;
        const durationMs = bashDurationMs(message.details);
        if (durationMs !== undefined) record.durationMs = durationMs;
        if (hasPatchChildren(message.details)) markBashPatchOperations(message.toolCallId);
      }
    }
  }

  activeBashGroupId = undefined;
  trimBashCoalescingState();
}

export function rememberToolExecutionStart(
  toolName: string,
  toolCallId: string,
  args: unknown,
  cwd?: string,
): void | Promise<void> {
  if (toolName !== "bash") {
    closeActiveBashGroup();
    return;
  }

  const pending = prepareBashAnalyses([{
    command: bashCommandArg(args),
    cwd,
  }]);
  if (pending) {
    return pending.then(() => {
      rememberPreparedToolExecutionStart(toolCallId, args, cwd);
    });
  }
  rememberPreparedToolExecutionStart(toolCallId, args, cwd);
}

function rememberPreparedToolExecutionStart(
  toolCallId: string,
  args: unknown,
  cwd: string | undefined,
): void {
  const startedAt = Date.now();
  const summary = summarizeBashArgs(args, toolCallId, cwd);
  if (summary.command.trim() === "") return;

  const existing = bashCallRecordById.get(toolCallId);
  if (existing?.generation === bashCoalescingGeneration) {
    existing.args = args;
    existing.command = summary.command;
    existing.analysis = summary.analysis;
    existing.analysisCwd = summary.analysisCwd;
    existing.summarizable = summary.summarizable;
    existing.coalescible = summary.coalescible;
    existing.done = false;
    existing.startedAt = startedAt;
    existing.endedAt = undefined;
    existing.durationMs = undefined;
    if (!summary.coalescible) {
      if (existing.groupId) removeBashRecordFromGroup(existing.toolCallId, bashCallGroupById.get(existing.groupId));
      existing.groupId = undefined;
      closeActiveBashGroup();
      return;
    }
    const group = existing.groupId ? bashCallGroupById.get(existing.groupId) : undefined;
    group?.invalidate?.();
    return;
  }

  if (!summary.coalescible) {
    const record = upsertBashCallRecord(toolCallId, args, summary, undefined, bashCoalescingGeneration);
    record.startedAt = startedAt;
    record.endedAt = undefined;
    record.durationMs = undefined;
    closeActiveBashGroup();
    return;
  }

  const group = activeBashGroupForCurrentRun();
  const targetGroup = group ?? createBashCallGroup(toolCallId, bashCoalescingGeneration);
  activeBashGroupId = targetGroup.id;

  const record = upsertBashCallRecord(toolCallId, args, summary, targetGroup.id, bashCoalescingGeneration);
  record.startedAt = startedAt;
  record.endedAt = undefined;
  record.durationMs = undefined;
  if (!targetGroup.ids.includes(toolCallId)) targetGroup.ids.push(toolCallId);
  targetGroup.invalidate?.();
  trimBashCoalescingState();
}

export function rememberToolExecutionEnd(toolName: string, toolCallId: string, isError: boolean): void {
  if (toolName !== "bash") return;
  const record = bashCallRecordById.get(toolCallId);
  if (!record) return;
  record.done = true;
  record.isError ||= isError;
  record.endedAt = Date.now();
  if (record.startedAt !== undefined && record.durationMs === undefined) {
    record.durationMs = Math.max(0, record.endedAt - record.startedAt);
  }
  const group = record.groupId ? bashCallGroupById.get(record.groupId) : undefined;
  group?.invalidate?.();
}

/** Break an exploratory group as soon as a real child edit is observed. */
export function markBashPatchOperations(toolCallId: string): boolean {
  const record = bashCallRecordById.get(toolCallId);
  if (!record || record.hasPatchOperations) return false;
  record.hasPatchOperations = true;
  record.summarizable = false;
  record.coalescible = false;
  if (record.groupId) removeBashRecordFromGroup(toolCallId, bashCallGroupById.get(record.groupId));
  record.groupId = undefined;
  closeActiveBashGroup();
  return true;
}

export function withRecordedBashDuration(toolCallId: string, details: unknown): unknown {
  const record = bashCallRecordById.get(toolCallId);
  if (!record || record.startedAt === undefined) return details;

  record.endedAt ??= Date.now();
  record.durationMs ??= Math.max(0, record.endedAt - record.startedAt);
  return {
    ...(isRecord(details) ? details : {}),
    durationMs: record.durationMs,
  };
}

export function renderBashCall(args: unknown, theme: ThemeLike, context?: ShellContextLike): Component {
  if (context?.hasPatchOperations && context.toolCallId) markBashPatchOperations(context.toolCallId);
  if (shouldDelayBashCallRendering(args, context)) {
    // Once a streamed command has produced a stable exploratory summary, keep
    // that frame while the next quote, pipe, or subcommand is incomplete.
    // Replacing it with an empty component made the whole box disappear and
    // reappear repeatedly as tool-call arguments arrived token by token.
    return context?.lastComponent instanceof BashCallComponent
      ? context.lastComponent
      : EMPTY_COMPONENT;
  }

  const state = bashCallRenderState(args, context, theme);
  if (state.hidden) return EMPTY_COMPONENT;

  const component = context?.lastComponent instanceof BashCallComponent
    ? context.lastComponent
    : new BashCallComponent();
  component.update(state.lines, theme, state.context);
  return component;
}

export function renderBashResult(
  result: ToolResultLike,
  options: RenderOptions,
  theme: ThemeLike,
  context?: ShellContextLike,
): Component {
  const hasChildren = hasPatchChildren(result.details);
  if (hasChildren && context?.toolCallId && markBashPatchOperations(context.toolCallId)) context.invalidate?.();
  if (!hasChildren && shouldSuppressBashOutput(context)) return EMPTY_COMPONENT;

  const component = context?.lastComponent instanceof BashResultComponent
    ? context.lastComponent
    : new BashResultComponent();
  component.update(result, options, theme, context);
  return component;
}

class BashResultComponent implements Component {
  private result: ToolResultLike = {};
  private options: RenderOptions = { expanded: false, isPartial: false };
  private theme: ThemeLike | undefined;
  private context: ShellContextLike | undefined;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;
  private children: Component | undefined;

  update(
    result: ToolResultLike,
    options: RenderOptions,
    theme: ThemeLike,
    context: ShellContextLike | undefined,
  ): void {
    this.result = result;
    this.options = options;
    this.theme = theme;
    this.context = context;
    this.children = hasPatchChildren(result.details)
      ? renderPatchChildren(result.details, options.expanded, theme, { ...context, isPartial: options.isPartial })
      : undefined;
    this.clearRenderCache();
  }

  render(width: number): string[] {
    if (!this.theme) return [];
    const safeWidth = Math.max(1, Math.trunc(width));
    if (this.cachedLines && this.cachedWidth === safeWidth) return this.cachedLines;

    const rawOutput = stripBashModelExitStatusForDisplay(
      normalizeLineEndings(rememberedBashAnsiOutput(this.context) ?? textContent(this.result) ?? ""),
    );
    const output = stripPiBashTruncationFooterForDisplay(rawOutput, this.result.details).trim();
    const warning = bashTruncationNotice(this.result.details, this.theme);
    if (!output && !warning) return this.rememberRender(safeWidth, this.children?.render(safeWidth) ?? []);

    const contentWidth = Math.max(1, safeWidth - 2);
    const color = isToolError(this.result, this.context) ? "error" : "toolOutput";
    const bodyLines = output
      ? bashOutputPreviewLines(output, this.options.expanded, contentWidth, color, this.theme, this.context)
      : [];

    if (warning) {
      if (bodyLines.length > 0) bodyLines.push("");
      bodyLines.push(warning);
    }

    if (bodyLines.length === 0) return this.rememberRender(safeWidth, this.children?.render(safeWidth) ?? []);

    const background = toolBackground(this.theme, this.context);
    return this.rememberRender(safeWidth, [
      ...new Text(bodyLines.join("\n"), 1, 0, background).render(safeWidth),
      backgroundBlankLine(safeWidth, background),
      ...(this.children?.render(safeWidth) ?? []),
    ]);
  }

  invalidate(): void {
    this.clearRenderCache();
    this.children?.invalidate();
  }

  private rememberRender(width: number, lines: string[]): string[] {
    this.cachedWidth = width;
    this.cachedLines = lines.map((line) => truncateToWidth(line, width, ""));
    return this.cachedLines;
  }

  private clearRenderCache(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}

class BashCallComponent implements Component {
  private lines: BashCallLine[] = [];
  private theme: ThemeLike | undefined;
  private context: ShellContextLike | undefined;
  private timer: TimerHandle | undefined;
  private invalidateRow: (() => void) | undefined;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  update(lines: BashCallLine[], theme: ThemeLike, context?: ShellContextLike): void {
    this.lines = lines;
    this.theme = theme;
    this.context = context;
    this.invalidateRow = context?.invalidate;
    this.syncTimer();
    this.clearRenderCache();
  }

  render(width: number): string[] {
    if (!this.theme) return [];
    const safeWidth = Math.max(1, Math.trunc(width));
    if (this.cachedLines && this.cachedWidth === safeWidth) return this.cachedLines;

    const contentWidth = Math.max(1, safeWidth - 2);
    const background = toolBackground(this.theme, this.context);
    const lines = wrapBashCallLines(this.lines, contentWidth, this.theme, this.context);
    if (!lines.some((line) => line.backgroundColor)) {
      return this.rememberRender(
        safeWidth,
        new Text(lines.map((line) => line.text).join("\n"), 1, 1, background).render(safeWidth),
      );
    }
    return this.rememberRender(
      safeWidth,
      renderPaddedBashCallLines(lines, safeWidth, background, this.theme),
    );
  }

  invalidate(): void {
    this.clearRenderCache();
  }

  private rememberRender(width: number, lines: string[]): string[] {
    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }

  private clearRenderCache(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  private syncTimer(): void {
    const active = this.lines.some((line) =>
      typeof line !== "string"
      && line.type === "plain_command"
      && line.timing?.active === true
    );
    if (!active) {
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    if (this.timer) return;

    this.timer = setInterval(() => {
      this.clearRenderCache();
      this.invalidateRow?.();
    }, 1000) as TimerHandle;
    this.timer.unref?.();
  }
}

function bashCallRenderState(
  args: unknown,
  context: ShellContextLike | undefined,
  theme: ThemeLike,
): { hidden: boolean; lines: BashCallLine[]; context?: ShellContextLike } {
  const record = updateBashCallRecordFromRender(args, context);
  const group = record?.groupId ? bashCallGroupById.get(record.groupId) : undefined;

  if (record && group) {
    if (group.leaderId !== record.toolCallId) return { hidden: true, lines: [] };

    group.invalidate = context?.invalidate;
    const records = group.ids
      .map((id) => bashCallRecordById.get(id))
      .filter((item): item is BashCallRecord => item !== undefined);
    for (const item of records) refreshBashRecordAnalysis(item, context?.cwd);
    const nodes = coalescedExploringTrees(records);
    // Keep one visual state for the lifetime of an open coalesced group. If we
    // briefly settle between adjacent calls, the background flips success →
    // pending when the next row arrives and the whole box visibly flashes.
    const active = records.some((item) => !item.done)
      || context?.isPartial === true
      || (bashCoalescingActive && activeBashGroupId === group.id);
    const allFailed = records.length > 0 && records.every((item) => item.done && item.isError);
    // Shown once a call has finished: its output may still confirm the cd.
    const note = cdAssumptionNote(
      records
        .filter((item) => item.done)
        .flatMap((item) => unconfirmedCdAssumptions(item.analysis, item.toolCallId)),
      false,
      theme,
    );
    return {
      hidden: false,
      lines: renderExploringCallLines(
        nodes,
        active,
        theme,
        context,
        note,
      ),
      context: { ...context, isPartial: active, isError: allFailed },
    };
  }

  const summary = record ?? summarizeBashArgs(args, context?.toolCallId);
  const timeout = explicitBashTimeoutSeconds(record?.args ?? args);
  const active = context?.isPartial === true;
  const exploratoryError = record?.isError === true || context?.isError === true;
  const lines = summary.summarizable
    ? renderExploringCallLines(
      exploringTreesForAnalysis(summary.analysis, exploratoryError),
      active,
      theme,
      context,
      active
        ? undefined
        : cdAssumptionNote(
          unconfirmedCdAssumptions(summary.analysis, context?.toolCallId),
          cdFailedFor(summary.analysis, context?.toolCallId),
          theme,
        ),
    )
    : [
      ...renderPlainCommandCallLines(
        summary.command,
        active,
        timeout,
        timeout === undefined ? undefined : bashTimingForContext(context),
        context?.toolCallId,
      ),
      ...[declaredFilesLine(record?.args ?? args, theme)].filter((line): line is string => line !== undefined),
    ];
  return {
    hidden: false,
    lines,
    context: summary.summarizable ? { ...context, isError: exploratoryError } : context,
  };
}

function bashOutputPreviewLines(
  output: string,
  expanded: boolean,
  width: number,
  color: "error" | "toolOutput",
  theme: ThemeLike,
  context?: ShellContextLike,
): string[] {
  const bgColor = toolBackgroundColor(context);

  if (expanded) {
    return output
      .split("\n")
      .flatMap((line) => wrapStyledLine(styleShellOutputLine(line, color, bgColor, theme), width));
  }

  const preview = collapsedBashOutputPreviewLines(output, width, color, bgColor, theme);
  if (!preview.collapsed) return preview.lines;

  const hint = bashOutputCollapseHint(preview.skipped, width, theme);
  return [hint, ...preview.lines];
}

function collapsedBashOutputPreviewLines(
  output: string,
  width: number,
  color: "error" | "toolOutput",
  bgColor: string,
  theme: ThemeLike,
): BashOutputPreview {
  const tailLines: string[] = [];
  let skippedWrappedLines = 0;
  let earliestRenderedStart = output.length;
  let end = output.length;
  let reachedStart = false;

  while (tailLines.length <= BASH_PREVIEW_LINES) {
    const newline = output.lastIndexOf("\n", end - 1);
    const start = newline < 0 ? 0 : newline + 1;
    const wantedLines = Math.max(1, BASH_PREVIEW_LINES + 1 - tailLines.length);
    const rendered = tailWrappedShellOutputLine(output, start, end, width, wantedLines, color, bgColor, theme);

    skippedWrappedLines += rendered.skippedLines;
    tailLines.unshift(...rendered.lines);
    earliestRenderedStart = start;
    if (newline < 0) reachedStart = true;

    if (rendered.skippedLines > 0 || tailLines.length > BASH_PREVIEW_LINES) break;
    if (reachedStart) break;

    end = newline;
  }

  if (reachedStart && skippedWrappedLines === 0 && tailLines.length <= BASH_PREVIEW_LINES) {
    return { lines: tailLines, collapsed: false };
  }

  const overRenderedLines = Math.max(0, tailLines.length - BASH_PREVIEW_LINES);
  const skipped = skippedBashOutputSummary(
    output,
    earliestRenderedStart,
    reachedStart,
    skippedWrappedLines + overRenderedLines,
  );

  return {
    lines: tailLines.slice(-BASH_PREVIEW_LINES),
    collapsed: true,
    skipped,
  };
}

function tailWrappedShellOutputLine(
  output: string,
  start: number,
  end: number,
  width: number,
  wantedLines: number,
  color: "error" | "toolOutput",
  bgColor: string,
  theme: ThemeLike,
): { lines: string[]; skippedLines: number } {
  const renderLine = (text: string) => wrapStyledLine(styleShellOutputLine(text, color, bgColor, theme), width);
  const wrapped = renderLine(output.slice(start, end));
  const lines = wrapped.slice(-wantedLines);
  const skippedLines = Math.max(0, wrapped.length - lines.length);
  return { lines, skippedLines };
}

function skippedBashOutputSummary(
  output: string,
  earliestRenderedStart: number,
  reachedStart: boolean,
  exactRenderedSkippedLines: number,
): BashSkippedOutput | undefined {
  if (reachedStart) return { lines: Math.max(1, exactRenderedSkippedLines), exact: true };

  const skippedSourceLines = skippedSourceLinesBefore(output, earliestRenderedStart);
  if (skippedSourceLines === undefined) return undefined;
  return {
    lines: Math.max(1, skippedSourceLines + exactRenderedSkippedLines),
    exact: false,
  };
}

function skippedSourceLinesBefore(text: string, endExclusive: number): number | undefined {
  if (endExclusive <= 0) return 0;
  if (endExclusive > BASH_OUTPUT_SKIPPED_COUNT_MAX_CHARS) return undefined;

  let count = 0;
  for (let index = 0; index < endExclusive; index += 1) {
    if (text.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

function bashOutputCollapseHint(skipped: BashSkippedOutput | undefined, width: number, theme: ThemeLike): string {
  const summary = skipped === undefined
    ? "earlier output"
    : `${skipped.exact ? "" : "at least "}${skipped.lines} earlier ${skipped.lines === 1 ? "line" : "lines"}`;
  const hint = theme.fg("muted", `... (${summary},`) + ` ${keyHint("app.tools.expand", "to expand")})`;
  return truncateToWidth(hint, width, "...");
}

function wrapStyledLine(line: string, width: number): string[] {
  const wrapped = wrapTextWithAnsi(line, width).filter((item) => item.length > 0);
  return wrapped.length > 0 ? wrapped : [""];
}

function wrapBashCallLines(lines: BashCallLine[], width: number, theme: ThemeLike, context?: ShellContextLike): WrappedBashCallLine[] {
  return lines.flatMap((line) => {
    if (typeof line === "string") return wrapStyledLine(line, width).map((text) => ({ text }));
    if (line.type === "plain_command") return wrapPlainCommandCallLine(line, width, theme, context);
    return wrapTreeCallLine(line, width, theme);
  });
}

function renderPaddedBashCallLines(
  lines: WrappedBashCallLine[],
  width: number,
  baseBackground: ((text: string) => string) | undefined,
  theme: ThemeLike,
): string[] {
  const rows = [paintBackground(" ".repeat(width), width, baseBackground)];
  for (const line of lines) {
    const background = line.backgroundColor && theme.bg
      ? (text: string) => theme.bg!(line.backgroundColor!, text)
      : baseBackground;
    rows.push(paintBackground(` ${line.text}`, width, background));
  }
  rows.push(paintBackground(" ".repeat(width), width, baseBackground));
  return rows;
}

function paintBackground(
  text: string,
  width: number,
  background: ((text: string) => string) | undefined,
): string {
  if (!background) return text;
  const pad = Math.max(0, width - safeVisibleWidth(text));
  return background(`${text}${" ".repeat(pad)}`);
}

function safeVisibleWidth(text: string): number {
  try {
    return visibleWidth(text);
  } catch {
    return stripAnsiEscapes(text).length;
  }
}

function wrapPlainCommandCallLine(
  line: PlainCommandCallLine,
  width: number,
  theme: ThemeLike,
  context?: ShellContextLike,
): WrappedBashCallLine[] {
  const status = line.active ? "Running" : "Ran";
  const prefix = `${theme.fg("muted", "•")} ${theme.fg("toolTitle", theme.bold(status))} `;
  const preview = shellInputPreview(line.command, context?.expanded === true);
  const highlightedLines = highlightBashCommand(preview.text, theme, line.documentId).split("\n");
  const statusText = bashStatusText(line.timing, line.timeout, theme);
  const visualLines = highlightedLines.flatMap((commandLine, index) =>
    index === 0
      ? wrapBashCommandWithTopStatus(`${prefix}${commandLine}`, statusText, width)
      : wrapStyledLine(commandLine, width)
  );
  const wrapLines = (items: string[]): WrappedBashCallLine[] => items.map((text) => ({ text }));

  let visibleLines = visualLines;
  if (context?.expanded !== true || preview.collapsed) {
    let skippedVisualLines = 0;
    if (visibleLines.length > BASH_INPUT_PREVIEW_LINES) {
      skippedVisualLines = visibleLines.length - BASH_INPUT_PREVIEW_LINES;
      visibleLines = visibleLines.slice(0, BASH_INPUT_PREVIEW_LINES);
    }

    if (preview.collapsed || skippedVisualLines > 0) {
      visibleLines = [
        ...visibleLines,
        truncateToWidth(inputCollapseHint(preview, skippedVisualLines, theme), width, "..."),
      ];
    }
  }

  return wrapLines(visibleLines);
}

function rightAlignedBashStatusLine(status: string, width: number): string {
  const fittedStatus = safeVisibleWidth(status) <= width
    ? status
    : truncateToWidth(status, width, "...");
  const leftPadding = Math.max(0, width - safeVisibleWidth(fittedStatus));
  return `${" ".repeat(leftPadding)}${fittedStatus}`;
}

function wrapBashCommandWithTopStatus(line: string, status: string, width: number): string[] {
  if (!status) return wrapStyledLine(line, width);

  const fittedStatus = safeVisibleWidth(status) <= width
    ? status
    : truncateToWidth(status, width, "...");
  const commandWidth = width - safeVisibleWidth(fittedStatus) - BASH_STATUS_GAP;
  if (commandWidth < BASH_STATUS_MIN_COMMAND_WIDTH) {
    return [rightAlignedBashStatusLine(fittedStatus, width), ...wrapStyledLine(line, width)];
  }

  const lineWidth = safeVisibleWidth(line);
  const firstLine = lineWidth <= commandWidth
    ? line
    : sliceByColumn(line, 0, commandWidth);
  const firstLineWidth = safeVisibleWidth(firstLine);
  const gap = width - firstLineWidth - safeVisibleWidth(fittedStatus);
  const topLine = `${firstLine}${" ".repeat(Math.max(BASH_STATUS_GAP, gap))}${fittedStatus}`;
  if (lineWidth <= firstLineWidth) return [topLine];

  const remainder = sliceByColumn(line, firstLineWidth, lineWidth - firstLineWidth);
  return [topLine, ...wrapStyledLine(remainder, width)];
}

function shellInputPreview(command: string, expanded: boolean): { text: string; collapsed: boolean; omittedLines: number; omittedChars: number } {
  if (expanded) return { text: command, collapsed: false, omittedLines: 0, omittedChars: 0 };

  const sourceLines = command.split("\n");
  const keptLines = sourceLines.slice(0, BASH_INPUT_PREVIEW_SOURCE_LINES);
  let text = keptLines.join("\n");
  const omittedLines = Math.max(0, sourceLines.length - keptLines.length);
  let omittedChars = Math.max(0, command.length - text.length);

  if (text.length > BASH_INPUT_PREVIEW_CHARS) {
    omittedChars += text.length - BASH_INPUT_PREVIEW_CHARS;
    text = text.slice(0, BASH_INPUT_PREVIEW_CHARS);
  }

  return { text, collapsed: omittedLines > 0 || omittedChars > 0, omittedLines, omittedChars };
}

function inputCollapseHint(
  preview: { collapsed: boolean; omittedLines: number; omittedChars: number },
  skippedVisualLines: number,
  theme: ThemeLike,
): string {
  const details: string[] = [];
  if (preview.omittedLines > 0) details.push(`${preview.omittedLines} more input ${preview.omittedLines === 1 ? "line" : "lines"}`);
  else if (skippedVisualLines > 0) details.push(`${skippedVisualLines} more wrapped input ${skippedVisualLines === 1 ? "line" : "lines"}`);
  if (preview.omittedChars > 0 && preview.omittedLines === 0) details.push(`${formatSize(preview.omittedChars)} more input`);

  const summary = details.length > 0 ? details.join(", ") : "input collapsed";
  return theme.fg("muted", `... (${summary},`) + ` ${keyHint("app.tools.expand", "to expand")})`;
}

function wrapTreeCallLine(line: TreeCallLine, width: number, theme: ThemeLike): WrappedBashCallLine[] {
  const prefixWidth = safeVisibleWidth(line.branch);
  const decorate = (text: string): WrappedBashCallLine => ({ text, backgroundColor: line.backgroundColor });
  if (width <= prefixWidth) return [decorate(`${theme.fg("dim", line.branch)}${line.body}`)];

  const bodyLines = wrapStyledLine(line.body, width - prefixWidth);
  const [first, ...rest] = bodyLines;
  return [
    decorate(`${theme.fg("dim", line.branch)}${first ?? ""}`),
    ...rest.map((item) => decorate(`${theme.fg("dim", line.continuation)}${item}`)),
  ];
}

function styleShellOutputLine(
  line: string,
  color: "error" | "toolOutput",
  bgColor: string,
  theme: ThemeLike,
): string {
  const sgrOnlyLine = stripNonSgrAnsi(line);
  const plainLine = stripAnsiEscapes(sgrOnlyLine);
  if (isBinaryLikeBashLine(plainLine)) {
    return theme.fg("warning", binaryBashLineNotice(plainLine));
  }

  const safeLine = visualizeShellControlCharsPreservingSgr(sgrOnlyLine);
  if (!hasAnsiSgr(safeLine)) return theme.fg(color, safeLine);
  return theme.fg(color, rewriteAnsiResetsForToolShell(safeLine, color, bgColor, theme));
}

function hasAnsiSgr(text: string): boolean {
  return /\x1b\[[0-9;]*m/.test(text);
}

function stripNonSgrAnsi(text: string): string {
  return text.replace(ansiEscapePattern(), (sequence) => isSgrAnsi(sequence) ? sequence : "");
}

function isSgrAnsi(sequence: string): boolean {
  return /^\x1b\[[0-9;]*m$/.test(sequence);
}

function visualizeShellControlCharsPreservingSgr(text: string): string {
  let out = "";
  let offset = 0;
  for (const match of text.matchAll(/\x1b\[[0-9;]*m/g)) {
    const index = match.index ?? offset;
    out += visualizeShellControlChars(text.slice(offset, index));
    out += match[0];
    offset = index + match[0].length;
  }
  out += visualizeShellControlChars(text.slice(offset));
  return out;
}

function rememberedBashAnsiOutput(context?: ShellContextLike): string | undefined {
  return context?.toolCallId ? rememberedAnsiOutputByToolCallId.get(context.toolCallId) : undefined;
}

function scanAssistantBashCoalescing(
  content: unknown[],
  startGroupId: string | undefined,
  generation: number,
  markDone = false,
  argsComplete = markDone,
  cwd?: string,
): string | undefined {
  let group = groupForGeneration(startGroupId, generation);

  for (const item of content) {
    if (!isRecord(item)) continue;

    if (isVisibleAssistantContent(item)) {
      group = undefined;
      continue;
    }

    if (item.type !== "toolCall") continue;
    if (item.name !== "bash" || typeof item.id !== "string") {
      group = undefined;
      continue;
    }

    const summary = summarizeBashArgs(item.arguments, item.id, cwd);
    if (!argsComplete && shouldDelayBashCallRendering(item.arguments, {
      isPartial: true,
      argsComplete: false,
      executionStarted: false,
      toolCallId: item.id,
      cwd,
    })) {
      // A streamed command such as `c` may still become `cat`. Do not close
      // the preceding group until enough arguments exist to classify it;
      // success → pending transitions here make the growing box flash.
      continue;
    }
    if (summary.command.trim() === "" || !summary.coalescible) {
      upsertBashCallRecord(item.id, item.arguments, summary, undefined, generation, markDone, false);
      group = undefined;
      continue;
    }

    group ??= createBashCallGroup(item.id, generation);
    const record = upsertBashCallRecord(item.id, item.arguments, summary, group.id, generation, markDone, false);
    moveBashRecordToGroup(record, group);
  }

  return group?.id;
}

function isAssistantMessage(message: unknown): message is { role: "assistant"; content: unknown[] } {
  return isRecord(message) && message.role === "assistant" && Array.isArray(message.content);
}

function prepareMessageBashAnalyses(
  messages: unknown[],
  cwd: string | undefined,
): Promise<void> | undefined {
  const requests: Array<{ command: string; cwd?: string }> = [];
  for (const message of messages) {
    if (isAssistantMessage(message)) {
      collectAssistantBashAnalysisRequests(message.content, cwd, requests);
    }
  }
  return prepareBashAnalyses(requests);
}

function prepareAssistantBashAnalyses(
  content: unknown[],
  cwd: string | undefined,
): Promise<void> | undefined {
  const requests: Array<{ command: string; cwd?: string }> = [];
  collectAssistantBashAnalysisRequests(content, cwd, requests);
  return prepareBashAnalyses(requests);
}

function collectAssistantBashAnalysisRequests(
  content: unknown[],
  cwd: string | undefined,
  requests: Array<{ command: string; cwd?: string }>,
): void {
  for (const item of content) {
    if (
      isRecord(item) &&
      item.type === "toolCall" &&
      item.name === "bash"
    ) {
      requests.push({ command: bashCommandArg(item.arguments), cwd });
    }
  }
}

function prepareBashAnalyses(
  requests: Array<{ command: string; cwd?: string }>,
): Promise<void> | undefined {
  const missing = requests.filter(({ command, cwd }) =>
    command.length > 0 &&
    cachedShellAnalysis(command, shellAnalysisOptions(cwd)) === undefined
  );
  if (missing.length === 0) return undefined;

  return requestShellAnalyses(
    missing.map(({ command, cwd }) => ({
      command,
      options: shellAnalysisOptions(cwd),
    })),
  ).then(() => undefined);
}

function shellAnalysisOptions(cwd: string | undefined): {
  cwd: string;
  env: NodeJS.ProcessEnv;
} {
  return {
    cwd: path.resolve(cwd ?? process.cwd()),
    env: process.env,
  };
}

function isVisibleAssistantContent(item: Record<string, unknown>): boolean {
  if (item.type === "text") return typeof item.text === "string" && item.text.trim().length > 0;
  if (item.type === "thinking") return typeof item.thinking === "string" && item.thinking.trim().length > 0;
  return false;
}

function groupForGeneration(groupId: string | undefined, generation: number): BashCallGroup | undefined {
  if (!groupId) return undefined;
  const group = bashCallGroupById.get(groupId);
  return group?.generation === generation ? group : undefined;
}

function closeActiveBashGroup(): void {
  const groupId = activeBashGroupId;
  activeBashGroupId = undefined;
  if (groupId) bashCallGroupById.get(groupId)?.invalidate?.();
}

function summarizeBashArgs(
  args: unknown,
  toolCallId?: string,
  cwd?: string,
): BashSummary {
  const command = bashCommandArg(args);
  const analysisCwd = path.resolve(cwd ?? process.cwd());
  const analysis = analyzedBashCommand(command, toolCallId, analysisCwd);
  const hasPatchOperations = declaresFiles(args) || (toolCallId && bashCallRecordById.get(toolCallId)?.hasPatchOperations);
  return {
    command,
    analysis,
    analysisCwd,
    summarizable: !hasPatchOperations && canSummarizeShellAnalysis(analysis),
    coalescible: !hasPatchOperations && canCoalesceShellAnalysis(analysis),
  };
}

function analyzedBashCommand(
  command: string,
  toolCallId: string | undefined,
  analysisCwd: string,
): ShellAnalysis {
  const record = toolCallId ? bashCallRecordById.get(toolCallId) : undefined;
  if (record?.command === command && record.analysisCwd === analysisCwd) {
    return record.analysis;
  }
  return cachedShellAnalysis(command, {
    cwd: analysisCwd,
    env: process.env,
  }) ?? conservativeShellAnalysis(command);
}

function refreshBashRecordAnalysis(
  record: BashCallRecord,
  cwd: string | undefined,
): void {
  const analysisCwd = path.resolve(cwd ?? process.cwd());
  if (record.analysisCwd === analysisCwd) return;

  record.analysis = cachedShellAnalysis(record.command, {
    cwd: analysisCwd,
    env: process.env,
  }) ?? conservativeShellAnalysis(record.command);
  record.analysisCwd = analysisCwd;
  const mutating = record.hasPatchOperations || declaresFiles(record.args);
  record.summarizable = !mutating && canSummarizeShellAnalysis(record.analysis);
  record.coalescible = !mutating && canCoalesceShellAnalysis(record.analysis);
}

/** A command that declares the files it edits is never an exploration. */
function declaresFiles(args: unknown): boolean {
  return isRecord(args) && Array.isArray(args.files) && args.files.length > 0;
}

const MAX_SHOWN_DECLARED_FILES = 6;

function declaredFilesLine(args: unknown, theme: ThemeLike): string | undefined {
  if (!declaresFiles(args)) return;
  const { files, format } = args as { files: unknown[]; format?: unknown };
  const shown = files.slice(0, MAX_SHOWN_DECLARED_FILES).map((entry) => visualizeShellControlChars(String(entry)));
  const more = files.length > shown.length ? ` +${files.length - shown.length} more` : "";
  return theme.fg("muted", `files: ${shown.join("  ")}${more}${format === false ? " · no formatting" : ""}`);
}

function createBashCallGroup(leaderId: string, generation: number): BashCallGroup {
  const group: BashCallGroup = {
    id: `bash-group-${++bashGroupSequence}`,
    ids: [],
    leaderId,
    generation,
  };
  bashCallGroupById.set(group.id, group);
  return group;
}

function upsertBashCallRecord(
  toolCallId: string,
  args: unknown,
  summary: BashSummary,
  groupId: string | undefined,
  generation: number,
  done?: boolean,
  isError?: boolean,
): BashCallRecord {
  const previous = bashCallRecordById.get(toolCallId);
  const record: BashCallRecord = {
    toolCallId,
    args,
    command: summary.command,
    analysis: summary.analysis,
    analysisCwd: summary.analysisCwd,
    summarizable: summary.summarizable,
    coalescible: summary.coalescible,
    groupId,
    generation,
    done: done ?? previous?.done ?? false,
    isError: isError ?? previous?.isError ?? false,
    startedAt: previous?.startedAt,
    endedAt: previous?.endedAt,
    durationMs: previous?.durationMs,
    hasPatchOperations: previous?.hasPatchOperations,
  };
  bashCallRecordById.set(toolCallId, record);
  return record;
}

function updateBashCallRecordFromRender(args: unknown, context?: ShellContextLike): BashCallRecord | undefined {
  if (!context?.toolCallId) return undefined;
  const summary = summarizeBashArgs(args, context.toolCallId, context.cwd);
  let record = bashCallRecordById.get(context.toolCallId);
  const hadRecord = record !== undefined;
  if (!record) {
    const group = summary.coalescible && bashCoalescingActive
      ? (activeBashGroupForCurrentRun() ?? createBashCallGroup(context.toolCallId, bashCoalescingGeneration))
      : undefined;
    record = upsertBashCallRecord(
      context.toolCallId,
      args,
      summary,
      group?.id,
      bashCoalescingGeneration,
    );
    if (group) {
      activeBashGroupId = group.id;
      if (!group.ids.includes(record.toolCallId)) group.ids.push(record.toolCallId);
    }
  }

  record.args = args;
  record.command = summary.command;
  record.analysis = summary.analysis;
  record.analysisCwd = summary.analysisCwd;
  record.summarizable = summary.summarizable;
  record.coalescible = summary.coalescible;
  if (context.executionStarted === true && !record.done && record.startedAt === undefined) {
    record.startedAt = Date.now();
  }
  if (context.isPartial === false) {
    if (record.startedAt !== undefined && record.endedAt === undefined) record.endedAt = Date.now();
    record.done = true;
  }
  if (context.isError === true) record.isError = true;

  if (!hadRecord && summary.coalescible && bashCoalescingActive && record.generation === bashCoalescingGeneration) {
    coalesceRenderedBashRecord(record);
  } else if (!summary.coalescible) {
    if (record.groupId) removeBashRecordFromGroup(record.toolCallId, bashCallGroupById.get(record.groupId));
    record.groupId = undefined;
    closeActiveBashGroup();
  }

  const group = record.groupId ? bashCallGroupById.get(record.groupId) : undefined;
  if (group?.leaderId === record.toolCallId) group.invalidate = context.invalidate;
  return record;
}

function coalesceRenderedBashRecord(record: BashCallRecord): void {
  const activeGroup = activeBashGroupForCurrentRun();
  const currentGroup = record.groupId ? bashCallGroupById.get(record.groupId) : undefined;

  if (!currentGroup) {
    const group = activeGroup ?? createBashCallGroup(record.toolCallId, record.generation);
    moveBashRecordToGroup(record, group);
    activeBashGroupId = group.id;
    return;
  }

  if (activeGroup && activeGroup.id !== currentGroup.id) {
    mergeBashCallGroups(currentGroup, activeGroup);
    activeBashGroupId = activeGroup.id;
    return;
  }

  activeBashGroupId = currentGroup.id;
}

function activeBashGroupForCurrentRun(): BashCallGroup | undefined {
  if (!activeBashGroupId) return undefined;
  const group = bashCallGroupById.get(activeBashGroupId);
  return group?.generation === bashCoalescingGeneration ? group : undefined;
}

function moveBashRecordToGroup(record: BashCallRecord, group: BashCallGroup): void {
  const oldGroup = record.groupId ? bashCallGroupById.get(record.groupId) : undefined;
  if (oldGroup?.id === group.id) {
    if (!group.ids.includes(record.toolCallId)) group.ids.push(record.toolCallId);
    return;
  }

  if (oldGroup) removeBashRecordFromGroup(record.toolCallId, oldGroup);
  record.groupId = group.id;
  record.generation = group.generation;
  if (!group.ids.includes(record.toolCallId)) group.ids.push(record.toolCallId);
  group.invalidate?.();
}

function mergeBashCallGroups(source: BashCallGroup, target: BashCallGroup): void {
  if (source.id === target.id) return;
  for (const id of source.ids) {
    const record = bashCallRecordById.get(id);
    if (!record) continue;
    record.groupId = target.id;
    record.generation = target.generation;
    if (!target.ids.includes(id)) target.ids.push(id);
  }
  bashCallGroupById.delete(source.id);
  if (activeBashGroupId === source.id) activeBashGroupId = target.id;
  source.invalidate?.();
  target.invalidate?.();
}

function removeBashRecordFromGroup(toolCallId: string, group: BashCallGroup | undefined): void {
  if (!group) return;
  group.ids = group.ids.filter((id) => id !== toolCallId);
  if (group.ids.length === 0) {
    bashCallGroupById.delete(group.id);
    if (activeBashGroupId === group.id) activeBashGroupId = undefined;
  } else if (group.leaderId === toolCallId) {
    group.leaderId = group.ids[0]!;
  }
  group.invalidate?.();
}

function trimBashCoalescingState(): void {
  while (bashCallRecordById.size > MAX_REMEMBERED_BASH_CALLS) {
    const oldest = bashCallRecordById.keys().next().value;
    if (typeof oldest !== "string") return;
    forgetBashCallRecord(oldest);
  }
}

function forgetBashCallRecord(toolCallId: string): void {
  const record = bashCallRecordById.get(toolCallId);
  if (!record) return;
  bashCallRecordById.delete(toolCallId);
  bashCdOutcomeById.delete(toolCallId);

  if (!record.groupId) return;
  const group = bashCallGroupById.get(record.groupId);
  if (!group) return;
  removeBashRecordFromGroup(toolCallId, group);
}

function rewriteAnsiResetsForToolShell(
  text: string,
  fgColor: string,
  bgColor: string,
  theme: ThemeLike,
): string {
  const baseFg = theme.getFgAnsi?.(fgColor) ?? "";
  const baseBg = theme.getBgAnsi?.(bgColor) ?? "";
  return text.replace(/\x1b\[([0-9;]*)m/g, (_match, rawParams: string) => {
    const params = rawParams === "" ? ["0"] : String(rawParams).split(";");
    let out = "";
    let pending: string[] = [];
    const flush = () => {
      if (pending.length === 0) return;
      out += `\x1b[${pending.join(";")}m`;
      pending = [];
    };

    for (const param of params) {
      const value = Number.parseInt(param || "0", 10);
      if (value === 0) {
        flush();
        out += "\x1b[22m\x1b[23m\x1b[24m\x1b[27m\x1b[29m" + baseFg + baseBg;
      } else if (value === 39) {
        flush();
        out += baseFg || "\x1b[39m";
      } else if (value === 49) {
        flush();
        out += baseBg || "\x1b[49m";
      } else {
        pending.push(param);
      }
    }

    flush();
    return out;
  });
}

function renderExploringCallLines(
  nodes: ExploringTreeNode[],
  active: boolean,
  theme: ThemeLike,
  context?: ShellContextLike,
  note?: string,
): BashCallLine[] {
  const lines: BashCallLine[] = [bulletLine(active ? "Exploring" : "Explored", theme)];
  appendExploringTreeLines(lines, nodes, "", theme, context);
  if (note) lines.push(note);
  return lines;
}

function messageText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((item): item is { type: "text"; text: string } =>
      isRecord(item) && item.type === "text" && typeof item.text === "string"
    )
    .map((item) => item.text)
    .join("\n");
}

function appendExploringTreeLines(
  lines: BashCallLine[],
  nodes: ExploringTreeNode[],
  indent: string,
  theme: ThemeLike,
  context?: ShellContextLike,
): void {
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const last = i === nodes.length - 1;
    const rendered = renderExploringTreeNode(node, theme, context);
    lines.push({
      type: "tree",
      branch: `${indent}${last ? "└─ " : "├─ "}`,
      continuation: `${indent}${last ? "   " : "│  "}`,
      body: rendered.body,
      backgroundColor: rendered.isError ? "toolErrorBg" : undefined,
    });
    appendExploringTreeLines(
      lines,
      node.children,
      `${indent}${last ? "   " : "│  "}`,
      theme,
      context,
    );
  }
}

function renderPlainCommandCallLines(
  command: string,
  active: boolean,
  timeout?: number,
  timing?: BashTiming,
  documentId?: string,
): BashCallLine[] {
  return [{ type: "plain_command", command, active, timeout, timing, documentId }];
}

function bulletLine(label: string, theme: ThemeLike): string {
  return `${theme.fg("muted", "•")} ${theme.fg("toolTitle", theme.bold(label))}`;
}

function exploringActions(events: ShellEvent[], isError: boolean): ExploringAction[] {
  return events.map((event) => ({ event, isError }));
}

function actionTrees(events: ShellEvent[], isError: boolean): ExploringTreeNode[] {
  const roots: ExploringTreeNode[] = [];
  let section: ExploringTreeNode | undefined;

  for (const action of exploringActions(events, isError)) {
    const node: ExploringTreeNode = {
      kind: "action",
      action,
      children: [],
    };
    if (action.event.kind === "print") {
      roots.push(node);
      section = node;
    } else if (section) {
      section.children.push(node);
    } else {
      roots.push(node);
    }
  }

  return roots;
}

function exploringTreesForAnalysis(
  analysis: ShellAnalysis,
  isError: boolean,
): ExploringTreeNode[] {
  if (!analysis.controlFlow) return actionTrees(analysis.events, isError);
  if (!isError && analysis.successRunsAll) {
    // Exit status 0 proves every action ran. Keep the conditions for failed
    // calls, where later actions may have been skipped, and for `||`, which
    // represents a genuine fallback.
    return actionTrees(normalizeExecutedShellEvents(analysis.events), isError);
  }
  return exploringTreesFromControlFlow(analysis.controlFlow, isError);
}

function coalescedExploringTrees(records: BashCallRecord[]): ExploringTreeNode[] {
  const nodes: ExploringTreeNode[] = [];
  let batch: ShellEvent[] = [];
  let batchError = false;

  const flush = () => {
    if (batch.length === 0) return;
    nodes.push(...actionTrees(normalizeShellEvents(batch), batchError));
    batch = [];
  };

  for (const record of records) {
    if (record.analysis.controlFlow && record.done && !record.isError && record.analysis.successRunsAll) {
      if (batch.length > 0 && batchError) flush();
      batchError = false;
      batch.push(...normalizeExecutedShellEvents(record.analysis.events));
      continue;
    }
    if (record.analysis.controlFlow) {
      flush();
      nodes.push(
        ...exploringTreesForAnalysis(
          record.analysis,
          record.isError,
        ),
      );
      continue;
    }
    if (batch.length > 0 && record.isError !== batchError) flush();
    batchError = record.isError;
    batch.push(...record.analysis.events);
  }
  flush();
  return nodes;
}

function exploringTreesFromControlFlow(
  flow: ShellControlFlowNode[],
  isError: boolean,
): ExploringTreeNode[] {
  const nodes: ExploringTreeNode[] = [];
  let actions: ShellEvent[] = [];

  const flushActions = () => {
    if (actions.length === 0) return;
    nodes.push(...actionTrees(actions, isError));
    actions = [];
  };

  for (const item of flow) {
    if (item.kind === "action") {
      actions.push(item.event);
      continue;
    }

    flushActions();
    const left = exploringTreesFromControlFlow(item.left, isError);
    const right = exploringTreesFromControlFlow(item.right, isError);
    if (right.length === 0) {
      nodes.push(...left);
      continue;
    }

    const condition: ExploringTreeNode = {
      kind: "condition",
      operator: item.operator,
      leftCommand: item.leftCommand,
      showCommand: left.length === 0 || item.leftStatus === "expression",
      isError,
      children: right,
    };
    if (left.length === 0) {
      nodes.push(condition);
      continue;
    }

    left[left.length - 1]!.children.push(condition);
    nodes.push(...left);
  }

  flushActions();
  return nodes;
}

function renderExploringTreeNode(
  node: ExploringTreeNode,
  theme: ThemeLike,
  context?: ShellContextLike,
): { body: string; isError: boolean } {
  if (node.kind === "condition") {
    const status = node.operator === "&&"
      ? "successful exit"
      : "non-zero exit";
    const subject = node.showCommand
      ? ` of ${displayControlCommand(node.leftCommand)}`
      : "";
    return {
      body: theme.fg("accent", `On ${status}${subject}`),
      isError: node.isError,
    };
  }

  const { action } = node;
  const item = action.event;
  switch (item.kind) {
    case "read":
      return {
        body: renderReadEvent(item, theme, context),
        isError: action.isError,
      };
    case "list":
      return {
        body: renderListEvent(item, theme, context),
        isError: action.isError,
      };
    case "search":
      return {
        body: renderSearchEvent(item, theme, context),
        isError: action.isError,
      };
    case "environment":
      return {
        body: `${shellEventVerb("Read", theme)} environment`,
        isError: action.isError,
      };
    case "print":
      return {
        body: theme.fg("accent", theme.bold(displayPrintedSection(item.text))),
        isError: action.isError,
      };
    case "unknown":
      return {
        body: `${theme.fg("accent", "Run")} ${item.command}`,
        isError: action.isError,
      };
  }
}

function displayPrintedSection(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" · ");
}

function displayControlCommand(command: string): string {
  const compact = command.trim().replace(/\s+/g, " ");
  return `\`${compact.replaceAll("`", "\\`")}\``;
}

function renderReadEvent(
  event: ReadEvent,
  theme: ThemeLike,
  context?: ShellContextLike,
): string {
  const verb = shellEventVerb("Read", theme);
  const target = displayShellPathWithRanges(
    event.path,
    event.observedRanges,
    theme,
    context,
    shellEventCwd(event),
  );
  const details: string[] = [];
  const role = readRoleDisplay(event.role);
  if (role) details.push(role);
  if (event.outputMapping === "destroyed") {
    if (event.coverage === "all") details.push("all lines");
    details.push("line mapping destroyed");
  } else if (event.outputMapping === "unknown") {
    details.push("line mapping unknown");
  }
  return `${verb} ${target}${displayDetails(details, theme)}`;
}

function renderSearchEvent(
  event: SearchEvent,
  theme: ThemeLike,
  context?: ShellContextLike,
): string {
  const verb = shellEventVerb("Search", theme);
  const originCwd = shellEventCwd(event);
  const patterns = event.patterns
    .map((pattern) => displaySearchPattern(pattern, context, originCwd))
    .join(", ");
  const scopes = event.domain === "environment"
    ? "environment"
    : displaySearchScopes(event.scope, theme, context, originCwd);
  const details = [
    ...searchFilterDetails(event.filters),
    ...searchContextDetails(event),
    ...resultSelectionDetails(event.resultRecords),
  ];
  const scopeText = scopes ? `${theme.fg("dim", " in ")}${scopes}` : "";
  return `${verb} ${patterns || event.tool}${scopeText}${displayDetails(details, theme)}`;
}

function renderListEvent(
  event: ListEvent,
  theme: ThemeLike,
  context?: ShellContextLike,
): string {
  const verb = shellEventVerb("List", theme);
  const scopes = displaySearchScopes(
    event.scope,
    theme,
    context,
    shellEventCwd(event),
  ) || ".";
  const details = [
    ...listFilterDetails(event.filters),
    ...resultSelectionDetails(event.resultRecords),
  ];
  return `${verb} ${scopes}${displayDetails(details, theme)}`;
}

function shellEventVerb(
  verb: "Read" | "Search" | "List",
  theme: ThemeLike,
): string {
  return theme.fg("accent", verb);
}

function displaySearchPattern(
  pattern: SearchPattern,
  context: ShellContextLike | undefined,
  originCwd: string | undefined,
): string {
  if (pattern.source === "file") {
    return `patterns from ${displayShellPath(pattern.path, context, originCwd)}`;
  }
  return JSON.stringify(displayShellValue(pattern.text));
}

function displaySearchScopes(
  scopes: SearchScope[],
  theme: ThemeLike,
  context: ShellContextLike | undefined,
  originCwd: string | undefined,
): string {
  return scopes
    .map((scope) =>
      displayShellPathWithRanges(
        scope.path,
        scope.observedRanges,
        theme,
        context,
        originCwd,
      )
    )
    .join(", ");
}

function displayShellPathWithRanges(
  itemPath: ShellPath,
  ranges: LineRange[] | null,
  theme: ThemeLike,
  context?: ShellContextLike,
  originCwd?: string,
): string {
  const displayedPath = displayShellPath(itemPath, context, originCwd);
  const displayedRanges = displayLineRanges(ranges);
  return displayedRanges
    ? `${displayedPath}${theme.fg("dim", `:${displayedRanges}`)}`
    : displayedPath;
}

function displayShellPath(
  itemPath: ShellPath,
  context?: ShellContextLike,
  originCwd?: string,
): string {
  if (typeof itemPath !== "string" && itemPath.reason !== "glob") {
    return itemPath.expression;
  }

  const cwd = path.resolve(context?.cwd ?? process.cwd());
  const sourceCwd = path.resolve(originCwd ?? cwd);
  const home = homePath();
  const absolute = resolveShellPath(
    typeof itemPath === "string" ? itemPath : itemPath.expression,
    sourceCwd,
    home,
  );

  const cwdRelative = relativePathIfInside(cwd, absolute);
  if (cwdRelative !== undefined) return cwdRelative;

  if (home) {
    const homeRelative = relativePathIfInside(home, absolute);
    if (homeRelative !== undefined) return homeRelative === "." ? "~" : `~/${homeRelative}`;
  }

  return absolute;
}

function displayShellValue(value: string | DynamicShellValue): string {
  return typeof value === "string" ? value : value.expression;
}

function displayLineRanges(ranges: LineRange[] | null): string | undefined {
  if (!ranges || ranges.length === 0) return undefined;
  return ranges.map(([start, end]) => {
    if (end === start) return String(start);
    return `${start}–${end === null ? "EOF" : end}`;
  }).join(",");
}

function readRoleDisplay(role: ReadEvent["role"]): string | undefined {
  switch (role) {
    case "search_patterns":
      return "search patterns";
    case "script":
      return "script";
    case "redirection_input":
      return "input redirection";
    case "content":
    case undefined:
      return undefined;
  }
}

function searchFilterDetails(filters: SearchFilters | undefined): string[] {
  if (!filters) return [];
  const details: string[] = [];
  if (filters.includeGlobs?.length) details.push(`include ${filters.includeGlobs.join(", ")}`);
  if (filters.excludeGlobs?.length) details.push(`exclude ${filters.excludeGlobs.join(", ")}`);
  if (filters.fileTypes?.length) details.push(`types ${filters.fileTypes.join(", ")}`);
  if (filters.excludeFileTypes?.length) details.push(`exclude types ${filters.excludeFileTypes.join(", ")}`);
  if (filters.maxDepth !== undefined) details.push(`depth ≤ ${filters.maxDepth}`);
  if (filters.hidden === true) details.push("include hidden");
  if (filters.hidden === false) details.push("exclude hidden");
  if (filters.binary === "include") details.push("include binary");
  if (filters.binary === "exclude") details.push("exclude binary");
  return details;
}

function searchContextDetails(event: SearchEvent): string[] {
  const details: string[] = [];
  if (event.context) {
    if (event.context.before === event.context.after) {
      details.push(`${event.context.before} context`);
    } else {
      details.push(`${event.context.before} before, ${event.context.after} after`);
    }
  }
  if (event.maxResultsPerFile !== undefined) {
    details.push(`up to ${event.maxResultsPerFile} per file`);
  }
  return details;
}

function listFilterDetails(filters: ListFilters | undefined): string[] {
  if (!filters) return [];
  const details: string[] = [];
  if (filters.includeGlobs?.length) details.push(`include ${filters.includeGlobs.join(", ")}`);
  if (filters.excludeGlobs?.length) details.push(`exclude ${filters.excludeGlobs.join(", ")}`);
  if (filters.excludePathPatterns?.length) {
    details.push(`exclude paths matching ${filters.excludePathPatterns.join(", ")}`);
  }
  if (filters.prunedPathPatterns?.length) {
    details.push(`prune ${filters.prunedPathPatterns.join(", ")}`);
  }
  if (filters.namePatterns?.length) {
    const qualifier = filters.namePatternMode === "any" ? " any" : "";
    details.push(`match${qualifier} ${filters.namePatterns.map((pattern) => pattern.text).join(", ")}`);
  }
  if (filters.extensions?.length) details.push(`extensions ${filters.extensions.join(", ")}`);
  if (filters.fileTypes?.length) details.push(`types ${filters.fileTypes.join(", ")}`);
  if (filters.excludeFileTypes?.length) details.push(`exclude types ${filters.excludeFileTypes.join(", ")}`);
  if (filters.entryTypes?.length) {
    details.push(`type: ${filters.entryTypes.join(", ")}`);
  }
  if (filters.minDepth !== undefined) details.push(`depth ≥ ${filters.minDepth}`);
  if (filters.maxDepth !== undefined) details.push(`depth ≤ ${filters.maxDepth}`);
  if (filters.hidden === true) details.push("include hidden");
  if (filters.hidden === false) details.push("exclude hidden");
  if (filters.oneFileSystem === true) details.push("one filesystem");
  return details;
}

function resultSelectionDetails(
  selection: ResultRecordSelection | undefined,
): string[] {
  if (!selection) return [];
  switch (selection.kind) {
    case "first":
      return [`first ${selection.count} results`];
    case "last":
      return [`last ${selection.count} results`];
    case "range":
      return [
        selection.end === null
          ? `results ${selection.start}–end`
          : `results ${selection.start}–${selection.end}`,
      ];
  }
}

function displayDetails(details: string[], theme: ThemeLike): string {
  return details.length > 0
    ? theme.fg("dim", ` (${details.join("; ")})`)
    : "";
}

function resolveShellPath(itemPath: string, cwd: string, home: string | undefined): string {
  if (itemPath === "~" && home) return home;
  if (itemPath.startsWith("~/") && home) return path.resolve(home, itemPath.slice(2));
  if (path.isAbsolute(itemPath)) return path.resolve(itemPath);
  return path.resolve(cwd, itemPath);
}

function relativePathIfInside(root: string, absolutePath: string): string | undefined {
  const relative = path.relative(path.resolve(root), path.resolve(absolutePath));
  if (relative === "") return ".";
  if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  return relative;
}

function homePath(): string | undefined {
  const home = process.env.HOME;
  return home ? path.resolve(home) : undefined;
}

function shouldSuppressBashOutput(context?: ShellContextLike): boolean {
  const cwd = path.resolve(context?.cwd ?? process.cwd());
  const analysis = analyzedBashCommand(
    bashCommandArg(context?.args),
    context?.toolCallId,
    cwd,
  );
  return canSuppressShellOutput(analysis) && !cdFailedFor(analysis, context?.toolCallId);
}

function bashTimingForContext(context?: ShellContextLike): BashTiming | undefined {
  const record = context?.toolCallId
    ? bashCallRecordById.get(context.toolCallId)
    : undefined;
  if (!record) return undefined;

  if (record.startedAt === undefined) {
    return record.durationMs === undefined
      ? undefined
      : { active: false, durationMs: record.durationMs };
  }
  const end = Math.max(record.startedAt, record.endedAt ?? Date.now());

  return {
    active: record.endedAt === undefined && !record.done,
    durationMs: record.durationMs ?? end - record.startedAt,
  };
}

function bashStatusText(
  timing: BashTiming | undefined,
  timeout: number | undefined,
  theme: ThemeLike,
): string {
  if (!timing || timing.durationMs < BASH_TIMING_VISIBILITY_THRESHOLD_MS) return "";

  const duration = formatBashDuration(timing.durationMs);
  if (!timing.active) return theme.fg("muted", `(Took ${duration})`);
  const status = timeout === undefined ? duration : `${duration} / ${timeout}s`;
  return theme.fg("muted", `(${status})`);
}

function formatBashDuration(durationMs: number): string {
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function bashDurationMs(details: unknown): number | undefined {
  if (!isRecord(details)) return undefined;
  const durationMs = details.durationMs;
  return typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
    ? durationMs
    : undefined;
}

function shouldDelayBashCallRendering(args: unknown, context?: ShellContextLike): boolean {
  if (context?.isPartial !== true || context.argsComplete === true || context.executionStarted === true) return false;

  const command = bashCommandArg(args).trim();
  if (!command) return true;

  const cwd = path.resolve(context.cwd ?? process.cwd());
  const analysis = analyzedBashCommand(command, context.toolCallId, cwd);
  if (canSummarizeShellAnalysis(analysis)) return false;

  return couldStillBecomeExploratory(command);
}

const EXPLORATORY_COMMAND_NAMES = [
  "awk",
  "bat",
  "batcat",
  "cat",
  "cut",
  "du",
  "env",
  "exa",
  "eza",
  "fd",
  "fgrep",
  "find",
  "grep",
  "head",
  "less",
  "ls",
  "more",
  "nl",
  "printf",
  "pwd",
  "rg",
  "sed",
  "sort",
  "tail",
  "tee",
  "tree",
  "uniq",
  "wc",
];

function couldStillBecomeExploratory(command: string): boolean {
  const words = leadingCommandWords(command);
  const head = words[0];
  if (!head) return true;

  if (head === "cd") return true;
  if (head === "git") {
    const subcommand = words[1];
    return !subcommand || "grep".startsWith(subcommand) || "ls-files".startsWith(subcommand);
  }
  if ("git".startsWith(head)) return true;

  return EXPLORATORY_COMMAND_NAMES.some((name) => name.startsWith(head));
}

function leadingCommandWords(command: string): string[] {
  const words: string[] = command.match(/(?:[^\s'"\\]+|"(?:[^"\\]|\\.)*"|'[^']*')+/g) ?? [];
  while (words[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  return words.map((word) =>
    word
      .replace(/^['"]|['"]$/g, "")
      .replace(/[;&|()]+$/, "")
  );
}

function bashCommandArg(args: unknown): string {
  if (!isRecord(args)) return "";
  const command = args.command;
  return typeof command === "string" ? command : "";
}

function highlightBashCommand(command: string, theme: ThemeLike, documentId?: string): string {
  if (!command) return theme.fg("toolOutput", "...");

  const lines = command.split("\n");
  const styles = lines.map((line) => new Array<SyntaxCategory | undefined>(line.length));
  const captures = querySharedSyntaxCaptures({
    documentId: documentId ? `bash-call:${documentId}` : undefined,
    languageKey: "bash",
    text: command,
  });
  for (const capture of sortedSyntaxCaptures(captures ?? [])) {
    const category = syntaxCategoryForCapture(capture.name);
    if (!category) continue;
    paintSyntaxCapture(lines, styles, capture, category, true);
  }

  paintBashTokenFallbackStyles(lines, styles);

  return lines.map((line, index) => styleSyntaxLine(line, styles[index] ?? [], theme)).join("\n");
}

function sortedSyntaxCaptures(captures: TreeSitterCapture[]): TreeSitterCapture[] {
  return [...captures].sort((left, right) => {
    const leftCategory = syntaxCategoryForCapture(left.name);
    const rightCategory = syntaxCategoryForCapture(right.name);
    return syntaxCategoryPriority(leftCategory) - syntaxCategoryPriority(rightCategory);
  });
}

function paintSyntaxCapture(
  lines: string[],
  styles: Array<Array<SyntaxCategory | undefined>>,
  capture: TreeSitterCapture,
  category: SyntaxCategory,
  overwrite: boolean,
): void {
  const startRow = capture.node.startPosition.row;
  const endRow = capture.node.endPosition.row;
  for (let row = startRow; row <= endRow; row += 1) {
    const line = lines[row];
    const lineStyles = styles[row];
    if (line === undefined || !lineStyles) continue;

    const start = row === startRow ? treeSitterColumnToStringIndex(line, capture.node.startPosition.column) : 0;
    const end = row === endRow ? treeSitterColumnToStringIndex(line, capture.node.endPosition.column) : line.length;
    for (let offset = start; offset < end && offset < lineStyles.length; offset += 1) {
      if (overwrite || lineStyles[offset] === undefined) lineStyles[offset] = category;
    }
  }
}

function paintBashTokenFallbackStyles(
  lines: string[],
  styles: Array<Array<SyntaxCategory | undefined>>,
): void {
  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row] ?? "";
    const lineStyles = styles[row];
    if (!lineStyles) continue;

    let expectingCommand = true;
    for (const token of bashFallbackTokens(line)) {
      if (token.kind === "comment") {
        paintStringRange(lineStyles, token.start, token.end, "comment");
        break;
      }

      if (token.kind === "operator") {
        paintStringRange(lineStyles, token.start, token.end, "operator");
        if (isCommandSeparator(token.text)) expectingCommand = true;
        continue;
      }

      if (token.kind === "string") {
        paintStringRange(lineStyles, token.start, token.end, "string");
        expectingCommand = false;
        continue;
      }

      const text = token.text;
      if (expectingCommand && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) {
        paintStringRange(lineStyles, token.start, token.end, "variable");
        continue;
      }

      if (expectingCommand) {
        paintStringRange(lineStyles, token.start, token.end, "function");
        expectingCommand = false;
        continue;
      }

      if (text.startsWith("$")) paintStringRange(lineStyles, token.start, token.end, "variable");
      else if (/^-{1,2}\w/.test(text)) paintStringRange(lineStyles, token.start, token.end, "constant");
      else if (/^\d+$/.test(text)) paintStringRange(lineStyles, token.start, token.end, "number");
    }
  }
}

type BashFallbackToken = {
  kind: "word" | "string" | "operator" | "comment";
  text: string;
  start: number;
  end: number;
};

function bashFallbackTokens(line: string): BashFallbackToken[] {
  const tokens: BashFallbackToken[] = [];
  let offset = 0;

  while (offset < line.length) {
    const char = line[offset]!;
    if (/\s/.test(char)) {
      offset += 1;
      continue;
    }

    if (char === "#" && (offset === 0 || /\s/.test(line[offset - 1]!))) {
      tokens.push({ kind: "comment", text: line.slice(offset), start: offset, end: line.length });
      break;
    }

    if (char === "'" || char === '"') {
      const start = offset;
      offset = quotedTokenEnd(line, start, char);
      tokens.push({ kind: "string", text: line.slice(start, offset), start, end: offset });
      continue;
    }

    const operator = bashOperatorAt(line, offset);
    if (operator) {
      tokens.push({ kind: "operator", text: operator, start: offset, end: offset + operator.length });
      offset += operator.length;
      continue;
    }

    const start = offset;
    while (offset < line.length) {
      const next = line[offset]!;
      if (/\s/.test(next) || next === "'" || next === '"' || bashOperatorAt(line, offset)) break;
      if (next === "#" && (offset === 0 || /\s/.test(line[offset - 1]!))) break;
      offset += 1;
    }
    if (offset > start) tokens.push({ kind: "word", text: line.slice(start, offset), start, end: offset });
    else offset += 1;
  }

  return tokens;
}

function quotedTokenEnd(line: string, start: number, quote: "'" | '"'): number {
  let offset = start + 1;
  while (offset < line.length) {
    if (quote === '"' && line[offset] === "\\") {
      offset += 2;
      continue;
    }
    if (line[offset] === quote) return offset + 1;
    offset += 1;
  }
  return line.length;
}

function bashOperatorAt(line: string, offset: number): string | undefined {
  const candidates = ["&&", "||", ">>", "<<", ";;", "|&", ">&", "<&", ";", "|", "&", ">", "<"];
  return candidates.find((candidate) => line.startsWith(candidate, offset));
}

function isCommandSeparator(operator: string): boolean {
  return operator === "&&" || operator === "||" || operator === ";" || operator === "|" || operator === "|&";
}

function paintStringRange(
  styles: Array<SyntaxCategory | undefined>,
  start: number,
  end: number,
  category: SyntaxCategory,
): void {
  for (let offset = start; offset < end && offset < styles.length; offset += 1) {
    if (styles[offset] === undefined) styles[offset] = category;
  }
}

function styleSyntaxLine(line: string, styles: Array<SyntaxCategory | undefined>, theme: ThemeLike): string {
  if (line.length === 0) return "";
  let out = "";
  let offset = 0;
  while (offset < line.length) {
    const category = styles[offset];
    let end = offset + 1;
    while (end < line.length && styles[end] === category) end += 1;
    const text = line.slice(offset, end);
    out += category ? theme.fg(syntaxThemeColor(category), text) : theme.fg("toolOutput", text);
    offset = end;
  }
  return out;
}

function syntaxCategoryForCapture(name: string): SyntaxCategory | undefined {
  const dot = name.indexOf(".");
  const head = dot < 0 ? name : name.slice(0, dot);
  switch (head) {
    case "comment":
    case "keyword":
    case "function":
    case "string":
    case "number":
    case "type":
    case "operator":
    case "punctuation":
      return head;
    case "constructor":
      return "type";
    case "constant":
      return "constant";
    case "embedded":
      return "operator";
    case "property":
    case "variable":
      return "variable";
    default:
      return undefined;
  }
}

function syntaxCategoryPriority(category: SyntaxCategory | undefined): number {
  switch (category) {
    case "constant":
      return 25;
    case "punctuation":
      return 10;
    case "operator":
      return 20;
    case "variable":
      return 30;
    case "type":
      return 40;
    case "function":
      return 50;
    case "number":
      return 60;
    case "keyword":
      return 70;
    case "string":
      return 80;
    case "comment":
      return 90;
    default:
      return 0;
  }
}

function syntaxThemeColor(category: SyntaxCategory): string {
  switch (category) {
    case "constant":
      return "syntaxNumber";
    case "comment":
      return "syntaxComment";
    case "keyword":
      return "syntaxKeyword";
    case "function":
      return "syntaxFunction";
    case "variable":
      return "syntaxVariable";
    case "string":
      return "syntaxString";
    case "number":
      return "syntaxNumber";
    case "type":
      return "syntaxType";
    case "operator":
      return "syntaxOperator";
    case "punctuation":
      return "syntaxPunctuation";
  }
}

function bashTruncationNotice(details: unknown, theme: ThemeLike): string | undefined {
  if (!isRecord(details)) return undefined;
  const warnings: string[] = [];

  if (hasFullOutputPath(details)) {
    warnings.push(`Full output: ${details.fullOutputPath}`);
  }

  const truncation = details.truncation;
  if (isRecord(truncation) && truncation.truncated === true) {
    const outputLines = numberField(truncation, "outputLines");
    const totalLines = numberField(truncation, "totalLines");
    const maxBytes = numberField(truncation, "maxBytes") ?? DEFAULT_MAX_BYTES;
    if (truncation.truncatedBy === "lines" && outputLines !== undefined && totalLines !== undefined) {
      warnings.push(`Truncated: showing ${outputLines} of ${totalLines} lines`);
    } else if (outputLines !== undefined) {
      warnings.push(`Truncated: ${outputLines} lines shown (${formatSize(maxBytes)} limit)`);
    } else {
      warnings.push("Output truncated");
    }
  }
  if (details.truncated === true) warnings.push("Output truncated");

  return warnings.length > 0 ? theme.fg("warning", `[${warnings.join(". ")}]`) : undefined;
}

function stripPiBashTruncationFooterForDisplay(text: string, details: unknown): string {
  if (!hasStructuredBashTruncationNotice(details)) return text;
  return text.trimEnd().replace(
    /(?:^|\n)[ \t]*\[Showing (?:(?:lines \d+-\d+ of \d+(?: \([^)]+\))?)|(?:last [^\]\n]+))\. Full output: [^\]\n]+\][ \t]*$/,
    "",
  );
}

function hasStructuredBashTruncationNotice(details: unknown): boolean {
  if (!isRecord(details)) return false;
  const truncation = details.truncation;
  return hasFullOutputPath(details)
    || details.truncated === true
    || (isRecord(truncation) && truncation.truncated === true);
}

function hasFullOutputPath(details: Record<string, unknown>): boolean {
  return typeof details.fullOutputPath === "string" && details.fullOutputPath.length > 0;
}

function numberField(value: Record<string, unknown>, key: string): number | undefined {
  const field = value[key];
  return typeof field === "number" && Number.isFinite(field) ? field : undefined;
}

function toolBackground(theme: ThemeLike, context?: ShellContextLike): ((text: string) => string) | undefined {
  if (!theme.bg) return undefined;
  const color = toolBackgroundColor(context);
  return (text: string) => theme.bg!(color, text);
}

function toolBackgroundColor(context?: ShellContextLike): string {
  return (context?.isPartial ?? true)
    ? "toolPendingBg"
    : context?.isError
      ? "toolErrorBg"
      : "toolSuccessBg";
}

function backgroundBlankLine(width: number, background: ((text: string) => string) | undefined): string {
  const blank = `\u200b${" ".repeat(Math.max(0, width))}`;
  return background ? background(blank) : blank;
}

const EMPTY_COMPONENT: Component = {
  render: () => [],
  invalidate: () => {},
};
