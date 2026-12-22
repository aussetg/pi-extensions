import path from "node:path";
import { isSimplePathGlob } from "./path-glob.ts";
import type {
  AbstractShellStream,
  FileLineSource,
  LineRange,
  ListEvent,
  ReadCoverage,
  ReadEvent,
  SearchDescription,
  SearchEvent,
  SearchScope,
  ShellAnalysis,
  ShellControlFlowNode,
  ShellEvent,
  ShellExecution,
  ShellPath,
  ShellState,
  StreamLineSelection,
} from "./types.ts";

/** Where an event ran: its cwd and the `cd` commands that cwd assumes. */
export type ShellEventOrigin = Pick<ShellState, "cwd" | "cdAssumptions">;

const eventCwd = new WeakMap<object, string>();

/**
 * Turn a completed pipeline stream into user-visible semantic events.
 *
 * Pipeline adapters retain provenance in streams until the final operation is
 * known. This is what keeps source-line ranges separate from search-result
 * record selections.
 */
export function shellEventsFromStream(
  stream: AbstractShellStream,
  execution: ShellExecution,
  origin?: ShellEventOrigin,
): ShellEvent[] {
  let events: ShellEvent[];
  const query = "query" in stream && stream.query ? { query: stream.query } : {};
  switch (stream.type) {
    case "file_lines":
      events = stream.sources.map((source) =>
        readEventFromSource(source, execution)
      );
      break;
    case "derived":
      events = stream.sources.map((source) =>
        readEventFromSource(
          { ...source, outputMapping: stream.outputMapping },
          execution,
        )
      );
      break;
    case "search_results":
      events = [{
        kind: "search",
        ...stream.search,
        ...(stream.resultRecords
          ? { resultRecords: stream.resultRecords }
          : {}),
        ...query,
        execution,
        certainty: searchCertainty(stream.search),
      }];
      break;
    case "file_paths":
      events = [{
        kind: "list",
        tool: stream.tool,
        scope: stream.scope,
        ...(stream.filters ? { filters: stream.filters } : {}),
        ...(stream.resultRecords
          ? { resultRecords: stream.resultRecords }
          : {}),
        ...query,
        execution,
        // Exact symbolic scope, not a claim about which files matched.
        certainty: stream.scope.every((scope) =>
            typeof scope.path === "string" || isSimplePathGlob(scope.path)
          )
          ? "exact"
          : "partial",
      }];
      break;
    case "environment":
      events = [{
        kind: "environment",
        execution,
        certainty: "exact",
      }];
      break;
    case "empty":
    case "literal":
    case "unknown":
      return [];
  }

  return rememberShellEventOrigin(events, origin);
}

/**
 * Retain the cwd used to interpret relative paths without adding private
 * fields to the serializable event IR, and record which unconfirmed `cd`
 * commands those relative paths depend on.
 */
export function rememberShellEventOrigin(
  events: ShellEvent[],
  origin: ShellEventOrigin | undefined,
): ShellEvent[] {
  if (origin === undefined) return events;
  const assumes = [...new Set((origin.cdAssumptions ?? []).map((item) => item.command))];
  for (const event of events) {
    eventCwd.set(event, origin.cwd);
    if (
      assumes.length > 0 &&
      (event.kind === "read" || event.kind === "search" || event.kind === "list") &&
      event.assumes === undefined &&
      !eventPaths(event).every(isAbsoluteShellPath)
    ) {
      event.assumes = assumes;
    }
  }
  return events;
}

/**
 * The cwd side table does not survive the analysis worker's IPC. Export it
 * in a stable event order so the receiving side can restore it.
 */
export function shellAnalysisEventCwds(analysis: ShellAnalysis): Array<string | null> {
  return analysisEvents(analysis).map((event) => eventCwd.get(event) ?? null);
}

export function restoreShellAnalysisEventCwds(
  analysis: ShellAnalysis,
  cwds: unknown,
): void {
  if (!Array.isArray(cwds)) return;
  analysisEvents(analysis).forEach((event, index) => {
    const cwd = cwds[index];
    if (typeof cwd === "string") eventCwd.set(event, cwd);
  });
}

function analysisEvents(analysis: ShellAnalysis): ShellEvent[] {
  const events = [...analysis.events];
  const visit = (nodes: ShellControlFlowNode[]) => {
    for (const node of nodes) {
      if (node.kind === "action") {
        events.push(node.event);
      } else {
        visit(node.left);
        visit(node.right);
      }
    }
  };
  if (analysis.controlFlow) visit(analysis.controlFlow);
  return events;
}

/** Return the cwd in which an event's relative paths were interpreted. */
export function shellEventCwd(event: ShellEvent): string | undefined {
  return eventCwd.get(event);
}

