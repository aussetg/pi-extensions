// Runs under Pi's embedded Bun (`BUN_BE_BUN=1 pi test`): commits use bun:ffi renameat2.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { promisify, stripVTControlCharacters } from "node:util";
import { PatchBridgeServer } from "../../src/patch-bridge/server.ts";
import { executeEditOperation } from "../../src/edit-operation.ts";
import { executePatchOperation } from "../../src/patch-operation.ts";
import { withMutationQueues } from "../../src/apply.ts";
import { parseEditFiles, parseRequest } from "../../src/patch-bridge/protocol.ts";
import { readPatchRecord } from "../../src/patch-bridge/records.ts";
import { renderPatchChildren } from "../../src/patch-bridge/render.ts";

const exec = promisify(execFile);
const theme = { fg: (_color, text) => text, bold: (text) => text };
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { resolve, promise };
};

async function workspace(t, files) {
  const cwd = await fs.mkdtemp("/tmp/apply-edit-test-");
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(cwd, name)), { recursive: true });
    await fs.writeFile(path.join(cwd, name), content);
  }
  return cwd;
}
/** Content, inode and mtime: "not written" means the very same file is still there. */
async function snapshot(cwd, names) {
  return Promise.all(names.map(async (name) => {
    const file = path.join(cwd, name);
    const stats = await fs.stat(file, { bigint: true });
    return [name, await fs.readFile(file, "utf8"), stats.ino, stats.mtimeNs];
  }));
}
const listing = async (cwd) => (await fs.readdir(cwd)).sort();
const edits = (cwd, files, options = {}) => executeEditOperation({ cwd, files, ...options });

async function setup(t, files = {}, { feedback = () => undefined, allowed = () => true } = {}) {
  const cwd = await workspace(t, files);
  const server = new PatchBridgeServer(async () => ({ capture: () => ({ cwd: async () => cwd }), close() {} }));
  const inv = await server.open({ id: "parent", allowed: (tool) => allowed(tool), feedback });
  const env = server.environment(inv);
  t.after(() => server.close());
  return { server, inv, env, cwd };
}
function exchange(env, body, requestId = randomUUID()) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(env.PI_PATCH_BRIDGE_SOCKET);
    const chunks = [];
    socket.setTimeout(5000, () => socket.destroy(new Error("test request timed out")));
    socket.on("connect", () => socket.write(`${JSON.stringify({
      version: 2, capability: env.PI_PATCH_BRIDGE_CAPABILITY, requestId, ...body,
    })}\n`));
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (error) { reject(error); }
    });
  });
}
const edit = (env, files, requestId) => exchange(env, { tool: "apply_edit", input: JSON.stringify(files) }, requestId);
async function cli(env, cwd, args, stdin = "") {
  const run = exec(path.join(env.PI_PATCH_BRIDGE_BIN, "apply_edit"), args,
    { cwd, env: { PATH: "/usr/bin:/bin", ...env }, timeout: 5000 });
  run.child.stdin.end(stdin);
  try { return { code: 0, ...(await run) }; }
  catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
}

