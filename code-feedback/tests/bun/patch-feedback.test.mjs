import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { executePatchOperation } from "../../../rich-tools/src/patch-operation.ts";
import { withMutationQueues } from "../../../rich-tools/src/apply.ts";
import { observeDeclaredFiles } from "../../../rich-tools/src/declared-files.ts";
import { createDefaultConfig } from "../../src/config.ts";
import { createPatchFeedbackParticipant } from "../../src/patch-feedback.ts";
import { createLspService } from "../../src/lsp/service.ts";
import { createRuntime, setProjectRoot, cancelDelayedDiagnostics } from "../../src/runtime.ts";
import { inactiveLspService } from "../helpers/inactive-services.mjs";

const patch = (...sections) => `*** Begin Patch\n${sections.join("\n")}\n*** End Patch\n`;
const add = (file, text = "one") => `*** Add File: ${file}\n+${text}`;
const update = (file, before, after) => `*** Update File: ${file}\n@@\n-${before}\n+${after}`;
const move = (from, to, before, after) => `*** Update File: ${from}\n*** Move to: ${to}\n@@\n-${before}\n+${after}`;
function deferred() {
  let resolve;
  return { promise: new Promise((r) => { resolve = r; }), resolve: (value) => resolve(value) };
}

async function setup(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-patch-feedback-"));
  const runtime = createRuntime(createDefaultConfig());
  setProjectRoot(runtime, root);
  runtime.config.lsp.enabled = false;
  const notifications = [], formatted = [];
  const lsp = {
    ...inactiveLspService,
    notifyFileMutations(batch) { notifications.push(...batch); },
    ...options.lsp,
  };
  const formatter = {
    async formatFile(file, content, signal) {
      formatted.push(file);
      if (options.format) return options.format(file, content, signal);
      const finalContent = content.toUpperCase();
      await writeFile(file, finalContent);
      return { changed: finalContent !== content, finalContent, errors: [], formatterName: "test" };
    },
  };
  const participant = createPatchFeedbackParticipant(runtime, lsp, formatter);
  let id = 0;
  const run = (input, extra = {}) => executePatchOperation({
    cwd: root, input, operationId: `patch-${++id}`, feedback: participant, ...extra,
  });
  t.after(async () => {
    cancelDelayedDiagnostics(runtime);
    await rm(root, { recursive: true, force: true });
  });
  return { root, runtime, formatted, notifications, participant, run };
}

test("formatting settles before return; snapshots distinguish agent and final content", async (t) => {
  const { root, runtime, run } = await setup(t);
  const result = await run(patch(add("a.ts")));
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(result.feedback.formatting.status, "completed");
  assert.equal(await readFile(path.join(root, "a.ts"), "utf8"), "ONE\n");
  const edit = runtime.completedEdits[0];
  assert.equal(edit.beforeContent, undefined);
  assert.equal(edit.afterAgentContent, "one\n");
  assert.equal(edit.afterContent, "ONE\n");
  assert.equal(edit.formatter.changed, true);
});

test("excluded targets report tracking scope, not an absence of text changes", async (t) => {
  const { root, runtime, run, formatted } = await setup(t);
  const excluded = await run(patch(add("node_modules/excluded.ts")));
  assert.equal(excluded.mutation.outcome, "applied");
  assert.equal(excluded.feedback.formatting.status, "skipped");
  assert.match(excluded.feedback.formatting.explanation, /tracking scope/);
  setProjectRoot(runtime, path.join(root, "tracked"));
  runtime.config.lsp.enabled = true;
  const outside = await run(patch(add("outside.ts")));
  assert.equal(outside.mutation.outcome, "applied");
  assert.match(outside.feedback.formatting.explanation, /tracking scope/);
  assert.match(outside.feedback.diagnostics.explanation, /tracking scope/);
  assert.deepEqual(formatted, []);
  assert.equal(await readFile(path.join(root, "outside.ts"), "utf8"), "one\n");
});

