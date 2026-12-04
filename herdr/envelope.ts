/**
 * The `<hc>` envelopes herdr-core types into an agent (crates/herdr-core/src/notes.rs):
 *
 *   <hc from="t7 review">text</hc>                                  a message from another agent
 *   <hc from="t3 lead" reach="hc send t3 when done or stuck">…</hc>  a task from a parent
 *   <hc from="rohan/t7">text</hc>                                   a child on another machine
 *   <hc>t1 reviewer exited (exit 3). Read: hc read t1</hc>          hc's own note about a child
 *
 * Bodies are not escaped. Notes typed together are joined by "\n".
 */

export type Note = {
	address: string;
	name?: string;
	/** What hc says happened, as it said it: `exited (exit 3)`, `is blocked (permission)`. */
	what: string;
	state: "ok" | "failed" | "blocked" | "error";
	lastLines: string[];
};

export type Envelope =
	| { kind: "message"; address: string; name?: string; replyTo?: string; body: string }
	| { kind: "note"; note?: Note; body: string };

const ENVELOPE = /<hc(?: from="([^"]*)")?(?: reach="([^"]*)")?>([\s\S]*?)<\/hc>(?=\n<hc[ >]|$)\n?/y;

/** Every envelope when the whole text is hc envelopes, else undefined. */
export function parseHc(text: string): Envelope[] | undefined {
	if (!text.startsWith("<hc")) return undefined;
	const out: Envelope[] = [];
	ENVELOPE.lastIndex = 0;
	while (ENVELOPE.lastIndex < text.length) {
		const at = ENVELOPE.lastIndex;
		const m = ENVELOPE.exec(text);
		if (!m || m.index !== at) return undefined;
		const [, from, reach, body] = m;
		if (from === undefined) {
			if (reach !== undefined) return undefined;
			out.push({ kind: "note", note: parseNote(body), body });
			continue;
		}
		const space = from.indexOf(" ");
		const address = space < 0 ? from : from.slice(0, space);
		const name = space < 0 ? undefined : from.slice(space + 1);
		const replyTo = reach?.match(/^hc send (\S+)/)?.[1];
		out.push({ kind: "message", address, name, replyTo, body });
	}
	return out.length ? out : undefined;
}

const NOTE =
	/^(\S+?)(?: (.+?))? (is blocked \((.*)\)|hit an error(?:: (.*))?|exited \((.*)\))\. (?:Last lines:\n([\s\S]*)\n)?(?:See|Read): hc read \S+$/;

function parseNote(body: string): Note | undefined {
	const m = NOTE.exec(body);
	if (!m) return undefined;
	const [, address, name, what, , , how, last] = m;
	const state = what.startsWith("is blocked")
		? "blocked"
		: what.startsWith("hit an error")
			? "error"
			: how === "exit 0"
				? "ok"
				: "failed";
	return { address, name, what, state, lastLines: last ? last.split("\n") : [] };
}
