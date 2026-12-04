import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { registerHooks } from "node:module";
import { executePatchOperation } from "../src/patch-operation.ts";
import {
  buildPatchReceipt, readPatchReceipt, readPatchRecord, PatchHistory, PATCH_RECORD_TYPE,
  MAX_RECEIPT_BYTES, MAX_INVOCATION_EVIDENCE_BYTES,
} from "../src/patch-bridge/records.ts";
import { skippedPatchFeedback } from "../src/patch-feedback.ts";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-coding-agent") return {
      shortCircuit: true, url: new URL("./test-pi-coding-agent.mjs", import.meta.url).href,
    };
    return next(specifier, context);
  },
});
const { renderPatchRecord, renderPatchRecords, renderPatchChildren } = await import("../src/patch-bridge/render.ts");
const { renderApplyPatchResult } = await import("../src/render.ts");
const { registerPatchBridge } = await import("../src/patch-bridge/extension.ts");
const {
  renderBashCall, renderBashResult, clearBashCoalescingState, startBashCoalescingRun,
  rememberToolExecutionStart, restoreBashCoalescingGroupsFromMessages,
} = await import("../src/rich-tools/bash-render.ts");
const { useSynchronousShellAnalysisForTests } = await import("../src/shell-analysis/service.ts");
useSynchronousShellAnalysisForTests();
const { visibleWidth, Container, Spacer } = await import("@earendil-works/pi-tui");
const theme = { fg: (_color, text) => text, bold: (text) => text };
const identity = {
  operationId: "parent:request", sessionGeneration: "generation",
  origin: { kind: "bash", toolCallId: "parent" }, cwd: "/tmp",
  patchHash: `sha256:${"a".repeat(64)}`,
};
const started = { version: 1, phase: "started", identity, startedAt: 1 };
const envelope = (body) => `*** Begin Patch\n${body}\n*** End Patch\n`;
const add = (file, body) => envelope(`*** Add File: ${file}\n+${body}`);
const recordEntry = (data) => ({ type: "custom", customType: PATCH_RECORD_TYPE, data });
const operation = () => ({
  mutation: { outcome: "applied", results: [{ type: "create_file", path: "saved.ts", status: "completed" }] },
  fuzz: 0, warnings: [], feedback: skippedPatchFeedback("disabled"),
  preview: { basis: "before-to-final", results: [{
    type: "create_file", path: "/tmp/saved.ts", status: "completed",
    change: { type: "add", content: "const SAVED_EVIDENCE = 42;\n" },
  }], omitted: [] },
});
const receipt = (op = operation()) => buildPatchReceipt(op, identity, 1, { bytes: MAX_INVOCATION_EVIDENCE_BYTES });
const settled = (value = receipt()) => ({ version: 1, phase: "settled", receipt: value });
const toolResult = (value = receipt()) => ({
  role: "toolResult", toolName: "bash", toolCallId: "parent",
  details: { piPatchBridge: { version: 1, receipts: [value] } },
});

for (const type of ["add", "delete"]) {
  test(`large ${type} previews fold identically in native and bridge views`, () => {
    const content = Array.from({ length: 100 }, (_, i) => `source_${i + 1}`).join("\n");
    const entry = {
      type: type === "add" ? "create_file" : "delete_file",
      path: "/tmp/large.txt", status: "completed", change: { type, content },
    };
    const op = operation();
    op.preview.results = [entry];
    op.warnings = ["KEEP_WARNING"];
    const result = { content: [], details: {
      stage: "done", fuzz: 0, results: [entry], warnings: op.warnings,
    } };
    const context = {};
    const native = (expanded) => {
      const component = renderApplyPatchResult(result, { expanded, isPartial: false }, theme, context);
      context.lastComponent = component;
      return stripVTControlCharacters(component.render(100).join("\n"));
    };
    const bridge = (expanded) => stripVTControlCharacters(
      renderPatchRecord(settled(receipt(op)), expanded, theme).render(100).join("\n"),
    );
    for (const render of [native, bridge]) {
      const compact = render(false);
      assert.match(compact, /source_20\b/);
      assert.doesNotMatch(compact, /source_21\b|source_100\b/);
      assert.match(compact, /80 more lines, ctrl\+o to expand/);
      assert.match(compact, /No newline at end of file/);
      assert.match(compact, /KEEP_WARNING/);
      assert.match(render(true), /source_100\b/);
      assert.equal(render(false), compact, "collapse again after expansion");
    }
  });
}

