import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openAnsi, renderAnsiSegments } from "../src/pierre/ansi.ts";
import { PierreInlineDiffComponent } from "../src/pierre/component.ts";
import { continuationPrefixSegments } from "../src/pierre/gutter.ts";
import {
  buildPiHighlightedDiff,
  cleanDiffLine,
  flattenHighlightedLine,
  hasHighlightedLines,
} from "../src/pierre/highlight.ts";
import { DEFAULT_PIERRE_RENDERER_CONFIG } from "../src/pierre/config.ts";
import { resetPierreRendererState } from "../src/pierre/reset.ts";
import { buildCachedDiffRows, buildDiffRows } from "../src/pierre/rows.ts";
import { getPierrePalette } from "../src/pierre/theme.ts";
import {
  buildPierreCreatePayload,
  buildPierreUpdatePayload,
} from "../src/pierre/metadata.ts";
import { changedFileMetadata, makeMetadata } from "./diff-metadata.mjs";

const config = {
  ...DEFAULT_PIERRE_RENDERER_CONFIG,
  syntaxHighlight: {
    ...DEFAULT_PIERRE_RENDERER_CONFIG.syntaxHighlight,
    enabled: true,
    maxLines: 20000,
    maxLineLength: 20000,
  },
};

const cases = [
  changedFileMetadata({
    name: "simple.ts",
    lang: "typescript",
    before: [
      "export function greet(name: string) {",
      "\treturn `hello ${name}`;",
      "}",
    ],
    after: [
      "export function greet(name: string): string {",
      "\tconst suffix = \"!\";",
      "\treturn `hello ${name}${suffix}`;",
      "}",
    ],
  }),
  changedFileMetadata({
    name: "unicode.ts",
    lang: "typescript",
    before: [
      "const café = \"☕\";",
      "const emoji = \"😀\";",
      "console.log(café, emoji);",
    ],
    after: [
      "const café = \"☕\";",
      "const emoji = \"😄\";",
      "console.log(café, emoji, 42);",
    ],
  }),
  changedFileMetadata({
    name: "component.tsx",
    lang: "tsx",
    before: [
      "type Props = { label: string };",
      "export function Button(props: Props) {",
      "  return <button>{props.label}</button>;",
      "}",
    ],
    after: [
      "type Props = { label: string; disabled?: boolean };",
      "export function Button(props: Props) {",
      "  return <button disabled={props.disabled}>{props.label}</button>;",
      "}",
    ],
  }),
  changedFileMetadata({
    name: "module.mjs",
    lang: "javascript",
    before: [
      "import fs from 'node:fs';",
      "export const answer = 41;",
      "console.log(answer);",
    ],
    after: [
      "import fs from 'node:fs';",
      "export const answer = 42;",
      "console.log(answer, fs.existsSync('.'));",
    ],
  }),
  makeMetadata({
    name: "multi-hunk.ts",
    lang: "typescript",
    deletionLines: [
      "export const a = 1;",
      "export const b = 2;",
      "export const c = 3;",
      "export const d = 4;",
    ],
    additionLines: [
      "export const a = 1;",
      "export const b = 22;",
      "export const c = 3;",
      "export const d = 44;",
    ],
    hunkContent: [
      { type: "context", lines: 1, deletionLineIndex: 0, additionLineIndex: 0 },
      {
        type: "change",
        deletions: 1,
        deletionLineIndex: 1,
        additions: 1,
        additionLineIndex: 1,
      },
      { type: "context", lines: 1, deletionLineIndex: 2, additionLineIndex: 2 },
      {
        type: "change",
        deletions: 1,
        deletionLineIndex: 3,
        additions: 1,
        additionLineIndex: 3,
      },
    ],
  }),
  makeMetadata({
    name: "sparse-comment.ts",
    lang: "typescript",
    deletionLines: [
      "const before = 1;",
      "/*",
      " * old value",
      " */",
      "const after = 2;",
    ],
    additionLines: [
      "const before = 1;",
      "/*",
      " * new value",
      " */",
      "const after = 2;",
    ],
    hunkContent: [
      {
        type: "change",
        deletions: 1,
        deletionLineIndex: 2,
        additions: 1,
        additionLineIndex: 2,
      },
    ],
  }),
  makeMetadata({
    name: "sparse-template.ts",
    lang: "typescript",
    deletionLines: [
      "const text = `",
      "  hello",
      "  old ${name}",
      "  goodbye",
      "`;",
      "console.log(text);",
    ],
    additionLines: [
      "const text = `",
      "  hello",
      "  new ${name}",
      "  goodbye",
      "`;",
      "console.log(text);",
    ],
    hunkContent: [
      {
        type: "change",
        deletions: 1,
        deletionLineIndex: 2,
        additions: 1,
        additionLineIndex: 2,
      },
    ],
  }),
  makeMetadata({
    name: "widely-spaced.ts",
    lang: "typescript",
    deletionLines: Array.from(
      { length: 80 },
      (_, index) => `export const value${index} = ${index};`,
    ),
    additionLines: Array.from(
      { length: 80 },
      (_, index) =>
        `export const value${index} = ${index === 5 || index === 60 ? index + 100 : index};`,
    ),
    hunkContent: [
      {
        type: "change",
        deletions: 1,
        deletionLineIndex: 5,
        additions: 1,
        additionLineIndex: 5,
      },
      {
        type: "change",
        deletions: 1,
        deletionLineIndex: 60,
        additions: 1,
        additionLineIndex: 60,
      },
    ],
  }),
];

