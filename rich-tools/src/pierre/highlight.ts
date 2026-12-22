import type { FileDiffMetadata } from "../../node_modules/@pierre/diffs/dist/types.js";
import { syntaxTokens, type SyntaxCategory as TokenCategory } from "../syntax-highlight.ts";
import type { PierreRendererConfig } from "./config.ts";
import type { PierreTerminalPalette } from "./theme.ts";
import type {
  DiffSpan,
  HastNode,
  HighlightedDiffCode,
  HighlightedDiffSet,
  PierreAppearance,
  SyntaxCategory,
} from "./types.ts";
import { emptyHighlightedDiffSet } from "./types.ts";

/**
 * Syntax colours for the lines a diff renders, as one span tree per line.
 * Synchronous and in-process: @pierre/highlights tokenizes thousands of lines
 * in milliseconds, so the first frame is already coloured.
 */
export function buildPiHighlightedDiff(
  metadata: FileDiffMetadata,
  config: PierreRendererConfig,
): HighlightedDiffSet {
  if (!config.syntaxHighlight.enabled) return emptyHighlightedDiffSet();

  const indexes = renderedLineIndexes(metadata);
  const lineCount = indexes.deletion.length + indexes.addition.length;
  if (lineCount === 0 || lineCount > config.syntaxHighlight.maxLines) {
    return emptyHighlightedDiffSet();
  }

  const deletion = highlightLines(metadata.lang, metadata.deletionLines, indexes.deletion, config);
  const addition = highlightLines(metadata.lang, metadata.additionLines, indexes.addition, config);
  if (!deletion && !addition) return emptyHighlightedDiffSet();
  const highlighted = { deletionLines: deletion ?? [], additionLines: addition ?? [] };
  return { dark: highlighted, light: highlighted };
}

export function normalizeHighlightedDiffSet(highlighted: unknown): HighlightedDiffSet {
  if (!highlighted || typeof highlighted !== "object") return emptyHighlightedDiffSet();
  const candidate = highlighted as Partial<HighlightedDiffSet>;
  return {
    dark: normalizeHighlightedDiffCode(candidate.dark),
    light: normalizeHighlightedDiffCode(candidate.light),
  };
}

export function hasHighlightedLines(highlighted: HighlightedDiffSet): boolean {
  return (
    highlighted.dark.deletionLines.length > 0 ||
    highlighted.dark.additionLines.length > 0 ||
    highlighted.light.deletionLines.length > 0 ||
    highlighted.light.additionLines.length > 0
  );
}

export function flattenHighlightedLine(
  node: HastNode | undefined,
  _appearance: PierreAppearance,
  palette: PierreTerminalPalette,
  emphasisBg: string,
  fallbackText: string,
): DiffSpan[] {
  const spans: DiffSpan[] = [];

  const visit = (current: HastNode | undefined, inherited: Pick<DiffSpan, "fg" | "bg">) => {
    if (!current) return;

    if (current.type === "text") {
      mergeSpan(spans, { text: displaySafeText(current.value), fg: inherited.fg, bg: inherited.bg });
      return;
    }

    const properties = current.properties ?? {};
    const syntaxCategory = normalizeSyntaxCategory(properties["data-pi-syntax"]);
    const nextStyle: Pick<DiffSpan, "fg" | "bg"> = {
      fg: syntaxCategory ? syntaxColor(palette, syntaxCategory) : inherited.fg,
      bg: Object.prototype.hasOwnProperty.call(properties, "data-diff-span") ? emphasisBg : inherited.bg,
    };

    for (const child of current.children ?? []) visit(child, nextStyle);
  };

  // Uncoloured spans are still code, not diff metadata: they take the normal
  // syntax foreground, not the row's muted context colour.
  visit(node, { fg: palette.syntaxText });

  return spans.length > 0 ? spans : fallbackText.length > 0 ? [{ text: fallbackText }] : [];
}

export function cleanDiffLine(line: string | undefined): string {
  return displaySafeText(cleanLastNewline(line ?? "").replace(/\r$/, ""));
}

/**
 * Tokenizes one side as a whole document, so constructs spanning lines (block
 * comments, template strings) colour correctly, and keeps the rendered lines.
 * Offsets refer to the cleaned display text: tabs and control characters are
 * expanded before tokenizing.
 */
