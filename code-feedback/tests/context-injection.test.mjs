import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { registerLspCommand } from "../src/commands/lsp.ts";
import { createDefaultConfig, registerFlags, resolveConfig } from "../src/config.ts";
import { registerDelayedFeedback } from "../src/events/context.ts";
import { contentHash, createRuntime, recordFileMutation, setProjectRoot } from "../src/runtime.ts";

test("delayed context injection is enabled by default and has a CLI opt-out", () => {
  const flags = new Map();
  registerFlags({
    registerFlag(name, definition) {
      flags.set(name, definition);
    },
  });

  assert.equal(createDefaultConfig().contextInjection, true);
  assert.match(flags.get("code-feedback-no-context").description, /delayed LSP diagnostics/);
  assert.match(flags.get("code-feedback-lsp-max-clients").description, /active LSP client processes/);
  assert.match(flags.get("code-feedback-lsp-start-concurrency").description, /simultaneous LSP initializations/);

  const config = resolveConfig({
    getFlag(name) {
      return name === "code-feedback-no-context";
    },
  });
  assert.equal(config.contextInjection, false);
  assert.equal(config.lsp.enabled, true);
  assert.equal(config.lsp.maxActiveClients, 8);
  assert.equal(config.lsp.initializationConcurrency, 2);
  assert.equal(config.autoFormat, true);

  const bounded = resolveConfig({
    getFlag(name) {
      if (name === "code-feedback-lsp-max-clients") return "999";
      if (name === "code-feedback-lsp-start-concurrency") return "0";
      return false;
    },
  });
  assert.equal(bounded.lsp.maxActiveClients, 32);
  assert.equal(bounded.lsp.initializationConcurrency, 1);
});

test("/lsp context controls injection without consuming queued feedback while disabled", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-code-feedback-context-"));
  const filePath = path.join(root, "probe.ts");
  const content = "export const value = 1;\n";
  await writeFile(filePath, content, "utf8");

  const runtime = createRuntime(createDefaultConfig());
  setProjectRoot(runtime, root);
  const mutation = recordFileMutation(runtime, filePath);
  runtime.delayedFeedback.push({
    edit: { filePath, displayPath: "probe.ts" },
    id: "delayed:edit-1",
    editId: "edit-1",
    filePath,
    mutationGeneration: mutation.generation,
    workspaceGeneration: runtime.fileMutationCounter,
    contentHash: contentHash(content),
    turnIndex: 1,
    writeIndex: 1,
    queuedAt: Date.now(),
    text: "code-feedback delayed LSP diagnostics:\n  probe.ts: 1 error",
  });

  const commands = new Map();
  const notifications = [];
  const lspService = {
    configure() {},
    getStatus() {
      return { activeClients: 0, clients: [], unavailableServers: [] };
    },
  };
  const formatService = {
    configure() {},
    getStatus() { return { recentRuns: [], commands: [] }; },
  };
  registerLspCommand({
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
  }, runtime, lspService, formatService);

  const command = commands.get("lsp");
  assert.ok(command);
  assert.deepEqual(
    command.getArgumentCompletions("context ").map((entry) => entry.value),
    ["status", "on", "off", "toggle"],
  );

  const ctx = {
    cwd: root,
    isProjectTrusted: () => true,
    ui: {
      notify(message, level) {
        notifications.push({ message, level });
      },
      setStatus() {},
    },
  };

  try {
    const hooks = new Map();
    registerDelayedFeedback({ registerMessageRenderer() {}, on: (name, handler) => hooks.set(name, handler) }, runtime);
    assert.equal(hooks.has("context"), false);
    const boundary = { outcome: "completed", entries: Object.freeze([{ type: "custom", customType: "prior" }]) };
    const queued = runtime.delayedFeedback[0];
    await command.handler("context off", ctx);
    assert.equal(runtime.config.contextInjection, false);
    assert.equal(hooks.get("turn_end")(boundary), undefined);
    assert.equal(runtime.delayedFeedback.length, 1);
    assert.match(notifications.at(-1).message, /disabled/);

    await command.handler("context on", ctx);
    assert.equal(runtime.config.contextInjection, true);
    assert.equal(hooks.get("turn_end")({ ...boundary, outcome: "aborted" }), undefined);
    const result = hooks.get("turn_end")(boundary);
    const message = {
      customType: "code-feedback:delayed-diagnostics",
      display: true,
      details: { piCodeFeedback: { edits: [queued.edit] } },
      content: result.entries.at(-1).content,
    };
    assert.match(message.content, /Delayed code-feedback LSP feedback/);
    assert.deepEqual(result, { entries: [...boundary.entries, { type: "custom_message", ...message }] });
    assert.equal(hooks.get("before_agent_start")(), undefined);
    runtime.delayedFeedback.push(queued);
    assert.deepEqual(hooks.get("before_agent_start")(), { message });
    assert.equal(hooks.get("turn_end")(boundary), undefined);
    assert.equal(runtime.delayedFeedback.length, 0);

    await command.handler("context toggle", ctx);
    assert.equal(runtime.config.contextInjection, false);
    await command.handler("context status", ctx);
    assert.match(notifications.at(-1).message, /context injection: disabled/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
