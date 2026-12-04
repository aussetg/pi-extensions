import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { createDefaultConfig } from "../src/config.ts";
import { createDiagnosticSnapshot } from "../src/diagnostics/snapshots.ts";
import { handleToolCall } from "../src/events/tool-call.ts";
import { registerDelayedFeedback, takeDelayedMessage } from "../src/events/context.ts";
import { handleToolResult } from "../src/events/tool-result.ts";
import { createRuntime, setProjectRoot } from "../src/runtime.ts";
import { inactiveFormatService, inactiveLspService } from "./helpers/inactive-services.mjs";

test("slow after diagnostics use the inline budget and arrive through delayed context", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-code-feedback-delayed-"));
  const filePath = path.join(root, "probe.ts");
  await writeFile(filePath, "export const value = 1;\n", "utf8");

  const runtime = createRuntime(createDefaultConfig());
  runtime.config.autoFormat = false;
  runtime.config.diagnostics.inlineTimeoutMs = 25;
  runtime.config.diagnostics.maxInline = 1;
  runtime.config.diagnostics.timeoutMs = 500;
  runtime.config.diagnostics.delayedTimeoutMs = 900;
  runtime.config.diagnostics.settleMs = 0;
  setProjectRoot(runtime, root);

  const diagnostic = {
    uri: pathToFileURL(filePath).href,
    range: {
      start: { line: 1, character: 14 },
      end: { line: 1, character: 19 },
    },
    severity: "error",
    message: "Delayed diagnostic\nsecond line\nthird line\nexpanded detail\nfifth line\nsixth line\nseventh line\neighth line\nbeyond expanded limit",
    source: "test-lsp",
    code: "TDELAY",
  };

  const refreshOptions = [];
  const lspService = {
    ...inactiveLspService,
    notifyFileMutations() {},
    cachedDiagnosticsIfKnown() {
      return createDiagnosticSnapshot([]);
    },
    prewarm() {},
    async diagnosticsForFileDetailed(_filePath, _content, options) {
      refreshOptions.push(options);
      const now = Date.now();
      if (refreshOptions.length === 1) {
        return {
          snapshot: createDiagnosticSnapshot([], now),
          fresh: false,
          timedOut: true,
          requestedAt: now,
          completedAt: now,
        };
      }
      return {
        snapshot: createDiagnosticSnapshot([
          diagnostic,
          { ...diagnostic, severity: "warning", message: "Over-limit finding" },
        ], now),
        fresh: true,
        timedOut: false,
        requestedAt: now,
        completedAt: now,
      };
    },
  };

  try {
    await handleToolCall(
      { toolName: "edit", toolCallId: "edit-1", input: { path: "probe.ts" } },
      { cwd: root },
      runtime,
      lspService,
    );

    await writeFile(filePath, "export const value = 2;\n", "utf8");
    const result = await handleToolResult(
      {
        toolName: "edit",
        toolCallId: "edit-1",
        input: { path: "probe.ts" },
        details: {
          diff: "@@ -1,1 +1,1 @@\n-export const value = 1;\n+export const value = 2;\n",
        },
        content: [{ type: "text", text: "edited" }],
        isError: false,
      },
      { cwd: root },
      runtime,
      lspService,
      inactiveFormatService,
    );

    assert.equal(result, undefined);
    assert.equal(refreshOptions[0].timeoutMs, 25);
    assert.equal(refreshOptions[0].settleMs, 0);

    await waitFor(() => runtime.delayedFeedback.length === 1);
    assert.equal(refreshOptions[1].timeoutMs, 900);
    assert.equal(refreshOptions[1].settleMs, 0);

    runtime.config.contextInjection = false;
    assert.equal(takeDelayedMessage(runtime), undefined);
    assert.equal(runtime.delayedFeedback.length, 1);

    runtime.config.contextInjection = true;
    const context = takeDelayedMessage(runtime);
    assert.ok(context);
    assert.match(context.content, /Delayed code-feedback LSP feedback/);
    assert.match(context.content, /test-lsp\/TDELAY/);
    assert.match(context.content, /beyond expanded limit/);
    assert.equal(context.display, true);
    const renderers = new Map();
    registerDelayedFeedback({ on() {}, registerMessageRenderer: (name, render) => renderers.set(name, render) }, runtime);
    const theme = { fg: (_, text) => text, bold: (text) => text };
    for (const expanded of [false, true]) {
      const rows = renderers.get(context.customType)(context, { expanded }, theme).render(80);
      const panel = rows.join("\n");
      assert.equal(rows[0].trim(), "", "delayed panel starts with a blank line above its header");
      assert.equal(rows.at(-1).trim(), "");
      assert.match(panel, /delayed code feedback · 1 error · 1 more hidden/);
      assert.match(panel, /ERROR probe\.ts:1:14 test-lsp\/TDELAY/);
      assert.match(panel, /second line/);
      assert.equal(panel.includes("expanded detail"), expanded);
      assert.doesNotMatch(panel, /beyond expanded limit|Over-limit finding|previous tool-result timeout/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("strict mode keeps the full after-diagnostic wait budget", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-code-feedback-strict-budget-"));
  const filePath = path.join(root, "probe.ts");
  await writeFile(filePath, "export const value = 1;\n", "utf8");

  const runtime = createRuntime(createDefaultConfig());
  runtime.config.autoFormat = false;
  runtime.config.strict = true;
  runtime.config.diagnostics.inlineTimeoutMs = 25;
  runtime.config.diagnostics.timeoutMs = 500;
  runtime.config.diagnostics.settleMs = 17;
  setProjectRoot(runtime, root);

  const refreshOptions = [];
  const lspService = {
    ...inactiveLspService,
    notifyFileMutations() {},
    cachedDiagnosticsIfKnown() {
      return createDiagnosticSnapshot([]);
    },
    prewarm() {},
    async diagnosticsForFileDetailed(_filePath, _content, options) {
      refreshOptions.push(options);
      const now = Date.now();
      return {
        snapshot: createDiagnosticSnapshot([], now),
        fresh: true,
        timedOut: false,
        requestedAt: now,
        completedAt: now,
      };
    },
  };

  try {
    await handleToolCall(
      { toolName: "edit", toolCallId: "edit-1", input: { path: "probe.ts" } },
      { cwd: root },
      runtime,
      lspService,
    );

    await writeFile(filePath, "export const value = 2;\n", "utf8");
    await handleToolResult(
      {
        toolName: "edit",
        toolCallId: "edit-1",
        input: { path: "probe.ts" },
        details: {
          diff: "@@ -1,1 +1,1 @@\n-export const value = 1;\n+export const value = 2;\n",
        },
        content: [{ type: "text", text: "edited" }],
        isError: false,
      },
      { cwd: root },
      runtime,
      lspService,
      inactiveFormatService,
    );

    assert.equal(refreshOptions[0].timeoutMs, 500);
    assert.equal(refreshOptions[0].settleMs, 17);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function waitFor(predicate) {
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(predicate(), true);
}

for (const [name, second] of [
  ["clean", { fresh: true, timedOut: false }],
  ["unknown", { fresh: false, timedOut: true }],
]) {
  test(`a pending refresh that ends ${name} stays silent`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), `pi-code-feedback-delayed-${name}-`));
    const filePath = path.join(root, "probe.ts");
    await writeFile(filePath, "export const value = 1;\n", "utf8");

    const runtime = createRuntime(createDefaultConfig());
    runtime.config.autoFormat = false;
    runtime.config.diagnostics.inlineTimeoutMs = 25;
    runtime.config.diagnostics.timeoutMs = 500;
    runtime.config.diagnostics.delayedTimeoutMs = 900;
    setProjectRoot(runtime, root);

    let calls = 0;
    const lspService = {
      ...inactiveLspService,
      notifyFileMutations() {},
      cachedDiagnosticsIfKnown: () => createDiagnosticSnapshot([]),
      prewarm() {},
      async diagnosticsForFileDetailed() {
        const now = Date.now();
        const result = calls++ === 0 ? { fresh: false, timedOut: true } : second;
        return { snapshot: createDiagnosticSnapshot([], now), ...result, requestedAt: now, completedAt: now };
      },
    };

    try {
      await handleToolCall({ toolName: "edit", toolCallId: "edit-1", input: { path: "probe.ts" } }, { cwd: root }, runtime, lspService);
      await writeFile(filePath, "export const value = 2;\n", "utf8");
      await handleToolResult({
        toolName: "edit",
        toolCallId: "edit-1",
        input: { path: "probe.ts" },
        details: { diff: "@@ -1,1 +1,1 @@\n-export const value = 1;\n+export const value = 2;\n" },
        content: [{ type: "text", text: "edited" }],
        isError: false,
      }, { cwd: root }, runtime, lspService, inactiveFormatService);

      await waitFor(() => calls === 2 && runtime.delayedDiagnosticRequests.size === 0);
      assert.equal(runtime.delayedFeedback.length, 0);
      assert.equal(takeDelayedMessage(runtime), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