test("every fixture is highlighted, and its spans spell the cleaned line exactly", () => {
  for (const metadata of cases) {
    const highlighted = buildPiHighlightedDiff(metadata, config);
    assert.equal(hasHighlightedLines(highlighted), true, metadata.name);
    assert.strictEqual(highlighted.dark, highlighted.light);
    for (const side of ["deletion", "addition"]) {
      for (const [index, node] of highlighted.dark[`${side}Lines`].entries()) {
        if (node) assert.equal(textOf(node), cleanDiffLine(metadata[`${side}Lines`][index]), metadata.name);
      }
    }
  }
});

test("highlighting keeps Unicode columns aligned", () => {
  const lines = [
    '        return "hybrid→MIGraphX query"',
    '    print(f"• repos:     {len(repos)}", flush=True)',
  ];
  const highlighted = contextHighlight("python", lines);
  assert.ok(hasSyntaxSpan(highlighted[0], "string", '"hybrid→MIGraphX query"'));
  assert.ok(hasSyntaxSpan(highlighted[1], "function", "print"));
  assert.ok(hasSyntaxSpan(highlighted[1], "variable", "flush"));
});

test("lines over the length limit stay unhighlighted; shorter ones keep their colours", () => {
  const metadata = cases[0];
  const limit = 8;
  const limited = { ...config, syntaxHighlight: { ...config.syntaxHighlight, maxLineLength: limit } };
  const highlighted = buildPiHighlightedDiff(metadata, limited).dark;
  for (const [index, line] of metadata.additionLines.entries()) {
    if (cleanDiffLine(line).length > limit) assert.equal(highlighted.additionLines[index], undefined, line);
  }
  assert.equal(hasSyntaxSpan(highlighted.additionLines[3], "punctuation", "}"), true);
});

test("plain text and unknown languages stay unhighlighted", () => {
  for (const lang of ["text", "plaintext", "no-such-language"]) {
    const metadata = changedFileMetadata({ name: "notes", lang, before: ["if x then y"], after: ["if x then z"] });
    assert.equal(hasHighlightedLines(buildPiHighlightedDiff(metadata, config)), false, String(lang));
  }
});