test("whole-file folding threshold uses wrapped lines and preserves sibling edits", () => {
  const entry = (content) => ({
    type: "create_file", path: "/tmp/large.txt", status: "completed",
    change: { type: "add", content },
  });
  const render = (entries, width = 100) => stripVTControlCharacters(
    renderApplyPatchResult({ content: [], details: {
      stage: "done", fuzz: 0, results: entries, warnings: [],
    } }, { expanded: false, isPartial: false }, theme).render(width).join("\n"),
  );
  const source = (count) => Array.from({ length: count }, (_, i) => `source_${i + 1}\n`).join("");
  assert.doesNotMatch(render([entry(source(80))]), /ctrl\+o/);
  assert.match(render([entry(source(81))]), /61 more lines/);
  assert.doesNotMatch(render([entry("")]), /ctrl\+o/);
  const long = entry(Array.from({ length: 10 }, () => "x".repeat(400) + "\n").join(""));
  assert.doesNotMatch(render([long], 200), /ctrl\+o/);
  assert.match(render([long], 40), /ctrl\+o/);

  // A replacement and a pure insertion into an existing file are still edits.
  for (const removed of [0, 100]) {
    const update = {
      type: "update_file", path: "/tmp/existing.txt", status: "completed",
      change: { type: "update", unifiedDiff:
        "--- existing.txt\n+++ existing.txt\n" +
        `@@ -1,${removed + 1} +1,101 @@\n anchor\n` +
        Array.from({ length: removed }, (_, i) => `-old_${i}\n`).join("") +
        Array.from({ length: 100 }, (_, i) => `+EDIT_${i}\n`).join(""),
      },
    };
    const output = render([entry(source(100)), update]);
    assert.match(output, /80 more lines/);
    assert.match(output, /EDIT_99\b/);
    assert.equal((output.match(/ctrl\+o/g) ?? []).length, 1);
  }
});

async function workspace(t) {
  const cwd = await fs.mkdtemp("/tmp/patch-preview-");
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  return cwd;
}

test("net preview includes final formatting and never rereads after releasing queues", async (t) => {
  const cwd = await workspace(t);
  const result = await executePatchOperation({
    cwd, input: add("one", "agent text"), capturePreview: true,
    feedback: {
      async begin() {
        return {
          async afterMutation() {
            await fs.writeFile(path.join(cwd, "one"), "FORMATTED EVIDENCE\n");
            return { formatting: { status: "completed" }, diagnostics: { status: "pending" } };
          },
          async diagnose() {
            await fs.writeFile(path.join(cwd, "one"), "LATER EXTERNAL CHANGE\n");
            return { formatting: { status: "completed" }, diagnostics: { status: "skipped" } };
          },
        };
      },
    },
  });
  assert.equal(result.preview.results[0].change.content, "FORMATTED EVIDENCE\n");
  assert.equal(result.mutation.results[0].change.content, "agent text\n");
  const saved = receipt(result);
  await fs.rm(path.join(cwd, "one"));
  const rendered = renderPatchRecord(settled(saved), true, theme).render(100).join("\n");
  assert.match(rendered, /FORMATTED EVIDENCE/);
  assert.doesNotMatch(rendered, /LATER EXTERNAL CHANGE|agent text/);
});

// In-place updates commit through bun:ffi renameat2: see scripts/bun/patch-preview.test.mjs.

test("failed formatter writes remain in final evidence without rewriting mutation outcome", async (t) => {
  const cwd = await workspace(t);
  const result = await executePatchOperation({
    cwd, capturePreview: true, input: add("one", "original"),
    feedback: {
      async begin() {
        return {
          async afterMutation() {
            await fs.writeFile(path.join(cwd, "one"), "written-before-failure\n");
            throw new Error("formatter failed");
          },
          async diagnose() { throw new Error("not called"); },
        };
      },
    },
  });
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(result.feedback.formatting.status, "failed");
  assert.equal(result.preview.results[0].change.content, "written-before-failure\n");
});

