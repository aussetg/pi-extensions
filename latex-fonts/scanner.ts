/**
 * Code-aware math-span scanner, ported from the previous latex-unicode
 * converter. It finds CLOSED inline/display math spans (`$…$`, `$$…$$`,
 * `\(…\)`, `\[…\`) while leaving code spans, fenced code, escaped delimiters,
 * and unclosed (streaming) spans untouched. We only need it to locate spans;
 * the built-in renderer does all actual LaTeX-to-Unicode conversion.
 */

type SegmentKind = "text" | "inlineCode" | "fencedCode" | "inlineMath" | "displayMath";

interface Segment {
	kind: SegmentKind;
	raw: string;
	content?: string;
}

interface FenceInfo {
	character: "`" | "~";
	length: number;
}

function nextLineEnd(text: string, start: number): number {
	const newline = text.indexOf("\n", start);
	return newline === -1 ? text.length : newline + 1;
}

function stripLineEnding(line: string): string {
	return line.replace(/[\r\n]+$/, "");
}

function parseFenceOpener(line: string): FenceInfo | null {
	const match = stripLineEnding(line).match(/^(?: {0,3}|(?: {0,3}>[ \t]*)+)(`{3,}|~{3,})([^\r\n]*)$/);
	if (!match) return null;
	const fence = match[1]!;
	if (fence[0] === "`" && (match[2] ?? "").includes("`")) return null;
	return { character: fence[0] as "`" | "~", length: fence.length };
}

function isFenceCloser(line: string, opener: FenceInfo): boolean {
	const match = stripLineEnding(line).match(/^(?: {0,3}|(?: {0,3}>[ \t]*)+)(`{3,}|~{3,})[ \t]*$/);
	const fence = match?.[1];
	return Boolean(fence && fence[0] === opener.character && fence.length >= opener.length);
}

function findFenceEnd(text: string, start: number, opener: FenceInfo): number {
	let cursor = start;
	while (cursor < text.length) {
		const end = nextLineEnd(text, cursor);
		if (isFenceCloser(text.slice(cursor, end), opener)) return end;
		cursor = end;
	}
	return text.length;
}

function findCodeSpanEnd(text: string, start: number): number | null {
	let openerEnd = start;
	while (text[openerEnd] === "`") openerEnd += 1;
	const length = openerEnd - start;
	let cursor = openerEnd;
	while (cursor < text.length) {
		if (text[cursor] !== "`") {
			cursor += 1;
			continue;
		}
		let end = cursor;
		while (text[end] === "`") end += 1;
		if (end - cursor === length) return end;
		cursor = end;
	}
	return null;
}

function isEscaped(text: string, index: number): boolean {
	let slashes = 0;
	for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) slashes += 1;
	return slashes % 2 === 1;
}

function validInlineDollarOpen(text: string, index: number): boolean {
	const next = text[index + 1];
	return text[index] === "$" && text[index - 1] !== "$" && next !== "$" &&
		next !== undefined && !/\s/.test(next) && !isEscaped(text, index);
}

interface InlineDollarSearch {
	start: number | null;
	end: number | null;
	failedOpeners: number[];
}

function findInlineDollarPair(text: string, start: number): InlineDollarSearch {
	const lineEnd = text.indexOf("\n", start + 1);
	const limit = lineEnd === -1 ? text.length : lineEnd;
	let opening = start;
	const failedOpeners: number[] = [];
	for (let i = start + 1; i < limit; i += 1) {
		if (text[i] !== "$" || text[i + 1] === "$" || isEscaped(text, i)) continue;
		const previous = text[i - 1];
		const next = text[i + 1];
		if (previous && !/\s/.test(previous) && (next === undefined || !/\d/.test(next))) {
			return { start: opening, end: i + 1, failedOpeners };
		}
		// An opening delimiter cannot contain another opening delimiter. Abandon
		// it and keep the newer candidate. This both recovers `$broken $x$` and
		// ensures a line full of unmatched dollars is scanned only once.
		if (validInlineDollarOpen(text, i)) {
			failedOpeners.push(opening);
			opening = i;
		}
	}
	failedOpeners.push(opening);
	return { start: null, end: null, failedOpeners };
}

function findDisplayDollarEnd(text: string, start: number): number | null {
	for (let i = start + 2; i < text.length - 1; i += 1) {
		if (text.startsWith("$$", i) && !isEscaped(text, i)) {
			return i === start + 2 ? null : i + 2;
		}
	}
	return null;
}

function findEscapedMathEnd(text: string, start: number, closing: ")" | "]", multiline: boolean): number | null {
	for (let i = start + 2; i < text.length - 1; i += 1) {
		if (!multiline && text[i] === "\n") return null;
		if (text[i] === "\\" && text[i + 1] === closing && !isEscaped(text, i)) {
			return i === start + 2 ? null : i + 2;
		}
	}
	return null;
}

function scanSegments(text: string): Segment[] {
	const segments: Segment[] = [];
	const failedDollarOpeners = new Set<number>();
	let textStart = 0;
	let cursor = 0;
	const flushText = (end: number) => {
		if (end > textStart) segments.push({ kind: "text", raw: text.slice(textStart, end) });
	};
	while (cursor < text.length) {
		if (cursor === 0 || text[cursor - 1] === "\n") {
			const lineEnd = nextLineEnd(text, cursor);
			const opener = parseFenceOpener(text.slice(cursor, lineEnd));
			if (opener) {
				flushText(cursor);
				const end = findFenceEnd(text, lineEnd, opener);
				segments.push({ kind: "fencedCode", raw: text.slice(cursor, end) });
				cursor = end;
				textStart = cursor;
				continue;
			}
		}
		if (text[cursor] === "`") {
			const end = findCodeSpanEnd(text, cursor);
			if (end !== null) {
				flushText(cursor);
				segments.push({ kind: "inlineCode", raw: text.slice(cursor, end) });
				cursor = end;
				textStart = cursor;
				continue;
			}
		}
		if (text.startsWith("$$", cursor) && !isEscaped(text, cursor)) {
			const end = findDisplayDollarEnd(text, cursor);
			if (end !== null) {
				flushText(cursor);
				segments.push({ kind: "displayMath", raw: text.slice(cursor, end), content: text.slice(cursor + 2, end - 2) });
				cursor = end;
				textStart = cursor;
				continue;
			}
		}
		if (text.startsWith("\\[", cursor) && !isEscaped(text, cursor)) {
			const end = findEscapedMathEnd(text, cursor, "]", true);
			if (end !== null) {
				flushText(cursor);
				segments.push({ kind: "displayMath", raw: text.slice(cursor, end), content: text.slice(cursor + 2, end - 2) });
				cursor = end;
				textStart = cursor;
				continue;
			}
		}
		if (text.startsWith("\\(", cursor) && !isEscaped(text, cursor)) {
			const end = findEscapedMathEnd(text, cursor, ")", false);
			if (end !== null) {
				flushText(cursor);
				segments.push({ kind: "inlineMath", raw: text.slice(cursor, end), content: text.slice(cursor + 2, end - 2) });
				cursor = end;
				textStart = cursor;
				continue;
			}
		}
		if (!failedDollarOpeners.has(cursor) && validInlineDollarOpen(text, cursor)) {
			const pair = findInlineDollarPair(text, cursor);
			for (const failed of pair.failedOpeners) failedDollarOpeners.add(failed);
			if (pair.start !== null && pair.end !== null) {
				flushText(pair.start);
				segments.push({
					kind: "inlineMath",
					raw: text.slice(pair.start, pair.end),
					content: text.slice(pair.start + 1, pair.end - 1),
				});
				cursor = pair.end;
				textStart = cursor;
				continue;
			}
		}
		cursor += 1;
	}
	flushText(text.length);
	return segments;
}

function isMath(segment: Segment): boolean {
	return segment.kind === "inlineMath" || segment.kind === "displayMath";
}

/** Recover the original open/close delimiters of a math segment. */
function delimiters(segment: Segment): readonly [string, string] {
	if (segment.kind === "displayMath") {
		return segment.raw.startsWith("\\[") ? ["\\[", "\\]"] : ["$$", "$$"];
	}
	return segment.raw.startsWith("\\(") ? ["\\(", "\\)"] : ["$", "$"];
}

/**
 * Rewrite the content of every closed math span via `convert`, preserving
 * delimiters and every non-math segment (text, code spans, fenced code) raw.
 * Returns the original text unchanged when it contains no closed math span.
 */
export function mapMath(text: string, convert: (content: string) => string): string {
	if (!text.includes("$") && !text.includes("\\(") && !text.includes("\\[")) {
		return text;
	}
	const segments = scanSegments(text);
	if (!segments.some(isMath)) return text;
	return segments.map((segment) => {
		if (!isMath(segment)) return segment.raw;
		const [open, close] = delimiters(segment);
		return `${open}${convert(segment.content ?? "")}${close}`;
	}).join("");
}