test("protocol carries one tool and its input; edit JSON shape is strict", () => {
  const base = { version: 2, capability: "a".repeat(64), requestId: randomUUID() };
  const files = [{ path: "a", edits: [{ oldText: "x", newText: "y", replaceAll: true, expectedCount: 2 }] }];
  assert.equal(parseRequest({ ...base, tool: "apply_edit", input: JSON.stringify(files) }).tool, "apply_edit");
  assert.deepEqual(parseEditFiles(JSON.stringify(files[0])), files, "a single object is accepted");
  assert.throws(() => parseRequest({ ...base, tool: "edit", input: "[]" }));
  assert.throws(() => parseRequest({ ...base, tool: "apply_edit", input: "" }));
  assert.throws(() => parseRequest({ ...base, edits: "[]" }));
  for (const [bad, message] of [
    ["{", /not valid JSON/],
    ["[]", /at least one file/],
    ['[{"path":"a"}]', /edits must be a non-empty array/],
    ['[{"path":"","edits":[{"oldText":"x","newText":"y"}]}]', /path must be a non-empty string/],
    ['[{"path":"a","edits":[{"oldText":"x"}]}]', /needs string oldText and newText/],
    ['[{"path":"a","edits":[{"oldText":"x","newText":"y","expected_count":2}]}]', /unknown field\(s\): expected_count/],
    ['[{"path":"a","edits":[{"oldText":"x","newText":"y","expectedCount":0}]}]', /integer >= 1/],
    ['[{"path":"a","edits":[{"oldText":"x","newText":"y","replaceAll":"yes"}]}]', /replaceAll must be a boolean/],
    ['[{"file":"a","edits":[]}]', /unknown field\(s\): file/],
  ]) assert.throws(() => parseEditFiles(bad), message);
});

test("multi-file exact edits keep edit-tool semantics, line endings, BOM and mode", async (t) => {
  const cwd = await workspace(t, {
    "a.rs": "let m = HashMap::new();\nlet n = HashMap::new();\nlet o = HashMap::new();\n",
    "src/b.txt": "one\r\ntwo\r\nthree",
    "c.txt": "\uFEFFcafé – naïve\n",
  });
  await fs.chmod(path.join(cwd, "a.rs"), 0o751);
  const result = await edits(cwd, [
    { path: "a.rs", edits: [{ oldText: "HashMap::new()", newText: "HashMap::default()", replaceAll: true, expectedCount: 3 }] },
    { path: "src/b.txt", edits: [{ oldText: "two\nthree", newText: "2\n3" }] },
    { path: "c.txt", edits: [{ oldText: "naïve", newText: "naïve naïve", replaceAll: true }] },
  ]);
  assert.equal(result.mutation.outcome, "applied", JSON.stringify(result.mutation));
  assert.equal(await fs.readFile(path.join(cwd, "a.rs"), "utf8"),
    "let m = HashMap::default();\nlet n = HashMap::default();\nlet o = HashMap::default();\n");
  assert.equal((await fs.stat(path.join(cwd, "a.rs"))).mode & 0o777, 0o751);
  assert.equal(await fs.readFile(path.join(cwd, "src/b.txt"), "utf8"), "one\r\n2\r\n3", "CRLF and missing EOF newline kept");
  assert.equal(await fs.readFile(path.join(cwd, "c.txt"), "utf8"), "\uFEFFcafé – naïve naïve\n", "BOM kept; newText not rescanned");
  assert.match(result.mutation.results[0].output, /edit 1: 3 replacements at lines 1, 2, 3/);
  assert.equal(result.mutation.results[0].change.type, "update");
  assert.match(result.mutation.results[0].change.unifiedDiff, /\+let m = HashMap::default\(\);/);
  assert.deepEqual(await listing(cwd), ["a.rs", "c.txt", "src"], "no temporary files remain");
});

