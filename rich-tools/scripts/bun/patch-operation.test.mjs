import assert from "node:assert/strict";
import { mkdirSync, unlinkSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { withMutationQueues } from "../../src/apply.ts";
import { executePatchOperation } from "../../src/patch-operation.ts";
import { patchToolResult } from "../../src/patch-tool-result.ts";

const patch = (...sections) => `*** Begin Patch\n${sections.join("\n")}\n*** End Patch\n`;
const add = (name, text = name) => `*** Add File: ${name}\n+${text}`;
const update = (name, before, after) => `*** Update File: ${name}\n@@\n-${before}\n+${after}`;
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "patch-operation-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("operation rejects invalid arguments without a tool envelope or mutations", async (t) => {
  const cwd = await tempDir(t);
  for (const input of [undefined, null, {}, { patch: 42 }, { patch: "not a patch" }]) {
    const result = await executePatchOperation({ input, cwd });
    assert.equal(result.mutation.outcome, "rejected");
    assert.deepEqual(result.mutation.results, []);
    assert(result.mutation.explanation);
    assert.equal(result.feedback.formatting.status, "skipped");
    assert.equal(result.feedback.diagnostics.status, "skipped");
  }
  const result = await executePatchOperation({ input: { patch: patch(add("a")) }, cwd: "." });
  assert.equal(result.mutation.outcome, "rejected");
  assert.match(result.mutation.explanation, /absolute execution cwd/);
  assert.deepEqual(await readdir(cwd), []);
});

test("operation preserves parser repairs and historical argument preparation", async (t) => {
  const cwd = await tempDir(t);
  const result = await executePatchOperation({
    input: { patchText: "*** Begin Patch\n*** Add File: a\n+hello\n" }, cwd,
  });
  assert.equal(result.mutation.outcome, "applied");
  assert.match(result.warnings.join("\n"), /added missing/);
  assert.equal(await readFile(join(cwd, "a"), "utf8"), "hello\n");

  const historical = await executePatchOperation({
    input: { operations: [{ type: "update_file", path: "a", diff: "@@\n-hello\n+world" }] }, cwd,
  });
  assert.equal(historical.mutation.outcome, "applied");
  assert.equal(await readFile(join(cwd, "a"), "utf8"), "world\n");
});

test("operation preserves fuzzy matching, BOM, line endings, and move semantics", async (t) => {
  const cwd = await tempDir(t);
  await writeFile(join(cwd, "old"), "\ufeffa  \r\nb\r\n");
  const result = await executePatchOperation({
    input: patch("*** Update File: old\n*** Move to: nested/new\n@@\n a\n-b\n+B"), cwd,
  });
  assert.equal(result.mutation.outcome, "applied");
  assert(result.fuzz > 0);
  assert.match(result.warnings.join("\n"), /trailing whitespace/);
  assert.equal(result.mutation.results[0].path, "nested/new");
  assert.equal(await readFile(join(cwd, "nested/new"), "utf8"), "\ufeffa  \r\nB\r\n");
  await assert.rejects(readFile(join(cwd, "old")), { code: "ENOENT" });
});

test("partial and rejected outcomes retain every operation index", async (t) => {
  const cwd = await tempDir(t);
  const result = await executePatchOperation({
    input: patch(add("created"), update("missing", "old", "new")), cwd,
  });
  assert.equal(result.mutation.outcome, "partial");
  assert.deepEqual(result.mutation.results.map((r) => r.status), ["completed", "failed"]);
  assert.match(patchToolResult(result).content[0].text, /^Patch partially applied:/);
  const rejected = await executePatchOperation({
    input: patch(update("missing", "old", "new"), update("also-missing", "old", "new")), cwd,
  });
  assert.equal(rejected.mutation.outcome, "rejected");
  assert.deepEqual(rejected.mutation.results.map((r) => r.status), ["failed", "failed"]);
});

test("dependent sections observe prior virtual changes", async (t) => {
  const cwd = await tempDir(t);
  const result = await executePatchOperation({
    input: patch(add("a", "one"), update("a", "one", "two"),
      "*** Update File: a\n*** Move to: b\n@@\n-two\n+three",
      update("b", "three", "four")), cwd,
  });
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(result.mutation.results.length, 4);
  assert.equal(await readFile(join(cwd, "b"), "utf8"), "four\n");
  await assert.rejects(readFile(join(cwd, "a")), { code: "ENOENT" });
});

