// Bash `files`: declared-files observation. Runs under Pi's embedded Bun
// (`BUN_BE_BUN=1 pi test`) because native edits commit through bun:ffi.
// Reflink cases use a workspace under ~/.cache (btrfs on this machine);
// fallback cases use /tmp (tmpfs), where every snapshot is a plain copy.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { declaredFiles, expandDeclared, observeDeclaredFiles, MAX_DECLARED_FILES } from "../../src/declared-files.ts";
import { withMutationQueues } from "../../src/apply.ts";
import { executeEditOperation } from "../../src/edit-operation.ts";
import { buildPatchReceipt, readPatchReceipt, MAX_INVOCATION_EVIDENCE_BYTES } from "../../src/patch-bridge/records.ts";
import { renderPatchRecord } from "../../src/patch-bridge/render.ts";
import { registerPatchBridge } from "../../src/patch-bridge/extension.ts";
import { PATCH_FEEDBACK_EVENT } from "../../src/patch-feedback.ts";

const BTRFS = path.join(os.homedir(), ".cache", "pi-declared-files-test");
const theme = { fg: (_color, text) => text, bold: (text) => text };
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { resolve, promise };
};

async function workspace(t, base = BTRFS) {
  await fs.mkdir(base, { recursive: true });
  const cwd = await fs.mkdtemp(path.join(base, "w-"));
  // Snapshots live outside the workspace, on the same filesystem as ~/.cache.
  const cache = await fs.mkdtemp(path.join(BTRFS + "-cache-"));
  const previous = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cache;
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
    await fs.rm(cwd, { recursive: true, force: true });
    await fs.rm(cache, { recursive: true, force: true });
  });
  const write = async (file, content) => {
    await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
    await fs.writeFile(path.join(cwd, file), content);
  };
  const read = (file) => fs.readFile(path.join(cwd, file), "utf8");
  const stashes = async () => (await fs.readdir(path.join(cache, "pi", "bash-files")).catch(() => []));
  return { cwd, cache, write, read, stashes };
}

const observe = (cwd, files, run, extra = {}) => observeDeclaredFiles({
  cwd, declared: { files, format: true }, operationId: "call:files", started() {}, ...extra,
}, run);
const byPath = (cwd, entries) => Object.fromEntries(entries.map((entry) => [path.relative(cwd, entry.path), entry]));

test("declaration parameters: none or empty is plain Bash; invalid input is refused", () => {
  assert.equal(declaredFiles({ command: "true" }), undefined);
  assert.equal(declaredFiles({ command: "true", files: [] }), undefined);
  assert.equal(declaredFiles({ command: "true", format: false }), undefined);
  assert.deepEqual(declaredFiles({ files: ["a"] }), { files: ["a"], format: true });
  assert.deepEqual(declaredFiles({ files: ["a"], format: false }), { files: ["a"], format: false });
  for (const bad of [{ files: "a" }, { files: [""] }, { files: [1] }, { files: ["a\0b"] },
    { files: Array(65).fill("a") }, { files: ["a"], format: "no" }]) {
    assert.throws(() => declaredFiles(bad), /files must|format must/);
  }
});

test("expansion: rg globs follow .gitignore and include hidden files; literals are taken as given", async (t) => {
  const { cwd, write } = await workspace(t, "/tmp");
  execFileSync("git", ["init", "-q"], { cwd });
  await write(".gitignore", "target/\n");
  for (const file of ["src/a.rs", "src/deep/b.rs", "src/c.py", "target/gen.rs", ".github/ci.yml", "top.rs", ".hidden.rs"]) {
    await write(file, "x\n");
  }
  const expand = async (entries) => (await expandDeclared(cwd, entries)).map((file) => path.relative(cwd, file));
  assert.deepEqual(await expand(["src/**/*.rs"]), ["src/a.rs", "src/deep/b.rs"]);
  assert.deepEqual(await expand(["**/*.rs", "!src/deep/**"]), [".hidden.rs", "src/a.rs", "top.rs"]);
  assert.deepEqual(await expand([".github/**"]), [".github/ci.yml"]);
  assert(!(await expand(["**"])).some((file) => file.startsWith(".git/")), ".git is never declared");
  // Literal paths: ignored files are taken as given, a directory means its
  // non-ignored files, and a missing path is a file the command may create.
  assert.deepEqual(await expand(["target/gen.rs", "src", "new/file.rs"]),
    ["new/file.rs", "src/a.rs", "src/c.py", "src/deep/b.rs", "target/gen.rs"]);
  await assert.rejects(expandDeclared(cwd, ["../**/*.rs"]), /inside the working directory/);
  await assert.rejects(expandDeclared(cwd, ["/tmp/**"]), /inside the working directory/);
  await assert.rejects(expandDeclared(cwd, ["!src/**"]), /needs another glob/);
  await fs.mkdir(path.join(cwd, "many"));
  await Promise.all(Array.from({ length: MAX_DECLARED_FILES + 1 }, (_, i) => fs.writeFile(path.join(cwd, "many", `${i}.txt`), "")));
  await assert.rejects(expandDeclared(cwd, ["many/*.txt"]), /more than 2000 files/);
  await assert.rejects(expandDeclared(cwd, ["many"]), /more than 2000 files/);
});