/**
 * Normalize one analysis without changing event meaning or event ordering.
 *
 * Compatible events are folded into their first occurrence. Unknown events
 * are never merged, and read roles keep pattern files and redirection inputs
 * separate from ordinary content reads.
 */
export function normalizeShellEvents(events: ShellEvent[]): ShellEvent[] {
  const normalized: ShellEvent[] = [];
  let mergeFloor = 0;

  for (const sourceEvent of events) {
    const event = normalizeEvent(sourceEvent);
    if (event.kind === "print") {
      normalized.push(event);
      // A printed heading is an ordering boundary. Reads on opposite sides
      // must not merge and escape the visual section they belong to.
      mergeFloor = normalized.length;
      continue;
    }

    const relativeIndex = normalized.slice(mergeFloor).findIndex((candidate) =>
      eventsCanMerge(candidate, event)
    );
    const compatibleIndex = relativeIndex === -1
      ? -1
      : mergeFloor + relativeIndex;
    if (compatibleIndex === -1) {
      normalized.push(event);
      continue;
    }

    normalized[compatibleIndex] = mergeEvents(
      normalized[compatibleIndex]!,
      event,
    );
  }

  return normalized;
}

/**
 * Normalize events from a call known to have run every action, such as a
 * successful pure `&&` chain. Conditional markers then carry no information
 * and would only keep reads of one file apart.
 */
export function normalizeExecutedShellEvents(events: ShellEvent[]): ShellEvent[] {
  return normalizeShellEvents(events.map((event) => {
    if (event.execution === "always") return event;
    const executed = { ...event, execution: "always" as const };
    const cwd = eventCwd.get(event);
    if (cwd !== undefined) eventCwd.set(executed, cwd);
    return executed;
  }));
}

/**
 * Normalize events without flattening control-flow boundaries.
 *
 * Actions from opposite `&&`/`||` branches must never merge merely because
 * they have the same path and conditional execution marker.
 */
/** The analysis of a call whose exit status 1 only meant that a search found nothing. */
export function withEmptySearch(analysis: ShellAnalysis): ShellAnalysis {
  if (analysis.emptySearchStatus !== "last") {
    const { successRunsAll: _unproven, ...rest } = analysis;
    return rest;
  }
  // `rg --files`, and `find | rg name`, which filters a list, are lists.
  const index = analysis.events.findLastIndex((event) =>
    event.kind === "search" || (event.kind === "list" &&
      (event.tool === "rg" || event.filters?.namePatterns?.some(({ target }) => target === "path"))));
  const events = analysis.events.map((event, at) => {
    if (at !== index) return event;
    const marked = { ...event, noMatches: true } as ShellEvent;
    const cwd = eventCwd.get(event);
    if (cwd !== undefined) eventCwd.set(marked, cwd);
    return marked;
  });
  // The chain ran up to its last search, so its conditions say nothing more.
  if (!analysis.controlFlow) return { ...analysis, events };
  if (!analysis.successRunsAll) return analysis;
  const { controlFlow: _flow, successRunsAll: _all, ...rest } = analysis;
  return { ...rest, events: normalizeExecutedShellEvents(events) };
}

export function normalizeShellControlFlow(
  nodes: ShellControlFlowNode[],
): ShellControlFlowNode[] {
  const normalized: ShellControlFlowNode[] = [];
  let actions: ShellEvent[] = [];

  const flushActions = () => {
    if (actions.length === 0) return;
    normalized.push(
      ...normalizeShellEvents(actions).map(
        (event): ShellControlFlowNode => ({ kind: "action", event }),
      ),
    );
    actions = [];
  };

  for (const node of nodes) {
    if (node.kind === "action") {
      actions.push(node.event);
      continue;
    }

    flushActions();
    normalized.push({
      ...node,
      left: normalizeShellControlFlow(node.left),
      right: normalizeShellControlFlow(node.right),
    });
  }

  flushActions();
  return normalized;
}

export function shellEventsFromControlFlow(
  nodes: ShellControlFlowNode[],
): ShellEvent[] {
  const events: ShellEvent[] = [];
  for (const node of nodes) {
    if (node.kind === "action") {
      events.push(node.event);
      continue;
    }
    events.push(
      ...shellEventsFromControlFlow(node.left),
      ...shellEventsFromControlFlow(node.right),
    );
  }
  return events;
}

/** Sort, deduplicate, and coalesce adjacent one-based inclusive ranges. */
export function normalizeLineRanges(ranges: LineRange[]): LineRange[] {
  if (ranges.length === 0) return [];

  const sorted = ranges
    .map(([start, end]): LineRange => [start, end])
    .sort((left, right) => {
      if (left[0] !== right[0]) return left[0] - right[0];
      if (left[1] === right[1]) return 0;
      if (left[1] === null) return 1;
      if (right[1] === null) return -1;
      return left[1] - right[1];
    });
  const merged: LineRange[] = [];

  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (!previous || !rangesTouch(previous, range)) {
      merged.push(range);
      continue;
    }

    previous[1] = unionRangeEnd(previous[1], range[1]);
  }

  return merged;
}

