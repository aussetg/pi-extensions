import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
const runtime = fileURLToPath(new URL("./runtime.md", import.meta.url));

for (const mode of ["default", "no-addendum", "custom"]) {
  test(`installed Pi prompt hook: ${mode}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-guidance-smoke-"));
    try {
      const before = join(dir, "before.ts");
      const after = join(dir, "after.ts");
      writeFileSync(before, `
export default function (pi) {
  // No real provider or credentials: the probe exits before inference.
  pi.registerProvider("pi-guidance-smoke", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "smoke",
    api: "openai-completions",
    models: [{
      id: "smoke", name: "smoke", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32000, maxTokens: 100,
    }],
  });
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections.earlier = "Earlier extension";
    globalThis.guidanceBefore = event.systemPrompt;
  });
  pi.on("before_provider_request", () => { process.exit(2); });
}`);
      writeFileSync(after, `
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections.later = "Later extension";
  });
  pi.on("before_agent_start", (event, ctx) => {
    try {
      const prompt = event.systemPrompt;
      assert.equal(prompt, ctx.getSystemPrompt());
      assert.equal(event.systemPromptOptions.forceSystemPrompt, undefined);
      for (const section of [
        "<earlier>\\nEarlier extension\\n</earlier>",
        "<later>\\nLater extension\\n</later>",
        "<cwd>\\n" + ctx.cwd + "\\n</cwd>",
        "<model>\\nYou are powered by the model smoke (provider: pi-guidance-smoke).\\n</model>",
      ]) assert.ok(prompt.includes(section), section);
      const docs = /<docs>\\n([\\s\\S]*?)\\n<\\/docs>/;
      const rest = (text) => text.replace(docs, "").replace(/\\n\\n<later>[\\s\\S]*?<\\/later>/, "");
      assert.equal(rest(prompt), rest(globalThis.guidanceBefore));
      if (${JSON.stringify(mode)} === "custom") {
        assert.ok(prompt.startsWith("User custom system prompt"));
        assert.doesNotMatch(prompt, docs);
      } else {
        const documentation = docs.exec(prompt)[1];
        assert.ok(documentation.startsWith("Pi documentation and runtime"));
        assert.ok(documentation.includes(${JSON.stringify(runtime)}));
        // Pi names its own section "docs": nothing of the built-in text may remain.
        assert.ok(docs.exec(globalThis.guidanceBefore)[1].startsWith("Pi documentation (read only"));
        assert.ok(!prompt.includes("Pi documentation (read only"));
      }
      writeFileSync(1, "PI_GUIDANCE_SMOKE_OK\\n");
      process.exit(0);
    } catch (error) {
      writeFileSync(2, String(error.stack ?? error) + "\\n");
      process.exit(1);
    }
  });
}`);
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("PI_PATCH_BRIDGE_")),
      );
      const result = spawnSync("/usr/bin/pi", [
        "--offline", "--no-session", "--no-extensions", "--no-mcp", "--no-skills",
        "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
        "-e", before, "-e", entry, "-e", after,
        "--provider", "pi-guidance-smoke", "--model", "smoke", "--tools", "bash",
        ...(mode === "no-addendum" ? [] : ["--append-system-prompt", "User append sentinel"]),
        ...(mode === "custom" ? ["--system-prompt", "User custom system prompt"] : []),
        "-p", "Inspect the assembled prompt.",
      ], {
        cwd: dir,
        env: { ...env, PI_CODING_AGENT_DIR: dir },
        encoding: "utf8",
        timeout: 20000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /PI_GUIDANCE_SMOKE_OK/);
      assert.doesNotMatch(result.stderr, /Failed to load extension/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