test("directory aliases produce one net preview while final symlinks are never read", async (t) => {
  const cwd = await workspace(t);
  await fs.mkdir(path.join(cwd, "real"));
  await fs.symlink("real", path.join(cwd, "alias"));
  const result = await executePatchOperation({
    cwd, capturePreview: true, input: envelope(
      "*** Add File: real/one\n+first\n*** Update File: alias/one\n@@\n-first\n+final",
    ),
  });
  assert.equal(result.preview.results.length, 1);
  // The engine retains lexical preflight semantics; the alias update may reject.
  assert.equal(result.preview.results[0].path, path.join(cwd, "real/one"));
  await fs.symlink("real/one", path.join(cwd, "link"));
  const deleted = await executePatchOperation({ cwd, capturePreview: true, input: envelope("*** Delete File: link") });
  assert.equal(deleted.mutation.outcome, "applied");
  assert.equal(deleted.preview.results.length, 0);
  assert.match(deleted.preview.omitted[0].reason, /symlink/);
});

test("snapshot and diff budgets omit evidence explicitly without preventing mutation", async (t) => {
  const cwd = await workspace(t);
  await fs.writeFile(path.join(cwd, "large"), "x".repeat(600 * 1024));
  const result = await executePatchOperation({ cwd, capturePreview: true, input: envelope("*** Delete File: large") });
  assert.equal(result.mutation.outcome, "applied");
  assert.match(result.preview.omitted[0].reason, /snapshot size/);
  const wide = await executePatchOperation({ cwd, capturePreview: true, input: add("wide", "x".repeat(100 * 1024)) });
  assert.equal(wide.mutation.outcome, "applied");
  assert.equal(wide.preview.results.length, 0);
  assert.match(wide.preview.omitted[0].reason, /diff size/);
});

test("receipts bound evidence and accept older mutation-only records", () => {
  const budget = { bytes: 0 };
  const value = buildPatchReceipt(operation(), identity, 1, budget);
  assert.equal(value.preview, undefined);
  assert.match(value.warnings.join("\n"), /storage limit/);
  assert(readPatchReceipt(value));
  assert(Buffer.byteLength(JSON.stringify(value)) < MAX_RECEIPT_BYTES);
  assert.equal(readPatchReceipt({ ...value, version: 2 }), undefined);
  assert.equal(readPatchRecord({ ...started, version: 2 }), undefined);
  assert.equal(readPatchReceipt({ ...value, preview: { basis: "before-to-final", results: [null], omitted: [] } }), undefined);
  assert.equal(readPatchReceipt({ ...value, settledAt: 1e99 }), undefined);
  const oversized = operation();
  oversized.mutation.results = Array.from({ length: 128 }, () => ({
    type: "update_file", status: "failed", path: '"'.repeat(512), output: '"'.repeat(256),
  }));
  const bounded = receipt(oversized);
  assert.equal(bounded.mutation.results.length, 128);
  assert(Buffer.byteLength(JSON.stringify(bounded)) <= MAX_RECEIPT_BYTES);
  assert(readPatchReceipt(bounded));
});

test("history selects branch-local latest evidence and avoids duplicate parent-result rendering", () => {
  const history = new PatchHistory(), end = settled();
  history.restore([recordEntry(started), recordEntry(end)]);
  assert.equal(history.fallback(started), undefined);
  assert.deepEqual(history.fallback(end), end);
  history.restore([recordEntry(started), recordEntry(end), { type: "message", message: toolResult(end.receipt) }]);
  assert.equal(history.fallback(end), undefined);
  // Navigate back to a start: the abandoned branch's terminal receipt cannot leak.
  history.restore([recordEntry(started)]);
  assert.deepEqual(history.fallback(started), started);
  assert.equal(history.fallback(end), undefined);
  history.beginParent("parent");
  assert.equal(history.fallback(started), undefined);
  history.finishParent("parent");
  assert(history.fallback(started));
});

