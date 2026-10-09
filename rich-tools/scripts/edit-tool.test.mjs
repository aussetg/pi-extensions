import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const codingAgentStub = new URL("./test-pi-coding-agent.mjs", import.meta.url).href;
const toolDependencyStub = new URL("./test-tool-dependencies.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-coding-agent" && context.parentURL?.includes("/rich-tools/src/")) {
      return { shortCircuit: true, url: codingAgentStub };
    }
    if (specifier === "typebox" && context.parentURL?.includes("/rich-tools/src/")) {
      return { shortCircuit: true, url: toolDependencyStub };
    }
    return nextResolve(specifier, context);
  },
});

const { createEditToolDefinition, planEdits, prepareEditArguments } = await import("../src/edit-tool.ts");
const { rangesFromToolDiff } = await import("../../code-feedback/src/diagnostics/ranges.ts");
const builtIn = await import("../../workflows/node_modules/@earendil-works/pi-coding-agent/dist/index.js");

const plan = (content, edits) => planEdits(content, edits, "f.txt");
const failure = (content, edits) => {
  try {
    plan(content, edits);
  } catch (error) {
    return error.message;
  }
  assert.fail("expected planEdits to fail");
};

async function withFile(content, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "edit-tool-"));
  const file = path.join(dir, "f.txt");
  await writeFile(file, content);
  try {
    return await fn(file, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function run(dir, args) {
  const tool = createEditToolDefinition(dir);
  return tool.execute("call", prepareEditArguments(structuredClone(args)), undefined, undefined, { cwd: dir });
}

test("replaceAll without expectedCount replaces every occurrence", () => {
  const result = plan("a x\nb x\nc x\n", [{ oldText: "x", newText: "y", replaceAll: true }]);
  assert.equal(result.newContent, "a y\nb y\nc y\n");
  assert.deepEqual(result.entries[0].lines, [1, 2, 3]);
});

test("replaceAll with matching expectedCount", () => {
  const result = plan("f(); g(); f();\n", [{ oldText: "f()", newText: "h()", replaceAll: true, expectedCount: 2 }]);
  assert.equal(result.newContent, "h(); g(); h();\n");
});

test("expectedCount mismatch fails in both directions with line numbers", () => {
  const content = "one\nX\ntwo\nX\nthree\nX\n";
  const tooMany = failure(content, [{ oldText: "X", newText: "Y", replaceAll: true, expectedCount: 2 }]);
  assert.match(tooMany, /^edit 1: oldText occurs 3 times, expected 2\./);
  assert.match(tooMany, /line 2: X\n  line 4: X\n  line 6: X/);
  assert.match(tooMany, /No changes were written to f\.txt\.$/);

  const tooFew = failure(content, [{ oldText: "X", newText: "Y", replaceAll: true, expectedCount: 4 }]);
  assert.match(tooFew, /occurs 3 times, expected 4\. Check the count, or adjust expectedCount to 3\./);
});

test("non-unique match lists up to 10 occurrences and suggests replaceAll", () => {
  const content = Array.from({ length: 12 }, (_, i) => `let v${i} = HashMap::new();`).join("\n");
  const message = failure(content, [{ oldText: "HashMap::new()", newText: "HashMap::default()" }]);
  assert.match(message, /occurs 12 times, expected 1\. .*replaceAll: true with expectedCount: 12/);
  assert.match(message, /line 1: let v0 = HashMap::new\(\);/);
  assert.match(message, /line 10: let v9/);
  assert.doesNotMatch(message, /line 11:/);
  assert.match(message, /… 2 more lines/);
});

test("expectedCount above 1 requires replaceAll; expectedCount 1 is accepted", () => {
  assert.match(failure("x x", [{ oldText: "x", newText: "y", expectedCount: 2 }]), /expectedCount 2 requires replaceAll: true/);
  assert.equal(plan("x z", [{ oldText: "x", newText: "y", expectedCount: 1 }]).newContent, "y z");
  assert.match(failure("x", [{ oldText: "x", newText: "y", expectedCount: 0 }]), /integer >= 1/);
});

test("overlap between a replaceAll entry and another entry fails with lines", () => {
  const content = "foo bar\nbaz\nfoo qux\n";
  const message = failure(content, [
    { oldText: "foo", newText: "FOO", replaceAll: true },
    { oldText: "foo qux", newText: "zap" },
  ]);
  assert.match(message, /^edit 1 \(line 3\) and edit 2 \(line 3\) overlap\./);
});

test("identical entries overlap", () => {
  assert.match(failure("abc", [{ oldText: "b", newText: "x" }, { oldText: "b", newText: "y" }]), /edit 1 \(line 1\) and edit 2 \(line 1\) overlap/);
});

test("several occurrences on one line are grouped", () => {
  const content = "a(x, x)\nb(x)\n";
  const message = failure(content, [{ oldText: "x", newText: "y", replaceAll: true, expectedCount: 2 }]);
  assert.match(message, /occurs 3 times, expected 2\.[^\n]*\n  line 1 \(2×\): a\(x, x\)\n  line 2: b\(x\)\n/);
  assert.deepEqual(plan(content, [{ oldText: "x", newText: "y", replaceAll: true }]).entries[0].lines, [1, 1, 2]);
});

test("success text groups lines with several replacements", async () => {
  await withFile("a(x, x)\nb(x)\n", async (_file, dir) => {
    const result = await run(dir, { path: "f.txt", edits: [{ oldText: "x", newText: "y", replaceAll: true, expectedCount: 3 }] });
    assert.match(result.content[0].text, /edit 1: 3 replacements at lines 1 \(2×\), 2$/);
  });
});

test("replaceAll does not rescan its own output", () => {
  const result = plan("a a a", [{ oldText: "a", newText: "aa", replaceAll: true, expectedCount: 3 }]);
  assert.equal(result.newContent, "aa aa aa");
});

test("empty oldText is rejected", () => {
  assert.match(failure("abc", [{ oldText: "", newText: "x" }]), /edit 1: oldText must not be empty/);
});

test("all problems are reported together", () => {
  const message = failure("a\nb\n", [{ oldText: "zzz", newText: "1" }, { oldText: "", newText: "2" }]);
  assert.match(message, /^2 edits failed in f\.txt\.\nedit 1: oldText not found/);
  assert.match(message, /edit 2: oldText must not be empty/);
});

test("not found suggests whitespace-insensitive and trimmed-line candidates", () => {
  const content = "fn main() {\n    let x = 1;\n    let y = 2;\n}\n";
  const indent = failure(content, [{ oldText: "let x = 1;\nlet y = 2;", newText: "" }]);
  assert.match(indent, /oldText not found\. .*Closest candidates:/);
  assert.match(indent, /line 2:     let x = 1;  \(matches if whitespace and quote\/dash style are ignored\)/);

  const quotes = failure("say(\"hi\")\n", [{ oldText: "say(“hi”)", newText: "" }]);
  assert.match(quotes, /line 1: say\("hi"\)  \(matches if whitespace/);

  const firstLine = failure(content, [{ oldText: "  let x = 1;\n  let y = 3;", newText: "" }]);
  assert.match(firstLine, /line 2:     let x = 1;  \(first line of oldText, ignoring indentation\)/);

  const nothing = failure(content, [{ oldText: "unrelated", newText: "" }]);
  assert.match(nothing, /No similar line found; reread the file\./);
});

test("multiple entries mixing unique and replaceAll; success text lists lines", async () => {
  await withFile("use a;\nx();\nfn f() {}\nx();\nx();\n", async (file, dir) => {
    const result = await run(dir, {
      path: "f.txt",
      edits: [
        { oldText: "x();", newText: "y();", replaceAll: true, expectedCount: 3 },
        { oldText: "fn f() {}", newText: "fn f() {\n    // body\n}" },
      ],
    });
    assert.equal(await readFile(file, "utf8"), "use a;\ny();\nfn f() {\n    // body\n}\ny();\ny();\n");
    assert.equal(
      result.content[0].text,
      "Edited f.txt (line numbers before any formatter):\n" +
        "edit 1: 3 replacements at lines 2, 6, 7\n" +
        "edit 2: 1 replacement at line 3",
    );
    assert.deepEqual(result.details.replacements, [{ count: 3, lines: [2, 6, 7] }, { count: 1, lines: [3] }]);
  });
});

test("CRLF and BOM are preserved", async () => {
  await withFile("\uFEFFa = 1\r\nb = 1\r\nc = 2\r\n", async (file, dir) => {
    await run(dir, { path: "f.txt", edits: [{ oldText: "= 1\r\n", newText: "= 9\n", replaceAll: true, expectedCount: 2 }] });
    assert.equal(await readFile(file, "utf8"), "\uFEFFa = 9\r\nb = 9\r\nc = 2\r\n");
  });
});

test("file without trailing newline", async () => {
  await withFile("k\nk", async (file, dir) => {
    const result = await run(dir, { path: "f.txt", edits: [{ oldText: "k", newText: "v", replaceAll: true }] });
    assert.equal(await readFile(file, "utf8"), "v\nv");
    assert.deepEqual(result.details.replacements[0].lines, [1, 2]);
  });
});

test("UTF-8 multibyte content", async () => {
  await withFile("café ☕\n日本語 ☕\n🦀 ok\n", async (file, dir) => {
    const result = await run(dir, {
      path: "f.txt",
      edits: [{ oldText: "☕", newText: "🍵", replaceAll: true, expectedCount: 2 }, { oldText: "🦀 ok", newText: "🦀 fine" }],
    });
    assert.equal(await readFile(file, "utf8"), "café 🍵\n日本語 🍵\n🦀 fine\n");
    assert.deepEqual(result.details.replacements.map((r) => r.lines), [[1, 2], [3]]);
  });
});

test("failure leaves content and mtime untouched", async () => {
  await withFile("x\nx\n", async (file, dir) => {
    const old = new Date("2020-01-01T00:00:00Z");
    await utimes(file, old, old);
    await assert.rejects(run(dir, { path: "f.txt", edits: [{ oldText: "x", newText: "y" }] }), /occurs 2 times/);
    await assert.rejects(
      run(dir, { path: "f.txt", edits: [{ oldText: "x", newText: "y", replaceAll: true }, { oldText: "nope", newText: "" }] }),
      /edit 2: oldText not found/,
    );
    assert.equal(await readFile(file, "utf8"), "x\nx\n");
    assert.equal((await stat(file)).mtimeMs, old.getTime());
  });
});

test("identical result is an error", () => {
  assert.match(failure("abc", [{ oldText: "b", newText: "b" }]), /No changes made to f\.txt/);
});

test("single unique edit matches Pi's built-in details exactly", async () => {
  const content = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const args = { path: "f.txt", edits: [{ oldText: "line 7\nline 8", newText: "line seven\nline 8\nextra" }, { oldText: "line 30", newText: "" }] };
  const ours = await withFile(content, (_file, dir) => run(dir, args));
  const theirs = await withFile(content, (_file, dir) =>
    builtIn.createEditToolDefinition(dir).execute("call", structuredClone(args), undefined, undefined, { cwd: dir }));
  assert.equal(ours.details.diff, theirs.details.diff);
  assert.equal(ours.details.patch, theirs.details.patch);
  assert.equal(ours.details.firstChangedLine, theirs.details.firstChangedLine);
});

test("details diff exposes every replaced range to code-feedback", async () => {
  const content = Array.from({ length: 60 }, (_, i) => (i % 20 === 5 ? "  call();" : `  other${i};`)).join("\n") + "\n";
  await withFile(content, async (_file, dir) => {
    const result = await run(dir, { path: "f.txt", edits: [{ oldText: "call()", newText: "trace()", replaceAll: true, expectedCount: 3 }] });
    const ranges = rangesFromToolDiff("f.txt", result.details.diff, 60).map((r) => [r.startLine, r.endLine]);
    assert.deepEqual(ranges, [[6, 6], [26, 26], [46, 46]]);
  });
});

test("prepareEditArguments accepts stringified, single-object and legacy edits", () => {
  assert.deepEqual(prepareEditArguments({ path: "p", edits: '[{"oldText":"a","newText":"b","replaceAll":true}]' }).edits, [
    { oldText: "a", newText: "b", replaceAll: true },
  ]);
  assert.deepEqual(prepareEditArguments({ path: "p", edits: { oldText: "a", newText: "b" } }).edits, [{ oldText: "a", newText: "b" }]);
  assert.deepEqual(prepareEditArguments({ path: "p", oldText: "a", newText: "b" }), { path: "p", edits: [{ oldText: "a", newText: "b" }] });
});

test("null optional fields from strict sampling are treated as absent", async () => {
  await withFile("a b\n", async (file, dir) => {
    await run(dir, { path: "f.txt", edits: [{ oldText: "a", newText: "z", replaceAll: null, expectedCount: null }] });
    assert.equal(await readFile(file, "utf8"), "z b\n");
  });
});