test("before capture waits for admission; overlapping patch waits through formatting", { timeout: 3000 }, async (t) => {
  const entered = deferred(), release = deferred();
  const fixture = await setup(t, { format: async (file, content) => {
    if (content === "two\n") { entered.resolve(); await release.promise; }
    await writeFile(file, content.toUpperCase());
    return { changed: true, finalContent: content.toUpperCase(), errors: [] };
  } });
  t.after(() => release.resolve());
  const { root, run, runtime } = fixture;
  const file = path.join(root, "a.ts");
  await writeFile(file, "one\n");
  const first = run(patch(update("a.ts", "one", "two")));
  await entered.promise;
  let secondDone = false;
  const second = run(patch(update("a.ts", "TWO", "three"))).then((result) => { secondDone = true; return result; });
  await delay(25);
  assert.equal(secondDone, false);
  release.resolve();
  assert.equal((await first).mutation.outcome, "applied");
  assert.equal((await second).mutation.outcome, "applied");
  assert.equal(runtime.completedEdits[1].beforeContent, "TWO\n");
  assert.equal(await readFile(file, "utf8"), "THREE\n");
});

test("formatting is not skipped merely because a native sibling is queued", async (t) => {
  const { run, root, runtime, formatted } = await setup(t);
  runtime.pendingEdits.set("sibling", { filePath: path.join(root, "a.ts") });
  const result = await run(patch(add("a.ts")));
  assert.equal(result.feedback.formatting.status, "completed");
  assert.equal(formatted.length, 1);
});

test("read-only diagnostics release queues and ignore results superseded during refresh", { timeout: 3000 }, async (t) => {
  const entered = deferred(), release = deferred();
  const { root, runtime, run } = await setup(t, { lsp: {
    async diagnosticsForFileDetailed(file) {
      entered.resolve();
      await release.promise;
      return freshError(file);
    },
  } });
  t.after(() => release.resolve());
  runtime.config.lsp.enabled = true;
  runtime.config.autoFormat = false;
  const resultPromise = run(patch(add("a.ts")));
  await entered.promise;
  await withMutationQueues([path.join(root, "a.ts")], async () => {
    await writeFile(path.join(root, "a.ts"), "external\n");
  });
  release.resolve();
  const result = await resultPromise;
  assert.equal(result.feedback.diagnostics.status, "skipped");
  assert.equal(result.feedback.strictError, undefined);
  assert.equal(runtime.completedEdits[0].diagnosticFilter, undefined);
});

test("successful move chains and repeated sections format only the final identity", async (t) => {
  const { run, root, runtime, formatted, notifications } = await setup(t);
  runtime.config.lsp.enabled = true;
  runtime.config.diagnostics.inline = "off";
  await writeFile(path.join(root, "old.ts"), "one\n");
  const result = await run(patch(
    update("old.ts", "one", "two"), move("old.ts", "middle.ts", "two", "three"),
    move("middle.ts", "new.ts", "three", "four"), update("new.ts", "four", "five"),
  ));
  assert.equal(result.mutation.results.length, 4);
  assert.deepEqual(formatted, [path.join(root, "new.ts")]);
  assert.equal(runtime.completedEdits.length, 1);
  assert.equal(runtime.completedEdits[0].beforeContent, "one\n");
  assert.equal(runtime.completedEdits[0].afterContent, "FIVE\n");
  assert.equal(runtime.completedEdits[0].originalPath, path.join(root, "old.ts"));
  assert(notifications.some((item) => item.type === "renamed" && item.newFilePath === path.join(root, "new.ts")));
});

test("create-update-delete has no final edit or formatter; delete-recreate is one replacement", async (t) => {
  const { run, root, runtime, formatted } = await setup(t);
  const vanished = await run(patch(add("temp.ts"), update("temp.ts", "one", "two"), "*** Delete File: temp.ts"));
  assert.equal(vanished.mutation.outcome, "applied");
  assert.equal(formatted.length, 0);
  await writeFile(path.join(root, "a.ts"), "old\n");
  await run(patch("*** Delete File: a.ts", add("a.ts", "new")));
  assert.equal(formatted.length, 1);
  assert.equal(runtime.completedEdits.length, 1);
  assert.equal(runtime.completedEdits[0].beforeContent, "old\n");
  assert.equal(runtime.completedEdits[0].afterContent, "NEW\n");
});