test("net changes: in place, rename into place, create, delete, rename, symlink and binary; nothing else", async (t) => {
  const { cwd, cache, write, read, stashes } = await workspace(t);
  await write("inplace.txt", "one\n");
  await write("sed.txt", "alpha\nbeta\n");
  await write("same.txt", "same\n");
  await write("gone.txt", "bye\n");
  await write("old-name.txt", "moved\n");
  await write("big.bin", Buffer.alloc(1024 * 1024, 1));
  await write("small.bin", Buffer.from([0, 1, 2]));
  await write("undeclared.md", "outside\n");
  await fs.symlink("same.txt", path.join(cwd, "link"));
  let shared;
  const { command, operation, matched } = await observe(cwd, ["*.txt", "*.bin", "link"], async () => {
    // Snapshots are reflinks: they share every extent with the original.
    const [stash] = await fs.readdir(path.join(cache, "pi", "bash-files"));
    const directory = path.join(cache, "pi", "bash-files", stash);
    for (const name of await fs.readdir(directory)) {
      const stat = await fs.lstat(path.join(directory, name));
      if (stat.isFile() && stat.size === 1024 * 1024) {
        shared = /\bshared\b/.test(execFileSync("filefrag", ["-v", path.join(directory, name)], { encoding: "utf8" }));
      }
    }
    const fd = await fs.open(path.join(cwd, "inplace.txt"), "r+");
    await fd.write("ONE", 0);
    await fd.close();
    execFileSync("sed", ["-i", "s/beta/gamma/", "sed.txt"], { cwd });
    await fs.writeFile(path.join(cwd, "same.tmp"), "same\n");
    await fs.rename(path.join(cwd, "same.tmp"), path.join(cwd, "same.txt")); // new inode, same bytes
    await fs.rm(path.join(cwd, "gone.txt"));
    await fs.rename(path.join(cwd, "old-name.txt"), path.join(cwd, "new-name.txt"));
    await fs.writeFile(path.join(cwd, "big.bin"), Buffer.alloc(1024 * 1024, 2));
    await fs.writeFile(path.join(cwd, "small.bin"), Buffer.from([0, 1, 3]));
    await fs.rm(path.join(cwd, "link"));
    await fs.symlink("inplace.txt", path.join(cwd, "link"));
    await fs.writeFile(path.join(cwd, "undeclared.md"), "changed but not declared\n");
    return "done";
  });
  assert.deepEqual(command, { status: "fulfilled", value: "done" });
  assert(shared, "the 1 MiB snapshot is a reflink");
  assert.equal(matched, 9);
  assert.equal(operation.mutation.outcome, "applied");
  const results = byPath(cwd, operation.mutation.results);
  assert.deepEqual(Object.keys(results).sort(),
    ["big.bin", "gone.txt", "inplace.txt", "link", "new-name.txt", "old-name.txt", "sed.txt", "small.bin"]);
  assert.equal(results["new-name.txt"].type, "create_file");
  assert.equal(results["old-name.txt"].type, "delete_file");
  assert.equal(results["gone.txt"].type, "delete_file");
  const preview = byPath(cwd, operation.preview.results);
  assert.match(preview["inplace.txt"].change.unifiedDiff, /-one\n\+ONE/);
  assert.match(preview["sed.txt"].change.unifiedDiff, /-beta\n\+gamma/);
  assert.equal(preview["new-name.txt"].change.content, "moved\n");
  assert.equal(preview["gone.txt"].change.content, "bye\n");
  const omitted = Object.fromEntries(operation.preview.omitted.map(({ path: file, reason }) => [path.relative(cwd, file), reason]));
  assert.match(omitted["big.bin"], /^snapshot size limit · 1\.0 MiB sha256:[0-9a-f]{12} → 1\.0 MiB sha256:[0-9a-f]{12}$/);
  assert.match(omitted["small.bin"], /^binary content · 3 B sha256:[0-9a-f]{12} → 3 B sha256:[0-9a-f]{12}$/);
  assert.match(omitted.link, /symlink to same\.txt → symlink to inplace\.txt/);
  assert.equal(await read("undeclared.md"), "changed but not declared\n");
  assert.deepEqual(await stashes(), [], "the snapshot is removed");
});