test("retained compaction tails suppress duplicate records, missing parent results retain fallback evidence", () => {
  const history = new PatchHistory(), end = settled();
  history.restore([recordEntry(started), recordEntry(end)], [{
    type: "compaction", retainedTail: [toolResult(end.receipt)],
  }]);
  assert.equal(history.fallback(end), undefined);
  history.restore([recordEntry(started), recordEntry(end)], []);
  assert(history.fallback(end));
  const lines = renderPatchRecord(started, false, theme).render(50).join("\n");
  assert.match(lines, /outcome unknown/);
  assert.match(lines, /Files\s+may have changed/);
  assert.doesNotMatch(lines, /no files changed|rejected/);
});

test("Bash renders saved child diffs independently of shell failure, output, and live caches", () => {
  clearBashCoalescingState();
  const details = { fullOutputPath: "/tmp/not-read", piPatchBridge: { version: 1, receipts: [receipt()] } };
  for (const width of [1, 2, 20, 80, 140]) {
    const context = { cwd: "/tmp", toolCallId: "parent", args: { command: "script" }, isError: true, isPartial: false };
    const component = renderBashResult({ content: [{ type: "text", text: "tests failed" }], details }, {
      expanded: true, isPartial: false,
    }, theme, context);
    const lines = component.render(width);
    assert(lines.every((line) => visibleWidth(line) <= width), `overflow at ${width}`);
    if (width >= 80) {
      assert.match(lines.join("\n"), /tests failed/);
      assert.match(lines.join("\n"), /apply_patch via bash/);
      assert.match(lines.join("\n"), /SAVED_EVIDENCE/);
      component.invalidate();
      assert.deepEqual(component.render(width), lines);
    }
  }
});

test("concurrent live progress keeps completed receipts and shell output", () => {
  const result = {
    content: [{ type: "text", text: "shell output retained" }],
    details: { piPatchBridge: {
      version: 1, hasOperations: true, receipts: [receipt()],
      running: [
        { operationId: "second", cwd: "/tmp", progress: "Settling formatting" },
        { operationId: "third", cwd: "/tmp/nested", progress: "Queued" },
      ],
    } },
  };
  const lines = renderBashResult(result, { expanded: false, isPartial: true }, theme, { isPartial: true }).render(100).join("\n");
  assert.match(lines, /SAVED_EVIDENCE/);
  assert.match(lines, /shell output retained/);
  assert.match(lines, /Settling formatting/);
  assert.match(lines, /Queued/);
  assert.equal((lines.match(/apply_patch via bash/g) ?? []).length, 1);
});

test("live progress sits between blank rows", () => {
  const running = [{ operationId: "op", cwd: "/tmp", progress: "Running; 1 declared file snapshotted." }];
  for (const receipts of [[], [receipt()]]) {
    const details = { piPatchBridge: { version: 1, hasOperations: true, receipts, running } };
    const lines = renderPatchChildren(details, false, theme, { isPartial: true }).render(100)
      .map((line) => stripVTControlCharacters(line).trim());
    const at = lines.findIndex((line) => line.includes("snapshotted"));
    assert.equal(lines[at - 1], "", lines.join("\n"));
    assert.notEqual(lines[at - 2], "", lines.join("\n"));
    assert.equal(lines.at(-1), "", lines.join("\n"));
    assert.equal(at, lines.length - 2);
  }
});

test("patch operations prevent exploratory coalescing and output suppression on live and restored calls", async () => {
  clearBashCoalescingState();
  startBashCoalescingRun();
  const args = { command: "cat file.ts" };
  await rememberToolExecutionStart("bash", "before", args, "/tmp");
  await rememberToolExecutionStart("bash", "parent", args, "/tmp");
  const context = { args, cwd: "/tmp", toolCallId: "parent", argsComplete: true, isPartial: false };
  const value = { ...toolResult(), content: [{ type: "text", text: "do not suppress" }] };
  assert.match(renderBashResult(value, { expanded: false, isPartial: false }, theme, context).render(100).join("\n"), /SAVED_EVIDENCE/);
  assert.match(renderBashCall(args, theme, context).render(100).join("\n"), /cat file.ts/);
  clearBashCoalescingState();
  await restoreBashCoalescingGroupsFromMessages([{
    role: "assistant", content: ["before", "parent"].map((id) => ({ type: "toolCall", name: "bash", id, arguments: args })),
  }, value], "/tmp");
  assert.match(renderBashCall(args, theme, context).render(100).join("\n"), /cat file.ts/);
});

