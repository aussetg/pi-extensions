import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { registerHooks } from "node:module";
import { stripVTControlCharacters } from "node:util";
import { PatchBridgeServer } from "../src/patch-bridge/server.ts";
import { executePatchOperation } from "../src/patch-operation.ts";
import { withMutationQueues } from "../src/apply.ts";
import { parseEditFiles, parseRequest } from "../src/patch-bridge/protocol.ts";
import { readPatchRecord } from "../src/patch-bridge/records.ts";

registerHooks({
  resolve(specifier, context, next) {
    // apply.ts must keep its real (local fallback) file queue; the stub's queue is a pass-through.
    if (specifier === "@earendil-works/pi-coding-agent" && !context.parentURL?.endsWith("/src/apply.ts")) return {
      shortCircuit: true, url: new URL("./test-pi-coding-agent.mjs", import.meta.url).href,
    };
    return next(specifier, context);
  },
});
const { renderPatchChildren } = await import("../src/patch-bridge/render.ts");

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
async function snapshot(cwd, names) {
  return Promise.all(names.map(async (name) => {
    const file = path.join(cwd, name);
    return [name, await fs.readFile(file, "utf8"), (await fs.stat(file)).mtimeMs];
  }));
}

async function setup(t, files = {}, { feedback = () => undefined, allowed = () => true } = {}) {
  const cwd = await workspace(t, files);
  const server = new PatchBridgeServer(async () => ({ capture: () => ({ cwd: async () => cwd }), close() {} }));
  const inv = await server.open({ id: "parent", allowed: (kind) => allowed(kind), feedback });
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
      version: 1, capability: env.PI_PATCH_BRIDGE_CAPABILITY, requestId, ...body,
    })}\n`));
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (error) { reject(error); }
    });
  });
}
const edit = (env, files, requestId) => exchange(env, { edits: JSON.stringify(files) }, requestId);
async function cli(env, cwd, args, stdin = "") {
  const run = exec(path.join(env.PI_PATCH_BRIDGE_BIN, "apply_edit"), args,
    { cwd, env: { PATH: "/usr/bin:/bin", ...env }, timeout: 5000 });
  run.child.stdin.end(stdin);
  try { return { code: 0, ...(await run) }; }
  catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
}

test("protocol accepts exactly one body and validates edit JSON shape strictly", () => {
  const base = { version: 1, capability: "a".repeat(64), requestId: randomUUID() };
  const files = [{ path: "a", edits: [{ oldText: "x", newText: "y", replaceAll: true, expectedCount: 2 }] }];
  assert.deepEqual(parseRequest({ ...base, edits: JSON.stringify(files) }).edits, JSON.stringify(files));
  assert.deepEqual(parseEditFiles(JSON.stringify(files[0])), files, "a single object is accepted");
  assert.throws(() => parseRequest({ ...base, edits: "[]", patch: "x" }));
  assert.throws(() => parseRequest({ ...base, edits: "" }));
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

test("operation applies multi-file exact edits with edit-tool semantics and per-entry lines", async (t) => {
  const cwd = await workspace(t, {
    "a.rs": "let m = HashMap::new();\nlet n = HashMap::new();\nlet o = HashMap::new();\n",
    "src/b.txt": "one\r\ntwo\r\nthree",
    "c.txt": "\uFEFFcafé – naïve\n",
  });
  const result = await executePatchOperation({
    cwd,
    edits: [
      { path: "a.rs", edits: [{ oldText: "HashMap::new()", newText: "HashMap::default()", replaceAll: true, expectedCount: 3 }] },
      { path: "src/b.txt", edits: [{ oldText: "two\nthree", newText: "2\n3" }] },
      { path: "c.txt", edits: [{ oldText: "naïve", newText: "naïve naïve", replaceAll: true }] },
    ],
  });
  assert.equal(result.mutation.outcome, "applied");
  assert.equal(await fs.readFile(path.join(cwd, "a.rs"), "utf8"),
    "let m = HashMap::default();\nlet n = HashMap::default();\nlet o = HashMap::default();\n");
  assert.equal(await fs.readFile(path.join(cwd, "src/b.txt"), "utf8"), "one\r\n2\r\n3", "CRLF and missing EOF newline kept");
  assert.equal(await fs.readFile(path.join(cwd, "c.txt"), "utf8"), "\uFEFFcafé – naïve naïve\n", "BOM kept; newText not rescanned");
  assert.match(result.mutation.results[0].output, /edit 1: 3 replacements at lines 1, 2, 3/);
  assert.equal(result.mutation.results[0].change.type, "update");
  assert.match(result.mutation.results[0].change.unifiedDiff, /\+let m = HashMap::default\(\);/);
});

test("one failing file means no file is written, with edit-tool failure messages", async (t) => {
  const files = {
    "good.txt": "alpha\nbeta\n",
    "dup.txt": "x = 1\ny = 2\nx = 1\n",
    "near.txt": "    indented();\n",
  };
  const cwd = await workspace(t, files);
  const before = await snapshot(cwd, Object.keys(files));
  const result = await executePatchOperation({
    cwd,
    edits: [
      { path: "good.txt", edits: [{ oldText: "beta", newText: "BETA" }] },
      { path: "dup.txt", edits: [{ oldText: "x = 1", newText: "x = 3" }] },
      { path: "near.txt", edits: [{ oldText: "indented( );", newText: "z" }] },
    ],
  });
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

test("missing files, overlaps, no-op edits, duplicates and aliases reject without writes", async (t) => {
  const cwd = await workspace(t, { "a.txt": "abcdef\n" });
  await fs.symlink(cwd, path.join(cwd, "alias"));
  const before = await snapshot(cwd, ["a.txt"]);
  const run = (edits) => executePatchOperation({ cwd, edits });
  const cases = [
    [[{ path: "a.txt", edits: [{ oldText: "abc", newText: "x" }] }, { path: "missing.txt", edits: [{ oldText: "a", newText: "b" }] }],
      /File not found at path 'missing.txt'/],
    [[{ path: "a.txt", edits: [{ oldText: "abcd", newText: "x" }, { oldText: "cdef", newText: "y" }] }], /edit 1 \(line 1\) and edit 2 \(line 1\) overlap/],
    [[{ path: "a.txt", edits: [{ oldText: "abc", newText: "abc" }] }], /No changes made to a.txt/],
    [[{ path: "a.txt", edits: [{ oldText: "", newText: "x" }] }], /oldText must not be empty/],
    [[{ path: "a.txt", edits: [{ oldText: "a", newText: "x", expectedCount: 2 }] }], /expectedCount 2 requires replaceAll: true/],
    [[{ path: "a.txt", edits: [{ oldText: "a", newText: "x", replaceAll: true, expectedCount: 2 }] }], /occurs 1 time, expected 2/],
    [[{ path: "a.txt", edits: [{ oldText: "a", newText: "x" }] }, { path: "./a.txt", edits: [{ oldText: "f", newText: "y" }] }], /name the same file/],
    [[{ path: "a.txt", edits: [{ oldText: "a", newText: "x" }] }, { path: "alias/a.txt", edits: [{ oldText: "f", newText: "y" }] }], /name the same file/],
  ];
  for (const [edits, message] of cases) {
    const result = await run(edits);
    assert.equal(result.mutation.outcome, "rejected", String(message));
    assert.match(JSON.stringify(result.mutation), message);
  }
  assert.deepEqual(await snapshot(cwd, ["a.txt"]), before);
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
  assert.match(one.stdout, /^Edit parent:[0-9a-f-]+: applied\n✓ update a.py — Edited a.py .*\nedit 1: 1 replacement at line 1/);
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

  for (const [args, input] of [
    [["{"], ""], [[], '[{"path":"a.py","edits":[{"oldText":"x","newText":"y","count":1}]}]'], [["a", "b"], ""], [[], Buffer.from([0xff])],
  ]) {
    const usage = await cli(env, cwd, args, input);
    assert.equal(usage.code, 2, JSON.stringify(args));
    assert.match(usage.stderr, /^apply_edit: /);
  }
  const help = await cli(env, cwd, ["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /expectedCount/);
  const none = await cli({ PI_PATCH_BRIDGE_BIN: env.PI_PATCH_BRIDGE_BIN }, cwd, ['[{"path":"a.py","edits":[]}]']);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /No active Pi patch bridge for apply_edit/);

  assert.equal(formatted, 2);
  assert.deepEqual(inv.receipts.map((receipt) => [receipt.kind, receipt.mutation.outcome]),
    [["edit", "applied"], ["edit", "applied"], ["edit", "rejected"]]);
  assert.deepEqual(await snapshot(cwd, ["a.py", "b.py"]), before, "usage failures submit nothing");
});

test("apply_edit is gated on the edit tool and apply_patch on apply_patch", async (t) => {
  let active = ["edit"];
  const { env, cwd, inv } = await setup(t, { "a.txt": "a\n" }, { allowed: (kind) => !kind || active.includes(kind === "edit" ? "edit" : "apply_patch") });
  const patch = "*** Begin Patch\n*** Add File: p.txt\n+p\n*** End Patch\n";
  const denied = await exchange(env, { patch });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /apply_patch needs the apply_patch tool/);
  assert.equal((await edit(env, [{ path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }])).exitCode, 0);
  active = ["apply_patch"];
  const refused = await edit(env, [{ path: "a.txt", edits: [{ oldText: "b", newText: "c" }] }]);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /apply_edit needs the edit tool/);
  assert.equal((await exchange(env, { patch })).exitCode, 0);
  assert.equal(await fs.readFile(path.join(cwd, "a.txt"), "utf8"), "b\n");
  assert.deepEqual(inv.receipts.map((receipt) => receipt.kind ?? "patch"), ["edit", "patch"]);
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
    version: 1, capability: inv.capability, requestId, edits: JSON.stringify(files),
  })}\n`));
  await started.promise;
  socket.destroy();
  release.resolve();
  assert.equal((await edit(env, files, requestId)).exitCode, 0);
  assert.equal(inv.receipts.length, 1);
  assert.equal(await fs.readFile(path.join(cwd, "a.txt"), "utf8"), "aa\n");
  const mismatch = await exchange(env, { patch: JSON.stringify(files) }, requestId);
  assert.equal(mismatch.ok, false, "same bytes under another kind are a different request");
});

