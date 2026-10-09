// Offline installed-Pi fixture: production adapters, real formatter subprocess.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import registerCodeFeedback from "../../../../code-feedback/index.ts";
import { registerApplyPatchTool } from "../../../src/tool.ts";
import { createEditToolDefinition } from "../../../src/edit-tool.ts";

export default function (pi) {
  const root = process.env.PATCH_FEEDBACK_TEST_ROOT;
  assert(root && root === process.cwd(), "Use the isolated integration runner");
  let round = 0;
  const cancelled = process.env.PATCH_FEEDBACK_ORDER === "cancel";
  let cancelPoll;
  if (process.env.PATCH_FEEDBACK_ORDER === "feedback-first") registerCodeFeedback(pi);
  registerApplyPatchTool(pi);
  pi.registerTool(createEditToolDefinition(root, pi));
  if (process.env.PATCH_FEEDBACK_ORDER !== "feedback-first") registerCodeFeedback(pi);
  pi.on("session_start", (_event, ctx) => {
    pi.setActiveTools(["apply_patch", "edit"]);
    if (cancelled) cancelPoll = setInterval(async () => {
      try { await fs.access(path.join(root, "ready")); }
      catch { return; }
      clearInterval(cancelPoll);
      ctx.abort();
    }, 10);
  });
  pi.on("session_shutdown", () => clearInterval(cancelPoll));
  pi.on("tool_result", async (event) => {
    if (event.toolName !== "apply_patch" && event.toolName !== "edit") return;
    // Formatting settled inside the tool, before any result hook.
    if (event.toolCallId === "applied") {
      assert.equal(await fs.readFile(path.join(root, "final.go"), "utf8"), "THREE\n", JSON.stringify(event.details));
    }
    if (event.toolCallId === "edit") {
      assert.equal(await fs.readFile(path.join(root, "edit.go"), "utf8"), "VALUE TWO\n", JSON.stringify(event.details));
    }
    return { details: { ...event.details, composed: true } };
  });
  pi.on("agent_end", async (_event, ctx) => {
    await fs.writeFile(path.join(root, "report.json"), JSON.stringify({
      bun: process.versions.bun, entries: ctx.sessionManager.getBranch(),
    }));
  });
  const envelope = (body) => `*** Begin Patch\n${body}\n*** End Patch\n`;
  const calls = cancelled ? [
    ["cancelled", envelope("*** Add File: cancel.go\n+before-format")],
  ] : [
    ["applied", envelope("*** Add File: first.go\n+one\n*** Update File: first.go\n*** Move to: final.go\n@@\n-one\n+two\n*** Update File: final.go\n@@\n-two\n+three")],
    ["partial", envelope("*** Add File: partial.go\n+partial\n*** Update File: missing.go\n@@\n-old\n+new")],
    ["rejected", envelope("*** Update File: other-missing.go\n@@\n-old\n+new")],
    ["edit", { path: "edit.go", edits: [{ oldText: "one", newText: "two" }] }],
    // A separate file: a pending sibling on edit.go would make hook formatting skip it by timing.
    ["edit-rejected", { path: "untouched.go", edits: [{ oldText: "absent", newText: "x" }] }],
  ];
  pi.registerProvider("patch-feedback-test", {
    baseUrl: "http://invalid.invalid", apiKey: "test-only", api: "patch-feedback-test",
    models: [{
      id: "deterministic", name: "Offline patch feedback test", reasoning: false,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000, maxTokens: 4096,
    }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const callsThisTurn = round++ === 0 ? calls.map(([id, args]) => ({
        type: "toolCall", id, ...(typeof args === "string"
          ? { name: "apply_patch", arguments: { patch: args } } : { name: "edit", arguments: args }),
      })) : [];
      const message = {
        role: "assistant", content: callsThisTurn.length ? callsThisTurn : [{ type: "text", text: "done" }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: callsThisTurn.length ? "toolUse" : "stop", timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: message });
      callsThisTurn.forEach((toolCall, contentIndex) => {
        stream.push({ type: "toolcall_start", contentIndex, partial: message });
        stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
      });
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
}
