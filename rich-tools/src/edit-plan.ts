import { diffLines } from "diff";
import { normalizeLineEndings } from "./util.ts";

// Pure exact-replacement planner shared by the edit tool and apply_edit.
// Matching is literal against the original file; whitespace-insensitive
// matching only ever appears as a failure hint.

export interface EditEntry {
  oldText: string;
  newText: string;
  replaceAll?: boolean | null;
  expectedCount?: number | null;
  /** Name in messages; defaults to `edit N`. apply_edit uses `files[i].edits[j]` for merged entries. */
  label?: string;
}

export interface EditEntryOutcome {
  label: string;
  /** 1-based lines in the edited file where each replacement starts. */
  lines: number[];
}

export interface EditPlan {
  baseContent: string;
  newContent: string;
  entries: EditEntryOutcome[];
}


const MAX_LISTED_OCCURRENCES = 10;
const MAX_CANDIDATES = 3;
const MAX_SUCCESS_LINES = 20;
const MAX_LINE_PREVIEW = 120;

// ---------------------------------------------------------------------------
// Planning: pure, testable, all-or-nothing.

type Span = { entry: number; label: string; start: number; end: number; newText: string };

/** Plan all edits against LF-normalized content. Throws one error listing every problem. */
export function planEdits(content: string, rawEdits: readonly EditEntry[], path: string): EditPlan {
  if (rawEdits.length === 0) throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
  const lines = new LineIndex(content);
  const problems: string[] = [];
  const spans: Span[] = [];

  rawEdits.forEach((raw, index) => {
    const label = raw.label ?? `edit ${index + 1}`;
    const oldText = normalizeLineEndings(raw.oldText);
    const newText = normalizeLineEndings(raw.newText);
    const replaceAll = raw.replaceAll === true;
    const expected = raw.expectedCount ?? undefined;

    if (oldText.length === 0) {
      problems.push(`${label}: oldText must not be empty.`);
      return;
    }
    if (expected !== undefined && (!Number.isInteger(expected) || expected < 1)) {
      problems.push(`${label}: expectedCount must be an integer >= 1.`);
      return;
    }
    if (!replaceAll && expected !== undefined && expected > 1) {
      problems.push(`${label}: expectedCount ${expected} requires replaceAll: true.`);
      return;
    }

    const starts = findAll(content, oldText);
    if (starts.length === 0) {
      problems.push(notFoundMessage(label, content, oldText, lines));
      return;
    }
    const want = replaceAll ? expected : (expected ?? 1);
    if (want !== undefined && starts.length !== want) {
      problems.push(countMismatchMessage(label, starts, want, replaceAll, lines));
      return;
    }
    for (const start of starts) spans.push({ entry: index, label, start, end: start + oldText.length, newText });
  });

  if (problems.length === 0) {
    const overlaps = findOverlaps(spans, lines);
    problems.push(...overlaps);
  }
  if (problems.length > 0) throw new Error(failureText(path, problems));

  spans.sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  const newStarts: Array<{ entry: number; offset: number }> = [];
  for (const span of spans) {
    out += content.slice(cursor, span.start);
    newStarts.push({ entry: span.entry, offset: out.length });
    out += span.newText;
    cursor = span.end;
  }
  out += content.slice(cursor);

  if (out === content) {
    throw new Error(`No changes made to ${path}. The replacements produced identical content.`);
  }

  const newLines = new LineIndex(out);
  const entries: EditEntryOutcome[] = rawEdits.map((raw, index) => ({ label: raw.label ?? `edit ${index + 1}`, lines: [] }));
  for (const { entry, offset } of newStarts) entries[entry]!.lines.push(newLines.lineOf(offset));
  return { baseContent: content, newContent: out, entries };
}

function findAll(content: string, needle: string): number[] {
  const starts: number[] = [];
  for (let at = content.indexOf(needle); at !== -1; at = content.indexOf(needle, at + needle.length)) {
    starts.push(at);
  }
  return starts;
}