test("move followed by recreation retains distinct before identities", async (t) => {
  const { run, root, runtime, notifications } = await setup(t, { lsp: {
    async diagnosticsForFileDetailed(file) { return freshError(file); },
  } });
  runtime.config.lsp.enabled = true;
  await writeFile(path.join(root, "a.ts"), "old\n");
  await run(patch(move("a.ts", "b.ts", "old", "moved"), add("a.ts", "new")));
  const a = runtime.completedEdits.find((edit) => edit.filePath.endsWith("/a.ts"));
  const b = runtime.completedEdits.find((edit) => edit.filePath.endsWith("/b.ts"));
  assert.equal(a.beforeContent, undefined);
  assert.equal(b.beforeContent, "old\n");
  assert.equal(b.originalPath, path.join(root, "a.ts"));
  assert.equal(a.diagnosticFilter.linked.length, 1, "The move must not supersede its own recreated-file token");
  assert.equal(b.diagnosticFilter.linked.length, 1);
  assert.equal(runtime.fileMutationCounter, 2);
  assert(!notifications.some((entry) => entry.type === "renamed" || entry.type === "deleted"),
    "A surviving source path must not be announced as deleted by the move");
});

test("an update through a parent alias cannot silently discard an earlier one", async (t) => {
  const { run, root, formatted, runtime } = await setup(t);
  await mkdir(path.join(root, "real"));
  await symlink("real", path.join(root, "alias"));
  await run(patch(add("real/a.ts"), update("alias/a.ts", "one", "two")));
  // The engine's virtual state remains lexical, so both sections are planned
  // from the same original. The commit's compare-and-swap refuses the second
  // instead of silently discarding the first, and nothing is formatted.
  formatted.length = 0;
  runtime.completedEdits.length = 0;
  const result = await run(patch(update("real/a.ts", "ONE", "three"), update("alias/a.ts", "ONE", "four")));
  assert.equal(result.mutation.outcome, "rolled-back");
  assert.match(result.mutation.explanation, /alias\/a\.ts changed after it was read/);
  assert.equal(await readFile(path.join(root, "real/a.ts"), "utf8"), "ONE\n");
  assert.equal(formatted.length, 0);
  assert.equal(runtime.completedEdits.length, 0);
});

test("partial patches format successful net mutations only", async (t) => {
  const { run, formatted } = await setup(t);
  const result = await run(patch(add("a.ts"), update("missing.ts", "old", "new")));
  assert.equal(result.mutation.outcome, "partial");
  assert.equal(result.feedback.formatting.status, "completed");
  assert.equal(formatted.length, 1);
});

test("rolled-back patches never run a formatter", async (t) => {
  const { run, root, formatted, runtime } = await setup(t);
  await writeFile(path.join(root, "a.ts"), "one\n");
  const result = await run(patch(update("a.ts", "one", "two"), add("b.ts")), {
    onProgress(message) {
      if (message === "2/2 commit create_file b.ts") mkdirSync(path.join(root, "b.ts"));
    },
  });
  assert.equal(result.mutation.outcome, "rolled-back");
  assert.equal(formatted.length, 0);
  assert.equal(runtime.completedEdits.length, 0);
});

test("formatter failure after a write preserves mutation and captures actual final content", async (t) => {
  const { run, runtime } = await setup(t, { format: async (file) => {
    await writeFile(file, "written-before-failure\n");
    throw new Error("formatter failed");
  } });
  const result = await run(patch(add("a.ts")));
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(result.feedback.formatting.status, "failed");
  assert.equal(runtime.completedEdits[0].afterContent, "written-before-failure\n");
  assert.match(JSON.stringify(result.feedback.content), /formatter failed/);
});

test("cancellation waits for an entered formatter, retaining applied mutation", { timeout: 3000 }, async (t) => {
  const entered = deferred(), release = deferred(), controller = new AbortController();
  const { run, root } = await setup(t, { format: async (file, content, signal) => {
    entered.resolve();
    await release.promise;
    assert.equal(signal.aborted, true);
    await writeFile(file, "settled\n");
    return { changed: true, finalContent: "settled\n", errors: ["cancelled"] };
  } });
  t.after(() => release.resolve());
  let done = false;
  const running = run(patch(add("a.ts")), { signal: controller.signal }).then((r) => { done = true; return r; });
  await entered.promise;
  controller.abort();
  await delay(20);
  assert.equal(done, false);
  release.resolve();
  const result = await running;
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(result.feedback.formatting.status, "failed");
  assert.equal(result.interruptedBy, "abort");
  assert.equal(await readFile(path.join(root, "a.ts"), "utf8"), "settled\n");
});

