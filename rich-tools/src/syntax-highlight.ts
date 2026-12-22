import { createRequire } from "node:module";

// Syntax highlighting with @pierre/highlights: WebAssembly lexers for ~190
// languages, synchronous and in-process. Its tokens carry theme colours, not
// kinds, so a theme with one sentinel colour per token kind turns each colour
// back into the kind it stands for.

/** Pi's syntax colour slots, plus `constant` for callers that colour it apart. */
export type SyntaxCategory =
  | "comment"
  | "keyword"
  | "function"
  | "variable"
  | "string"
  | "number"
  | "constant"
  | "type"
  | "operator"
  | "punctuation";

export interface SyntaxToken {
  /** UTF-16 offsets within the line. */
  start: number;
  end: number;
  category: SyntaxCategory;
}

interface HighlightsModule {
  tokenNames: readonly string[];
  isSupportedLanguage(lang: string): boolean;
  codeToTokens(input: string, options: {
    lang: string;
    theme: unknown;
    tokenizeMaxLineLength?: number;
  }): { tokens: Array<Array<{ content: string; offset: number; color?: string }>> };
}

/** Slang is close to an HLSL superset, and Highlights has no Slang lexer. */
const LANGUAGE_ALIASES: Record<string, string> = { slang: "hlsl" };

const PLAIN_TEXT = new Set(["text", "txt", "plaintext", "plain"]);

const nodeRequire = createRequire(import.meta.url);
let loaded: { highlights: HighlightsModule; theme: unknown; categoryByColor: Map<string, SyntaxCategory> } | null | undefined;

/** Loaded on first use (~10 ms): the module compiles every lexer at import. */
function highlighter() {
  if (loaded !== undefined) return loaded ?? undefined;
  try {
    const highlights = nodeRequire("@pierre/highlights") as HighlightsModule;
    const syntax: Record<string, { color: string }> = {};
    const categoryByColor = new Map<string, SyntaxCategory>();
    highlights.tokenNames.forEach((kind, index) => {
      const color = `#${(index + 1).toString(16).padStart(6, "0")}`;
      syntax[kind] = { color };
      const category = categoryForKind(kind);
      if (category) categoryByColor.set(color, category);
    });
    const theme = { name: "pi-syntax-kinds", appearance: "dark", style: { foreground: "#ffffff", syntax } };
    loaded = { highlights, theme, categoryByColor };
  } catch {
    loaded = null;
  }
  return loaded ?? undefined;
}

/** The Highlights language for a file type or fence name, or undefined for plain or unknown text. */
export function syntaxLanguage(lang: string | undefined): string | undefined {
  if (!lang) return undefined;
  const normalized = lang.trim().toLowerCase();
  if (!normalized || PLAIN_TEXT.has(normalized)) return undefined;
  const language = LANGUAGE_ALIASES[normalized] ?? normalized;
  return highlighter()?.highlights.isSupportedLanguage(language) ? language : undefined;
}

/**
 * Coloured tokens of each `\n`-separated line of `text`, with offsets within
 * the line. Unstyled text has no token. Lines of
 * `maxLineLength` or more stay unstyled, as one token would not help there.
 */
export function syntaxTokens(
  lang: string | undefined,
  text: string,
  maxLineLength?: number,
): SyntaxToken[][] | undefined {
  const language = syntaxLanguage(lang);
  const engine = language ? highlighter() : undefined;
  if (!language || !engine) return undefined;
  let result: ReturnType<HighlightsModule["codeToTokens"]>;
  try {
    result = engine.highlights.codeToTokens(text, {
      lang: language,
      theme: engine.theme,
      ...(maxLineLength ? { tokenizeMaxLineLength: maxLineLength } : {}),
    });
  } catch {
    return undefined;
  }
  // codeToTokens offsets count from the start of the input, not of the line.
  let lineStart = 0;
  const lineLengths = text.split("\n").map((line) => line.length);
  return result.tokens.map((line, row) => {
    const base = lineStart;
    lineStart += (lineLengths[row] ?? 0) + 1;
    const tokens: SyntaxToken[] = [];
    for (const token of line) {
      const category = token.color ? engine.categoryByColor.get(token.color.toLowerCase()) : undefined;
      if (!category) continue;
      // Tokens can carry surrounding whitespace; colour only the code itself.
      const content = token.content;
      const lead = content.length - content.trimStart().length;
      const trimmed = content.trim();
      if (trimmed.length === 0) continue;
      const start = token.offset - base + lead;
      const end = start + trimmed.length;
      const previous = tokens.at(-1);
      if (previous && previous.category === category && previous.end === start) previous.end = end;
      else tokens.push({ start, end, category });
    }
    return tokens;
  });
}

/**
 * Highlights token kinds onto Pi's slots. Pi has nine syntax colours, so the
 * finer kinds (`function.method`, `keyword.control`, …) share their head's slot.
 */
function categoryForKind(kind: string): SyntaxCategory | undefined {
  const exact = EXACT_KINDS.get(kind);
  if (exact !== undefined) return exact ?? undefined;
  return HEAD_KINDS.get(kind.split(".", 1)[0]!);
}

const EXACT_KINDS = new Map<string, SyntaxCategory | null>([
  ["constant.builtin", "constant"],
  ["string.special.symbol", "constant"],
  ["tag.doctype", "keyword"],
  ["text.jsx", null],
  // Markdown inline code.
  ["text.literal", "string"],
  // The diff renderer colours added and removed lines itself.
  ["diff.minus", null],
  ["diff.plus", null],
]);

// A Map, not an object literal: heads such as `constructor` must not hit Object.prototype.
const HEAD_KINDS = new Map<string, SyntaxCategory>([
  ["comment", "comment"],
  ["keyword", "keyword"],
  ["preproc", "keyword"],
  ["label", "keyword"],
  ["tag", "keyword"],
  ["title", "keyword"],
  ["function", "function"],
  ["constructor", "type"],
  ["attribute", "variable"],
  ["variable", "variable"],
  ["property", "variable"],
  ["string", "string"],
  ["link_uri", "string"],
  ["number", "number"],
  ["boolean", "constant"],
  ["constant", "constant"],
  ["enum", "constant"],
  ["variant", "constant"],
  ["type", "type"],
  ["namespace", "type"],
  ["selector", "type"],
  ["operator", "operator"],
  ["punctuation", "punctuation"],
]);