export function observedLineRangesFromSelection(
  lines: StreamLineSelection,
): LineRange[] | null {
  return lines.kind === "ranges" ? normalizeLineRanges(lines.ranges) : null;
}

function normalizeEvent(event: ShellEvent): ShellEvent {
  let normalized: ShellEvent;
  switch (event.kind) {
    case "read":
      normalized = {
        ...event,
        observedRanges: normalizeObservedRanges(event.observedRanges),
      };
      break;
    case "search":
      normalized = {
        ...event,
        scope: normalizeScopes(event.scope),
      };
      break;
    case "list":
      normalized = {
        ...event,
        scope: normalizeScopes(event.scope),
      };
      break;
    case "print":
      normalized = { ...event };
      break;
    case "environment":
      normalized = { ...event };
      break;
    case "unknown":
      normalized = {
        ...event,
        ...(event.possiblePaths
          ? { possiblePaths: [...event.possiblePaths] }
          : {}),
      };
      break;
  }

  const cwd = eventCwd.get(event);
  if (cwd !== undefined) eventCwd.set(normalized, cwd);
  return normalized;
}

function eventsCanMerge(left: ShellEvent, right: ShellEvent): boolean {
  if (left.kind !== right.kind) return false;
  if ("query" in left || "query" in right || "noMatches" in left || "noMatches" in right) return false;

  switch (left.kind) {
    case "read":
      return right.kind === "read" && readsCanMerge(left, right);
    case "search":
      return right.kind === "search" && searchesCanMerge(left, right);
    case "list":
      return right.kind === "list" && listsCanMerge(left, right);
    case "print":
    case "environment":
    case "unknown":
      return false;
  }
}

function mergeEvents(left: ShellEvent, right: ShellEvent): ShellEvent {
  let merged: ShellEvent;
  if (left.kind === "read" && right.kind === "read") {
    merged = {
      ...left,
      observedRanges: unionObservedRanges(
        left.observedRanges,
        right.observedRanges,
      ),
      coverage: unionReadCoverage(left.coverage, right.coverage),
      certainty: mergeCertainty(left.certainty, right.certainty),
      ...(left.role === undefined && right.role !== undefined
        ? { role: right.role }
        : {}),
    };
  } else if (left.kind === "search" && right.kind === "search") {
    merged = {
      ...left,
      scope: mergeScopes(left.scope, right.scope),
      certainty: mergeCertainty(left.certainty, right.certainty),
    };
  } else if (left.kind === "list" && right.kind === "list") {
    merged = {
      ...left,
      scope: mergeScopes(left.scope, right.scope),
      certainty: mergeCertainty(left.certainty, right.certainty),
    };
  } else {
    return left;
  }

  const cwd = eventCwd.get(left) ?? eventCwd.get(right);
  if (cwd !== undefined) eventCwd.set(merged, cwd);
  return merged;
}

function readsCanMerge(left: ReadEvent, right: ReadEvent): boolean {
  return (
    sameValue(left.assumes, right.assumes) &&
    (left.role ?? "content") === (right.role ?? "content") &&
    left.execution === right.execution &&
    left.outputMapping === right.outputMapping &&
    (
      sameResolvedPath(left, right) ||
      (sameShellPath(left.path, right.path) && eventOriginsAreCompatible(left, right))
    )
  );
}

/** `f` after `cd sub` and `sub/f` name the same file. */
function sameResolvedPath(left: ReadEvent, right: ReadEvent): boolean {
  const leftCwd = eventCwd.get(left);
  const rightCwd = eventCwd.get(right);
  return typeof left.path === "string" &&
    typeof right.path === "string" &&
    leftCwd !== undefined &&
    rightCwd !== undefined &&
    path.resolve(leftCwd, left.path) === path.resolve(rightCwd, right.path);
}

function searchesCanMerge(left: SearchEvent, right: SearchEvent): boolean {
  return (
    left.tool === right.tool &&
    left.execution === right.execution &&
    sameValue(left.patterns, right.patterns) &&
    left.domain === right.domain &&
    sameValue(left.filters, right.filters) &&
    sameValue(left.context, right.context) &&
    left.maxResultsPerFile === right.maxResultsPerFile &&
    sameValue(left.resultRecords, right.resultRecords) &&
    eventOriginsAreCompatible(left, right)
  );
}

function listsCanMerge(left: ListEvent, right: ListEvent): boolean {
  return (
    left.tool === right.tool &&
    left.execution === right.execution &&
    sameValue(left.filters, right.filters) &&
    sameValue(left.resultRecords, right.resultRecords) &&
    eventOriginsAreCompatible(left, right)
  );
}