test("common coding languages are highlighted", () => {
  const samples = {
    python: ["def f(x):", "    return x + 1"],
    rust: ["fn main() {", "    let x = 1;", "}"],
    c: ["int main(void) {", "  return 1;", "}"],
    cpp: ["int main() {", "  auto x = 1;", "}"],
    zig: ["pub fn main() void {", "    const x = 1;", "}"],
    json: ['{"x": 1}'],
    yaml: ["x: 1"],
    toml: ["x = 1"],
    julia: ["function f(x)", "  x + 1", "end"],
    haskell: ["main = print 1"],
    luau: ["local answer: number = 1", "return answer"],
    bash: ["echo 1"],
    go: ["package main", "func main() { println(1) }"],
    java: ["class A { int x = 1; }"],
    ruby: ["def f", "  1", "end"],
    php: ["<?php echo 1;"],
    css: ["body { color: red; }"],
    html: ["<p>one</p>"],
    regex: ["a+"],
    hlsl: ["float x = 1;"],
    slang: ["let x = 1;"],
    markdown: ["# Title", "Some `code` here"],
    nix: ["{ pkgs }: pkgs.hello"],
    sql: ["SELECT 1;"],
  };
  for (const [lang, lines] of Object.entries(samples)) {
    assert.equal(contextHighlight(lang, lines).some(Boolean), true, lang);
  }
});

test("constructs that span lines keep their colour on every line", () => {
  const typescript = contextHighlight("typescript", ["/* one", "   two */", "const x = `a", "b`;"]);
  assert.ok(hasSyntaxSpan(typescript[1], "comment", "two */"));
  assert.ok(hasSyntaxSpan(typescript[3], "string", "b`"));
});

test("tabs are expanded before tokenizing, so spans stay on their columns", () => {
  const highlighted = contextHighlight("typescript", ["\treturn x;"]);
  assert.equal(textOf(highlighted[0]), "    return x;");
  assert.ok(hasSyntaxSpan(highlighted[0], "keyword", "return"));
});

test("Luau file previews infer the language and are highlighted", () => {
  const preview = buildPierreCreatePayload({
    path: "sample.luau",
    newContent: "local answer: number = 42\ncount += 2\nreturn `😀 x = {point.x}`\n",
  });
  assert.equal(preview?.metadata.lang, "luau");
  const highlighted = buildPiHighlightedDiff(preview.metadata, config).dark.additionLines;
  assert.ok(hasSyntaxSpan(highlighted[0], "keyword", "local"));
  assert.ok(hasSyntaxSpan(highlighted[0], "type", "number"));
  assert.ok(hasSyntaxSpan(highlighted[0], "number", "42"));
  assert.ok(hasSyntaxSpan(highlighted[1], "operator", "+="));
  assert.ok(hasSyntaxSpan(highlighted[2], "variable", "point"));
});

test("shader file previews infer HLSL and Slang from the file name", () => {
  for (const [path, lang] of [
    ["shader.hlsl", "hlsl"],
    ["common.hlsli", "hlsl"],
    ["effect.FXH", "hlsl"],
    ["shader.slang", "slang"],
    ["common.slangh", "slang"],
  ]) {
    const preview = buildPierreCreatePayload({
      path,
      newContent: "// note\nfloat4 main() : SV_Target { return 1; }\n",
    });
    assert.equal(preview?.metadata.lang, lang, path);
    const highlighted = buildPiHighlightedDiff(preview.metadata, config).dark;
    assert.ok(hasSyntaxSpan(highlighted.additionLines[0], "comment", "// note"), path);
    assert.ok(hasSyntaxSpan(highlighted.additionLines[1], "keyword", "return"), path);
    assert.ok(hasSyntaxSpan(highlighted.additionLines[1], "type", "float4"), path);
  }
});

test("best-effort preview builders do not throw for unpreviewable diffs", () => {
  assert.equal(
    buildPierreCreatePayload({ path: "empty.txt", newContent: "" }),
    undefined,
  );
  assert.equal(
    buildPierreUpdatePayload({
      oldPath: "a.txt",
      newPath: "b.txt",
      oldContent: "same\n",
      newContent: "same\n",
    }),
    undefined,
  );
});


