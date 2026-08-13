// @ts-ignore Node types are supplied by the test runner, not this extension.
import assert from "node:assert/strict";
// @ts-ignore Node types are supplied by the test runner, not this extension.
import test from "node:test";
import { convertFonts } from "./fonts.ts";

test("styles literal letters and digits", () => {
	assert.equal(convertFonts(String.raw`\mathbf{ABcd123}`), "𝐀𝐁𝐜𝐝𝟏𝟐𝟑");
	assert.equal(convertFonts(String.raw`\mathcal{L}`), "ℒ");
	assert.equal(convertFonts(String.raw`\mathfrak{g}`), "𝔤");
	assert.equal(convertFonts(String.raw`\mathscr{P}`), "𝒫");
	assert.equal(convertFonts(String.raw`\mathit{distance}`), "𝑑𝑖𝑠𝑡𝑎𝑛𝑐𝑒");
	assert.equal(convertFonts(String.raw`\mathsf{x}`), "𝗑");
	assert.equal(convertFonts(String.raw`\mathtt{foo}`), "𝚏𝚘𝚘");
});

test("takes over \\mathbb fully (built-in only styles C H N P Q R Z)", () => {
	assert.equal(convertFonts(String.raw`\mathbb{R}`), "ℝ");
	assert.equal(convertFonts(String.raw`\mathbb{1}`), "𝟙");
	assert.equal(convertFonts(String.raw`\mathbb{e}`), "𝕖");
	assert.equal(convertFonts(String.raw`\mathbb{A}`), "𝔸");
	assert.equal(convertFonts(String.raw`\mathbb{AB}`), "𝔸𝔹");
});

test("bolds Greek — single and multi-token", () => {
	assert.equal(convertFonts(String.raw`\boldsymbol{\alpha}`), "𝛂");
	assert.equal(convertFonts(String.raw`\boldsymbol{\alpha+\beta}`), "𝛂+𝛃");
	assert.equal(convertFonts(String.raw`\boldsymbol{\alpha \cdot \beta}`), "𝛂 \\cdot 𝛃");
	assert.equal(convertFonts(String.raw`\boldsymbol{\Sigma v}`), "𝚺 𝐯");
});

test("respects script boundaries (left for the built-in to convert)", () => {
	assert.equal(convertFonts(String.raw`\mathbf{x}^2`), "𝐱^2");
	assert.equal(convertFonts(String.raw`\mathbf{x^2}`), "𝐱^2");
	assert.equal(convertFonts(String.raw`\boldsymbol{\alpha_t}`), "𝛂_t");
	assert.equal(convertFonts(String.raw`\mathbf{e_i}`), "𝐞_i");
	assert.equal(convertFonts(String.raw`x^{\mathbf{i}}`), String.raw`x^{\mathbf{i}}`);
});

test("leaves other LaTeX for the built-in", () => {
	assert.equal(convertFonts(String.raw`\alpha`), String.raw`\alpha`);
	assert.equal(convertFonts(String.raw`\frac{a}{b}`), String.raw`\frac{a}{b}`);
	assert.equal(convertFonts(String.raw`\sum_{i=1}^n x_i`), String.raw`\sum_{i=1}^n x_i`);
	assert.equal(convertFonts(String.raw`\mathbf{x} = \sin(x)`), String.raw`𝐱 = \sin(x)`);
});

test("accents compose (font applied, accent command left for built-in)", () => {
	assert.equal(convertFonts(String.raw`\mathbf{\hat{x}}`), String.raw`\hat{𝐱}`);
	assert.equal(convertFonts(String.raw`\hat{\mathbf{x}}`), String.raw`\hat{𝐱}`);
	assert.equal(convertFonts(String.raw`\boldsymbol{\hat{\alpha}}`), String.raw`\hat{𝛂}`);
});

test("nested font: inner encoding wins (matches LaTeX semantics)", () => {
	assert.equal(convertFonts(String.raw`\mathcal{\mathbb{R}}`), "ℝ");
});

test("font aliases", () => {
	assert.equal(convertFonts(String.raw`\bf{x}`), "𝐱");
	assert.equal(convertFonts(String.raw`\bm{\mu}`), "𝛍");
	assert.equal(convertFonts(String.raw`\bb{R}`), "ℝ");
	assert.equal(convertFonts(String.raw`\cal{L}`), "ℒ");
});

test("preserves upright/text-mode and unknown font commands verbatim", () => {
	assert.equal(convertFonts(String.raw`\mathrm{x}`), String.raw`\mathrm{x}`);
	assert.equal(convertFonts(String.raw`\text{if } x`), String.raw`\text{if } x`);
	assert.equal(convertFonts(String.raw`\mathbf`), String.raw`\mathbf`);
});

test("font wrapping a structural command degrades to the built-in result", () => {
	// \mathbf{\sum}: \sum is not Greek, so it is left for the built-in (plain ∑).
	assert.equal(convertFonts(String.raw`\mathbf{\sum}`), String.raw`\sum`);
});
