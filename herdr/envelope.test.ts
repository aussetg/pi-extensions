// @ts-ignore Node types are supplied by the test runner, not this extension.
import assert from "node:assert/strict";
// @ts-ignore Node types are supplied by the test runner, not this extension.
import test from "node:test";
import { parseHc } from "./envelope.ts";

test("messages between agents", () => {
	assert.deepEqual(parseHc(`<hc from="t7 review">Two bugs in x.rs</hc>`), [
		{ kind: "message", address: "t7", name: "review", replyTo: undefined, body: "Two bugs in x.rs" },
	]);
	assert.deepEqual(parseHc(`<hc from="rohan/t7">hi-parent</hc>`), [
		{ kind: "message", address: "rohan/t7", name: undefined, replyTo: undefined, body: "hi-parent" },
	]);
});

test("a parent's task says where to reply", () => {
	const [e] = parseHc(`<hc from="t3 lead" reach="hc send t3 when done or stuck">You review code.\n\nReview x.rs</hc>`)!;
	assert.equal(e.kind, "message");
	assert.equal(e.kind === "message" && e.replyTo, "t3");
	assert.equal(e.body, "You review code.\n\nReview x.rs");
});

test("bodies are not escaped", () => {
	const [e] = parseHc(`<hc from="t1 a">quote: <hc>x</hc> and "y"</hc>`)!;
	assert.equal(e.body, `quote: <hc>x</hc> and "y"`);
});

test("hc's notes about children", () => {
	const notes = parseHc(
		[
			"<hc>t1 reviewer is blocked (permission). See: hc read t1</hc>",
			"<hc>t1 reviewer hit an error: rate limited. See: hc read t1</hc>",
			"<hc>t1 hit an error. See: hc read t1</hc>",
			"<hc>rohan/t1 reviewer exited (exit 3). Read: hc read rohan/t1</hc>",
			"<hc>t1 build exited (exit 0). Last lines:\na\nb\tc\nRead: hc read t1</hc>",
			"<hc>t9 exited (signal 9). Read: hc read t9</hc>",
		].join("\n"),
	)!;
	assert.deepEqual(
		notes.map((n) => n.kind === "note" && n.note && [n.note.address, n.note.name, n.note.state, n.note.what, n.note.lastLines]),
		[
			["t1", "reviewer", "blocked", "is blocked (permission)", []],
			["t1", "reviewer", "error", "hit an error: rate limited", []],
			["t1", undefined, "error", "hit an error", []],
			["rohan/t1", "reviewer", "failed", "exited (exit 3)", []],
			["t1", "build", "ok", "exited (exit 0)", ["a", "b\tc"]],
			["t9", undefined, "failed", "exited (signal 9)", []],
		],
	);
});

test("an unknown note keeps its text", () => {
	assert.deepEqual(parseHc("<hc>something new</hc>"), [{ kind: "note", note: undefined, body: "something new" }]);
});

test("anything else is left alone", () => {
	for (const text of [
		"hello",
		"<hc from=\"t1 a\">x</hc> and more",
		"see <hc from=\"t1 a\">x</hc>",
		"<hc from=\"t1 a\">unclosed",
		"<hc reach=\"hc send t1\">x</hc>",
		"<hcx>x</hc>",
	]) {
		assert.equal(parseHc(text), undefined, text);
	}
});
