import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { LspClient } from "../src/lsp/client.ts";

const fakeServer = fileURLToPath(new URL("./fixtures/fake-lsp-server.mjs", import.meta.url));

async function setup(t, mode, rust = false, initializationOptions) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-diagnostic-freshness-"));
  let command = process.execPath;
  if (rust) {
    command = path.join(root, "rust-analyzer");
    await symlink(process.execPath, command);
  }
  const client = new LspClient({
    id: rust ? "rust" : "python", role: "language", command, initializationOptions,
    args: [fakeServer, rust ? "rustc" : "fake", "E0061", "1", "", mode],
    extensions: [rust ? ".rs" : ".py"], rootMarkers: [], languageId: () => rust ? "rust" : "python",
  }, root);
  t.after(async () => {
    await client.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  return { client, file: path.join(root, rust ? "lib.rs" : "probe.py") };
}

const diagnostics = (result) => [...result.snapshot.byUri.values()].flat();

test("a matching cached document version cannot satisfy a later refresh", async (t) => {
  const { client, file } = await setup(t, "push-deduplicated");
  const options = { timeoutMs: 150, settleMs: 0 };
  assert.equal((await client.touchDocumentDetailed(file, "old\n", options)).fresh, true);
  const repeated = await client.touchDocumentDetailed(file, "old\n", options);
  assert.equal(repeated.fresh, false);
  assert.equal(repeated.eventual, true);
  assert.equal(diagnostics(repeated).length, 1, "explicit eventual state may retain the old publication");
});

test("late diagnostics for an older document version cannot overwrite current state", async (t) => {
  const { client, file } = await setup(t, "no-diagnostics");
  await client.ensureDocument(file, "old\n");
  await client.ensureDocument(file, "new\n");
  const uri = pathToFileURL(file).href;
  const publish = (version, items) => client.handlePublishDiagnostics({ uri, version, diagnostics: items });
  publish(2, []);
  publish(1, [{
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    message: "old error", severity: 1,
  }]);
  assert.equal(client.diagnosticsForUri(uri).length, 0);
});

test("Rust with check-on-save disabled pulls native diagnostics without waiting for Cargo", async (t) => {
  const { client, file } = await setup(t, "pull-loading", true, { checkOnSave: false });
  const cold = await client.touchDocumentDetailed(file, "old\n", { timeoutMs: 40, settleMs: 0 });
  assert.equal(cold.fresh, false);
  assert.equal(cold.timedOut, true);
  client.handleMessage({ method: "experimental/serverStatus", params: { quiescent: true } });
  const result = await client.touchDocumentDetailed(file, "old\n", { timeoutMs: 1000, settleMs: 0 });
  assert.equal(result.fresh, true);
  assert.equal(diagnostics(result).length, 1);
  const batch = await client.refreshWorkspaceDocuments([{ filePath: file, content: "old\n" }], {
    deadlineAt: Date.now() + 1000, settleMs: 0, concurrency: 1,
  });
  const report = batch.files.get(pathToFileURL(file).href);
  assert.equal(report.protocol, "document-pull");
  assert.equal(report.outcome, "fresh");
});

test("Rust refresh waits past a current-version publication containing cached compiler errors", async (t) => {
  const { client, file } = await setup(t, "rust-check", true);
  const options = { timeoutMs: 1500, settleMs: 0 };
  const before = await client.touchDocumentDetailed(file, "old\n", options);
  assert.equal(before.fresh, true);
  assert.equal(diagnostics(before).length, 1);
  const after = await client.touchDocumentDetailed(file, "fixed\n", options);
  assert.equal(after.fresh, true);
  assert.equal(diagnostics(after).length, 0);
});

test("Rust's short inline pass stays eventual; delayed observation does not restart the check", async (t) => {
  const { client, file } = await setup(t, "rust-check", true);
  await client.touchDocumentDetailed(file, "old\n", { timeoutMs: 1500, settleMs: 0 });
  const inline = await client.touchDocumentDetailed(file, "fixed\n", { timeoutMs: 30, settleMs: 0 });
  assert.equal(inline.fresh, false);
  assert.equal(inline.eventual, true);
  const delayed = await client.touchDocumentDetailed(file, "fixed\n", { timeoutMs: 1500, settleMs: 0 });
  assert.equal(delayed.fresh, true);
  assert.equal(diagnostics(delayed).length, 0);
});

test("a Rust check started before the current edit cannot complete its refresh", async (t) => {
  const { client, file } = await setup(t, "no-diagnostics", true);
  await client.ensureDocument(file, "old\n");
  const token = "rust-analyzer/flycheck/0";
  client.handleProgress({ token, value: { kind: "begin" } });
  await client.ensureDocument(file, "fixed\n");
  client.handleProgress({ token, value: { kind: "end" } });
  const result = await client.touchDocumentDetailed(file, "fixed\n", { timeoutMs: 30, settleMs: 0 });
  assert.equal(result.fresh, false);
  assert.equal(result.eventual, true);
});

test("Rust workspace batches wait for the replacement check before returning diagnostics", async (t) => {
  const { client, file } = await setup(t, "rust-check", true);
  const second = path.join(path.dirname(file), "other.rs");
  await client.ensureDocument(file, "old\n");
  await client.ensureDocument(second, "old\n");
  const result = await client.refreshWorkspaceDocuments(
    [file, second].map((filePath) => ({ filePath, content: "fixed\n" })),
    { deadlineAt: Date.now() + 1500, settleMs: 0, concurrency: 2 },
  );
  assert.equal(result.files.size, 2);
  for (const entry of result.files.values()) {
    assert.equal(entry.outcome, "fresh");
    assert.equal([...entry.snapshot.byUri.values()].flat().length, 0);
  }
});

test("a Rust refresh follows an edit made during its wait instead of giving up", async (t) => {
  const { client, file } = await setup(t, "rust-check", true);
  const other = path.join(path.dirname(file), "other.rs");
  await client.touchDocumentDetailed(file, "old\n", { timeoutMs: 1500, settleMs: 0 });
  const waiting = client.touchDocumentDetailed(file, "fixed\n", { timeoutMs: 3000, settleMs: 0 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await client.touchDocumentDetailed(other, "fixed\n", { timeoutMs: 1500, settleMs: 0 });
  const result = await waiting;
  assert.equal(result.fresh, true);
  assert.equal(diagnostics(result).length, 0);
});

test("a Rust refresh saves an input change that nobody else saves", async (t) => {
  const { client, file } = await setup(t, "rust-check", true);
  await client.touchDocumentDetailed(file, "old\n", { timeoutMs: 1500, settleMs: 0 });
  const waiting = client.touchDocumentDetailed(file, "fixed\n", { timeoutMs: 3000, settleMs: 0 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  client.notifyFileMutations([{ type: "changed", filePath: path.join(path.dirname(file), "build.slang") }]);
  const result = await waiting;
  assert.equal(result.fresh, true);
});
