// Offline integration of Bash `files` in installed Pi: production Bash
// wrapper, patch bridge, code-feedback and renderers, with a deterministic
// provider that issues one scripted turn after another.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { Container, Spacer } from "@earendil-works/pi-tui";
import registerCodeFeedback from "../../../../code-feedback/index.ts";
import { registerRichToolRenderers } from "../../../src/rich-tools/extension.ts";
import { resetShellAnalysisService } from "../../../src/shell-analysis/service.ts";
import { readNestedViews, renderNestedView } from "../../../src/nested-tools.ts";

const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

// Each entry is one assistant turn: [id, tool, arguments] calls run together.
const TURNS = {
  tools: [
    [["ast-grep", "bash", { command: "ast-grep run -l rust -p 'HashMap::new()' -r 'HashMap::default()' -U crate/src", files: ["crate/src/**/*.rs"] }]],
    [["comby", "bash", { command: "comby 'old(:[x])' 'new(:[x])' .go -d go -i", files: ["go/**/*.go"] }]],
    [["sed", "bash", { command: "sed -i 's/alpha/beta/' go/a.go", files: ["go/a.go"] }]],
    [["python", "bash", { command: "python3 script.py", files: ["go/**/*.go"] }]],
    [["cargo", "bash", { command: "cd crate && cargo fmt", files: ["crate/src/**/*.rs"] }]],
    [["exact", "bash", { command: "sed -i 's/x := 1/x := 2/' exact.go", files: ["exact.go"], format: false }]],
    [["failed", "bash", { command: "sed -i 's/one/two/' go/fail.go; exit 3", files: ["go/fail.go"] }]],
    [["timeout", "bash", { command: "sed -i 's/slow/fast/' go/slow.go; sleep 5", files: ["go/slow.go"], timeout: 1 }]],
    [["child", "bash", {
      command: `printf '%s' ${quote(JSON.stringify([{ path: "go/child.go", edits: [{ oldText: "child", newText: "CHILD" }] }]))} | apply_edit`,
      files: ["go/child.go"],
    }]],
    [["limit", "bash", { command: "touch should-not-exist", files: ["many/*.txt"] }]],
  ],
  concurrency: [[
    ["holder", "bash", { command: "sed -i 's/LEFT 0/LEFT 1/' shared.go; touch started; sleep 1", files: ["shared.go"] }],
    ["native", "edit_when_started", {}],
  ]],
  abort: [[["abort", "bash", { command: "sed -i 's/before/after/' go/abort.go; touch ready; sleep 10", files: ["go/abort.go"] }]]],
  // Pi's own codemode: a script runs Bash and edits through ctx.executeTool.
  nested: [[["script", "codemode", { code: [
    `const edit = ${JSON.stringify(JSON.stringify([{ path: "go/n.go", edits: [{ oldText: "two", newText: "TWO" }] }]))};`,
    "const files = await tools.bash({ command: \"sed -i 's/one/two/' go/n.go && printf '%s' '\" + edit + \"' | apply_edit > /dev/null; exit 3\", files: ['go/n.go'] });",
    "const colour = await tools.bash({ command: 'ls --color=always go/n.go' });",
    "await tools.edit({ path: 'go/e.go', edits: [{ oldText: 'x := 1', newText: 'x := 2' }] });",
    "await tools.write({ path: 'go/w.go', content: 'package a // written\\n' });",
    "const failed = await tools.edit({ path: 'go/e.go', edits: [{ oldText: 'missing', newText: 'y' }] }).then(() => 'resolved', (e) => e.message);",
    "return { files, colour, failed };",
  ].join("\n") }]]],
  // fish and nu through the same wrapper: bridge, declared files, timeout, codemode.
  shells: [
    [["fish", "bash", {
      shell: "fish", files: ["go/*.go"],
      command: `set files go/a.go go/b.go\nsed -i 's/one/two/' $files[1]\necho ${quote(JSON.stringify([{ path: "go/b.go", edits: [{ oldText: "one", newText: "TWO" }] }]))} | apply_edit`,
    }]],
    [["nu", "bash", { shell: "nu", command: "ls go | where name =~ a.go | get name | to json -r" }]],
    [["fish-read", "bash", { shell: "fish", command: "set f go/a.go; head -1 $f; and ls go" }],
      ["nu-read", "bash", { shell: "nu", command: "open go/a.go | lines | first 1" }]],
    [["empty", "bash", { command: "cd go && rg absent_zq ." }]],
    [["nu-empty", "bash", { shell: "nu", command: "rg absent_zq go | lines | length" }]],
    [["missing", "bash", { command: "rg absent_zq missing-dir" }]],
    [["nu-timeout", "bash", { shell: "nu", command: "print early; ^sleep 5; print late", timeout: 1 }]],
    [["unknown", "bash", { shell: "zsh", command: "touch should-not-exist" }]],
    [["script", "codemode", { code: "return await tools.bash({ shell: 'nu', command: '[1 2] | math sum' });" }]],
  ],
  restore: [],
};

