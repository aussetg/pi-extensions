// Explicit offline integration fixture. Mutates only the runner's temporary cwd.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { withMutationQueues } from "../../../src/apply.ts";
import { executePatchOperation } from "../../../src/patch-operation.ts";
import { registerApplyPatchTool } from "../../../src/tool.ts";

const patch = (...sections) => `*** Begin Patch\n${sections.join("\n")}\n*** End Patch\n`;
const add = (name) => `*** Add File: ${name}\n+hello`;
const update = (name) => `*** Update File: ${name}\n@@\n-old\n+new`;

export default function (pi) {
  const root = process.env.PATCH_OPERATION_TEST_ROOT;
  assert(root && root === process.cwd(), "Use the isolated integration runner");
  assert(process.versions.bun, "Requires installed standalone Pi");
  let round = 0;
  let queuesVerified = false;

  // Runs before the production result hook, proving detail composition on error.
  pi.on("tool_result", (event) => ({ details: { ...event.details, previousHandler: "preserved" } }));
  registerApplyPatchTool(pi);

  pi.on("session_start", async () => {
    pi.setActiveTools(["apply_patch"]);
    await fs.mkdir(path.join(root, "real"));
    await fs.symlink("real", path.join(root, "alias"));
    await fs.writeFile(path.join(root, "real/existing"), "old\n");
    for (const name of ["existing", "missing/child"]) {
      await withMutationQueues([
        path.join(root, "alias", name), path.join(root, "real", name),
      ], async () => {});
    }

    // Share the actual built-in queue, not a test implementation.
    let entered, release;
    const ready = new Promise((resolve) => { entered = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    const owner = withFileMutationQueue(path.join(root, "real/existing"), async () => {
      entered();
      await held;
    });
    await ready;
    const controller = new AbortController();
    try {
      const cancelled = executePatchOperation({
        cwd: root, input: patch(update("alias/existing")), signal: controller.signal,
      });
      await delay(30);
      controller.abort();
      assert.equal((await cancelled).mutation.outcome, "rejected");
      assert.equal(await fs.readFile(path.join(root, "real/existing"), "utf8"), "old\n");
    } finally {
      release();
      await owner;
    }
    const result = await executePatchOperation({ cwd: root, input: patch(update("alias/existing")) });
    assert.equal(result.mutation.outcome, "applied");
    assert.equal(await fs.readFile(path.join(root, "real/existing"), "utf8"), "new\n");
    queuesVerified = true;
  });

  pi.on("agent_end", async (_event, ctx) => {
    await fs.writeFile(path.join(root, "report.json"), JSON.stringify({
      queuesVerified, bun: process.versions.bun, entries: ctx.sessionManager.getBranch(),
    }));
  });

  const calls = [
    ["applied", patch(add("created"))],
    ["rejected", patch(update("missing"))],
    ["partial", patch(add("partial-created"), update("other-missing"))],
  ];
  pi.registerProvider("patch-operation-test", {
    baseUrl: "http://invalid.invalid", apiKey: "test-only", api: "patch-operation-test",
    models: [{
      id: "deterministic", name: "Offline patch operation test", reasoning: false,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000, maxTokens: 4096,
    }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const content = round++ === 0 ? calls.map(([id, patch]) => ({
        type: "toolCall", id, name: "apply_patch", arguments: { patch },
      })) : [];
      const message = {
        role: "assistant", content: content.length ? content : [{ type: "text", text: "done" }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: content.length ? "toolUse" : "stop", timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: message });
      content.forEach((toolCall, contentIndex) => {
        stream.push({ type: "toolcall_start", contentIndex, partial: message });
        stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
      });
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
}