test("aborted preparation and preflight never enter commit", async (t) => {
  const cwd = await tempDir(t);
  const before = new AbortController();
  before.abort();
  const early = await executePatchOperation({ input: patch(add("a")), cwd, signal: before.signal });
  assert.equal(early.mutation.outcome, "rejected");
  assert.equal(early.interruptedBy, "abort");
  const controller = new AbortController();
  const result = await executePatchOperation({
    input: patch(add("a"), add("b")), cwd, signal: controller.signal,
    onProgress(message) {
      if (message === "2/2 preflight create_file b") controller.abort();
    },
  });
  assert.equal(result.mutation.outcome, "rejected");
  assert.equal(result.interruptedBy, "abort");
  assert.deepEqual(result.mutation.results.map((r) => r.status), ["failed", "failed"]);
  assert.deepEqual(await readdir(cwd), []);
});

test("abort from commit progress is checked before the first write", async (t) => {
  const cwd = await tempDir(t);
  const controller = new AbortController();
  const result = await executePatchOperation({
    input: patch(add("a")), cwd, signal: controller.signal,
    onProgress(message) {
      if (message === "1/1 commit create_file a") controller.abort();
    },
  });
  assert.equal(result.mutation.outcome, "rejected");
  assert.equal(result.interruptedBy, "abort");
  assert.deepEqual(await readdir(cwd), []);
});

test("abort between commits drains rollback and reports rolled-back", async (t) => {
  const cwd = await tempDir(t);
  const controller = new AbortController();
  const result = await executePatchOperation({
    input: patch(add("a"), add("nested/b")), cwd, signal: controller.signal,
    onProgress(message) {
      if (message === "2/2 commit create_file nested/b") controller.abort();
    },
  });
  assert.equal(result.mutation.outcome, "rolled-back");
  assert.equal(result.interruptedBy, "abort");
  assert.deepEqual(result.mutation.results.map((r) => r.status), ["failed", "failed"]);
  assert.deepEqual(await readdir(cwd), []);
});

test("commit failure retains structured rollback results", async (t) => {
  const cwd = await tempDir(t);
  await writeFile(join(cwd, "a"), "old\n");
  const result = await executePatchOperation({
    input: patch(update("a", "old", "new"), add("b")), cwd,
    onProgress(message) {
      if (message === "2/2 commit create_file b") mkdirSync(join(cwd, "b"));
    },
  });
  assert.equal(result.mutation.outcome, "rolled-back");
  assert.equal(await readFile(join(cwd, "a"), "utf8"), "old\n");
  assert.equal(result.mutation.results.length, 2);
  assert.match(result.mutation.explanation, /Rolled back/);
});

test("incomplete rollback is unknown, never a rejected or successful patch", async (t) => {
  const cwd = await tempDir(t);
  const result = await executePatchOperation({
    input: patch(add("a"), add("b")), cwd,
    onProgress(message) {
      if (message !== "2/2 commit create_file b") return;
      // Simulate external filesystem changes that prevent journal rollback.
      unlinkSync(join(cwd, "a"));
      mkdirSync(join(cwd, "a"));
      mkdirSync(join(cwd, "b"));
    },
  });
  assert.equal(result.mutation.outcome, "unknown");
  assert.match(result.mutation.explanation, /rollback was incomplete/);
  assert.equal(result.mutation.results.length, 2);
  const native = patchToolResult(result);
  assert.match(native.content[0].text, /^Patch state is unknown/);
  assert.doesNotMatch(native.content[0].text, /Patch was not applied/);
  assert.equal(native.details.mutation.outcome, "unknown");
});

test("throwing progress observers cannot discard successful mutations", async (t) => {
  const cwd = await tempDir(t);
  let calls = 0;
  const result = await executePatchOperation({
    input: patch(add("a")), cwd,
    onProgress() { calls++; throw new Error("display unavailable"); },
  });
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(calls, 1);
  assert.match(result.warnings.join("\n"), /display unavailable/);
  assert.equal(await readFile(join(cwd, "a"), "utf8"), "a\n");
});

test("queues deduplicate existing and missing-file aliases before locking", { timeout: 2000 }, async (t) => {
  const cwd = await tempDir(t);
  await mkdir(join(cwd, "real"));
  await symlink("real", join(cwd, "alias"));
  await writeFile(join(cwd, "real/existing"), "old");
  for (const name of ["existing", "missing/child"]) {
    let calls = 0;
    await withMutationQueues([
      join(cwd, "alias", name), join(cwd, "real", name), join(cwd, "real", name),
    ], async () => { calls++; });
    assert.equal(calls, 1);
  }
});

