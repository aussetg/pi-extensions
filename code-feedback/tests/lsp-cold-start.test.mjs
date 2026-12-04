import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createDefaultConfig } from "../src/config.ts";
import { handleToolCall } from "../src/events/tool-call.ts";
import { handleToolResult } from "../src/events/tool-result.ts";
import { createLspService } from "../src/lsp/service.ts";
import { cancelDelayedDiagnostics, createRuntime, setProjectRoot } from "../src/runtime.ts";
import { CODE_FEEDBACK_DETAILS_KEY } from "../src/types.ts";
import { inactiveFormatService } from "./helpers/inactive-services.mjs";

const fakeServer = fileURLToPath(new URL("./fixtures/fake-lsp-server.mjs", import.meta.url));
const warmMs = 25;
const coldMs = 1500;

test("cold diagnostic allowance survives prewarming and resets for each workspace and restart", async (t) => {
  const { root, filePath, service } = await setup(t);
  const budget = (files = [filePath]) => service.diagnosticTimeoutMs(files, warmMs, coldMs);
  assert.equal(budget(), coldMs);
  assert.equal(service.getStatus().clientResources.starts, 0, "budget selection must not start processes");
  service.prewarm(filePath);
  await service.capabilities(filePath, undefined, "typescript");
  assert.equal(service.getStatus().clients[0].state, "ready");
  assert.equal(budget(), coldMs, "initialize alone does not warm diagnostics");

  const result = await service.diagnosticsForFileDetailed(filePath, "const value = 1;\n", {
    timeoutMs: budget(), settleMs: 0,
  });
  assert.equal(result?.fresh, true);
  assert.equal(budget(), warmMs);
  assert.equal(budget([path.join(root, "other.ts")]), warmMs, "warmth is per server, not per file");

  const nested = path.join(root, "nested");
  await mkdir(nested);
  await writeFile(path.join(nested, "tsconfig.json"), "{}\n");
  assert.equal(budget([filePath, path.join(nested, "other.ts")]), coldMs);
  assert.equal(budget(), warmMs, "another workspace does not cool the first one");

  await service.restart();
  assert.equal(budget(), coldMs);
});

test("an automatically restarted process gets a new first-analysis allowance", async (t) => {
  const { filePath, service } = await setup(t);
  await service.diagnosticsForFileDetailed(filePath, "const value = 1;\n", { timeoutMs: coldMs, settleMs: 0 });
  assert.equal(service.diagnosticTimeoutMs([filePath], warmMs, coldMs), warmMs);
  process.kill(service.getStatus().clients[0].pid, "SIGKILL");
  await waitFor(() => service.getStatus().clients[0].state === "failed");
  await service.capabilities(filePath, undefined, "typescript");
  assert.equal(service.getStatus().clients[0].restartCount, 1);
  assert.equal(service.diagnosticTimeoutMs([filePath], warmMs, coldMs), coldMs);
});

test("automatic hook feedback waits through cold startup then returns to the warm budget", async (t) => {
  const { root, filePath, runtime, service } = await setup(t, "initialize-delay-150");
  const result = await editThroughHooks(root, filePath, runtime, service);
  const feedback = result?.details?.[CODE_FEEDBACK_DETAILS_KEY];
  assert.equal(feedback?.edits[0].diagnostics.linked.length, 1);
  assert.equal(runtime.delayedDiagnosticRequests.size, 0);
  assert.equal(runtime.delayedFeedback.length, 0);
  assert.equal(service.diagnosticTimeoutMs([filePath], warmMs, coldMs), warmMs);
});

test("a real first-analysis timeout consumes the allowance without extending explicit deadlines", async (t) => {
  const { filePath, service } = await setup(t, "pull-delay-200");
  await service.capabilities(filePath, undefined, "typescript");
  assert.equal(service.diagnosticTimeoutMs([filePath], warmMs, coldMs), coldMs);
  const result = await service.diagnosticsForFileDetailed(filePath, "const value = 1;\n", {
    timeoutMs: 50, settleMs: 0,
  });
  assert.equal(result?.timedOut, true, "explicit callers retain their exact deadline");
  await waitFor(() => service.getStatus().clients[0].lastDiagnosticOutcome === "timeout");
  assert.equal(service.diagnosticTimeoutMs([filePath], warmMs, coldMs), warmMs);
});

test("cancelling the first analysis preserves the cold allowance for its replacement", async (t) => {
  const { filePath, service } = await setup(t, "pull-delay-200");
  await service.capabilities(filePath, undefined, "typescript");
  const controller = new AbortController();
  const pending = service.diagnosticsForFileDetailed(filePath, "const value = 1;\n", {
    timeoutMs: coldMs, settleMs: 0, signal: controller.signal,
  });
  await sleep(30);
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError");
  assert.equal(service.diagnosticTimeoutMs([filePath], warmMs, coldMs), coldMs);
});

test("cold automatic feedback remains cancellable during initialization", async (t) => {
  const { root, filePath, runtime, service } = await setup(t, "initialize-delay-500");
  const controller = new AbortController();
  const pending = editThroughHooks(root, filePath, runtime, service, controller.signal);
  await waitFor(() => service.getStatus().clients.some((client) => client.state === "starting"));
  controller.abort();
  await pending;
  assert.equal(runtime.delayedDiagnosticRequests.size, 0);
  assert.equal(runtime.delayedFeedback.length, 0);
});

async function setup(t, mode = "diagnostics") {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-code-feedback-cold-"));
  const filePath = path.join(root, "probe.ts");
  await writeFile(filePath, "const value = 1;\n");
  await writeFile(path.join(root, "tsconfig.json"), "{}\n");
  const runtime = createRuntime(createDefaultConfig());
  runtime.config.autoFormat = false;
  runtime.config.diagnostics.inlineTimeoutMs = warmMs;
  runtime.config.diagnostics.coldStartTimeoutMs = coldMs;
  setProjectRoot(runtime, root);
  const service = createLspService({
    projectRoot: root,
    idleTimeoutMs: 0,
    serverOverrides: {
      typescript: { command: process.execPath, args: [fakeServer, "cold", "COLD", "1", "", mode] },
    },
  });
  t.after(async () => {
    cancelDelayedDiagnostics(runtime);
    await service.shutdownAll();
    await rm(root, { recursive: true, force: true });
  });
  return { root, filePath, runtime, service };
}

async function editThroughHooks(root, filePath, runtime, service, signal) {
  const call = { toolName: "edit", toolCallId: "cold-edit", input: { path: filePath } };
  await handleToolCall(call, { cwd: root }, runtime, service);
  await writeFile(filePath, "const value = 2;\n");
  return handleToolResult({
    ...call, content: [{ type: "text", text: "edited" }], isError: false,
  }, { cwd: root, signal }, runtime, service, inactiveFormatService);
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.ok(predicate(), "timed out waiting for LSP lifecycle");
}