test("cached diff rows match uncached rows and reuse exact row arrays", () => {
  const metadata = cases[0];
  const highlighted = buildPiHighlightedDiff(metadata, config).dark;
  const palette = getPierrePalette({ name: "dark" }, config);
  const options = { expandCollapsed: false };
  const cacheKey = "row-cache-basic";

  const uncached = buildDiffRows(metadata, highlighted, palette, config, options);
  const cached = buildCachedDiffRows(
    metadata,
    highlighted,
    palette,
    config,
    options,
    cacheKey,
  );
  const cachedAgain = buildCachedDiffRows(
    metadata,
    highlighted,
    palette,
    config,
    options,
    cacheKey,
  );

  assert.deepEqual(cached, uncached);
  assert.strictEqual(cachedAgain, cached);
});

test("cached diff rows reflect in-place metadata changes", () => {
  resetPierreRendererState();

  const metadata = makeMetadata({
    name: "mutable.txt",
    lang: "text",
    deletionLines: ["old"],
    additionLines: ["new"],
    hunkContent: [
      {
        type: "change",
        deletions: 1,
        deletionLineIndex: 0,
        additions: 1,
        additionLineIndex: 0,
      },
    ],
    cacheKey: "stable-metadata-key",
  });
  const highlighted = { deletionLines: [], additionLines: [] };
  const palette = getPierrePalette({ name: "dark" }, config);
  const cacheKey = "stable-caller-key";

  const first = buildCachedDiffRows(
    metadata,
    highlighted,
    palette,
    config,
    { expandCollapsed: false },
    cacheKey,
  );

  metadata.deletionLines[0] = "older";
  metadata.additionLines[0] = "newer";
  const second = buildCachedDiffRows(
    metadata,
    highlighted,
    palette,
    config,
    { expandCollapsed: false },
    cacheKey,
  );

  assert.notStrictEqual(second, first);
  assert.deepEqual(lineTexts(second), ["older", "newer"]);
});

test("Pierre component freezes render payloads instead of caching mutable metadata", () => {
  const metadata = makeMetadata({
    name: "immutable.txt",
    lang: "text",
    deletionLines: ["old"],
    additionLines: ["new"],
    hunkContent: [
      {
        type: "change",
        deletions: 1,
        deletionLineIndex: 0,
        additions: 1,
        additionLineIndex: 0,
      },
    ],
    cacheKey: "component-freeze-test",
  });
  const payload = { path: "immutable.txt", metadata };

  new PierreInlineDiffComponent(payload, { name: "dark" });

  assert.throws(() => {
    payload.metadata.additionLines[0] = "newer";
  }, TypeError);
});

test("Pierre component snapshots caller-owned payload arrays", () => {
  const theme = { name: "dark" };
  const payloadA = {
    path: "first.txt",
    metadata: makeMetadata({
      name: "first.txt",
      lang: "text",
      deletionLines: ["old first"],
      additionLines: ["new first"],
      hunkContent: [
        {
          type: "change",
          deletions: 1,
          deletionLineIndex: 0,
          additions: 1,
          additionLineIndex: 0,
        },
      ],
      cacheKey: "component-array-first",
    }),
  };
  const payloadB = {
    path: "second.txt",
    metadata: makeMetadata({
      name: "second.txt",
      lang: "text",
      deletionLines: ["old second"],
      additionLines: ["new second"],
      hunkContent: [
        {
          type: "change",
          deletions: 1,
          deletionLineIndex: 0,
          additions: 1,
          additionLineIndex: 0,
        },
      ],
      cacheKey: "component-array-second",
    }),
  };
  const payloads = [payloadA];
  const component = new PierreInlineDiffComponent(payloads, theme);

  assert.match(stripAnsi(component.render(240).join("\n")), /new first/);

  payloads[0] = payloadB;
  component.update(payloads, theme);

  const rendered = stripAnsi(component.render(240).join("\n"));
  assert.match(rendered, /new second/);
  assert.doesNotMatch(rendered, /new first/);
});