test("a declared path absent before and after is named as a likely wrong path", async (t) => {
  const { cwd, write } = await workspace(t, "/tmp");
  await write("real.txt", "one\n");
  const { operation } = await observe(cwd, ["real.txt", "src/typo.ts", "created.txt"], async () => {
    await fs.writeFile(path.join(cwd, "created.txt"), "new\n");
  });
  assert.equal(operation.mutation.outcome, "applied");
  assert.deepEqual(operation.mutation.results.map((entry) => path.relative(cwd, entry.path)), ["created.txt"]);
  assert.deepEqual(operation.warnings, [
    `Warning: 1 declared path existed neither before nor after the command (declared paths are relative to ${cwd}): src/typo.ts`,
  ]);
});

test("off btrfs, snapshots are plain copies; over the copy limit a change is stated without content", async (t) => {
  const { cwd, write } = await workspace(t, "/tmp");
  await write("small.txt", "small\n");
  await write("huge.txt", "x".repeat(17 * 1024 * 1024));
  const { operation } = await observe(cwd, ["small.txt", "huge.txt"], async () => {
    await fs.writeFile(path.join(cwd, "small.txt"), "SMALL\n");
    await fs.appendFile(path.join(cwd, "huge.txt"), "y");
  });
  assert.equal(operation.mutation.outcome, "applied");
  assert.match(operation.preview.results[0].change.unifiedDiff, /-small\n\+SMALL/);
  assert.equal(operation.preview.omitted.length, 1);
  assert.match(operation.preview.omitted[0].reason, /before content not kept: over the snapshot copy limit.* now 17\.0 MiB/);
});

test("feedback: one batch with snapshot before-states and the format flag, diagnosed after the queues are released", async (t) => {
  const { cwd, write, read } = await workspace(t);
  await write("a.txt", "a\n");
  await write("b.txt", "b\n");
  const events = [];
  let context;
  const feedback = {
    async begin(value) {
      context = value;
      // The participant reads before-states from the snapshots, never the edited files.
      events.push(...await Promise.all(value.tasks.map(async (task) =>
        `before ${path.basename(task.path)}=${task.snapshotPath === null ? "absent" : JSON.stringify(await fs.readFile(task.snapshotPath, "utf8"))}`)));
      return {
        async afterMutation(mutation) {
          events.push(`after ${mutation.outcome} ${mutation.results.length}`);
          await fs.writeFile(path.join(cwd, "a.txt"), "A FORMATTED\n");
          return { formatting: { status: "completed" }, diagnostics: { status: "skipped" } };
        },
        async diagnose() {
          // Queues are free again: a native edit could enter now.
          await withMutationQueues([path.join(cwd, "a.txt")], async () => events.push("queue free"));
          return { formatting: { status: "completed" }, diagnostics: { status: "completed" }, content: [{ type: "text", text: "1 error" }] };
        },
      };
    },
  };
  const { operation } = await observe(cwd, ["*.txt"], async () => {
    await fs.writeFile(path.join(cwd, "a.txt"), "a changed\n");
    await fs.writeFile(path.join(cwd, "c.txt"), "new\n");
  }, { feedback, declared: { files: ["*.txt"], format: false } });
  assert.equal(context.tool, "bash");
  assert.equal(context.format, false);
  assert.deepEqual(context.tasks.map((task) => [path.basename(task.path), task.type]), [["a.txt", "update_file"], ["c.txt", "create_file"]]);
  assert.deepEqual(events, ['before a.txt="a\\n"', "before c.txt=absent", "after applied 2", "queue free"]);
  assert.equal(operation.feedback.diagnostics.status, "completed");
  assert.equal(operation.feedback.content[0].text, "1 error");
  // The preview runs after formatting: before → final.
  assert.match(byPath(cwd, operation.preview.results)["a.txt"].change.unifiedDiff, /-a\n\+A FORMATTED/);
  assert.equal(await read("a.txt"), "A FORMATTED\n");
});