export default function (pi) {
  const root = process.env.BASH_FILES_TEST_ROOT;
  const scenario = process.env.BASH_FILES_TEST_SCENARIO;
  assert(root && root === process.cwd() && scenario in TURNS, "Use the isolated bash-files integration runner");
  const tools = new Map(), entryRenderers = new Map();
  let round = 0, poll;
  const instrumented = {
    ...pi,
    registerTool(definition) { tools.set(definition.name, definition); pi.registerTool(definition); },
    registerEntryRenderer(name, renderer) { entryRenderers.set(name, renderer); pi.registerEntryRenderer(name, renderer); },
  };
  registerCodeFeedback(pi);
  registerRichToolRenderers(instrumented);
  pi.registerTool({
    name: "edit_when_started", label: "edit_when_started", description: "Test only: native edit during a Bash call.",
    parameters: { type: "object", properties: {} },
    async execute(id, _params, signal, onUpdate, ctx) {
      while (!existsSync(path.join(root, "started"))) await new Promise((resolve) => setTimeout(resolve, 10));
      const result = await tools.get("edit").execute(id, {
        path: "shared.go", edits: [{ oldText: "RIGHT 0", newText: "RIGHT 1" }],
      }, signal, onUpdate, ctx);
      await fs.writeFile(path.join(root, "native-finished"), String(Date.now()));
      return result;
    },
  });
  const plain = (lines) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  pi.on("session_start", (_event, ctx) => {
    pi.setActiveTools(["bash", "edit", "write", "edit_when_started", "codemode"]);
    if (scenario === "abort") poll = setInterval(() => {
      if (!existsSync(path.join(root, "ready"))) return;
      clearInterval(poll);
      ctx.abort();
    }, 10);
  });
  pi.on("tool_execution_end", async (event) => {
    if (event.toolCallId === "holder") await fs.writeFile(path.join(root, "holder-finished"), String(Date.now()));
  });
  pi.on("session_shutdown", () => {
    clearInterval(poll);
    resetShellAnalysisService();
  });
  pi.on("agent_end", async (_event, ctx) => {
    const entries = ctx.sessionManager.getBranch();
    const render = (message, width) => plain(tools.get("bash").renderResult(message,
      { expanded: true, isPartial: false }, ctx.ui.theme,
      { cwd: root, toolCallId: message.toolCallId, isPartial: false, isError: message.isError, invalidate() {} },
    ).render(width));
    const rendered = entries.filter((entry) => entry.type === "message" && entry.message.toolName === "bash")
      .map((entry) => ({ id: entry.message.toolCallId, lines: render(entry.message, 120) }));
    const calls = entries.filter((entry) => entry.type === "message" && entry.message.role === "assistant")
      .flatMap((entry) => entry.message.content.filter((part) => part.type === "toolCall" && part.name === "bash"))
      .map((call) => ({
        id: call.id,
        lines: plain(tools.get("bash").renderCall(call.arguments, ctx.ui.theme, { cwd: root, toolCallId: `${call.id}-view`, isPartial: false }).render(120)),
      }));
    // The rows as the session left them: explorations are drawn in their group's first row.
    const live = entries.filter((entry) => entry.type === "message" && entry.message.role === "assistant")
      .flatMap((entry) => entry.message.content.filter((part) => part.type === "toolCall" && part.name === "bash"))
      .map((call) => plain(tools.get("bash").renderCall(call.arguments, ctx.ui.theme,
        { cwd: root, toolCallId: call.id, isPartial: false, executionStarted: true, invalidate() {} }).render(120))).join("\n");
    const fallback = [];
    for (const entry of entries.filter((item) => item.type === "custom" && entryRenderers.has(item.customType))) {
      const component = entryRenderers.get(entry.customType)(entry, { expanded: true }, ctx.ui.theme);
      const host = new Container();
      if (component) { host.addChild(new Spacer(1)); host.addChild(component); }
      const lines = host.render(120);
      if (lines.length) fallback.push(plain(lines));
    }
    // The views drawn inside the codemode box, from its saved result.
    const nested = entries.filter((entry) => entry.type === "message" && entry.message.toolName === "codemode")
      .flatMap((entry) => readNestedViews(entry.message.details) ?? [])
      .map((view) => ({ toolName: view.toolName, lines: plain(renderNestedView(view, true, ctx.ui.theme, root).render(120)) }));
    await fs.writeFile(path.join(root, "report.json"), JSON.stringify({ entries, rendered, calls, live, fallback, nested }));
  });
  pi.registerProvider("bash-files-test", {
    baseUrl: "http://invalid.invalid", apiKey: "test-only", api: "bash-files-test",
    models: [{
      id: "deterministic", name: "Offline bash files test", reasoning: false,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000, maxTokens: 4096,
    }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const turn = TURNS[scenario][round++] ?? [];
      const toolCalls = turn.map(([id, name, args]) => ({ type: "toolCall", id, name, arguments: args }));
      const message = {
        role: "assistant", content: toolCalls.length ? toolCalls : [{ type: "text", text: "done" }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: toolCalls.length ? "toolUse" : "stop", timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: message });
      toolCalls.forEach((toolCall, contentIndex) => {
        stream.push({ type: "toolcall_start", contentIndex, partial: message });
        stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
      });
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
}