test("Pierre colours the first frame: highlighting is synchronous", () => {
  resetPierreRendererState();
  const render = (lang) => {
    const metadata = changedFileMetadata({
      name: `first-frame.${lang}`,
      lang,
      before: ["export const answer: number = 41;"],
      after: ["export const answer: number = 42;"],
      cacheKey: `first-frame-${lang}`,
    });
    return new PierreInlineDiffComponent({ path: metadata.name, metadata }, { name: "dark" }).render(120);
  };
  assert.notDeepEqual(render("typescript"), render("text"));
  resetPierreRendererState();
});

test("plain spans inside highlighted lines use syntax text foreground", () => {
  const palette = getPierrePalette({ name: "dark" }, config);
  const spans = flattenHighlightedLine(
    {
      type: "element",
      tagName: "span",
      properties: {},
      children: [
        { type: "text", value: "    " },
        {
          type: "element",
          tagName: "span",
          properties: { "data-pi-syntax": "keyword" },
          children: [{ type: "text", value: "fn" }],
        },
        { type: "text", value: " test_name()" },
      ],
    },
    "dark",
    palette,
    palette.contextRowBg,
    "    fn test_name()",
  );

  assert.equal(spans[0].fg, palette.syntaxText);
  assert.equal(spans[1].fg, palette.syntaxKeyword);
  assert.equal(spans[2].fg, palette.syntaxText);
});

test("diff rendering visualizes terminal control characters", () => {
  assert.equal(cleanDiffLine('\x00a\x0cb\x1bc\x7f'), "␀a␌b␛c␡");
  assert.equal(cleanDiffLine('\tpage\ffooter\r'), "    page␌footer");
  assert.equal(cleanDiffLine('left\rright'), "left␍right");
});

test("highlighted spans visualize terminal control characters", () => {
  const palette = getPierrePalette({ name: "dark" }, config);
  const spans = flattenHighlightedLine(
    { type: "text", value: 'before\fafter\x1b' },
    "dark",
    palette,
    palette.contextRowBg,
    "before␌after␛",
  );

  assert.deepEqual(
    spans.map((span) => span.text),
    ["before␌after␛"],
  );
});

test("cached diff rows keep palette, word-diff config, and expansion separate", () => {
  const metadata = collapsedMetadata();
  const highlighted = buildPiHighlightedDiff(metadata, config).dark;
  const darkPalette = getPierrePalette({ name: "dark" }, config);
  const lightPalette = getPierrePalette({ name: "light" }, config);
  const noWordDiffConfig = {
    ...config,
    wordDiff: { ...config.wordDiff, enabled: false },
  };
  const cacheKey = "row-cache-variants";

  const darkRows = buildCachedDiffRows(
    metadata,
    highlighted,
    darkPalette,
    config,
    { expandCollapsed: false },
    cacheKey,
  );
  const lightRows = buildCachedDiffRows(
    metadata,
    highlighted,
    lightPalette,
    config,
    { expandCollapsed: false },
    cacheKey,
  );
  const noWordRows = buildCachedDiffRows(
    metadata,
    highlighted,
    darkPalette,
    noWordDiffConfig,
    { expandCollapsed: false },
    cacheKey,
  );
  const expandedRows = buildCachedDiffRows(
    metadata,
    highlighted,
    darkPalette,
    config,
    { expandCollapsed: true },
    cacheKey,
  );

  assert.deepEqual(
    lightRows,
    buildDiffRows(metadata, highlighted, lightPalette, config, {
      expandCollapsed: false,
    }),
  );
  assert.deepEqual(
    noWordRows,
    buildDiffRows(metadata, highlighted, darkPalette, noWordDiffConfig, {
      expandCollapsed: false,
    }),
  );
  assert.deepEqual(
    expandedRows,
    buildDiffRows(metadata, highlighted, darkPalette, config, {
      expandCollapsed: true,
    }),
  );
  assert.notStrictEqual(lightRows, darkRows);
  assert.notStrictEqual(noWordRows, darkRows);
  assert.notStrictEqual(expandedRows, darkRows);
});

