import { existsSync, realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { relativePathFromCwd, shortenPathForDisplay } from "../util.ts";
export { hashText, hashTextParts } from "../hash.ts";
export { ByteLruCache } from "../byte-lru.ts";
export { normalizeLineEndings, relativePathFromCwd, shortenPathForDisplay } from "../util.ts";

export type ThemeLike = {
  name?: string;
  // Methods, not function properties: Pi's Theme narrows `color` to ThemeColor.
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  getFgAnsi?(color: string): string;
  getBgAnsi?(color: string): string;
  bold(text: string): string;
};

export type ShellContextLike = {
  args?: unknown;
  cwd?: string;
  expanded?: boolean;
  executionStarted?: boolean;
  invalidate?: () => void;
  argsComplete?: boolean;
  isError?: boolean;
  isPartial?: boolean;
  lastComponent?: unknown;
  showImages?: boolean;
  toolCallId?: string;
  /** Managed shell mutations must remain separate from exploratory summaries. */
  hasPatchOperations?: boolean;
  /** Pi's formatters for the user's configured keybindings. */
  keyHint?(keybinding: string, description: string): string;
  keyText?(keybinding: string): string;
};

/** The configured expand key. Pi always injects keyText; ctrl+o is its default. */
export function expandKeyText(context?: ShellContextLike): string {
  return context?.keyText?.("app.tools.expand") || "ctrl+o";
}

/** "<key> to expand", styled by Pi when it renders the row. */
export function expandHint(context?: ShellContextLike): string {
  return context?.keyHint?.("app.tools.expand", "to expand") ?? `${expandKeyText(context)} to expand`;
}

export type ImageContentLike = {
  type: "image";
  data: string;
  mimeType?: string;
  mime?: string;
};

export type ToolResultLike = {
  content?: unknown;
  details?: unknown;
  isError?: boolean;
};

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";
const COMPACT_RESOURCE_FILE_NAMES = new Set(["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);

export function textContent(result: ToolResultLike): string | undefined {
  const content = result.content;
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
      return item.text;
    }
  }
  return undefined;
}

export function imageContent(result: ToolResultLike): ImageContentLike | undefined {
  const content = result.content;
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (isRecord(item) && item.type === "image" && typeof item.data === "string") {
      return item as ImageContentLike;
    }
  }
  return undefined;
}

export function isToolError(result: ToolResultLike, context?: ShellContextLike): boolean {
  return Boolean(result.isError || context?.isError);
}

export function firstLine(text: string, fallback = text): string {
  return text.split("\n", 1)[0] || fallback;
}

export function countLines(text: string): number {
  if (text.length === 0) return 1;
  return text.split("\n").length;
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function toFsPath(cwd: string | undefined, rawPath: string): string {
  let expanded = rawPath;
  if (expanded === "~") expanded = os.homedir();
  else if (expanded.startsWith("~/")) {
    expanded = path.join(os.homedir(), expanded.slice(2));
  }

  if (path.isAbsolute(expanded) || /^[A-Za-z]:\//.test(expanded)) {
    return expanded;
  }

  return path.resolve(cwd || process.cwd(), expanded);
}

export type CompactReadClassification = {
  kind: "docs" | "resource" | "skill";
  label: string;
};

export function compactReadClassification(
  args: unknown,
  cwd?: string,
): CompactReadClassification | undefined {
  if (!cwd || !isRecord(args)) return undefined;
  const rawPath = stringField(args, "file_path") ?? stringField(args, "path");
  if (!rawPath) return undefined;

  const absolutePath = resolveReadPath(cwd, rawPath);
  const fileName = path.basename(absolutePath);
  if (fileName === "SKILL.md") {
    return { kind: "skill", label: path.basename(path.dirname(absolutePath)) || fileName };
  }

  const docsClassification = piDocsClassification(absolutePath);
  if (docsClassification) return docsClassification;

  if (COMPACT_RESOURCE_FILE_NAMES.has(fileName)) {
    return {
      kind: "resource",
      label: relativePathFromCwd(absolutePath, cwd) ?? shortenPathForDisplay(absolutePath),
    };
  }

  return undefined;
}

/** The file Pi's `read` opens: the path as written, else the first existing spelling a model commonly gets wrong. */
export function resolveReadPath(cwd: string | undefined, rawPath: string): string {
  const spellings = [rawPath, rawPath.replace(UNICODE_SPACES, " ")].flatMap(readSpellings);
  const found = spellings.map((spelling) => toFsPath(cwd, spelling)).find((file) => existsSync(file));
  return found ?? toFsPath(cwd, rawPath);
}

function readSpellings(rawPath: string): string[] {
  const decomposed = rawPath.normalize("NFD");
  return [
    rawPath,
    rawPath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
    decomposed,
    rawPath.replace(/'/g, "\u2019"),
    decomposed.replace(/'/g, "\u2019"),
  ];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function piDocsClassification(absolutePath: string): CompactReadClassification | undefined {
  const root = piPackageRoot();
  if (!root) return undefined;

  const relative = path.relative(root, path.resolve(absolutePath));
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return undefined;
  }

  const label = relative.split(path.sep).join("/");
  if (label === "README.md" || label.startsWith("docs/") || label.startsWith("examples/")) {
    return { kind: "docs", label };
  }
  return undefined;
}

function piPackageRoot(): string | undefined {
  const roots = [
    "/opt/pi-coding-agent",
    realPiBinaryDir(),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);

  for (const root of roots) {
    if (existsSync(path.join(root, "README.md"))) return root;
  }
  return undefined;
}

function realPiBinaryDir(): string | undefined {
  try {
    return path.dirname(realpathSync("/usr/bin/pi"));
  } catch {
    return undefined;
  }
}