test("saved paths, diagnostics, and diff content cannot inject terminal controls", () => {
  const value = receipt();
  value.preview.results[0].path = "/tmp/evil\u001b]52;c;PAYLOAD\u0007.ts";
  value.preview.results[0].change.content = "CONTROL\u001b[2J\u0007\n";
  value.warnings = ["warn\u001b[2J"];
  value.codeFeedback = { inlineText: "diagnostic\u001b[2J", edits: [] };
  const lines = renderPatchRecord(settled(value), true, theme).render(100).join("\n");
  assert.doesNotMatch(lines, /\x1b\]52|\x1b\[2J|\x07/);
  assert.match(lines, /CONTROL/);
});

test("a Bash batch uses one native header and feedback panel without routine receipt chatter", () => {
  const first = receipt(), second = receipt();
  second.operationId = "parent:second";
  const edit = { filePath: "/tmp/saved.ts", formatter: {
    changed: true, formatterName: "test formatter", errors: [],
  } };
  first.codeFeedback = { edits: [edit] };
  second.codeFeedback = { edits: [structuredClone(edit)] };
  const details = { piPatchBridge: { version: 1, receipts: [first, second] } };
  const original = JSON.stringify(details);
  const component = renderPatchChildren(details, false, theme, { cwd: "/tmp" });
  const lines = component.render(100).join("\n");
  assert.equal((lines.match(/apply_patch via bash/g) ?? []).length, 1);
  assert.equal((lines.match(/code feedback/g) ?? []).length, 1);
  assert.equal((lines.match(/with test formatter/g) ?? []).length, 1);
  assert.doesNotMatch(lines, /formatting skipped|diagnostics skipped|Before → final|sha256:|parent:second/);
  assert.equal(JSON.stringify(details), original, "Projection must never mutate persisted receipts");
  assert.doesNotMatch(renderPatchChildren(details, true, theme).render(180).join("\n"), /parent:second|sha256:|Before → final/);
});

test("rejected patches display their error once, without a misleading missing-snapshot warning", () => {
  for (const failed of [false, true]) {
    const value = receipt();
    delete value.preview;
    value.mutation = { outcome: "rejected", explanation: "Exact rejection reason",
      results: failed ? [{ type: "delete_file", status: "failed", path: "large", output: "Exact rejection reason" }] : [],
    };
    const lines = renderPatchRecord(settled(value), false, theme).render(100).join("\n");
    assert.equal((lines.match(/Exact rejection reason/g) ?? []).length, 1);
    assert.doesNotMatch(lines, /diff.*(unavailable|captured)|snapshot|formatting skipped/);
  }
});

test("grouping never confuses equal relative names from different client working directories", () => {
  const first = receipt(), second = receipt();
  second.cwd = "/tmp/nested";
  second.operationId = "parent:second";
  second.preview.results[0].path = "/tmp/nested/saved.ts";
  const lines = renderPatchChildren({ piPatchBridge: { version: 1, receipts: [first, second] } },
    false, theme, { cwd: "/tmp" }).render(100).join("\n");
  assert.match(lines, /saved.ts/);
  assert.match(lines, /nested\/saved.ts/);
  assert.equal((lines.match(/apply_patch via bash/g) ?? []).length, 1);
});

