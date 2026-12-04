import type { MessageRenderer, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Markdown, Spacer, truncateToWidth } from "@earendil-works/pi-tui";
import { type Envelope, type Note, parseHc } from "./envelope.ts";

/** Collapsed limits: enough to read a report, not a whole template. */
const BODY_LINES = 14;
const LAST_LINES = 4;

/** Agent colors: theme roles that are neither status (red, green) nor plain text. */
const AGENT_COLORS: ThemeColor[] = ["syntaxFunction", "syntaxNumber", "customMessageLabel", "syntaxOperator", "syntaxType"];

type Hint = (key: string, description: string) => string;
type Section = { color: ThemeColor; children: Component[] };

/**
 * Drawn like pi's own custom blocks (`[skill]`, `[branch]`): a customMessageBg
 * box, a bold `[hc]` label, then a Markdown body in customMessageText. A bar down the
 * left edge sets them apart from user messages: in the sender's color for
 * messages, dim for hc's own notes.
 */
export const renderHc: MessageRenderer = (message, options, theme) => {
	const text = typeof message.content === "string"
		? message.content
		: message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
	const envelopes = parseHc(text) ?? [{ kind: "note", body: text } satisfies Envelope];
	const keyHint: Hint = (options as { keyHint?: Hint }).keyHint
		?? ((_, description) => theme.fg("muted", description));
	const more = (n: number, what: string) =>
		`${theme.fg("muted", `... (${n} ${what},`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
	const bold = (s: string) => `\x1b[1m${s}\x1b[22m`;
	const hc = theme.fg("customMessageLabel", bold("[hc]"));

	const sections = envelopes.map((e, i): Section => {
		const children: Component[] = [];
		// A run of one-line notes reads as a list; anything with a body stands apart.
		if (i > 0 && (hasBody(e) || hasBody(envelopes[i - 1]))) children.push(new Spacer(1));
		if (e.kind === "message") {
			const color = agentColor(e.address);
			const name = e.name
				? `${theme.fg(color, bold(e.name))} ${theme.fg("dim", e.address)}`
				: theme.fg(color, bold(e.address));
			const reply = e.replyTo ? theme.fg("dim", ` · task · reply with hc send ${e.replyTo}`) : "";
			children.push(
				row(`${hc} ${name}${reply}`),
				new Spacer(1),
				clipped(markdown(e.body.trim(), theme), options.expanded ? Infinity : BODY_LINES, (n) => more(n, "more lines"), "head"),
			);
			return { color, children };
		}
		if (e.note) {
			const n = e.note;
			const who = n.name ? `${theme.fg("customMessageText", n.name)} ${theme.fg("dim", n.address)}` : theme.fg("customMessageText", n.address);
			children.push(row(`${hc} ${who} ${noteWhat(n, theme)}${theme.fg("dim", ` · hc read ${n.address}`)}`));
			if (n.lastLines.length) {
				const lines = n.lastLines.map((l) => theme.fg("toolOutput", l.replace(/\t/g, "    ")));
				children.push(new Spacer(1), clipped(rows(lines), options.expanded ? Infinity : LAST_LINES, (k) => more(k, "earlier lines"), "tail"));
			}
		} else {
			children.push(row(`${hc} ${theme.fg("customMessageText", e.body.replace(/\s+/g, " ").trim())}`));
		}
		return { color: "dim", children };
	});
	return block(sections, options.outputPad, theme);
};

/** customMessageBg box with a blank row above and below; each section's rows get a bar in its color at the left edge. */
function block(sections: Section[], pad: number, theme: Theme): Component {
	const bg = (t: string) => theme.bg("customMessageBg", t);
	const boxes = sections.map((s) => {
		const box = new Box(pad, 0, bg);
		for (const c of s.children) box.addChild(c);
		return { color: s.color, box };
	});
	return {
		render(width) {
			const inner = width - 1;
			const edge = (color: ThemeColor) => bg(theme.fg(color, "▌"));
			const blank = (color: ThemeColor) => edge(color) + bg(" ".repeat(inner));
			const out = [blank(boxes[0].color)];
			for (const { color, box } of boxes) out.push(...box.render(inner).map((l) => edge(color) + l));
			out.push(blank(boxes[boxes.length - 1].color));
			return out;
		},
		invalidate() {
			for (const { box } of boxes) box.invalidate();
		},
	};
}

function agentColor(address: string): ThemeColor {
	let h = 0;
	for (const ch of address) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
	return AGENT_COLORS[h % AGENT_COLORS.length];
}

function hasBody(e: Envelope): boolean {
	return e.kind === "message" || !!e.note?.lastLines.length;
}

function noteWhat(note: Note, theme: Theme): string {
	const color = note.state === "ok" ? "success" : note.state === "blocked" ? "warning" : "error";
	return theme.fg(color, note.what);
}

function markdown(text: string, theme: Theme): Component {
	return new Markdown(text, 0, 0, getMarkdownTheme(), { color: (t: string) => theme.fg("customMessageText", t) });
}

/** One row, cut at the width rather than wrapped. */
function row(text: string): Component {
	return { render: (width) => [truncateToWidth(text, width)], invalidate() {} };
}

function rows(lines: string[]): Component {
	return { render: (width) => lines.map((l) => truncateToWidth(l, width)), invalidate() {} };
}

/** At most `limit` rendered lines of `inner`, keeping its head or its tail, with a hint for the rest. */
function clipped(inner: Component, limit: number, hint: (hidden: number) => string, keep: "head" | "tail"): Component {
	return {
		render(width) {
			const lines = inner.render(width);
			// Hiding a single line costs as much room as showing it.
			if (lines.length <= limit + 1) return lines;
			const more = truncateToWidth(hint(lines.length - limit), width);
			return keep === "head" ? [...lines.slice(0, limit), more] : [more, ...lines.slice(-limit)];
		},
		invalidate: () => inner.invalidate(),
	};
}