test("disabled, untrusted, absent and failed feedback never reject an applied patch", async (t) => {
  const { run, runtime, formatted } = await setup(t);
  runtime.config.enabled = false;
  let result = await run(patch(add("disabled.ts")));
  assert.match(result.feedback.formatting.explanation, /disabled/);
  runtime.config.enabled = true;
  runtime.projectTrusted = false;
  result = await run(patch(add("untrusted.ts")));
  assert.match(result.feedback.formatting.explanation, /not trusted/);
  result = await run(patch(add("absent.ts")), { feedback: undefined });
  assert.match(result.feedback.formatting.explanation, /unavailable/);
  result = await run(patch(add("failed.ts")), { feedback: { async begin() { throw new Error("capture failed"); } } });
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(result.feedback.diagnostics.status, "failed");
  assert.equal(formatted.length, 0);
});

test("diagnostic exceptions and strict errors remain independent of mutation", async (t) => {
  let fail = true;
  const { run, runtime } = await setup(t, { lsp: {
    async diagnosticsForFileDetailed(file) {
      if (fail) throw new Error("LSP unavailable");
      return freshError(file);
    },
  } });
  runtime.config.lsp.enabled = true;
  runtime.config.strict = true;
  let result = await run(patch(add("a.ts")));
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(result.feedback.diagnostics.status, "failed");
  fail = false;
  result = await run(patch(add("b.ts")));
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(result.feedback.diagnostics.status, "completed");
  assert.equal(result.feedback.strictError, true);
});

test("a file without a language server is skipped, never pending", async (t) => {
  const { run, runtime } = await setup(t);
  runtime.config.lsp.enabled = true;
  const result = await run(patch(add("SHA256SUMS")));
  assert.equal(result.feedback.diagnostics.status, "skipped");
  assert.match(result.feedback.diagnostics.explanation, /No language server/);
  assert.equal(runtime.delayedDiagnosticRequests.size, 0);
});

test("unavailable diagnostics are reported pending only when a read-only refresh is scheduled", async (t) => {
  const notReady = async () => {
    const now = Date.now();
    return { fresh: false, timedOut: true, requestedAt: now, completedAt: now, snapshot: { takenAt: now, byUri: new Map() } };
  };
  const { run, runtime } = await setup(t, { lsp: { diagnosticsForFileDetailed: notReady } });
  runtime.config.lsp.enabled = true;
  const result = await run(patch(add("a.ts")));
  assert.equal(result.feedback.diagnostics.status, "pending");
  assert.equal(result.feedback.diagnostics.explanation, "still checking a.ts; issues will be reported in a later message.");
  // The model reads content, not statuses: it must learn a follow-up is coming.
  assert.match(result.feedback.content.at(-1).text, /^code-feedback: diagnostics pending: still checking a\.ts; issues will be reported in a later message\.$/);
  assert.equal(result.feedback.formatting.status, "completed");
});

test("pending status names only the files still being checked", async (t) => {
  const { run, runtime } = await setup(t, { lsp: {
    async diagnosticsForFileDetailed(file) {
      if (file.endsWith("a.ts")) return freshError(file);
      const now = Date.now();
      return { fresh: false, timedOut: true, requestedAt: now, completedAt: now, snapshot: { takenAt: now, byUri: new Map() } };
    },
  } });
  runtime.config.lsp.enabled = true;
  const result = await run(patch(add("a.ts"), add("b.ts")));
  assert.equal(result.feedback.diagnostics.status, "pending");
  assert.equal(result.feedback.diagnostics.explanation, "still checking b.ts; issues will be reported in a later message.");
});

test("unknown rollback invalidates tracked diagnostics but does not format uncertain files", async (t) => {
  const { run, root, runtime, formatted, notifications } = await setup(t);
  runtime.config.lsp.enabled = true;
  const result = await run(patch(add("a.ts"), add("b.ts")), {
    onProgress(message) {
      if (message !== "2/2 commit create_file b.ts") return;
      rmSync(path.join(root, "a.ts"));
      mkdirSync(path.join(root, "a.ts"));
      mkdirSync(path.join(root, "b.ts"));
    },
  });
  assert.equal(result.mutation.outcome, "unknown");
  assert.equal(formatted.length, 0);
  assert.equal(runtime.completedEdits.length, 0);
  assert.equal(runtime.fileMutationCounter, 2);
  assert.equal(notifications.length, 2);
  assert.match(result.feedback.formatting.explanation, /unknown/);
});