function findOverlaps(spans: Span[], lines: LineIndex): string[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const seen = new Set<string>();
  const problems: string[] = [];
  let reach: Span | undefined; // span with the furthest end so far
  for (const span of sorted) {
    if (reach && reach.end > span.start) {
      const [a, b] = reach.entry < span.entry ? [reach, span] : [span, reach];
      const key = `${a.entry}:${b.entry}`;
      if (!seen.has(key)) {
        seen.add(key);
        problems.push(
          `${a.label} (line ${lines.lineOf(a.start)}) and ${b.label} (line ${lines.lineOf(b.start)}) overlap. ` +
            "Merge them into one entry or target disjoint text.",
        );
      }
    }
    if (!reach || span.end > reach.end) reach = span;
  }
  return problems;
}

function countMismatchMessage(label: string, starts: number[], want: number, replaceAll: boolean, lines: LineIndex): string {
  const hint = replaceAll
    ? `Check the count, or adjust expectedCount to ${starts.length}.`
    : `Add surrounding context to make it unique, or set replaceAll: true with expectedCount: ${starts.length}.`;
  const head = `${label}: oldText occurs ${plural(starts.length, "time")}, expected ${want}. ${hint}`;
  const groups = groupLines(starts.map((offset) => lines.lineOf(offset)));
  const shown = groups.slice(0, MAX_LISTED_OCCURRENCES).map(({ line, count }) =>
    `  line ${line}${count > 1 ? ` (${count}×)` : ""}: ${preview(lines.text(line))}`);
  if (groups.length > shown.length) shown.push(`  … ${groups.length - shown.length} more lines`);
  return [head, ...shown].join("\n");
}

/** Collapse an ascending line list into distinct lines with occurrence counts. */
function groupLines(sorted: number[]): Array<{ line: number; count: number }> {
  const groups: Array<{ line: number; count: number }> = [];
  for (const line of sorted) {
    const last = groups.at(-1);
    if (last?.line === line) last.count++;
    else groups.push({ line, count: 1 });
  }
  return groups;
}

function notFoundMessage(label: string, content: string, oldText: string, lines: LineIndex): string {
  const candidates: Array<{ line: number; why: string }> = [];
  const add = (line: number, why: string) => {
    if (candidates.length < MAX_CANDIDATES && !candidates.some((c) => c.line === line)) candidates.push({ line, why });
  };

  for (const offset of looseMatches(content, oldText)) {
    add(lines.lineOf(offset), "matches if whitespace and quote/dash style are ignored");
  }

  const oldLines = oldText.split("\n");
  for (let i = 0; i < oldLines.length && candidates.length < MAX_CANDIDATES; i++) {
    const wanted = oldLines[i]!.trim();
    if (!/\w/.test(wanted)) continue;
    const hits = lines.findTrimmed(wanted, MAX_CANDIDATES);
    for (const line of hits) add(line, i === 0 ? "first line of oldText, ignoring indentation" : `line ${i + 1} of oldText, ignoring indentation`);
    if (hits.length > 0) break;
  }

  const head = `${label}: oldText not found. It must match exactly, including whitespace and line breaks.`;
  if (candidates.length === 0) return `${head}\n  No similar line found; reread the file.`;
  const body = candidates
    .sort((a, b) => a.line - b.line)
    .map((c) => `  line ${c.line}: ${preview(lines.text(c.line))}  (${c.why})`);
  return [`${head} Closest candidates:`, ...body].join("\n");
}

const LOOSE_CHAR: Record<string, string> = {
  "\u2018": "'", "\u2019": "'", "\u201A": "'", "\u201B": "'",
  "\u201C": '"', "\u201D": '"', "\u201E": '"', "\u201F": '"',
  "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": "-", "\u2015": "-", "\u2212": "-",
};

/** Offsets in `content` where `needle` matches with whitespace removed and typographic punctuation folded. Hint only. */
function looseMatches(content: string, needle: string): number[] {
  const fold = (ch: string) => LOOSE_CHAR[ch] ?? ch;
  let looseNeedle = "";
  for (const ch of needle) if (!/\s/.test(ch)) looseNeedle += fold(ch);
  if (looseNeedle.length === 0) return [];

  let loose = "";
  const origin: number[] = [];
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (/\s/.test(ch)) continue;
    loose += fold(ch);
    origin.push(i);
  }
  return findAll(loose, looseNeedle).slice(0, MAX_CANDIDATES).map((at) => origin[at]!);
}