function normalizeScopes(scopes: SearchScope[]): SearchScope[] {
  return mergeScopes([], scopes);
}

function mergeScopes(
  left: SearchScope[],
  right: SearchScope[],
): SearchScope[] {
  const merged = left.map(cloneScope);

  for (const sourceScope of right) {
    const scope = cloneScope(sourceScope);
    const compatible = merged.find((candidate) =>
      candidate.pathKind === scope.pathKind &&
      sameShellPath(candidate.path, scope.path)
    );
    if (!compatible) {
      merged.push(scope);
      continue;
    }

    compatible.observedRanges = unionObservedRanges(
      compatible.observedRanges,
      scope.observedRanges,
    );
  }

  return merged;
}

function cloneScope(scope: SearchScope): SearchScope {
  return {
    ...scope,
    observedRanges: normalizeObservedRanges(scope.observedRanges),
  };
}

function normalizeObservedRanges(
  ranges: LineRange[] | null,
): LineRange[] | null {
  return ranges === null ? null : normalizeLineRanges(ranges);
}

function unionObservedRanges(
  left: LineRange[] | null,
  right: LineRange[] | null,
): LineRange[] | null {
  if (left === null || right === null) return null;
  return normalizeLineRanges([...left, ...right]);
}

function unionReadCoverage(
  left: ReadCoverage,
  right: ReadCoverage,
): ReadCoverage {
  if (left === "all" || right === "all") return "all";
  if (left === "unknown" || right === "unknown") return "unknown";
  return "subset";
}

function mergeCertainty(
  left: "exact" | "partial",
  right: "exact" | "partial",
): "exact" | "partial" {
  return left === "exact" && right === "exact" ? "exact" : "partial";
}

function readEventFromSource(
  source: FileLineSource,
  execution: ShellExecution,
): ReadEvent {
  const coverage = readCoverage(source.lines);
  return {
    kind: "read",
    path: source.path,
    observedRanges: source.outputMapping === "preserved"
      ? observedLineRangesFromSelection(source.lines)
      : null,
    coverage,
    outputMapping: source.outputMapping,
    ...(source.role ? { role: source.role } : {}),
    ...(source.query ? { query: source.query } : {}),
    execution,
    certainty: (typeof source.path === "string" || isSimplePathGlob(source.path)) &&
        source.lines.kind !== "dynamic"
      ? "exact"
      : "partial",
  };
}

function readCoverage(lines: StreamLineSelection): ReadCoverage {
  if (lines.kind === "all") return "all";
  if (lines.kind === "dynamic") return "unknown";
  return "subset";
}

function searchCertainty(search: SearchDescription): "exact" | "partial" {
  const patternsLiteral = search.patterns.every((pattern) =>
    pattern.source === "argument"
      ? typeof pattern.text === "string"
      : typeof pattern.path === "string"
  );
  return patternsLiteral && scopesAreLiteral(search.scope)
    ? "exact"
    : "partial";
}

function scopesAreLiteral(scopes: SearchScope[]): boolean {
  return scopes.every((scope) => typeof scope.path === "string");
}

function rangesTouch(left: LineRange, right: LineRange): boolean {
  if (left[1] === null) return true;
  return right[0] <= left[1] || right[0] === left[1] + 1;
}

function unionRangeEnd(
  left: number | null,
  right: number | null,
): number | null {
  if (left === null || right === null) return null;
  return Math.max(left, right);
}

function sameShellPath(left: ShellPath, right: ShellPath): boolean {
  return sameValue(left, right);
}

function eventOriginsAreCompatible(
  left: ReadEvent | SearchEvent | ListEvent,
  right: ReadEvent | SearchEvent | ListEvent,
): boolean {
  if (!sameValue(left.assumes, right.assumes)) return false;
  const leftCwd = eventCwd.get(left);
  const rightCwd = eventCwd.get(right);
  if (leftCwd === rightCwd) return true;
  return eventPaths(left).every(isAbsoluteShellPath) &&
    eventPaths(right).every(isAbsoluteShellPath);
}

function eventPaths(event: ReadEvent | SearchEvent | ListEvent): ShellPath[] {
  if (event.kind === "read") return [event.path];
  const paths = event.scope.map((scope) => scope.path);
  if (event.kind === "search") {
    for (const pattern of event.patterns) {
      if (pattern.source === "file") paths.push(pattern.path);
    }
  }
  return paths;
}

function isAbsoluteShellPath(value: ShellPath): boolean {
  return typeof value === "string" &&
    (path.isAbsolute(value) || value === "~" || value.startsWith("~/"));
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    return left.length === right.length &&
      left.every((value, index) => sameValue(value, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;

  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length &&
    leftKeys.every((key) =>
      Object.prototype.hasOwnProperty.call(right, key) &&
      sameValue(left[key], right[key])
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}