test("failed and aborted commands still report their changes; the abort reaches feedback", async (t) => {
  const { cwd, write } = await workspace(t);
  await write("a.txt", "a\n");
  const failed = await observe(cwd, ["a.txt"], async () => {
    await fs.writeFile(path.join(cwd, "a.txt"), "half written\n");
    throw new Error("Command exited with code 3");
  });
  assert.equal(failed.command.status, "rejected");
  assert.equal(failed.operation.mutation.results.length, 1);
  const controller = new AbortController();
  let seen;
  const aborted = await observe(cwd, ["a.txt"], async () => {
    await fs.writeFile(path.join(cwd, "a.txt"), "aborted\n");
    controller.abort();
    throw new Error("Command aborted");
  }, {
    signal: controller.signal,
    feedback: { async begin(context) {
      seen = context.signal.aborted;
      return {
        async afterMutation() { return { formatting: { status: "skipped" }, diagnostics: { status: "skipped" } }; },
        async diagnose() { return { formatting: { status: "skipped" }, diagnostics: { status: "skipped" } }; },
      };
    } },
  });
  assert.equal(seen, true);
  assert.equal(aborted.operation.interruptedBy, "abort");
  assert.match(aborted.operation.preview.results[0].change.unifiedDiff, /\+aborted/);
});

test("nothing runs when expansion, the limit or the started record fails", async (t) => {
  const { cwd, stashes } = await workspace(t);
  let ran = false;
  const run = async () => { ran = true; };
  await assert.rejects(observe(cwd, ["../x/*"], run), /inside the working directory/);
  await assert.rejects(observe(cwd, ["a"], run, { started() { throw new Error("session store unavailable"); } }),
    /^Error: session store unavailable\. The command did not run\.$/);
  assert.equal(ran, false);
  assert.deepEqual(await stashes(), []);
});

test("declared files hold their queues: a native edit waits; the call's own children use the lease", async (t) => {
  const { cwd, write, read } = await workspace(t);
  await write("shared.txt", "LEFT 0\nRIGHT 0\n");
  const inside = deferred(), release = deferred();
  let native;
  const observed = observe(cwd, ["shared.txt"], async (lease) => {
    // A child of this call (apply_edit) gets the lent queue and does not deadlock.
    const child = await executeEditOperation({ cwd, lease, files: [{ path: "shared.txt", edits: [{ oldText: "LEFT 0", newText: "LEFT 1" }] }] });
    assert.equal(child.mutation.outcome, "applied");
    native = executeEditOperation({ cwd, files: [{ path: "shared.txt", edits: [{ oldText: "RIGHT 0", newText: "RIGHT 1" }] }] });
    inside.resolve();
    await release.promise;
    assert.equal(await read("shared.txt"), "LEFT 1\nRIGHT 0\n", "the native edit has not run yet");
  });
  await inside.promise;
  release.resolve();
  const { operation } = await observed;
  assert.equal((await native).mutation.outcome, "applied");
  assert.equal(await read("shared.txt"), "LEFT 1\nRIGHT 1\n", "no lost write");
  assert.match(operation.preview.results[0].change.unifiedDiff, /\+LEFT 1\n RIGHT 0/);
});

test("bash receipts render as files via bash, with the command outcome and grouped omissions", () => {
  const identity = {
    operationId: "call:files", sessionGeneration: "g", origin: { kind: "bash", toolCallId: "call" },
    cwd: "/w", patchHash: `sha256:${"b".repeat(64)}`, tool: "bash",
  };
  const receiptFor = (operation, command) => {
    const receipt = buildPatchReceipt({ fuzz: 0, warnings: [],
      feedback: { formatting: { status: "skipped" }, diagnostics: { status: "skipped" } }, ...operation },
    identity, 1, { bytes: MAX_INVOCATION_EVIDENCE_BYTES });
    receipt.command = command;
    assert(readPatchReceipt(receipt), "saved receipts validate");
    return { version: 1, phase: "settled", receipt };
  };
  const render = (record, expanded = false) => renderPatchRecord(record, expanded, theme).render(140).join("\n");
  const quiet = render(receiptFor({ mutation: { outcome: "applied", results: [] },
    preview: { basis: "before-to-final", results: [], omitted: [] } }, { exitCode: 1, matched: 12 }));
  assert.match(quiet, /files via bash · exit 1/);
  assert.match(quiet, /No declared file changed \(12 compared\)\./);
  const omitted = Array.from({ length: 12 }, (_, i) => ({ path: `/w/bin${i}`, reason: `binary content · ${i} B sha256:${"0".repeat(12)}` }));
  const many = receiptFor({ mutation: { outcome: "applied", results: omitted.map(({ path: file }) => ({ type: "update_file", path: file, status: "completed" })) },
    preview: { basis: "before-to-final", results: [], omitted } }, { matched: 12 });
  many.receipt.interruptedBy = "deadline";
  assert.match(render(many), /files via bash · timed out/);
  assert.match(render(many), /Preview omitted for 12 files: binary content \(expand for paths\)/);
  assert.match(render(many, true), /Preview omitted: bin11 — binary content · 11 B/);
  assert.equal(readPatchReceipt({ ...many.receipt, command: { matched: -1 } }), undefined);
  assert.equal(readPatchReceipt({ ...many.receipt, tool: "sh" }), undefined);
});

