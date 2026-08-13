// @ts-ignore Node types are supplied by the test runner, not this extension.
import assert from "node:assert/strict";
// @ts-ignore Node types are supplied by the test runner, not this extension.
import test from "node:test";
import { mapMath } from "./scanner.ts";
import { convertFonts } from "./fonts.ts";

const c = convertFonts;

test("rewrites inline and display math, preserving delimiters", () => {
	assert.equal(mapMath(String.raw`see $\mathbf{x}$ now`, c), "see $𝐱$ now");
	assert.equal(mapMath(String.raw`$$\mathbf{x}$$`, c), "$$𝐱$$");
	assert.equal(mapMath(String.raw`\(\mathbf{x}\)`, c), String.raw`\(𝐱\)`);
	assert.equal(mapMath(String.raw`\[\mathbf{x}\]`, c), String.raw`\[𝐱\]`);
});

test("leaves text without closed math unchanged", () => {
	assert.equal(mapMath("no math here", c), "no math here");
	assert.equal(mapMath(String.raw`$5 and $10`, c), String.raw`$5 and $10`);
});

test("code spans and fenced code are never touched", () => {
	assert.equal(mapMath("run `$\\mathbf{x}$` now", c), "run `$\\mathbf{x}$` now");
	assert.equal(mapMath("`\\mathbf{x}`", c), "`\\mathbf{x}`");
	assert.equal(mapMath("```\n$\\mathbf{x}$\n```", c), "```\n$\\mathbf{x}$\n```");
	assert.equal(mapMath("`$x$` and $\\mathbf{y}$", c), "`$x$` and $𝐲$");
});

test("escaped delimiters are not treated as math", () => {
	assert.equal(mapMath(String.raw`price \$5`, c), String.raw`price \$5`);
});

test("unclosed (streaming) spans are left for the built-in to hold pending", () => {
	assert.equal(mapMath(String.raw`partial $\mathbf{x} = \frac`, c), String.raw`partial $\mathbf{x} = \frac`);
});

test("math next to code converts only the math span", () => {
	assert.equal(mapMath("$\\mathbf{a}$ then `$\\mathbf{b}$`", c), "$𝐚$ then `$\\mathbf{b}$`");
});
