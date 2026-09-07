/** Convert Kagi response payloads into model-facing text and structured details. */

import { stripTerminalControls, stripTerminalControlsDeep } from "./terminal.ts";
import type {
  KagiSearchResponse,
  KagiSearchResult,
  SearchWorkflow,
  WebSearchDetails,
} from "./types.ts";

const SEARCH_DETAIL_SNIPPET_MAX_CHARACTERS = 500;

export interface FormattedSearch {
  text: string;
  categories: Array<{ name: string; count: number }>;
  results: WebSearchDetails["results"];
}

export function formatSearch(
  response: KagiSearchResponse,
  query: string,
  workflow: SearchWorkflow,
): FormattedSearch {
  const safeResponse = stripTerminalControlsDeep(response);
  const groups = categories(safeResponse.data);
  const flatResults: WebSearchDetails["results"] = [];
  let text = `Found ${groups.reduce((sum, group) => sum + group.results.length, 0)} Kagi ${workflow} result(s) for "${stripTerminalControls(query)}"`;
  if (safeResponse.meta?.trace) text += ` (trace: ${safeResponse.meta.trace})`;
  if (safeResponse.meta?.ms !== undefined) text += ` in ${safeResponse.meta.ms}ms`;
  text += ":\n";

  let globalIndex = 1;
  for (const group of groups) {
    text += `\n## ${humanCategory(group.name)} (${group.results.length})\n\n`;
    for (const result of group.results) {
      const title = cleanSearchText(
        textValue(result.title) || textValue(result.props?.question) || textValue(result.props?.answer) || "Untitled",
      );
      const url = textValue(result.url);
      const snippet = textValue(result.snippet);
      const cleanSnippet = snippet ? cleanSearchText(snippet) : undefined;
      const time = textValue(result.time);
      const imageUrl = textValue(result.image?.url);

      text += `### ${globalIndex}. ${title}\n`;
      if (url) text += `URL: ${url}\n`;
      if (time) text += `Published/updated: ${time}\n`;
      if (imageUrl) text += `Image: ${imageUrl}\n`;
      if (cleanSnippet) text += `\n${cleanSnippet}\n`;
      if (!url && !snippet && result.props) {
        text += `\nMetadata: ${stripTerminalControls(JSON.stringify(result.props)).slice(0, 1000)}\n`;
      }
      text += "\n";

      flatResults.push({
        category: group.name,
        title,
        url,
        snippet: cleanSnippet ? detailPreview(cleanSnippet, SEARCH_DETAIL_SNIPPET_MAX_CHARACTERS) : undefined,
        time,
        imageUrl,
      });
      globalIndex++;
    }
  }

  if (groups.length === 0) text += "\nNo result categories returned.\n";
  return {
    text,
    categories: groups.map((group) => ({ name: group.name, count: group.results.length })),
    results: flatResults,
  };
}

function categories(data: Record<string, unknown> | undefined): Array<{ name: string; results: KagiSearchResult[] }> {
  if (!data) return [];
  return Object.entries(data)
    .filter(([, value]) => Array.isArray(value) && value.length > 0)
    .map(([name, value]) => ({
      name: stripTerminalControls(name),
      results: (value as unknown[]).filter(isRecord).map((item) => item as KagiSearchResult),
    }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function textValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = stripTerminalControls(value);
  return text.trim() ? text : undefined;
}

function detailPreview(value: string, maxCharacters: number): string {
  if (value.length <= maxCharacters) return value;

  // Avoid persisting complete extracted pages in tool details. The full text
  // remains in model-facing output (and its truncation file), while details
  // only need enough context for the expanded TUI preview.
  let end = maxCharacters - 1;
  const lastIncluded = value.charCodeAt(end - 1);
  const firstExcluded = value.charCodeAt(end);
  if (lastIncluded >= 0xd800 && lastIncluded <= 0xdbff && firstExcluded >= 0xdc00 && firstExcluded <= 0xdfff) {
    end--;
  }
  return `${value.slice(0, end).trimEnd()}…`;
}

export function humanCategory(value: string): string {
  return stripTerminalControls(value).replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function decodeHtml(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function stripHtmlTags(value: string): string {
  return value
    .replace(/<\/?(?:strong|em|b|i|mark)>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");
}

export function cleanSearchText(value: string): string {
  // Strip Kagi's emphasis markup before decoding entities so escaped text such
  // as `&lt;T&gt;` remains visible instead of being mistaken for an HTML tag.
  return stripTerminalControls(decodeHtml(stripHtmlTags(value)))
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