test("records keep the kind, never the raw input, and render as apply_edit via bash", async (t) => {
  const { server, inv, env, cwd } = await setup(t, { "a.txt": "secret-old\n" });
  const records = [];
  inv.record = (record) => records.push(structuredClone(record));
  await edit(env, [{ path: "a.txt", edits: [{ oldText: "secret-old", newText: "new" }] }]);
  await server.finish(inv);
  assert.deepEqual(records.map((record) => record.phase), ["started", "settled"]);
  assert.equal(records[0].identity.kind, "edit");
  assert(!JSON.stringify(records[0]).includes("oldText"));
  assert.equal(readPatchRecord(records[1]).receipt.kind, "edit");
  assert.equal(readPatchRecord({ ...records[0], identity: { ...records[0].identity, kind: "bogus" } }), undefined);
  const lines = renderPatchChildren({ piPatchBridge: { version: 1, receipts: [records[1].receipt] } }, false, theme, { cwd })
    .render(100).map(stripVTControlCharacters).join("\n");
  assert.match(lines, /apply_edit via bash a\.txt/);
  assert.match(lines, /new/);
});

test("server installs both launchers and removes them on shutdown", async (t) => {
  const { server, env } = await setup(t);
  const names = (await fs.readdir(env.PI_PATCH_BRIDGE_BIN)).sort();
  assert.deepEqual(names, ["apply_edit", "apply_patch"]);
  await server.close();
  await assert.rejects(fs.access(env.PI_PATCH_BRIDGE_BIN));
});