test("fallback records coalesce only within the same originating parent and generation", () => {
  const history = new PatchHistory(), first = settled(), second = settled();
  second.receipt.operationId = "parent:second";
  const other = settled();
  other.receipt.operationId = "other:request";
  other.receipt.origin = { kind: "bash", toolCallId: "other" };
  const entries = [first, second, other].map(recordEntry);
  history.restore(entries);
  assert.deepEqual(history.fallbackGroup(first), [first, second]);
  assert.equal(history.fallbackGroup(second), undefined);
  assert.deepEqual(history.fallbackGroup(other), [other]);
  history.restore([...entries, { type: "message", message: toolResult(first.receipt) }]);
  assert.equal(history.fallbackGroup(first), undefined);
  assert.deepEqual(history.fallbackGroup(second), [second], "A missing sibling receipt remains visible");
  const missingEnd = { ...started, identity: { ...identity, operationId: "parent:unfinished" } };
  history.restore([...entries, recordEntry(missingEnd)]);
  assert.deepEqual(history.fallbackGroup(first), [first, second, missingEnd]);
});

test("hidden receipt entries contribute zero host spacer rows, while orphan evidence remains visible", () => {
  const hooks = new Map();
  let renderer;
  registerPatchBridge({
    on(name, handler) { hooks.set(name, handler); },
    registerFlag() {},
    registerEntryRenderer(name, handler) { if (name === "rich-tools:patch-operation-v1") renderer = handler; },
  });
  const receipts = Array.from({ length: 3 }, (_, i) => {
    const value = receipt();
    value.operationId = `parent:request-${i}`;
    return value;
  });
  const records = receipts.flatMap((value) => [
    recordEntry({ ...started, identity: { ...identity, operationId: value.operationId } }),
    recordEntry(settled(value)),
  ]);
  const restore = (entries) => hooks.get("session_start")({}, {
    sessionManager: { getBranch: () => entries, buildContextEntries: () => entries },
  });
  const hostRows = (entry) => {
    const component = renderer(entry, { expanded: false }, theme);
    const host = new Container();
    // Match Pi's CustomEntryComponent: every returned component gets a spacer,
    // even if its own render() returns [].
    if (component) {
      host.addChild(new Spacer(1));
      host.addChild(component);
    }
    return host.render(100);
  };
  const parent = toolResult();
  parent.details.piPatchBridge.receipts = receipts;
  restore([...records, { type: "message", message: parent }]);
  for (const entry of records) {
    assert.equal(renderer(entry, { expanded: false }, theme), undefined);
    assert.deepEqual(hostRows(entry), [], "Three patches must not leave six empty rows");
  }
  assert.equal(renderer(recordEntry({ invalid: true }), { expanded: false }, theme), undefined);

  restore(records);
  assert(hostRows(records[1]).length > 1, "The first settled record anchors the fallback");
  for (const entry of records.filter((_entry, index) => index !== 1)) assert.deepEqual(hostRows(entry), []);

  restore([records[0]]);
  assert.match(hostRows(records[0]).join("\n"), /outcome unknown/);
});

test("grouped feedback keeps formatter failures but removes superseded diagnostic locations", () => {
  const first = receipt(), second = receipt();
  second.operationId = "parent:second";
  first.codeFeedback = { edits: [{ filePath: "/tmp/saved.ts",
    formatter: { changed: true, formatterName: "formatter", errors: ["FORMAT_ERROR"] },
    diagnostics: { linked: [{ diagnostic: { severity: "error", message: "STALE_LOCATION" } }] },
  }] };
  first.formatting = { status: "failed", explanation: "FORMAT_ERROR" };
  first.warnings = ["Warning: patch formatting feedback failed: FORMAT_ERROR"];
  second.codeFeedback = { edits: [{ filePath: "/tmp/saved.ts",
    formatter: { changed: true, formatterName: "formatter", errors: [] },
  }] };
  const lines = renderPatchChildren({ piPatchBridge: { version: 1, receipts: [first, second] } },
    false, theme, { cwd: "/tmp" }).render(100).join("\n");
  assert.equal((lines.match(/FORMAT_ERROR/g) ?? []).length, 1);
  assert.doesNotMatch(lines, /STALE_LOCATION/);
});

