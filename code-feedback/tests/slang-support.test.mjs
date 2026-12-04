import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createLspService } from "../src/lsp/service.ts";
import { languageServerExtensions, resolveLanguageServers } from "../src/lsp/servers.ts";

test("Slang and HLSL sources and headers route to slangd", () => {
  const root = path.join(os.tmpdir(), "pi-code-feedback-slang-lsp");
  for (const [name, languageId] of [["probe.slang", "slang"], ["probe.slangh", "slang"], ["probe.hlsl", "hlsl"], ["probe.hlsli", "hlsl"]]) {
    const filePath = path.join(root, name);
    const routes = resolveLanguageServers(filePath, { projectRoot: root });
    assert.equal(routes.length, 1, name);
    assert.equal(routes[0].definition.id, "slang");
    assert.equal(routes[0].definition.role, "language");
    assert.equal(path.basename(routes[0].definition.command), "slangd");
    assert.deepEqual(routes[0].definition.args, []);
    assert.equal(routes[0].definition.languageId(filePath), languageId);
    assert.equal(routes[0].root, root);
  }
  assert.deepEqual([...languageServerExtensions(undefined, "slang")], [".slang", ".slangh", ".hlsl", ".hlsli"]);
});

test("Slang selects the nearest slangdconfig.json inside the project boundary", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-code-feedback-slang-root-"));
  const workspace = path.join(root, "shaders");
  const filePath = path.join(workspace, "lib", "probe.slang");
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(path.join(workspace, "slangdconfig.json"), "{}\n");
    assert.equal(resolveLanguageServers(filePath, { projectRoot: root })[0].root, workspace);
    assert.equal(resolveLanguageServers(filePath, { projectRoot: path.dirname(filePath) })[0].root, path.dirname(filePath));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("real slangd reports type errors and clears them after an edit", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-code-feedback-slang-real-"));
  const filePath = path.join(root, "probe.slang");
  const bad = "float answer() { return undefinedName; }\n";
  const good = "float answer() { return 42.0; }\n";
  const service = createLspService({ projectRoot: root, idleTimeoutMs: 0 });
  try {
    const route = resolveLanguageServers(filePath, { projectRoot: root })[0];
    if (!route.available) {
      t.skip(route.unavailableReason);
      return;
    }
    await writeFile(filePath, bad);
    const first = await service.diagnosticsForFileDetailed(filePath, bad, { timeoutMs: 5000, settleMs: 0, server: "slang" });
    assert.equal(first?.fresh, true);
    assert.ok([...first.snapshot.byUri.values()].flat().some((diagnostic) => diagnostic.severity === "error"));

    await writeFile(filePath, good);
    const fixed = await service.diagnosticsForFileDetailed(filePath, good, { timeoutMs: 5000, settleMs: 0, server: "slang" });
    assert.equal(fixed?.fresh, true);
    assert.equal([...fixed.snapshot.byUri.values()].flat().length, 0);
  } finally {
    await service.shutdownAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("real slangd reports HLSL errors and clears them after an edit", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-code-feedback-hlsl-real-"));
  const filePath = path.join(root, "probe.hlsl");
  const bad = "float4 main() : SV_Target { return undefinedName; }\n";
  const good = "float4 main() : SV_Target { return float4(1, 0, 0, 1); }\n";
  const service = createLspService({ projectRoot: root, idleTimeoutMs: 0 });
  try {
    const route = resolveLanguageServers(filePath, { projectRoot: root })[0];
    if (!route.available) {
      t.skip(route.unavailableReason);
      return;
    }
    await writeFile(filePath, bad);
    const first = await service.diagnosticsForFileDetailed(filePath, bad, { timeoutMs: 5000, settleMs: 0, server: "slang" });
    assert.equal(first?.fresh, true);
    assert.ok([...first.snapshot.byUri.values()].flat().some((diagnostic) => diagnostic.severity === "error"));

    await writeFile(filePath, good);
    const fixed = await service.diagnosticsForFileDetailed(filePath, good, { timeoutMs: 5000, settleMs: 0, server: "slang" });
    assert.equal(fixed?.fresh, true);
    assert.equal([...fixed.snapshot.byUri.values()].flat().length, 0);
  } finally {
    await service.shutdownAll();
    await rm(root, { recursive: true, force: true });
  }
});
