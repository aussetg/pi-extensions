/** TUI-only rendering for Kagi calls and results. */

import { Text } from "@earendil-works/pi-tui";
import { cleanSearchText, humanCategory } from "./formatting.ts";
import { stripTerminalControls } from "./terminal.ts";
import type { SearchParams, SearchWorkflow, WebSearchDetails } from "./types.ts";

interface ThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

interface RenderContext {
  isError?: boolean;
  state?: Record<string, unknown>;
  invalidate?: () => void;
}

interface ToolResultLike {
  content?: Array<{ type: string; text?: string }>;
  details?: unknown;
}

interface RenderOptions {
  expanded: boolean;
  isPartial: boolean;
}

interface SearchRenderSummary {
  totalResults: number;
  workflow: SearchWorkflow;
  ms?: number;
  truncated?: boolean;
}

export function renderSearchCall(args: Partial<SearchParams>, theme: ThemeLike, context?: RenderContext): Text {
  let text = theme.fg("toolTitle", theme.bold("web_search "));
  text += theme.fg("accent", `"${stripTerminalControls(args.query ?? "")}"`);
  const summary = context?.state?.searchSummary as SearchRenderSummary | undefined;
  if (summary) {
    text += theme.fg("dim", " — ") + renderSearchSummary(summary, theme);
  } else {
    if (args.workflow && args.workflow !== "search") text += theme.fg("muted", ` [${args.workflow}]`);
    if (args.numResults) text += theme.fg("dim", ` (${args.numResults})`);
  }
  if (args.extractCount) text += theme.fg("warning", ` +extract ${args.extractCount}`);
  return new Text(text, 0, 0);
}

export function renderSearchResult(
  result: ToolResultLike,
  { expanded, isPartial }: RenderOptions,
  theme: ThemeLike,
  context?: RenderContext,
): Text {
  if (isPartial) return new Text(theme.fg("warning", "Searching Kagi..."), 0, 0);
  if (context?.isError) return new Text(theme.fg("error", "✗ ") + resultText(result), 0, 0);

  const details = result.details;
  if (!isWebSearchDetails(details)) return new Text(theme.fg("dim", "No Kagi results"), 0, 0);
  setSearchSummaryOnRenderContext(context, details);

  return new Text(`\n${renderSearchResultsPreview(details, expanded, theme)}`, 0, 0);
}

function resultText(result: ToolResultLike): string {
  return stripTerminalControls(result.content?.find((item) => item.type === "text")?.text ?? "Error");
}

function isWebSearchDetails(details: unknown): details is WebSearchDetails {
  return Boolean(
    details
    && typeof details === "object"
    && (details as { provider?: unknown }).provider === "kagi"
    && Array.isArray((details as { results?: unknown }).results),
  );
}

function singleLine(value: string): string {
  return stripTerminalControls(value).replace(/\s+/g, " ").trim();
}

function shorten(value: string, max: number): string {
  const text = singleLine(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function domainLabel(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(stripTerminalControls(url), "https://kagi.com").hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

function dateLabel(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = value.match(/^\d{4}-\d{2}-\d{2}/);
  return match?.[0];
}

function renderSearchResultsPreview(details: WebSearchDetails, expanded: boolean, theme: ThemeLike): string {
  let text = "";

  if (details.categories.length > 1 || expanded) {
    const categoryText = details.categories
      .map((category) => `${humanCategory(category.name)} ${category.count}`)
      .join(" · ");
    if (categoryText) text += theme.fg("dim", categoryText);
  }

  const limit = expanded ? 10 : 4;
  const snippetLength = expanded ? 240 : 150;
  for (const [index, item] of details.results.slice(0, limit).entries()) {
    const number = theme.fg("muted", `${index + 1}.`);
    const title = theme.fg(
      "accent",
      shorten(cleanSearchText(item.title || "Untitled") || "Untitled", expanded ? 110 : 90),
    );
    const snippet = item.snippet ? cleanSearchText(item.snippet) : undefined;
    const domain = domainLabel(item.url);
    const date = dateLabel(item.time);
    const meta = [
      domain,
      date,
      item.category !== "search" ? humanCategory(item.category) : undefined,
    ].filter(Boolean).join(" · ");

    text += `${text ? "\n" : ""}${number} ${title}`;
    if (meta) text += theme.fg("dim", `  ${meta}`);
    if (item.url) text += `\n   ${theme.fg("dim", shorten(item.url, expanded ? 130 : 105))}`;
    if (snippet) text += `\n   ${theme.fg("muted", shorten(snippet, snippetLength))}`;
  }

  if (details.results.length > limit) {
    const remaining = details.results.length - limit;
    text += `\n${theme.fg("muted", `… ${remaining} more result${remaining === 1 ? "" : "s"}`)}`;
  }
  if (expanded && details.fullOutputPath) {
    text += `\n${theme.fg("dim", `Full output: ${stripTerminalControls(details.fullOutputPath)}`)}`;
  }
  return text || theme.fg("dim", "No results");
}

function searchRenderSummary(details: WebSearchDetails): SearchRenderSummary {
  return {
    totalResults: details.totalResults,
    workflow: details.workflow,
    ms: details.meta?.ms,
    truncated: details.truncation?.truncated,
  };
}

function searchSummaryKey(summary: SearchRenderSummary): string {
  return `${summary.totalResults}:${summary.workflow}:${summary.ms ?? ""}:${summary.truncated ? 1 : 0}`;
}

function renderSearchSummary(summary: SearchRenderSummary, theme: ThemeLike): string {
  let text = theme.fg("success", `${summary.totalResults} result${summary.totalResults === 1 ? "" : "s"}`);
  text += theme.fg("muted", ` [${summary.workflow}]`);
  if (summary.ms !== undefined) text += theme.fg("dim", ` · ${summary.ms}ms`);
  if (summary.truncated) text += theme.fg("warning", " · truncated");
  return text;
}

function setSearchSummaryOnRenderContext(context: RenderContext | undefined, details: WebSearchDetails): void {
  if (!context?.state) return;
  const summary = searchRenderSummary(details);
  const key = searchSummaryKey(summary);
  if (context.state.searchSummaryKey === key) return;
  context.state.searchSummaryKey = key;
  context.state.searchSummary = summary;
  if (context.invalidate) queueMicrotask(context.invalidate);
}
