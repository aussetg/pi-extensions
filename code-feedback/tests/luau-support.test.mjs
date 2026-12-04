import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { selectFormatter } from "../src/format/formatters.ts";
import { createLspService } from "../src/lsp/service.ts";
import { languageServerExtensions, resolveLanguageServers } from "../src/lsp/servers.ts";

test("Luau has a separate language-server route from Lua", () => {
  const root = path.join(os.tmpdir(), "pi-code-feedback-luau-lsp");
  const filePath = path.join(root, "probe.luau");
  const routes = resolveLanguageServers(filePath, { projectRoot: root });

  assert.equal(routes.length, 1);
  assert.equal(routes[0].definition.id, "luau");
  assert.equal(routes[0].definition.role, "language");
  assert.equal(path.basename(routes[0].definition.command), "luau-lsp");
  assert.deepEqual(routes[0].definition.args, ["lsp"]);
  assert.equal(routes[0].definition.languageId(filePath), "luau");
  assert.equal(routes[0].root, root);
  assert.deepEqual(resolveLanguageServers(path.join(root, "probe.lua"), { projectRoot: root }).map((route) => route.definition.id), ["lua"]);
  assert.deepEqual([...languageServerExtensions(undefined, "luau")], [".luau"]);
});

test("Luau selects the nearest workspace marker inside the project boundary", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-code-feedback-luau-root-"));
  const workspace = path.join(root, "game");
  const filePath = path.join(workspace, "src", "probe.luau");
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    for (const marker of [".luaurc", "default.project.json"]) {
      const markerPath = path.join(workspace, marker);
      await writeFile(markerPath, "{}\n");
      assert.equal(resolveLanguageServers(filePath, { projectRoot: root })[0].root, workspace, marker);
      assert.equal(resolveLanguageServers(filePath, { projectRoot: path.dirname(filePath) })[0].root, path.dirname(filePath), marker);
      await rm(markerPath);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("StyLua formats Lua and Luau only when configured or explicitly enabled", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-code-feedback-luau-format-"));
  const overrides = { stylua: { command: process.execPath } };
  try {
    const luauPath = path.join(root, "probe.luau");
    assert.deepEqual(selectFormatter(luauPath, root, overrides), { kind: "none", reason: "no configured formatter" });
    const forced = selectFormatter(luauPath, root, { stylua: { enabled: true, command: process.execPath } });
    assert.equal(forced.kind, "selected");
    assert.equal(forced.formatter.id, "stylua");
    assert.deepEqual(forced.formatter.args, [luauPath]);

    for (const configName of ["stylua.toml", ".stylua.toml"]) {
      const configPath = path.join(root, configName);
      await writeFile(configPath, 'syntax = "Luau"\n');
      for (const extension of [".lua", ".luau"]) {
        const filePath = path.join(root, `probe${extension}`);
        const selected = selectFormatter(filePath, root, overrides);
        assert.equal(selected.kind, "selected");
        assert.equal(selected.formatter.id, "stylua");
        assert.equal(selected.formatter.command, process.execPath);
        assert.equal(selected.formatter.configPath, configPath);
        assert.deepEqual(selected.formatter.args, [filePath]);
      }
      await rm(configPath);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("real luau-lsp reports type errors and clears them after an edit", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-code-feedback-luau-real-"));
  const filePath = path.join(root, "probe.luau");
  const bad = 'local answer: number = "bad"\nreturn answer\n';
  const good = "local answer: number = 42\nreturn answer\n";
  const service = createLspService({ projectRoot: root, idleTimeoutMs: 0 });
  try {
    const route = resolveLanguageServers(filePath, { projectRoot: root })[0];
    if (!route.available) {
      t.skip(route.unavailableReason);
      return;
    }
    await writeFile(path.join(root, ".luaurc"), '{"languageMode":"strict"}\n');
    await writeFile(filePath, bad);
    const first = await service.diagnosticsForFileDetailed(filePath, bad, { timeoutMs: 5000, settleMs: 0, server: "luau" });
    assert.equal(first?.fresh, true);
    assert.ok([...first.snapshot.byUri.values()].flat().some((diagnostic) => diagnostic.severity === "error"));

    await writeFile(filePath, good);
    const fixed = await service.diagnosticsForFileDetailed(filePath, good, { timeoutMs: 5000, settleMs: 0, server: "luau" });
    assert.equal(fixed?.fresh, true);
    assert.equal([...fixed.snapshot.byUri.values()].flat().length, 0);
  } finally {
    await service.shutdownAll();
    await rm(root, { recursive: true, force: true });
  }
});
