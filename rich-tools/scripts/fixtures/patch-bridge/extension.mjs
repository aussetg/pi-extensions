// Offline integration of production Bash, patch bridge, and feedback.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { existsSync, appendFileSync } from "node:fs";
import { withFileMutationQueue, createBashTool } from "@earendil-works/pi-coding-agent";
import { PatchBridgeServer } from "../../../src/patch-bridge/server.ts";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { Container, Spacer } from "@earendil-works/pi-tui";
import registerCodeFeedback from "../../../../code-feedback/index.ts";
import { registerApplyPatchTool } from "../../../src/tool.ts";
import { registerRichToolRenderers } from "../../../src/rich-tools/extension.ts";
import { resetShellAnalysisService } from "../../../src/shell-analysis/service.ts";

export default function (pi) {
  const root = process.env.PATCH_BRIDGE_TEST_ROOT;
  const scenario = process.env.PATCH_BRIDGE_TEST_SCENARIO;
  assert(root && root === process.cwd() && scenario, "Use the isolated bridge integration runner");
  let round = 0;
  let poll;
  let reloaded = false, releaseQueue, queueOwner, abortRequested = false, sessionContext;
  const originalOpen = PatchBridgeServer.prototype.open;
  if (scenario === "applying") {
    // Fault injection only in this isolated fixture: cancel the real agent
    // between commit writes, without replacing its patch/rollback implementation.
    PatchBridgeServer.prototype.open = function (options) {
      return originalOpen.call(this, { ...options, progress(message, id) {
        if (message === "2/2 commit create_file second") {
          assert(existsSync(path.join(root, "first")), "First commit must already have happened");
          appendFileSync(path.join(root, "commit-observed"), "first committed\n");
          sessionContext.abort();
        }
        options.progress?.(message, id);
      } });
    };
  }
  const tools = new Map(), entryRenderers = new Map();
  const renderEvents = [];
  let hiddenLiveEntries = 0;
  const instrumentedPi = {
    ...pi,
    appendEntry(customType, data) {
      const result = pi.appendEntry(customType, data);
      const renderer = entryRenderers.get(customType);
      if (renderer) {
        const component = renderer({ type: "custom", customType, data },
          { expanded: false }, sessionContext.ui.theme);
        assert.equal(component, undefined, "Live receipts must not reserve transcript spacer rows");
        hiddenLiveEntries++;
      }
      return result;
    },
    registerTool(definition) { tools.set(definition.name, definition); pi.registerTool(definition); },
    registerEntryRenderer(name, renderer) { entryRenderers.set(name, renderer); pi.registerEntryRenderer(name, renderer); },
  };
  registerCodeFeedback(pi);
  registerApplyPatchTool(pi);
  // A prior hook's details must survive both successful and failed Bash calls.
  pi.on("tool_result", (event) => event.toolName === "bash"
    ? { details: { ...event.details, composed: true } } : undefined);
  registerRichToolRenderers(instrumentedPi);
  const plain = (lines) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  const renderResult = (result, ctx) => tools.get("bash").renderResult(result,
    { expanded: true, isPartial: false }, ctx.ui.theme,
    { cwd: root, toolCallId: result.toolCallId, isPartial: false, isError: result.isError, invalidate() {} },
  );
  pi.on("tool_execution_update", (event, ctx) => {
    if (!event.partialResult?.details?.piPatchBridge) return;
    if (scenario === "queued" && !abortRequested) {
      abortRequested = true;
      ctx.abort();
      setTimeout(() => releaseQueue(), 75);
    }
    const lines = tools.get("bash").renderResult(event.partialResult,
      { expanded: false, isPartial: true }, ctx.ui.theme,
      { cwd: root, toolCallId: event.toolCallId, isPartial: true, invalidate() {} },
    ).render(100);
    renderEvents.push(plain(lines));
  });
  pi.on("session_start", async (event, ctx) => {
    sessionContext = ctx;
    reloaded = event.reason === "reload";
    await fs.appendFile(path.join(root, "lifecycle.log"), `start:${event.reason}\n`);
    pi.setActiveTools(scenario === "disabled-tool" ? ["bash"] : scenario === "edit" ? ["bash", "edit"] : ["bash", "apply_patch"]);
    if (scenario === "queued") {
      let entered;
      const ready = new Promise((resolve) => { entered = resolve; });
      const held = new Promise((resolve) => { releaseQueue = resolve; });
      queueOwner = withFileMutationQueue(path.join(root, "queued.go"), async () => { entered(); await held; });
      await ready;
    }
    if (scenario === "isolation") {
      assert(!Object.keys(process.env).some((key) => key.startsWith("PI_PATCH_BRIDGE_")));
      const command = `test -z "$PI_PATCH_BRIDGE_CAPABILITY$PI_PATCH_BRIDGE_SOCKET$PI_PATCH_BRIDGE_BIN"; ` +
        `/usr/bin/node ${JSON.stringify(path.resolve(import.meta.dirname, "../../../bin/apply_patch.mjs"))} ` +
        `'*** Begin Patch\n*** Add File: forbidden-unmanaged\n+never\n*** End Patch\n'`;
      // A real unwrapped Pi tool and pi.exec both lack bridge authority.
      // Pi <= 0.85 rejects a failed command; Pi 1.x resolves it with isError.
      const unmanaged = await createBashTool(root).execute("unmanaged", { command })
        .then((result) => { assert.equal(result.isError, true); return JSON.stringify(result.content); }, (error) => error.message);
      assert.match(unmanaged, /No active[^]*code 2/);
      const child = await pi.exec("/usr/bin/python", ["-c",
        'import os,shutil; assert not any(k.startswith("PI_PATCH_BRIDGE_") for k in os.environ); assert shutil.which("apply_patch") is None; print("unmanaged child has no bridge")',
      ]);
      assert.equal(child.code, 0, child.stderr);
      const worker = await pi.exec("/usr/bin/node", [
        path.join(import.meta.dirname, "worker-probe.mjs"),
        path.resolve(import.meta.dirname, "../../../bin/apply_patch.mjs"),
      ]);
      assert.equal(worker.code, 0, worker.stderr);
      await fs.writeFile(path.join(root, "isolation-verified"), child.stdout + worker.stdout);
    }
    if (scenario === "abort") poll = setInterval(async () => {
      try { await fs.access(path.join(root, "ready")); } catch { return; }
      clearInterval(poll);
      ctx.abort();
    }, 10);
  });
  pi.on("session_shutdown", async (event) => {
    clearInterval(poll);
    releaseQueue?.();
    await queueOwner;
    if (scenario === "applying") PatchBridgeServer.prototype.open = originalOpen;
    await fs.appendFile(path.join(root, "lifecycle.log"), `shutdown:${event.reason}\n`);
    resetShellAnalysisService();
  });
  pi.registerCommand("bridge-test-reload", {
    description: "Isolated bridge integration reload",
    handler: async (_args, ctx) => { await ctx.reload(); },
  });
  pi.on("tool_execution_end", async (event) => {
    if (scenario !== "late-client" || event.toolCallId !== "late-client") return;
    // This event follows the production Bash wrapper's finalization.
    await fs.writeFile(path.join(root, "late-go"), "");
    for (let i = 0; i < 1000; i++) {
      if (existsSync(path.join(root, "late-result.json"))) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Late client did not settle");
  });
  pi.on("agent_end", async (_event, ctx) => {
    await queueOwner;
    const entries = ctx.sessionManager.getBranch();
    const rendered = entries.filter((entry) => entry.type === "message" && entry.message.toolName === "bash")
      .map((entry) => ({
        id: entry.message.toolCallId,
        lines: plain(renderResult(entry.message, ctx).render(100)),
        narrow: plain(renderResult(entry.message, ctx).render(30)),
      }));
    const fallback = [];
    for (const entry of entries.filter((entry) => entry.type === "custom" && entryRenderers.has(entry.customType))) {
      const component = entryRenderers.get(entry.customType)(entry, { expanded: true }, ctx.ui.theme);
      // Pi 0.85.1 CustomEntryComponent owns this spacer. An empty component is
      // not equivalent to an absent one: it leaves a blank transcript row.
      const host = new Container();
      if (component) {
        host.addChild(new Spacer(1));
        host.addChild(component);
      }
      const lines = host.render(100);
      assert(lines.length === 0 || lines.some((line) => plain([line]).trim()),
        "Hidden or coalesced records must not leave host-only spacer rows");
      if (lines.length) fallback.push(plain(lines));
    }
    await fs.writeFile(path.join(root, "report.json"), JSON.stringify({
      bun: process.versions.bun, entries, rendered, fallback, renderEvents, reloaded, hiddenLiveEntries,
    }));
  });
  const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  const patch = (body) => quote(`*** Begin Patch\n${body}\n*** End Patch\n`);
  const cli = quote(path.resolve(import.meta.dirname, "../../../bin/apply_patch.mjs"));
  const calls = scenario === "restore" ? [] : scenario === "normal" ? [
    ["alpha", `cd nested && /usr/bin/python ${quote(path.join(root, "generate.py"))} && cat alpha.go`],
    ["beta", `apply_patch ${patch("*** Add File: beta.go\n+beta")} > /dev/null; echo later-output; exit 17`],
    ["partial", `apply_patch ${patch("*** Add File: partial.go\n+partial\n*** Update File: missing.go\n@@\n-old\n+new")} && touch should-not-exist`],
    ["restricted", `${quote(path.join(root, "restricted-client"))} /usr/bin/node ${cli} ${patch("*** Add File: forbidden\n+never")}`],
    ["invalid", `PI_PATCH_BRIDGE_CAPABILITY=${"f".repeat(64)} apply_patch ${patch("*** Add File: invalid\n+never")}`],
  ] : scenario === "edit" ? [
    // apply_edit follows the edit tool; apply_patch stays unavailable without its tool.
    ["edit", `cd nested && printf '%s' ${quote(JSON.stringify([{ path: "../shared.go", edits: [
      { oldText: " 0", newText: " 1", replaceAll: true, expectedCount: 2 }] }]))} | apply_edit && cat ../shared.go`],
    ["edit-rejected", `apply_edit ${quote(JSON.stringify([
      { path: "shared.go", edits: [{ oldText: "LEFT", newText: "never" }] },
      { path: "shared.go.missing", edits: [{ oldText: "a", newText: "b" }] }]))}; echo "exit=$?"`],
    ["edit-no-patch", `apply_patch ${patch("*** Add File: forbidden-patch\n+never")}; echo "exit=$?"`],
  ] : scenario === "isolation" ? [
    ["isolation", "test -n \"$PI_PATCH_BRIDGE_CAPABILITY\" && test -n \"$PI_PATCH_BRIDGE_SOCKET\" && test -n \"$PI_PATCH_BRIDGE_BIN\" && printf 'managed bridge available\\n'"],
  ] : ["off", "disabled-tool", "untrusted"].includes(scenario) ? [
    ["off", "test -z \"$PI_PATCH_BRIDGE_CAPABILITY$PI_PATCH_BRIDGE_SOCKET$PI_PATCH_BRIDGE_BIN\" && printf 'bridge absent\\n'"],
  ] : scenario === "queued" ? [
    ["queued", `apply_patch ${patch("*** Add File: queued.go\n+queued")}`],
  ] : scenario === "applying" ? [
    ["applying", `apply_patch ${patch("*** Add File: first\n+first\n*** Add File: second\n+second")}`],
  ] : scenario === "reload" ? [
    ["completed", `printf '%s' "$PI_PATCH_BRIDGE_SOCKET" > old-endpoint; apply_patch ${patch("*** Add File: completed\n+saved-before-reload")}`],
    ["interrupted", `/usr/bin/python ${quote(path.join(root, "background.py"))}`],
  ] : ["lost-client", "late-client", "overlap", "overwhelmed"].includes(scenario) ? [
    ...(["overlap"].includes(scenario) ? ["left", "right"] : [scenario]).map((id) =>
      [id, `/usr/bin/python ${quote(path.join(root, "scenario.py"))} ${id}`]),
  ] : scenario === "parent-exit" ? [
    ["parent-exit", `/usr/bin/python ${quote(path.join(root, "background.py"))}`],
  ] : [
    [scenario, `apply_patch ${patch("*** Add File: cancel.go\n+before")}`, scenario === "deadline" ? 1.5 : undefined],
  ];
  pi.registerProvider("patch-bridge-test", {
    baseUrl: "http://invalid.invalid", apiKey: "test-only", api: "patch-bridge-test",
    models: [{
      id: "deterministic", name: "Offline patch bridge test", reasoning: false,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000, maxTokens: 4096,
    }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const selected = scenario === "reload" && reloaded ? [
        ["after-reload", `test ! -e "$(cat old-endpoint)" && apply_patch ${patch("*** Add File: after-reload\n+new-generation")}`],
      ] : calls;
      const tools = round++ === 0 ? selected.map(([id, command, timeout]) => ({
        type: "toolCall", id, name: "bash", arguments: { command, ...(timeout ? { timeout } : {}) },
      })) : [];
      const message = {
        role: "assistant", content: tools.length ? tools : [{ type: "text", text: "done" }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: tools.length ? "toolUse" : "stop", timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: message });
      tools.forEach((toolCall, contentIndex) => {
        stream.push({ type: "toolcall_start", contentIndex, partial: message });
        stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
      });
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
}