function highlightLines(
  lang: string | undefined,
  lines: string[],
  indexes: number[],
  config: PierreRendererConfig,
): Array<HastNode | undefined> | undefined {
  if (lines.length === 0 || indexes.length === 0) return undefined;
  const cleanLines = lines.map(cleanDiffLine);
  const tokens = syntaxTokens(lang, cleanLines.join("\n"), config.syntaxHighlight.maxLineLength);
  if (!tokens) return undefined;

  const out: Array<HastNode | undefined> = [];
  let styled = false;
  for (const index of indexes) {
    const line = cleanLines[index] ?? "";
    const lineTokens = tokens[index];
    if (!lineTokens?.length || line.length > config.syntaxHighlight.maxLineLength) continue;
    out[index] = syntaxSpansNode(line, lineTokens);
    styled = true;
  }
  return styled ? out : undefined;
}

function syntaxSpansNode(
  line: string,
  tokens: Array<{ start: number; end: number; category: TokenCategory }>,
): HastNode {
  const children: HastNode[] = [];
  let offset = 0;
  for (const token of tokens) {
    if (token.start > offset) children.push({ type: "text", value: line.slice(offset, token.start) });
    children.push({
      type: "element",
      tagName: "span",
      // Pi has no separate constant colour: constants share the number slot.
      properties: { "data-pi-syntax": token.category === "constant" ? "number" : token.category },
      children: [{ type: "text", value: line.slice(token.start, token.end) }],
    });
    offset = token.end;
  }
  if (offset < line.length) children.push({ type: "text", value: line.slice(offset) });
  return { type: "element", tagName: "span", properties: {}, children };
}

function renderedLineIndexes(metadata: FileDiffMetadata): { deletion: number[]; addition: number[] } {
  const deletion = new Set<number>();
  const addition = new Set<number>();

  for (const hunk of metadata.hunks) {
    for (const content of hunk.hunkContent) {
      if (content.type === "context") {
        addRange(addition, content.additionLineIndex, content.lines);
        continue;
      }
      addRange(deletion, content.deletionLineIndex, content.deletions);
      addRange(addition, content.additionLineIndex, content.additions);
    }
  }

  return {
    deletion: [...deletion].sort((a, b) => a - b),
    addition: [...addition].sort((a, b) => a - b),
  };
}

function addRange(target: Set<number>, start: number, count: number): void {
  for (let i = 0; i < count; i++) target.add(start + i);
}

const SYNTAX_CATEGORIES = new Set<string>([
  "text", "comment", "keyword", "function", "variable", "string", "number", "type", "operator", "punctuation",
]);

function normalizeSyntaxCategory(value: unknown): SyntaxCategory | undefined {
  return typeof value === "string" && SYNTAX_CATEGORIES.has(value) ? value as SyntaxCategory : undefined;
}

function syntaxColor(palette: PierreTerminalPalette, category: SyntaxCategory): string {
  switch (category) {
    case "comment": return palette.syntaxComment;
    case "keyword": return palette.syntaxKeyword;
    case "function": return palette.syntaxFunction;
    case "variable": return palette.syntaxVariable;
    case "string": return palette.syntaxString;
    case "number": return palette.syntaxNumber;
    case "type": return palette.syntaxType;
    case "operator": return palette.syntaxOperator;
    case "punctuation": return palette.syntaxPunctuation;
    case "text": return palette.syntaxText;
  }
}

function normalizeHighlightedDiffCode(code: unknown): HighlightedDiffCode {
  if (!code || typeof code !== "object") return { deletionLines: [], additionLines: [] };
  const candidate = code as Partial<HighlightedDiffCode>;
  return {
    deletionLines: Array.isArray(candidate.deletionLines) ? candidate.deletionLines : [],
    additionLines: Array.isArray(candidate.additionLines) ? candidate.additionLines : [],
  };
}

function displaySafeText(text: string): string {
  return visualizeControlCharacters(text.replace(/\t/g, "    "));
}

// Raw C0 controls can move the terminal cursor while the TUI still accounts
// for one rendered row. Show them as Unicode Control Pictures instead.
function visualizeControlCharacters(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, (char) => {
    const code = char.charCodeAt(0);
    return code === 0x7f ? "\u2421" : String.fromCharCode(0x2400 + code);
  });
}

function cleanLastNewline(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

function mergeSpan(target: DiffSpan[], next: DiffSpan): void {
  if (next.text.length === 0) return;
  const previous = target[target.length - 1];
  if (previous && previous.fg === next.fg && previous.bg === next.bg) {
    previous.text += next.text;
    return;
  }
  target.push(next);
}