test("cancellation after commit skips formatter launch without pretending to roll back", async (t) => {
  const { run, formatted, root } = await setup(t);
  const controller = new AbortController();
  const result = await run(patch(add("a.ts")), {
    signal: controller.signal,
    onProgress(message) {
      if (message === "Settling patch formatting...") controller.abort();
    },
  });
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(result.interruptedBy, "abort");
  assert.equal(formatted.length, 0);
  assert.equal(result.feedback.formatting.status, "skipped");
  assert.equal(await readFile(path.join(root, "a.ts"), "utf8"), "one\n");
});

test("a formatter that removes its target never reports stale input as final content", async (t) => {
  const { run, runtime } = await setup(t, { format: async (file, content) => {
    await rm(file);
    return { changed: false, finalContent: content, errors: ["target removed"] };
  } });
  const result = await run(patch(add("a.ts")));
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(result.feedback.formatting.status, "failed");
  assert.equal(runtime.completedEdits[0].afterContent, undefined);
  assert.equal(runtime.completedEdits[0].skippedReason, "final file unavailable");
});

test("language-server notification failure does not prevent formatting", async (t) => {
  const { run, runtime, root } = await setup(t, { lsp: {
    notifyFileMutations() { throw new Error("notification failed"); },
  } });
  runtime.config.lsp.enabled = true;
  const result = await run(patch(add("a.ts")));
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(result.feedback.formatting.status, "completed");
  assert.equal(result.feedback.diagnostics.status, "failed");
  assert.equal(await readFile(path.join(root, "a.ts"), "utf8"), "ONE\n");
});

test("earlier diagnostics are rechecked after a later file refresh yields", async (t) => {
  let root;
  const fixture = await setup(t, { lsp: {
    async diagnosticsForFileDetailed(file) {
      if (file.endsWith("/b.ts")) await writeFile(path.join(root, "a.ts"), "external\n");
      return freshError(file);
    },
  } });
  root = fixture.root;
  fixture.runtime.config.lsp.enabled = true;
  fixture.runtime.config.strict = true;
  await fixture.run(patch(add("a.ts"), add("b.ts")));
  const a = fixture.runtime.completedEdits.find((edit) => edit.filePath.endsWith("/a.ts"));
  const b = fixture.runtime.completedEdits.find((edit) => edit.filePath.endsWith("/b.ts"));
  assert.equal(a.diagnosticFilter, undefined);
  assert.equal(b.diagnosticFilter.linked.length, 1);
});

test("cold patch feedback includes diagnostics from the first server launch", async (t) => {
  const { root, runtime } = await setup(t);
  runtime.config.lsp.enabled = true;
  runtime.config.autoFormat = false;
  runtime.config.diagnostics.inlineTimeoutMs = 25;
  runtime.config.diagnostics.coldStartTimeoutMs = 1500;
  const lsp = createLspService({
    projectRoot: root,
    idleTimeoutMs: 0,
    serverOverrides: {
      typescript: {
        command: "node",
        args: [fileURLToPath(new URL("../fixtures/fake-lsp-server.mjs", import.meta.url)), "cold", "COLD", "1", "", "initialize-delay-150"],
      },
    },
  });
  try {
    const result = await executePatchOperation({
      cwd: root,
      input: patch(add("a.ts"), add("b.ts")),
      feedback: createPatchFeedbackParticipant(runtime, lsp, {}),
    });
    assert.equal(result.feedback.diagnostics.status, "completed");
    assert.equal(result.feedback.details.piCodeFeedback.edits.length, 2);
    assert(runtime.completedEdits.every((edit) => edit.diagnosticFilter.linked.length === 1));
    assert.equal(runtime.delayedDiagnosticRequests.size, 0);
    assert.equal(lsp.diagnosticTimeoutMs([path.join(root, "c.ts")], 25, 1500), 25);
  } finally {
    await lsp.shutdownAll();
  }
});

