// Codemode's frame with nested views: one box, every row full width, a failed
// nested call as a full-width red band, single blank rows between parts.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";

const codingAgentStub = new URL("./test-pi-coding-agent.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-coding-agent") return { shortCircuit: true, url: codingAgentStub };
    return nextResolve(specifier, context);
  },
});

const { Text, visibleWidth } = await import("@earendil-works/pi-tui");
const { registerNestedViews, joinRows } = await import("../src/nested-tools.ts");
const { buildPatchReceipt, MAX_INVOCATION_EVIDENCE_BYTES } = await import("../src/patch-bridge/records.ts");

// Real SGR backgrounds, one 256-colour code per role, so rows can be checked by colour.
const CODES = { toolSuccessBg: 22, toolErrorBg: 52, toolPendingBg: 236 };
const SUCCESS = "\x1b[48;5;22m", ERROR = "\x1b[48;5;52m", PENDING = "\x1b[48;5;236m";
const theme = {
  name: "dark",
  fg: (_color, text) => text,
  bg: (color, text) => CODES[color] ? `\x1b[48;5;${CODES[color]}m${text}\x1b[49m` : text,
  bold: (text) => text,
  italic: (text) => text,
};
const firstBackground = (line) => line.match(/^(?:\x1b\[[0-9;]*m)*?(\x1b\[48;[0-9;]*m)/)?.[1];
const plain = (line) => stripVTControlCharacters(line);
// Padding rows may hold a zero-width space that keeps them from collapsing.
const isBlank = (line) => plain(line).replace(/[\s\u200b]/g, "") === "";

function setup() {
  let resolver;
  const pi = { on() {}, registerToolRenderer(value) { resolver = value; } };
  registerNestedViews(pi);
  const base = {
    renderCall: (args) => new Text(`codemode\n${args.code}`, 0, 0),
    renderResult: (result) => new Text(`✓ edit {"path":"py/calc.py"} 12ms\n✗ edit {"path":"py/calc.py"} 3ms\n\n${result.content[0].text}`, 0, 0),
  };
  return { resolver, base };
}

function views() {
  const diff = "--- before\n+++ after\n@@ -1,2 +1,2 @@\n-def total(values, scale=1):\n+def total(values, scale=2):\n     return sum(values) * scale\n";
  const receipt = buildPatchReceipt({
    mutation: { outcome: "applied", results: [{ type: "update_file", path: "/w/py/calc.py", status: "completed" }] },
    fuzz: 0, warnings: [], feedback: { formatting: { status: "completed" }, diagnostics: { status: "completed" } },
    preview: { basis: "before-to-final", omitted: [], results: [
      { type: "update_file", path: "/w/py/calc.py", status: "completed", change: { type: "update", unifiedDiff: diff } }] },
  }, {
    operationId: "cm/1:files", sessionGeneration: "g", origin: { kind: "bash", toolCallId: "cm/1" },
    cwd: "/w", patchHash: `sha256:${"a".repeat(64)}`, tool: "bash",
  }, 1, { bytes: MAX_INVOCATION_EVIDENCE_BYTES });
  receipt.command = { matched: 1, exitCode: 0 };
  return [
    { toolName: "bash", toolCallId: "cm/1", cwd: "/w", receipts: [receipt] },
    { toolName: "edit", toolCallId: "cm/2", cwd: "/w", args: { path: "py/calc.py", edits: [{ oldText: "scale=2", newText: "scale=3" }] },
      result: { content: [{ type: "text", text: "Edited py/calc.py" }], isError: false,
        details: { diff: " 1 def total(values, scale=2):\n-2     return sum(values) * scale\n+2     return sum(values) * scale + 1" } } },
    { toolName: "edit", toolCallId: "cm/3", cwd: "/w", args: { path: "py/calc.py", edits: [{ oldText: "missing", newText: "x" }] },
      result: { content: [{ type: "text", text: "edit 1: oldText not found. It must match exactly.\nNo changes were written to py/calc.py." }], isError: true } },
  ];
}

function checkFrame(lines, width) {
  for (const [i, line] of lines.entries()) {
    assert.equal(visibleWidth(line), width, `row ${i} spans the full width: ${JSON.stringify(plain(line))}`);
    assert(firstBackground(line), `row ${i} is painted from column 0: ${JSON.stringify(plain(line))}`);
  }
  for (let i = 1; i < lines.length; i++) {
    const blank = isBlank;
    const background = (line) => line.match(/\x1b\[48;[0-9;]*m/g)?.at(-1);
    assert(!(blank(lines[i - 1]) && blank(lines[i]) && background(lines[i - 1]) === background(lines[i])),
      `rows ${i - 1} and ${i}: one blank row between parts`);
  }
}

test("only codemode is reframed; its call closes its frame until a result exists", () => {
  const { resolver, base } = setup();
  assert.equal(resolver("bash", () => base), base);
  assert.equal(resolver("codemode", () => ({ ...base, renderShell: "self" })).renderShell, "self", "already self-framed: unchanged");
  const framed = resolver("codemode", () => base);
  assert.equal(framed.renderShell, "self");
  const state = {};
  const context = { toolCallId: "cm", state, cwd: "/w", outputPad: 1, isPartial: true, isError: false, expanded: false };
  const call = framed.renderCall({ code: "await tools.edit({})" }, theme, context);
  const pending = call.render(60);
  assert.deepEqual(pending.map(plain).map((line) => line.trim()), ["", "codemode", "await tools.edit({})", ""]);
  assert(pending.every((line) => firstBackground(line) === PENDING), "a running script has the pending colour");
  assert.equal(plain(pending[1]).indexOf("codemode"), 1, "outputPad is the side padding");
  framed.renderResult({ content: [{ type: "text", text: "{}" }], details: {} }, { expanded: false, isPartial: false }, theme,
    { ...context, isPartial: false });
  const settled = framed.renderCall({ code: "await tools.edit({})" }, theme, { ...context, isPartial: false, lastComponent: call });
  assert.equal(settled, call, "the call component is reused");
  assert.deepEqual(settled.render(60).map(plain).map((line) => line.trim()), ["", "codemode", "await tools.edit({})"],
    "the result closes the frame");
});

test("nested views span the full frame; a failed call is a full-width red band", () => {
  const { resolver, base } = setup();
  const framed = resolver("codemode", () => base);
  const context = { toolCallId: "cm", state: {}, cwd: "/w", outputPad: 1, isPartial: false, isError: false, expanded: false };
  const width = 90;
  const lines = [
    ...framed.renderCall({ code: "await tools.edit({})" }, theme, context).render(width),
    ...framed.renderResult({ content: [{ type: "text", text: "{\"ok\":true}" }], details: { piNestedViews: { version: 1, views: views() } } },
      { expanded: false, isPartial: false }, theme, context).render(width),
  ];
  checkFrame(lines, width);
  const text = lines.map(plain);
  const at = (pattern) => text.findIndex((line) => pattern.test(line));
  assert(at(/files via bash py\/calc\.py/) > at(/\{"ok":true\}/), "views follow the script's output");
  assert.match(text[at(/files via bash/)], /^ files/, "a view's header sits at column 1, like a direct call");
  const failure = at(/oldText not found/);
  assert.equal(firstBackground(lines[failure]), ERROR, "the failed call's rows are red from column 0");
  // The red band: its header and padding rows are red too, the frame around it is not.
  const header = text.findLastIndex((line, i) => i < failure && /^ edit py\/calc\.py/.test(line));
  for (let i = header - 1; i <= failure; i++) assert.equal(firstBackground(lines[i]), ERROR, `band row ${i}`);
  assert.equal(firstBackground(lines[header - 2]), SUCCESS, "one frame row separates the band from the view above");
  assert(isBlank(lines.at(-1)));
  assert.equal(firstBackground(lines.at(-1)), ERROR, "the box ends in its last part's colour: no lone frame row");
  assert.equal(firstBackground(lines.at(-2)), ERROR);
  // Without nested views, the frame closes itself.
  const alone = framed.renderResult({ content: [{ type: "text", text: "{}" }], details: {} },
    { expanded: false, isPartial: false }, theme, context).render(width);
  assert(isBlank(alone.at(-1)));
  assert.equal(firstBackground(alone.at(-1)), SUCCESS);
  assert(!isBlank(alone.at(-2)));
});

test("blank rows join once per colour", () => {
  const green = (text) => `${SUCCESS}${text}\x1b[49m`, red = (text) => `${ERROR}${text}\x1b[49m`;
  assert.deepEqual(joinRows([[green("a"), green(" ")], [green(" "), green(" "), green("b")], [red(" "), red("c")]]),
    [green("a"), green(" "), green("b"), red(" "), red("c")]);
});