test("Pierre renderer reset clears the row cache", () => {
  resetPierreRendererState();

  const metadata = cases[0];
  const highlightedSet = buildPiHighlightedDiff(metadata, config);
  const highlighted = highlightedSet.dark;
  const palette = getPierrePalette({ name: "dark" }, config);
  const cacheKey = "renderer-reset";

  const firstRows = buildCachedDiffRows(
    metadata,
    highlighted,
    palette,
    config,
    { expandCollapsed: false },
    cacheKey,
  );
  const cachedRows = buildCachedDiffRows(
    metadata,
    highlighted,
    palette,
    config,
    { expandCollapsed: false },
    cacheKey,
  );
  assert.strictEqual(cachedRows, firstRows);

  resetPierreRendererState();

  const rowsAfterReset = buildCachedDiffRows(
    metadata,
    highlighted,
    palette,
    config,
    { expandCollapsed: false },
    cacheKey,
  );
  assert.notStrictEqual(rowsAfterReset, firstRows);
});

test("cached ANSI style rendering matches the previous uncached behavior", () => {
  const styles = [
    {},
    { fg: "#123456" },
    { bg: "#abcdef" },
    { fg: " #ABCDEF ", bg: " #010203 ", bold: true },
    { fg: "not-a-color", bg: "also-not-a-color", bold: false },
    { fg: "\u001b[31m", bg: "\u001b[42m" },
    { fg: " \u001b[38;2;1;2;3m ", bg: " \u001b[48;2;4;5;6m " },
  ];

  for (const style of styles) {
    assert.equal(openAnsi(style), baselineOpenAnsi(style));
    assert.equal(openAnsi(style), baselineOpenAnsi(style));
  }
});

test("cached ANSI segment rendering preserves base and override behavior", () => {
  const base = { fg: "#102030", bg: "#405060" };
  const segments = [
    { text: "plain" },
    { text: "fg", fg: "#112233" },
    { text: "bg", bg: "#445566" },
    { text: "bold", bold: true },
    { text: "reset-bold", bold: false },
    { text: "ansi", fg: "\u001b[35m", bg: "\u001b[46m" },
  ];

  assert.equal(
    renderAnsiSegments(segments, base),
    baselineRenderAnsiSegments(segments, base),
  );
  assert.equal(
    renderAnsiSegments(segments, { ...base, bold: true }),
    baselineRenderAnsiSegments(segments, { ...base, bold: true }),
  );
});

test("wrapped line continuation prefixes keep the row gutter bar", () => {
  const palette = getPierrePalette({ name: "dark" }, config);
  const additionRow = {
    kind: "line",
    lineType: "addition",
    lineNumber: 5,
    spans: [],
    rowFg: palette.additionFg,
    rowBg: palette.additionRowBg,
    lineNumberFg: palette.additionLineNumberFg,
  };
  const deletionRow = {
    ...additionRow,
    lineType: "deletion",
    rowFg: palette.deletionFg,
    rowBg: palette.deletionRowBg,
    lineNumberFg: palette.deletionLineNumberFg,
  };
  const visibleWidth = (text) => [...text].length;

  const additionBeforeNumber = continuationPrefixSegments(
    8,
    additionRow,
    palette,
    config,
    visibleWidth,
  );
  const deletionBeforeNumber = continuationPrefixSegments(
    8,
    deletionRow,
    palette,
    config,
    visibleWidth,
  );
  const additionAfterNumber = continuationPrefixSegments(
    8,
    additionRow,
    palette,
    { ...config, gutter: { ...config.gutter, barPosition: "after-number" } },
    visibleWidth,
  );

  assert.equal(additionBeforeNumber[1].text, config.gutter.additionBar);
  assert.equal(additionBeforeNumber[1].fg, palette.additionBarFg);
  assert.equal(additionBeforeNumber[1].bg, palette.additionBarBg);
  assert.equal(deletionBeforeNumber[1].text, config.gutter.deletionBar);
  assert.equal(additionAfterNumber[2].text, config.gutter.additionBar);
});