test("moves invalidate both paths' diagnostics even without saved diff or feedback evidence", async (t) => {
  const cwd = await workspace(t);
  await fs.writeFile(path.join(cwd, "old.ts"), "old\n");
  const op = await executePatchOperation({ cwd, capturePreview: true,
    input: envelope("*** Update File: old.ts\n*** Move to: new.ts\n@@\n-old\n+new"),
  });
  assert.equal(op.mutation.outcome, "applied");
  assert.equal(op.mutation.results[0].originalPath, "old.ts");
  const first = receipt();
  first.cwd = cwd;
  first.codeFeedback = { edits: ["old.ts", "new.ts", "unrelated.ts"].map((file) => ({
    filePath: path.join(cwd, file),
    formatter: { formatterName: "formatter", changed: true, errors: [`FORMAT_${file}`] },
    diagnostics: { linked: [{ diagnostic: { severity: "error", message: `DIAGNOSTIC_${file}` } }] },
  })) };
  for (const evidenceMode of ["none", "full", "older-preview"]) {
    const evidenceBytes = evidenceMode === "none" ? 0 : MAX_INVOCATION_EVIDENCE_BYTES;
    const moved = readPatchReceipt(JSON.parse(JSON.stringify(buildPatchReceipt(op,
      { ...identity, cwd, operationId: "parent:move" }, 2, { bytes: evidenceBytes }))));
    assert(moved);
    assert.equal(moved.mutation.results[0].originalPath, "old.ts");
    if (!evidenceBytes) assert.equal(moved.preview, undefined);
    if (evidenceMode === "older-preview") delete moved.mutation.results[0].originalPath;
    // Exercise source metadata without relying on the human-readable summary.
    delete moved.mutation.results[0].output;
    const details = { piPatchBridge: { version: 1, receipts: [first, moved] } };
    for (const view of [
      renderPatchChildren(details, false, theme, { cwd }),
      renderPatchRecord(settled(moved), false, theme),
      renderPatchRecords([settled(first), settled(moved)], false, theme),
    ]) {
      const lines = view.render(140).join("\n");
      assert.doesNotMatch(lines, /DIAGNOSTIC_old\.ts|DIAGNOSTIC_new\.ts/);
    }
    const lines = renderPatchChildren(details, false, theme, { cwd }).render(140).join("\n");
    assert.match(lines, /DIAGNOSTIC_unrelated\.ts/);
    assert.match(lines, /FORMAT_old\.ts/);
  }
});

test("receipt validation rejects malformed move sources", () => {
  const value = receipt();
  value.mutation.results[0].originalPath = { path: "old.ts" };
  assert.equal(readPatchReceipt(value), undefined);
});

test("move sources fit the receipt bound alongside maximally escaped paths", () => {
  const op = operation();
  op.mutation.results = Array.from({ length: 128 }, () => ({
    type: "update_file", status: "completed",
    path: '"'.repeat(512), originalPath: '"'.repeat(512), output: '"'.repeat(256),
  }));
  const value = buildPatchReceipt(op, { ...identity, cwd: "/" + '"'.repeat(16 * 1024 - 1) },
    1, { bytes: MAX_INVOCATION_EVIDENCE_BYTES });
  assert(Buffer.byteLength(JSON.stringify(value)) <= MAX_RECEIPT_BYTES);
  assert(readPatchReceipt(value));
  assert.equal(value.mutation.results.length, 128);
  assert(value.mutation.results.every((entry) => typeof entry.originalPath === "string"));
});

test("a single preview in a mixed batch retains its file heading", () => {
  const value = receipt();
  value.mutation.outcome = "partial";
  value.mutation.results.push({ type: "update_file", path: "missing.ts", status: "failed", output: "missing file" });
  const lines = stripVTControlCharacters(renderPatchRecord(settled(value), false, theme).render(100).join("\n"));
  assert.match(lines, /create saved.ts/);
  assert.match(lines, /update: missing.ts/);
});

