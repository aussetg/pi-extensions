import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { registerLspCommand } from "../src/commands/lsp.ts";
import { createDefaultConfig } from "../src/config.ts";
import { createLspService } from "../src/lsp/service.ts";
import { registerLspTool } from "../src/lsp/tool.ts";
import { createRuntime, recordFileMutation, setProjectRoot, startDelayedDiagnosticRequest } from "../src/runtime.ts";
import { readJsonLines } from "./helpers/json-lines.mjs";

async function setup(t, rustArgs = []) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-lsp-controls-"));
  const rust = path.join(root, "rust-analyzer");
  const log = path.join(root, "rust.jsonl");
  const file = path.join(root, "lib.rs");
  const fake = fileURLToPath(new URL("./fixtures/fake-lsp-server.mjs", import.meta.url));
  await symlink(process.execPath, rust);
  await writeFile(file, "fn test() {}\n");
  const service = createLspService({
    projectRoot: root, idleTimeoutMs: 0,
    serverOverrides: {
      rust: { command: rust, args: [...rustArgs, fake, "rust", "R1", "1", "", "pull-diagnostics", log] },
      python: { command: process.execPath, args: [fake] },
      "python-ruff": { disabled: true },
    },
  });
  t.after(async () => {
    await service.shutdownAll();
    await rm(root, { recursive: true, force: true });
  });
  const runtime = createRuntime(createDefaultConfig());
  setProjectRoot(runtime, root);
  let command, tool, message;
  const pi = {
    on() {},
    registerCommand(_, definition) { command = definition; },
    registerTool(definition) { tool = definition; },
  };
  const ctx = {
    cwd: root, isProjectTrusted: () => true,
    ui: { setStatus() {}, notify(text) { message = text; } },
  };
  const format = { configure() {}, getStatus: () => ({ recentRuns: [], commands: [] }) };
  registerLspCommand(pi, runtime, service, format);
  registerLspTool(pi, runtime, service, format, (_, run) => run());
  return {
    service, runtime, file, log, command, tool,
    human: async (args) => { await command.handler(args, ctx); return message; },
    agent: (method, params = {}) => tool.execute("control", { method, ...params }, undefined, undefined, ctx),
  };
}

test("human and agent Rust modes retire Rust clients only, then restart lazily", async (t) => {
  const { service, runtime, file, log, command, human, agent } = await setup(t);
  assert.deepEqual(command.getArgumentCompletions("rust ").map((item) => item.value), ["full", "native", "off"]);
  assert.equal((await agent("server/rustMode")).details.rustMode, "full");
  await service.capabilities("test.py", undefined, "python");
  await service.capabilities(file);
  const python = service.getStatus("python").clients[0].pid;
  const pending = startDelayedDiagnosticRequest(runtime, recordFileMutation(runtime, file));
  const other = startDelayedDiagnosticRequest(runtime, recordFileMutation(runtime, `${file}.py`));
  assert.match(await human("rust native"), /Rust LSP: native/);
  assert.equal(pending.signal.aborted, true);
  assert.equal(other.signal.aborted, false);
  assert.equal(service.getStatus("rust").clients.length, 0);
  assert.equal(service.getStatus("python").clients[0].pid, python);
  assert.equal((await agent("server/status")).details.rustMode, "native");
  const refresh = await service.diagnosticsForFileDetailed(file, undefined, { timeoutMs: 1200, settleMs: 0 });
  assert.equal(refresh.fresh, true);
  const starts = (await readJsonLines(log)).filter((entry) => entry.method === "initialize");
  assert.equal(starts[0].params.initializationOptions.check.command, "clippy");
  const native = starts[1].params.initializationOptions;
  assert.equal(native.checkOnSave, false);
  assert.equal(native.cargo.buildScripts.enable, false);
  assert.equal(native.procMacro.enable, false);
  assert.equal(native.cachePriming.enable, false);
  const switched = await agent("server/rustMode", { mode: "off" });
  assert.equal(switched.details.previousRustMode, "native");
  assert.match(await human("rust"), /Rust LSP: off/);
  service.prewarm(file);
  assert.equal(await service.diagnosticsForFileDetailed(file, undefined, { timeoutMs: 1000, settleMs: 0 }), undefined);
  await assert.rejects(service.diagnosticsForWorkspace(".", { server: "rust", limit: 1, timeoutMs: 1000, settleMs: 0 }), /off/);
  assert.equal(service.getStatus("rust").clients.length, 0);
  assert.equal((await agent("server/rustMode", { mode: "invalid" })).isError, true);
  assert.match(await human("rust full off"), /must be/);
  assert.equal(service.getStatus().rustMode, "off");
  await agent("server/rustMode", { mode: "full" });
  await service.capabilities(file);
  const last = (await readJsonLines(log)).filter((entry) => entry.method === "initialize").at(-1);
  assert.equal(last.params.initializationOptions.check.command, "clippy");
});

test("agent can stop and resume all clients without changing formatting or Rust mode", async (t) => {
  const { service, runtime, file, agent, human, tool } = await setup(t);
  for (const method of ["server/enable", "server/disable", "server/rustMode"]) {
    assert.ok(tool.parameters.properties.method.enum.includes(method));
  }
  await human("rust native");
  await service.capabilities(file);
  const pending = startDelayedDiagnosticRequest(runtime, recordFileMutation(runtime, file));
  assert.equal((await agent("server/disable", { server: "rust" })).isError, true);
  assert.equal((await agent("server/disable")).details.lspEnabled, false);
  assert.equal(pending.signal.aborted, true);
  assert.equal(service.getStatus().clients.length, 0);
  assert.equal(runtime.config.autoFormat, true);
  assert.equal((await agent("textDocument/diagnostic", { path: file })).isError, true);
  assert.match(await human("status"), /lsp feedback: disabled/);
  assert.equal((await agent("server/enable")).details.lspEnabled, true);
  assert.equal(service.getStatus().clients.length, 0);
  await human("disable");
  assert.equal((await agent("server/enable")).details.rustMode, "native");
  runtime.config.enabled = false;
  assert.equal((await agent("server/enable")).isError, true);
});

test("switching off cancels running and queued checks without relaunching the old Rust client", async (t) => {
  const { service, file, agent } = await setup(t);
  await service.capabilities(file);
  const checks = ["a", "b"].map((text) => service.diagnosticsForFileDetailed(file, text, { timeoutMs: 1500, settleMs: 0 }));
  await delay(10);
  const status = service.getStatus();
  assert.equal(status.diagnosticRefreshes.running, 1);
  assert.equal(status.diagnosticRefreshes.queued, 1);
  await agent("server/rustMode", { mode: "off" });
  assert.deepEqual(await Promise.all(checks), [undefined, undefined]);
  assert.equal(service.getStatus().clientResources.starts, 1);
  assert.equal(service.getStatus().clients.length, 0);
});

test("switching Rust off stops a build child that outlives the server", async (t) => {
  const { service, file, human } = await setup(t, ["--require", "./child.cjs"]);
  const root = path.dirname(file);
  const script = path.join(root, "child.cjs");
  await writeFile(script, `
    const child = require("node:child_process").spawn("/usr/bin/sleep", ["20"], { stdio: "ignore" });
    require("node:fs").writeFileSync("child.pid", String(child.pid));
    child.unref();
  `);
  await service.capabilities(file);
  const pid = Number(await readFile(path.join(root, "child.pid"), "utf8"));
  await human("rust off");
  for (let attempt = 0; attempt < 50; attempt++) {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
    if (!stat || stat.includes(") Z ")) return;
    await delay(10);
  }
  assert.fail("Rust build child still running after mode switch");
});