test("inverted aliases and reversed multi-file requests serialize without deadlock", { timeout: 2000 }, async (t) => {
  const cwd = await tempDir(t);
  await writeFile(join(cwd, "b"), "");
  await writeFile(join(cwd, "y"), "");
  await symlink("y", join(cwd, "a"));
  await symlink("b", join(cwd, "z"));
  let inside = 0;
  const mutation = async () => {
    assert.equal(inside++, 0);
    await delay(10);
    assert.equal(--inside, 0);
  };
  await Promise.all([
    withMutationQueues([join(cwd, "a"), join(cwd, "z")], mutation),
    withMutationQueues([join(cwd, "y"), join(cwd, "b")], mutation),
  ]);
});

test("abandoned queue admission never executes later and does not poison the queue", { timeout: 2000 }, async (t) => {
  const cwd = await tempDir(t);
  const file = join(cwd, "a");
  const entered = deferred(), release = deferred();
  const holder = withMutationQueues([file], async () => { entered.resolve(); await release.promise; });
  t.after(() => release.resolve());
  await entered.promise;
  const controller = new AbortController();
  const queued = executePatchOperation({ input: patch(add("a")), cwd, signal: controller.signal });
  await delay(20);
  controller.abort();
  const result = await queued;
  assert.equal(result.mutation.outcome, "rejected");
  assert.equal(result.interruptedBy, "abort");
  release.resolve();
  await holder;
  await withMutationQueues([file], async () => {
    assert.deepEqual(await readdir(cwd), []);
  });
  const next = await executePatchOperation({ input: patch(add("a")), cwd });
  assert.equal(next.mutation.outcome, "applied");
});

test("cancellation drains an entered mutation instead of releasing locks early", { timeout: 2000 }, async (t) => {
  const cwd = await tempDir(t);
  const entered = deferred(), release = deferred();
  const controller = new AbortController();
  let settled = false;
  const running = withMutationQueues([join(cwd, "a")], async () => {
    entered.resolve();
    await release.promise;
    return "settled";
  }, controller.signal).then((result) => { settled = true; return result; });
  t.after(() => release.resolve());
  await entered.promise;
  controller.abort();
  await delay(10);
  assert.equal(settled, false);
  release.resolve();
  assert.equal(await running, "settled");
});

test("cancelled multi-path admission releases earlier locks before later owners settle", { timeout: 2000 }, async (t) => {
  const cwd = await tempDir(t);
  const a = join(cwd, "a"), b = join(cwd, "b");
  const entered = deferred(), release = deferred();
  const owner = withMutationQueues([b], async () => { entered.resolve(); await release.promise; });
  t.after(() => release.resolve());
  await entered.promise;
  const controller = new AbortController();
  let ran = false;
  const queued = withMutationQueues([a, b], async () => { ran = true; }, controller.signal);
  await delay(20);
  controller.abort();
  await assert.rejects(queued, /Aborted/);
  // This must succeed while B's owner is still running.
  await withMutationQueues([a], async () => {});
  release.resolve();
  await owner;
  await withMutationQueues([b], async () => {});
  assert.equal(ran, false);
});

test("a throwing queue owner releases its locks", { timeout: 2000 }, async (t) => {
  const cwd = await tempDir(t);
  const paths = [join(cwd, "a"), join(cwd, "b")];
  await assert.rejects(withMutationQueues(paths, async () => { throw new Error("failure"); }), /failure/);
  assert.equal(await withMutationQueues(paths.toReversed(), async () => "ok"), "ok");
});

test("disjoint mutation windows can run concurrently", { timeout: 2000 }, async (t) => {
  const cwd = await tempDir(t);
  const bothEntered = deferred();
  let entered = 0;
  await Promise.all(["a", "b"].map((name) => withMutationQueues([join(cwd, name)], async () => {
    if (++entered === 2) bothEntered.resolve();
    await bothEntered.promise;
  })));
  assert.equal(entered, 2);
});

test("concurrent patches through parent aliases cannot both create the same file", { timeout: 2000 }, async (t) => {
  const cwd = await tempDir(t);
  await mkdir(join(cwd, "real"));
  await symlink("real", join(cwd, "alias"));
  const results = await Promise.all(["alias", "real"].map((directory) =>
    executePatchOperation({ input: patch(add(`${directory}/a`)), cwd })));
  assert.deepEqual(results.map((result) => result.mutation.outcome).sort(), ["applied", "rejected"]);
});