test("one background states whether the writes landed: a child that did not apply makes the whole view red", () => {
  const tag = { toolSuccessBg: "S", toolErrorBg: "E", toolPendingBg: "P" };
  const tagged = { ...theme, bg: (color, text) => `\u0001${tag[color]}\u0002${text}` };
  const missing = (file) => `edit 1: oldText not found. It must match exactly.\n  No similar line found; reread the file.\nNo changes were written to ${file}.`;
  const make = (outcome, results, explanation, preview) => buildPatchReceipt({
    ...operation(), mutation: { outcome, results, ...(explanation ? { explanation } : {}) },
    preview: preview ? { basis: "before-to-final", results: preview, omitted: [] } : undefined,
  }, { ...identity, tool: "apply_edit" }, 1, { bytes: MAX_INVOCATION_EVIDENCE_BYTES });
  const rejected = () => make("rejected", [
    { type: "update_file", path: "a.py", status: "failed", output: "Not written: another file failed validation." },
    { type: "update_file", path: "b.py", status: "failed", output: missing("b.py") },
  ], "1 of 2 file(s) failed validation; no files were written.");
  const applied = make("applied", [{ type: "update_file", path: "a.py", status: "completed" }], undefined, [{
    type: "update_file", path: "/tmp/a.py", status: "completed",
    change: { type: "update", unifiedDiff: "--- a.py\n+++ a.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n" },
  }]);
  const view = (receipts, expanded = false) => {
    const lines = renderPatchChildren({ piPatchBridge: { version: 1, receipts } }, expanded, tagged, { cwd: "/tmp" }).render(140);
    return {
      backgrounds: new Set(lines.flatMap((line) => [...line.matchAll(/\u0001(.)\u0002/g)].map((match) => match[1]))),
      text: stripVTControlCharacters(lines.join("\n").replace(/\u0001.\u0002/g, "")),
    };
  };
  assert.deepEqual([...view([applied]).backgrounds], ["S"], "every request applied: success throughout");
  const mixed = view([applied, rejected(), rejected(), rejected()]);
  assert.deepEqual([...mixed.backgrounds], ["E"], "a request that exits non-zero: error throughout, diff included");
  assert.match(mixed.text, /┃ 1 +x = 2/, "the landed change is still shown");
  assert.match(mixed.text, /apply_edit via bash · 3 of 4 not applied/);
  assert.doesNotMatch(mixed.text, /operations\)/);
  assert.match(mixed.text, /✗ update: b\.py — 3× edit 1: oldText not found\. It must match exactly\./);
  assert.equal(mixed.text.match(/✗/g).length, 1, "identical failures are grouped");
  assert.doesNotMatch(mixed.text, /Not written|No similar line|failed validation/);
  const failed = view([rejected(), rejected()]);
  assert.deepEqual([...failed.backgrounds], ["E"], "nothing landed: one error background");
  const expanded = view([applied, rejected()], true).text;
  assert.match(expanded, /No similar line found; reread the file\./);
  assert.match(expanded, /1 of 2 file\(s\) failed validation; no files were written\./);
  // A declared-files receipt carries the command's own status.
  const files = (exitCode) => {
    const receipt = buildPatchReceipt({
      ...operation(), mutation: { outcome: "applied", results: [{ type: "update_file", path: "/tmp/a.py", status: "completed" }] },
      preview: { basis: "before-to-final", results: applied.preview.results, omitted: [] },
    }, { ...identity, tool: "bash" }, 1, { bytes: MAX_INVOCATION_EVIDENCE_BYTES });
    receipt.command = { matched: 1, exitCode };
    return receipt;
  };
  assert.deepEqual([...view([files(0)]).backgrounds], ["S"]);
  const exit3 = view([files(3)]);
  assert.deepEqual([...exit3.backgrounds], ["S"], "a failed command whose files landed: the writes are a success");
  assert.match(exit3.text, /exit 3/, "the header still states the command's failure");
  const unknown = files(3);
  unknown.mutation = { outcome: "unknown", results: [], explanation: "Some declared files could not be compared: a.py" };
  assert.deepEqual([...view([unknown]).backgrounds], ["E"], "uncompared declared files: error");
  assert.match(exit3.text, /files via bash · exit 3/);
  assert.doesNotMatch(exit3.text, /not applied|partially applied/, "the command status is not a mutation tally");
});