test("Rust off keeps patch formatting without prewarming or queueing diagnostics", async (t) => {
  const { root, runtime, formatted, run } = await setup(t);
  const service = createLspService({
    projectRoot: root, idleTimeoutMs: 0,
    serverOverrides: { rust: { command: "/usr/bin/false" } },
  });
  t.after(() => service.shutdownAll());
  runtime.config.lsp.enabled = true;
  await service.setRustMode("off");
  await writeFile(path.join(root, "lib.rs"), "old\n");
  const result = await run(patch(update("lib.rs", "old", "new")), {
    feedback: createPatchFeedbackParticipant(runtime, service, {
      async formatFile(file, content) {
        formatted.push(file);
        return { changed: false, finalContent: content, errors: [], formatterName: "test" };
      },
    }),
  });
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(formatted.length, 1);
  assert.equal(service.getStatus().clientResources.starts, 0);
  assert.equal(service.getStatus().clients.length, 0);
  assert.equal(result.feedback.diagnostics.status, "skipped");
  assert.equal(runtime.delayedDiagnosticRequests.size, 0);
});

for (const declared of [false, true]) {
  test(`pending Rust diagnostics never show pre-edit compiler errors (${declared ? "Bash bridge plus declared files" : "native patch"})`, async (t) => {
    const { root, runtime } = await setup(t);
    const command = path.join(root, "rust-analyzer");
    const file = path.join(root, "lib.rs");
    await symlink("/usr/bin/node", command);
    await writeFile(file, "old\n");
    runtime.config.lsp.enabled = true;
    runtime.config.autoFormat = false;
    runtime.config.strict = true;
    runtime.config.diagnostics.timeoutMs = 30;
    runtime.config.diagnostics.inlineTimeoutMs = 30;
    const lsp = createLspService({
      projectRoot: root, idleTimeoutMs: 0,
      serverOverrides: { rust: {
        command,
        args: [fileURLToPath(new URL("../fixtures/fake-lsp-server.mjs", import.meta.url)), "rustc", "E0061", "1", "", "rust-check"],
      } },
    });
    try {
      const before = await lsp.diagnosticsForFileDetailed(file, "old\n", { timeoutMs: 1500, settleMs: 0 });
      assert.equal(before.fresh, true);
      assert.equal([...before.snapshot.byUri.values()].flat().length, 1);
      const participant = createPatchFeedbackParticipant(runtime, lsp, {});
      const run = (lease) => executePatchOperation({
        cwd: root, input: patch(update("lib.rs", "old", "fixed")), feedback: participant, lease,
      });
      const result = declared
        ? (await observeDeclaredFiles({
          cwd: root, declared: { files: ["lib.rs"], format: false }, operationId: "bash:files",
          feedback: participant, started() {},
        }, run)).operation
        : await run();
      assert.equal(result.mutation.outcome, "applied");
      assert.equal(result.feedback.diagnostics.status, "pending");
      assert.equal(result.feedback.strictError, undefined);
      assert.doesNotMatch(JSON.stringify(result.feedback.content ?? []), /E0061|rustc diagnostic/);
      const deadline = Date.now() + 2000;
      while (runtime.delayedDiagnosticRequests.size && Date.now() < deadline) await delay(10);
      assert.equal(runtime.delayedDiagnosticRequests.size, 0);
      assert.equal(runtime.completedEdits.at(-1).diagnosticFilter?.linked.length, 0,
        "the delayed pass observes the completed clean check");
    } finally {
      cancelDelayedDiagnostics(runtime);
      await lsp.shutdownAll();
    }
  });
}

test("a multi-file patch shares one cold-start budget", async (t) => {
  const calls = [];
  const { run, runtime } = await setup(t, { lsp: {
    diagnosticTimeoutMs(files, warm, cold) {
      assert.equal(files.length, 2);
      assert.equal(warm, 1);
      assert.equal(cold, 10);
      return cold;
    },
    async diagnosticsForFileDetailed(file, _content, options) {
      calls.push(options.timeoutMs);
      if (calls.length === 1) await delay(40);
      return freshError(file);
    },
  } });
  runtime.config.lsp.enabled = true;
  runtime.config.diagnostics.inlineTimeoutMs = 1;
  runtime.config.diagnostics.coldStartTimeoutMs = 10;
  const result = await run(patch(add("a.ts"), add("b.ts")));
  assert(calls[0] > 1 && calls[0] <= 10);
  assert(calls[1] >= runtime.config.diagnostics.timeoutMs, "later files use delayed feedback once the shared budget is exhausted");
  assert.notEqual(result.feedback.diagnostics.status, "failed");
});