test("Bash run(): files without the bridge record, merge receipt and model text, and keep the command's error", async (t) => {
  const { cwd, write } = await workspace(t);
  await write("a.txt", "a\n");
  const hooks = new Map(), entries = [];
  const bridge = registerPatchBridge({
    on(name, handler) { hooks.set(name, handler); },
    registerFlag() {}, getFlag: () => undefined, getActiveTools: () => ["bash"],
    appendEntry(type, data) { entries.push({ type, data: structuredClone(data) }); },
    events: { emit(channel, discovery) {
      if (channel !== PATCH_FEEDBACK_EVENT) return;
      discovery.participant = { async begin() {
        return {
          async afterMutation() { return { formatting: { status: "completed" }, diagnostics: { status: "skipped" } }; },
          async diagnose() {
            return { formatting: { status: "completed" }, diagnostics: { status: "completed" }, content: [{ type: "text", text: "a.txt:1 error E1" }] };
          },
        };
      } };
    } },
  });
  const ctx = { cwd, isProjectTrusted: () => true };
  const updates = [];
  const result = await bridge.run("call", { command: "edit a", files: ["a.txt"], timeout: 5 }, undefined,
    (update) => updates.push(update), ctx, async () => {
      await fs.writeFile(path.join(cwd, "a.txt"), "changed\n");
      return { content: [{ type: "text", text: "out\n\n\nCommand exited with code 3" }], structuredContent: { exit_code: 3 }, isError: true };
    });
  assert.equal(result.isError, true, "the command's own result is returned unchanged");
  assert.deepEqual(entries.map((entry) => entry.data.phase), ["started", "settled"]);
  const receipt = entries[1].data.receipt;
  assert.equal(receipt.tool, "bash");
  assert.deepEqual(receipt.command, { matched: 1, exitCode: 3 });
  assert(updates.some((update) => update.details?.piPatchBridge?.running?.some((item) => item.tool === "bash")));
  const merged = hooks.get("tool_result")({ toolName: "bash", toolCallId: "call", content: result.content, details: {} });
  const text = merged.content.map((block) => block.text).join("\n");
  assert.match(text, /Declared files: 1 changed of 1 compared; formatting completed; diagnostics completed\.\n  update a\.txt/);
  assert.match(text, /a\.txt:1 error E1/);
  assert.doesNotMatch(text, /Patch operations/);
  assert.equal(merged.details.piPatchBridge.receipts[0].operationId, "call:files");

  await assert.rejects(bridge.run("bad", { command: "true", files: "a.txt" }, undefined, undefined, ctx, async () => {
    throw new Error("must not run");
  }), /files must be/);
  await assert.rejects(bridge.run("timeout", { command: "sleep", files: ["a.txt"], timeout: 5 }, undefined, undefined, ctx, async () => {
    await fs.writeFile(path.join(cwd, "a.txt"), "partial\n");
    throw new Error("partial\n\n\nCommand timed out after 5 seconds");
  }), /timed out/);
  assert.equal(entries.at(-1).data.receipt.interruptedBy, "deadline");
  assert.equal(entries.at(-1).data.receipt.mutation.results.length, 1);
  // Plain Bash is untouched by the feature.
  assert.equal(await bridge.run("plain", { command: "true" }, undefined, undefined, ctx, async () => "plain result"), "plain result");
  assert.equal(entries.length, 4);
});