function hasSyntaxSpan(node, category, text) {
  let found = false;
  const visit = (current, inherited) => {
    if (!current || found) return;
    if (current.type === "text") {
      if (inherited === category && current.value === text) found = true;
      return;
    }
    const next = current.properties?.["data-pi-syntax"] ?? inherited;
    for (const child of current.children ?? []) visit(child, next);
  };
  visit(node);
  return found;
}

function lineTexts(rows) {
  return rows
    .filter((row) => row.kind === "line")
    .map((row) => row.spans.map((span) => span.text).join(""));
}

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function collapsedMetadata() {
  const metadata = makeMetadata({
    name: "collapsed.ts",
    lang: "typescript",
    deletionLines: [
      "export const keep0 = 0;",
      "export const keep1 = 1;",
      "export const keep2 = 2;",
      "export const oldValue = 3;",
    ],
    additionLines: [
      "export const keep0 = 0;",
      "export const keep1 = 1;",
      "export const keep2 = 2;",
      "export const newValue = 4;",
    ],
    hunkContent: [
      {
        type: "change",
        deletions: 1,
        deletionLineIndex: 3,
        additions: 1,
        additionLineIndex: 3,
      },
    ],
  });
  metadata.isPartial = false;
  metadata.hunks[0].collapsedBefore = 3;
  metadata.hunks[0].additionStart = 4;
  metadata.hunks[0].deletionStart = 4;
  metadata.hunks[0].additionLineIndex = 3;
  metadata.hunks[0].deletionLineIndex = 3;
  metadata.hunks[0].additionCount = 1;
  metadata.hunks[0].deletionCount = 1;
  return metadata;
}

function baselineRenderAnsiSegments(segments, base) {
  let output = baselineOpenAnsi(base);
  for (const segment of segments) {
    output += baselineOpenAnsi({
      fg: segment.fg ?? base.fg,
      bg: segment.bg ?? base.bg,
      bold: "bold" in segment ? segment.bold ?? base.bold : base.bold,
    });
    output += segment.text;
  }
  output += baselineOpenAnsi(base);
  return output;
}

function baselineOpenAnsi(style) {
  return [
    `\u001b[${style.bold ? "1" : "22"}m`,
    baselineColorToAnsi(style.fg, "fg"),
    baselineColorToAnsi(style.bg, "bg"),
  ].join("");
}

function baselineColorToAnsi(color, slot) {
  const reset = slot === "fg" ? "\u001b[39m" : "\u001b[49m";
  const normalized = color?.trim();
  if (!normalized) return reset;

  if (normalized.includes("\u001b[")) return normalized;

  const rgb = baselineToRgb(normalized);
  if (!rgb) return reset;

  const prefix = slot === "fg" ? "38" : "48";
  return `\u001b[${prefix};2;${rgb.r};${rgb.g};${rgb.b}m`;
}

function baselineToRgb(hex) {
  const normalized = hex.trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(normalized)) return undefined;

  return {
    r: Number.parseInt(normalized.slice(1, 3), 16),
    g: Number.parseInt(normalized.slice(3, 5), 16),
    b: Number.parseInt(normalized.slice(5, 7), 16),
  };
}

function contextHighlight(lang, lines) {
  const metadata = makeMetadata({
    name: `sample.${lang}`,
    lang,
    deletionLines: lines,
    additionLines: lines,
    hunkContent: [{ type: "context", lines: lines.length, deletionLineIndex: 0, additionLineIndex: 0 }],
  });
  return buildPiHighlightedDiff(metadata, config).dark.additionLines;
}

function textOf(node) {
  if (!node) return "";
  return node.type === "text" ? node.value : (node.children ?? []).map(textOf).join("");
}