test("a multi-file patch shares one inline diagnostic budget", async (t) => {
  const calls = [];
  const { run, runtime } = await setup(t, { lsp: {
    async diagnosticsForFileDetailed(file, _content, options) {
      calls.push({ file, timeoutMs: options.timeoutMs });
      // Exceed the first short inline budget. Subsequent requests should only
      // be delayed refreshes, not a fresh full inline budget per file.
      if (calls.length === 1) await delay(40);
      return freshError(file);
    },
  } });
  runtime.config.lsp.enabled = true;
  runtime.config.diagnostics.inlineTimeoutMs = 10;
  const result = await run(patch(add("a.ts"), add("b.ts")));
  assert(calls[0].timeoutMs <= 10);
  assert(calls[1].timeoutMs >= runtime.config.diagnostics.timeoutMs);
  assert.notEqual(result.feedback.diagnostics.status, "failed");
});

function freshError(file) {
  const now = Date.now();
  const uri = pathToFileURL(file).href;
  return {
    fresh: true, timedOut: false, requestedAt: now, completedAt: now,
    snapshot: { takenAt: now, byUri: new Map([[uri, [{
      uri, severity: "error", message: "type mismatch", source: "test",
      range: { start: { line: 1, character: 1 }, end: { line: 1, character: 4 } },
    }]]]) },
  };
}

test("a Bash command's changes read before-states from snapshots; format: false never formats", async (t) => {
  const { root, runtime, formatted, notifications, participant } = await setup(t);
  runtime.config.lsp.enabled = true;
  const snapshots = await mkdtemp(path.join(os.tmpdir(), "pi-patch-feedback-snapshots-"));
  t.after(() => rm(snapshots, { recursive: true, force: true }));
  // The command already ran: a.ts changed, b.ts is new, c.ts is gone.
  await writeFile(path.join(root, "a.ts"), "changed\n");
  await writeFile(path.join(root, "b.ts"), "created\n");
  await writeFile(path.join(snapshots, "a"), "before\n");
  await writeFile(path.join(snapshots, "c"), "deleted\n");
  const tasks = [
    { index: 0, type: "update_file", path: path.join(root, "a.ts"), snapshotPath: path.join(snapshots, "a") },
    { index: 1, type: "create_file", path: path.join(root, "b.ts"), snapshotPath: null },
    { index: 2, type: "delete_file", path: path.join(root, "c.ts"), snapshotPath: path.join(snapshots, "c") },
  ];
  const mutation = { outcome: "applied", results: tasks.map(({ type, path: file }) => ({ type, path: file, status: "completed" })) };
  const exact = await participant.begin({ operationId: "bash-1", tool: "bash", format: false, cwd: root, tasks });
  const result = await exact.afterMutation(mutation);
  assert.deepEqual(formatted, []);
  assert.equal(result.formatting.status, "skipped");
  assert.match(result.formatting.explanation, /format: false/);
  assert.equal(await readFile(path.join(root, "a.ts"), "utf8"), "changed\n", "bytes stay exactly as the command wrote them");
  const [a, b] = runtime.completedEdits;
  assert.equal(a.toolName, "bash");
  assert.equal(a.beforeContent, "before\n");
  assert.equal(a.afterContent, "changed\n");
  assert.equal(b.beforeContent, undefined);
  assert.deepEqual(notifications.map(({ type, filePath }) => [type, path.basename(filePath)]),
    [["changed", "a.ts"], ["created", "b.ts"], ["deleted", "c.ts"]]);
  await exact.diagnose();

  const formatting = await participant.begin({ operationId: "bash-2", tool: "bash", cwd: root, tasks: tasks.slice(0, 1) });
  assert.equal((await formatting.afterMutation({ ...mutation, results: mutation.results.slice(0, 1) })).formatting.status, "completed");
  assert.deepEqual(formatted, [path.join(root, "a.ts")]);
  assert.equal(await readFile(path.join(root, "a.ts"), "utf8"), "CHANGED\n");
  await formatting.diagnose();
});