function failureText(path: string, problems: string[]): string {
  const head = problems.length === 1
    ? problems[0]!
    : `${problems.length} edits failed in ${path}.\n${problems.join("\n")}`;
  return `${head}\nNo changes were written to ${path}.`;
}

export function successText(path: string, entries: EditEntryOutcome[]): string {
  const rows = entries.map((entry) => {
    const count = entry.lines.length;
    const groups = groupLines(entry.lines);
    const shown = groups.slice(0, MAX_SUCCESS_LINES)
      .map(({ line, count }) => (count > 1 ? `${line} (${count}×)` : `${line}`))
      .join(", ");
    const more = groups.length > MAX_SUCCESS_LINES ? `, … +${groups.length - MAX_SUCCESS_LINES} more lines` : "";
    return `${entry.label}: ${plural(count, "replacement")} at ${groups.length === 1 ? "line" : "lines"} ${shown}${more}`;
  });
  return `Edited ${path} (line numbers before any formatter):\n${rows.join("\n")}`;
}

class LineIndex {
  private readonly starts: number[] = [0];
  private readonly content: string;

  constructor(content: string) {
    this.content = content;
    for (let i = content.indexOf("\n"); i !== -1; i = content.indexOf("\n", i + 1)) this.starts.push(i + 1);
  }

  /** 1-based line containing offset. */
  lineOf(offset: number): number {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  text(line: number): string {
    const start = this.starts[line - 1] ?? this.content.length;
    const next = this.starts[line];
    return this.content.slice(start, next === undefined ? undefined : next - 1);
  }

  findTrimmed(wanted: string, limit: number): number[] {
    const found: number[] = [];
    for (let line = 1; line <= this.starts.length && found.length < limit; line++) {
      if (this.text(line).trim() === wanted) found.push(line);
    }
    return found;
  }
}

function preview(line: string): string {
  const chars = Array.from(line.trimEnd());
  return chars.length > MAX_LINE_PREVIEW ? `${chars.slice(0, MAX_LINE_PREVIEW).join("")}…` : chars.join("");
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

// ---------------------------------------------------------------------------
// Numbered diff, identical to Pi's built-in edit diff so renderers and
// code-feedback's touched-range parser see the same format.

export function generateDiffString(oldContent: string, newContent: string, contextLines = 4): { diff: string; firstChangedLine?: number } {
  const parts = diffLines(oldContent, newContent);
  const output: string[] = [];
  const width = String(Math.max(oldContent.split("\n").length, newContent.split("\n").length)).length;
  const num = (n: number) => String(n).padStart(width, " ");
  const ellipsis = ` ${"".padStart(width, " ")} ...`;
  let oldLine = 1;
  let newLine = 1;
  let lastWasChange = false;
  let firstChangedLine: number | undefined;

  const context = (rows: string[]) => {
    for (const row of rows) {
      output.push(` ${num(oldLine)} ${row}`);
      oldLine++;
      newLine++;
    }
  };
  const skip = (count: number) => {
    if (count <= 0) return;
    output.push(ellipsis);
    oldLine += count;
    newLine += count;
  };

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const rows = part.value.split("\n");
    if (rows[rows.length - 1] === "") rows.pop();

    if (part.added || part.removed) {
      firstChangedLine ??= newLine;
      for (const row of rows) {
        if (part.added) output.push(`+${num(newLine++)} ${row}`);
        else output.push(`-${num(oldLine++)} ${row}`);
      }
      lastWasChange = true;
      continue;
    }

    const next = parts[i + 1];
    const trailing = next !== undefined && (next.added === true || next.removed === true);
    if (lastWasChange && trailing) {
      if (rows.length <= contextLines * 2) context(rows);
      else {
        context(rows.slice(0, contextLines));
        skip(rows.length - contextLines * 2);
        context(rows.slice(rows.length - contextLines));
      }
    } else if (lastWasChange) {
      context(rows.slice(0, contextLines));
      skip(rows.length - Math.min(rows.length, contextLines));
    } else if (trailing) {
      const skipped = Math.max(0, rows.length - contextLines);
      skip(skipped);
      context(rows.slice(skipped));
    } else {
      oldLine += rows.length;
      newLine += rows.length;
    }
    lastWasChange = false;
  }
  return { diff: output.join("\n"), firstChangedLine };
}