test("one failing file means no file is written, with edit-tool failure messages", async (t) => {
  const files = { "good.txt": "alpha\nbeta\n", "dup.txt": "x = 1\ny = 2\nx = 1\n", "near.txt": "    indented();\n" };
  const cwd = await workspace(t, files);
  const before = await snapshot(cwd, Object.keys(files));
  const result = await edits(cwd, [
    { path: "good.txt", edits: [{ oldText: "beta", newText: "BETA" }] },
    { path: "dup.txt", edits: [{ oldText: "x = 1", newText: "x = 3" }] },
    { path: "near.txt", edits: [{ oldText: "indented( );", newText: "z" }] },
  ]);
  assert.equal(result.mutation.outcome, "rejected");
  assert.match(result.mutation.explanation, /2 of 3 file\(s\) failed validation; no files were written/);
  const [good, dup, near] = result.mutation.results;
  assert.equal(good.status, "failed");
  assert.match(good.output, /another file failed validation/);
  assert.match(dup.output, /edit 1: oldText occurs 2 times, expected 1/);
  assert.match(dup.output, /line 1: x = 1\n  line 3: x = 1/);
  assert.match(dup.output, /replaceAll: true with expectedCount: 2/);
  assert.match(dup.output, /No changes were written to dup.txt/);
  assert.match(near.output, /oldText not found.*\n  line 1: {5}indented\(\);  \(matches if whitespace/);
  assert.deepEqual(await snapshot(cwd, Object.keys(files)), before);
});

test("missing, dangling, binary and directory targets and bad entries reject without writes", async (t) => {
  const cwd = await workspace(t, { "a.txt": "abcdef\n", "dir/x": "x\n" });
  await fs.writeFile(path.join(cwd, "bin.dat"), Buffer.from([0x61, 0xff, 0x62]));
  await fs.symlink("gone.txt", path.join(cwd, "dangling.txt"));
  const before = await snapshot(cwd, ["a.txt", "bin.dat"]);
  const cases = [
    [[{ path: "a.txt", edits: [{ oldText: "abc", newText: "x" }] }, { path: "missing.txt", edits: [{ oldText: "a", newText: "b" }] }],
      /File not found at path 'missing.txt'/],
    [[{ path: "dangling.txt", edits: [{ oldText: "a", newText: "b" }] }], /File not found at path 'dangling.txt'/],
    [[{ path: "bin.dat", edits: [{ oldText: "a", newText: "b" }] }], /bin.dat is not valid UTF-8/],
    [[{ path: "dir", edits: [{ oldText: "a", newText: "b" }] }], /Path is not a regular file: 'dir'/],
    [[{ path: "a.txt", edits: [{ oldText: "abcd", newText: "x" }, { oldText: "cdef", newText: "y" }] }], /edit 1 \(line 1\) and edit 2 \(line 1\) overlap/],
    [[{ path: "a.txt", edits: [{ oldText: "abc", newText: "abc" }] }], /No changes made to a.txt/],
    [[{ path: "a.txt", edits: [{ oldText: "", newText: "x" }] }], /oldText must not be empty/],
    [[{ path: "a.txt", edits: [{ oldText: "a", newText: "x", expectedCount: 2 }] }], /expectedCount 2 requires replaceAll: true/],
    [[{ path: "a.txt", edits: [{ oldText: "a", newText: "x", replaceAll: true, expectedCount: 2 }] }], /occurs 1 time, expected 2/],
  ];
  for (const [files, message] of cases) {
    const result = await edits(cwd, files);
    assert.equal(result.mutation.outcome, "rejected", String(message));
    assert.match(JSON.stringify(result.mutation), message);
  }
  assert.deepEqual(await snapshot(cwd, ["a.txt", "bin.dat"]), before);
  assert.equal(await fs.readlink(path.join(cwd, "dangling.txt")), "gone.txt");
});

test("a symlinked file is edited where it lives; the link stays a link", async (t) => {
  const cwd = await workspace(t, { "a.txt": "abcdef\n" });
  await fs.symlink("a.txt", path.join(cwd, "link.txt"));
  const result = await edits(cwd, [{ path: "link.txt", edits: [{ oldText: "abc", newText: "x" }] }]);
  assert.equal(result.mutation.outcome, "applied", JSON.stringify(result.mutation));
  assert.equal(result.mutation.results[0].path, "link.txt");
  assert.equal(await fs.readFile(path.join(cwd, "a.txt"), "utf8"), "xdef\n");
  assert.equal(await fs.readlink(path.join(cwd, "link.txt")), "a.txt");
  assert.deepEqual(await listing(cwd), ["a.txt", "link.txt"]);
});

test("entries naming one file, directly or through an alias, are merged and labelled by position", async (t) => {
  const cwd = await workspace(t, { "a.txt": "alpha beta gamma\n" });
  await fs.symlink(cwd, path.join(cwd, "alias"));
  const merged = await edits(cwd, [
    { path: "a.txt", edits: [{ oldText: "alpha", newText: "A" }] },
    { path: "./a.txt", edits: [{ oldText: "beta", newText: "B" }] },
    { path: "alias/a.txt", edits: [{ oldText: "gamma", newText: "G" }] },
  ]);
  assert.equal(merged.mutation.outcome, "applied", JSON.stringify(merged.mutation));
  assert.equal(merged.mutation.results.length, 1);
  assert.match(merged.mutation.results[0].output, /files\[2\]\.edits\[0\]: 1 replacement at line 1/);
  assert.equal(await fs.readFile(path.join(cwd, "a.txt"), "utf8"), "A B G\n");

  const before = await snapshot(cwd, ["a.txt"]);
  const overlap = await edits(cwd, [
    { path: "a.txt", edits: [{ oldText: "A B", newText: "x" }] },
    { path: "alias/a.txt", edits: [{ oldText: "B G", newText: "y" }] },
  ]);
  assert.equal(overlap.mutation.outcome, "rejected");
  assert.match(overlap.mutation.results[0].output, /files\[0\]\.edits\[0\] \(line 1\) and files\[1\]\.edits\[0\] \(line 1\) overlap/);
  assert.deepEqual(await snapshot(cwd, ["a.txt"]), before);
});

// A writer between planning and commit: the onProgress hook runs just before replaceFiles.
const writeBeforeCommit = (step) => ({
  onProgress: (message) => { if (message.startsWith("Writing ")) return step(); },
});

for (const [name, write] of [
  ["an in-place append", (file) => require("node:fs").appendFileSync(file, "external\n")],
  ["an editor-style rename", (file) => {
    const fsSync = require("node:fs");
    fsSync.writeFileSync(`${file}.save`, "editor save\n");
    fsSync.renameSync(`${file}.save`, file);
  }],
]) {
  test(`compare-and-swap: ${name} after planning rolls back every file`, async (t) => {
    const cwd = await workspace(t, { "a.txt": "alpha\n", "b.txt": "beta\n" });
    const a = await snapshot(cwd, ["a.txt"]);
    let wrote = false;
    const result = await edits(cwd, [
      { path: "a.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] },
      { path: "b.txt", edits: [{ oldText: "beta", newText: "BETA" }] },
    ], writeBeforeCommit(() => { write(path.join(cwd, "b.txt")); wrote = true; }));
    assert(wrote);
    assert.equal(result.mutation.outcome, "rolled-back", JSON.stringify(result.mutation));
    assert.match(result.mutation.results[1].output, /b\.txt changed after it was read \(by another process.*\); every swapped file was restored/);
    assert.match(result.mutation.results[0].output, /Not written: committing b\.txt failed/);
    assert.deepEqual(await snapshot(cwd, ["a.txt"]), a, "a.txt: original inode back in place");
    assert.match(await fs.readFile(path.join(cwd, "b.txt"), "utf8"), /external|editor save/, "the other writer wins");
    assert.deepEqual(await listing(cwd), ["a.txt", "b.txt"]);
  });
}

test("a failed exchange mid-commit swaps earlier files back", async (t) => {
  const cwd = await workspace(t, { "a.txt": "alpha\n", "b.txt": "beta\n" });
  const a = await snapshot(cwd, ["a.txt"]);
  const result = await edits(cwd, [
    { path: "a.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] },
    { path: "b.txt", edits: [{ oldText: "beta", newText: "BETA" }] },
  ], writeBeforeCommit(() => require("node:fs").rmSync(path.join(cwd, "b.txt"))));
  assert.equal(result.mutation.outcome, "rolled-back", JSON.stringify(result.mutation));
  assert.match(result.mutation.explanation, /ENOENT: cannot exchange/);
  assert.deepEqual(await snapshot(cwd, ["a.txt"]), a);
  assert.deepEqual(await listing(cwd), ["a.txt"]);
});

test("a temp write failure touches nothing and leaves no temp files", async (t) => {
  const cwd = await workspace(t, { "a.txt": "alpha\n", "ro/b.txt": "beta\n" });
  await fs.chmod(path.join(cwd, "ro"), 0o555);
  // Restore here, not in t.after: Bun runs after-hooks in registration order,
  // so the workspace removal would meet the read-only directory first.
  try {
    const before = await snapshot(cwd, ["a.txt", "ro/b.txt"]);
    const result = await edits(cwd, [
      { path: "a.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] },
      { path: "ro/b.txt", edits: [{ oldText: "beta", newText: "BETA" }] },
    ]);
    assert.equal(result.mutation.outcome, "rejected", JSON.stringify(result.mutation));
    assert.match(result.mutation.results[1].output, /EACCES.*no files were written/);
    assert.deepEqual(await snapshot(cwd, ["a.txt", "ro/b.txt"]), before);
    assert.deepEqual(await listing(cwd), ["a.txt", "ro"]);
  } finally {
    await fs.chmod(path.join(cwd, "ro"), 0o755);
  }
});

test("apply_patch updates use the same compare-and-swap", async (t) => {
  const cwd = await workspace(t, { "a.txt": "alpha\n" });
  const result = await executePatchOperation({
    cwd, input: { patch: "*** Begin Patch\n*** Update File: a.txt\n@@\n-alpha\n+ALPHA\n*** End Patch\n" },
    onProgress: (message) => {
      if (/commit update_file a\.txt/.test(message)) require("node:fs").appendFileSync(path.join(cwd, "a.txt"), "external\n");
    },
  });
  assert.notEqual(result.mutation.outcome, "applied");
  assert.match(JSON.stringify(result.mutation), /a\.txt changed after it was read/);
  assert.equal(await fs.readFile(path.join(cwd, "a.txt"), "utf8"), "alpha\nexternal\n");
  assert.deepEqual(await listing(cwd), ["a.txt"]);
});

test("apply_edit CLI: argument and stdin, shared formatting, exit 0/1/2", async (t) => {
  let formatted = 0;
  const { env, cwd, inv } = await setup(t, { "a.py": "x=1\n", "b.py": "y=2\n" }, {
    feedback: () => ({
      async begin(context) {
        assert.deepEqual(context.tasks.map((task) => task.type), context.tasks.map(() => "update_file"));
        return {
          async afterMutation(mutation) {
            if (mutation.outcome === "applied") {
              for (const task of context.tasks) {
                const text = await fs.readFile(task.path, "utf8");
                await fs.writeFile(task.path, text.replace("=", " = "));
              }
              formatted++;
            }
            return { formatting: { status: "completed" }, diagnostics: { status: "skipped" } };
          },
          async diagnose() { return { formatting: { status: "completed" }, diagnostics: { status: "skipped" } }; },
        };
      },
    }),
  });
  const one = await cli(env, cwd, [JSON.stringify([{ path: "a.py", edits: [{ oldText: "1", newText: "10" }] }])]);
  assert.equal(one.code, 0, one.stderr);
  assert.match(one.stdout, /^✓ update a.py\nedit 1: 1 replacement at line 1/);
  assert.equal(await fs.readFile(path.join(cwd, "a.py"), "utf8"), "x = 10\n", "returns after formatting settles");

  const two = await cli(env, cwd, [], JSON.stringify({ path: "b.py", edits: [{ oldText: "2", newText: "20" }] }));
  assert.equal(two.code, 0, two.stderr);
  assert.equal(await fs.readFile(path.join(cwd, "b.py"), "utf8"), "y = 20\n");

  const before = await snapshot(cwd, ["a.py", "b.py"]);
  const rejected = await cli(env, cwd, [], JSON.stringify([
    { path: "a.py", edits: [{ oldText: "10", newText: "11" }] },
    { path: "b.py", edits: [{ oldText: "nope", newText: "x" }] },
  ]));
  assert.equal(rejected.code, 1);
  assert.match(rejected.stdout, /Edit was not applied:/);
  assert.match(rejected.stdout, /oldText not found/);
  assert.deepEqual(await snapshot(cwd, ["a.py", "b.py"]), before);

  // Shape errors come back from Pi before anything runs; local usage errors never leave the client.
  for (const [args, input, message] of [
    [["{"], "", /not valid JSON[^]*Pi refused the request before running it/],
    [[], '[{"path":"a.py","edits":[{"oldText":"x","newText":"y","count":1}]}]', /unknown field\(s\): count/],
    [["a", "b"], "", /Usage: apply_edit[^]*Nothing was submitted/],
    [[], Buffer.from([0xff]), /Nothing was submitted/],
  ]) {
    const usage = await cli(env, cwd, args, input);
    assert.equal(usage.code, 2, JSON.stringify(args));
    assert.match(usage.stderr, /^apply_edit: /);
    assert.match(usage.stderr, message);
  }
  const help = await cli(env, cwd, ["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /expectedCount/);
  const none = await cli({ PI_PATCH_BRIDGE_BIN: env.PI_PATCH_BRIDGE_BIN }, cwd, ['[{"path":"a.py","edits":[]}]']);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /No active Pi patch bridge for apply_edit/);

  assert.equal(formatted, 2);
  assert.deepEqual(inv.receipts.map((receipt) => [receipt.tool, receipt.mutation.outcome]),
    [["apply_edit", "applied"], ["apply_edit", "applied"], ["apply_edit", "rejected"]]);
  assert.deepEqual(await snapshot(cwd, ["a.py", "b.py"]), before, "usage failures submit nothing");
});

test("apply_edit is gated on the edit tool and apply_patch on apply_patch", async (t) => {
  let active = ["edit"];
  const gates = { apply_edit: "edit", apply_patch: "apply_patch" };
  const { env, cwd, inv } = await setup(t, { "a.txt": "a\n" }, { allowed: (tool) => !tool || active.includes(gates[tool]) });
  const patch = { tool: "apply_patch", input: "*** Begin Patch\n*** Add File: p.txt\n+p\n*** End Patch\n" };
  const denied = await exchange(env, patch);
  assert.equal(denied.ok, false);
  assert.match(denied.error, /apply_patch needs the apply_patch tool/);
  assert.equal((await edit(env, [{ path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }])).exitCode, 0);
  active = ["apply_patch"];
  const refused = await edit(env, [{ path: "a.txt", edits: [{ oldText: "b", newText: "c" }] }]);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /apply_edit needs the edit tool/);
  assert.equal((await exchange(env, patch)).exitCode, 0);
  assert.equal(await fs.readFile(path.join(cwd, "a.txt"), "utf8"), "b\n");
  assert.deepEqual(inv.receipts.map((receipt) => receipt.tool), ["apply_edit", "apply_patch"]);
});

test("queued edit is revoked by parent exit and never writes late", async (t) => {
  const { server, inv, env, cwd } = await setup(t, { "a.txt": "a\n" });
  const locked = deferred(), release = deferred();
  const lock = withMutationQueues([path.join(cwd, "a.txt")], async () => { locked.resolve(); await release.promise; });
  await locked.promise;
  const pending = edit(env, [{ path: "a.txt", edits: [{ oldText: "a", newText: "late" }] }]);
  while (!inv.requests.size) await new Promise((resolve) => setTimeout(resolve, 5));
  const finish = server.finish(inv);
  release.resolve();
  await lock;
  await finish;
  const reply = await pending;
  assert.equal(reply.exitCode, 1);
  assert.equal(inv.receipts[0].interruptedBy, "parent-exit");
  assert.equal(await fs.readFile(path.join(cwd, "a.txt"), "utf8"), "a\n");
});

test("lost reply keeps the accepted edit; resubmitting the request ID does not apply twice", async (t) => {
  const started = deferred(), release = deferred();
  const { inv, env, cwd } = await setup(t, { "a.txt": "a\n" }, {
    feedback: () => ({
      async begin() {
        started.resolve();
        await release.promise;
        return {
          async afterMutation() { return { formatting: { status: "skipped" }, diagnostics: { status: "skipped" } }; },
          async diagnose() { return { formatting: { status: "skipped" }, diagnostics: { status: "skipped" } }; },
        };
      },
    }),
  });
  const files = [{ path: "a.txt", edits: [{ oldText: "a", newText: "aa" }] }];
  const requestId = randomUUID();
  const socket = net.createConnection(env.PI_PATCH_BRIDGE_SOCKET);
  socket.on("error", () => {});
  socket.on("connect", () => socket.write(`${JSON.stringify({
    version: 2, capability: inv.capability, requestId, tool: "apply_edit", input: JSON.stringify(files),
  })}\n`));
  await started.promise;
  socket.destroy();
  release.resolve();
  assert.equal((await edit(env, files, requestId)).exitCode, 0);
  assert.equal(inv.receipts.length, 1);
  assert.equal(await fs.readFile(path.join(cwd, "a.txt"), "utf8"), "aa\n");
  const mismatch = await exchange(env, { tool: "apply_patch", input: JSON.stringify(files) }, requestId);
  assert.equal(mismatch.ok, false, "same bytes under another tool are a different request");
  assert.match(mismatch.error, /Request ID reused/);
});

test("records keep the tool, never the raw input, and render as apply_edit via bash", async (t) => {
  const { server, inv, env, cwd } = await setup(t, { "a.txt": "secret-old\n" });
  const records = [];
  inv.record = (record) => records.push(structuredClone(record));
  await edit(env, [{ path: "a.txt", edits: [{ oldText: "secret-old", newText: "new" }] }]);
  await server.finish(inv);
  assert.deepEqual(records.map((record) => record.phase), ["started", "settled"]);
  assert.equal(records[0].identity.tool, "apply_edit");
  assert(!JSON.stringify(records[0]).includes("oldText"));
  assert.equal(readPatchRecord(records[1]).receipt.tool, "apply_edit");
  assert.equal(readPatchRecord({ ...records[0], identity: { ...records[0].identity, tool: "bogus" } }), undefined);
  const lines = renderPatchChildren({ piPatchBridge: { version: 1, receipts: [records[1].receipt] } }, false, theme, { cwd })
    .render(100).map(stripVTControlCharacters).join("\n");
  assert.match(lines, /apply_edit via bash a\.txt/);
  assert.match(lines, /new/);
});

test("server installs both launchers and removes them on shutdown", async (t) => {
  const { server, env } = await setup(t);
  assert.deepEqual((await fs.readdir(env.PI_PATCH_BRIDGE_BIN)).sort(), ["apply_edit", "apply_patch"]);
  await server.close();
  await assert.rejects(fs.access(env.PI_PATCH_BRIDGE_BIN));
});

test("a link reached through a symlinked directory, and a link chain, resolve to the file", async (t) => {
  const cwd = await workspace(t, { "real/a.txt": "one\n" });
  await fs.symlink("real", path.join(cwd, "dir"));
  await fs.symlink("a.txt", path.join(cwd, "real/link.txt"));
  await fs.symlink("dir/link.txt", path.join(cwd, "chain.txt"));
  const result = await edits(cwd, [{ path: "chain.txt", edits: [{ oldText: "one", newText: "two" }] }]);
  assert.equal(result.mutation.outcome, "applied", JSON.stringify(result.mutation));
  assert.equal(await fs.readFile(path.join(cwd, "real/a.txt"), "utf8"), "two\n");
  for (const link of ["dir", "real/link.txt", "chain.txt"]) assert((await fs.lstat(path.join(cwd, link))).isSymbolicLink());
  assert.deepEqual((await fs.readdir(path.join(cwd, "real"))).sort(), ["a.txt", "link.txt"]);
});
