import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
const promptHelpers = fileURLToPath(new URL("./prompt.ts", import.meta.url));
const identity =
  "You are an expert coding assistant operating inside pi, a coding agent harness.";
const claudeIdentity =
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

for (const mode of ["default", "custom", "custom-matching", "no-addendum"]) {
  test(`installed Pi Anthropic prompt hook: ${mode}`, () => {
    const root = mkdtempSync(join(tmpdir(), "pi-anthropic-smoke-"));
    try {
      const setup = join(root, "setup.ts");
      const probe = join(root, "probe.ts");
      writeFileSync(setup, `
export default function (pi) {
  pi.registerProvider("anthropic", {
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
    globalThis.anthropicOriginalPrompt = event.systemPrompt;
  });
  pi.on("before_provider_request", () => { process.exit(2); });
}`);
      writeFileSync(probe, `
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { rewriteAnthropicSystemPrompt } from ${JSON.stringify(promptHelpers)};
export default function (pi) {
  pi.on("before_agent_start", (event, ctx) => {
    try {
      const original = globalThis.anthropicOriginalPrompt;
      const expected = rewriteAnthropicSystemPrompt(original, event.systemPromptOptions);
      assert.equal(event.systemPrompt, expected);
      assert.equal(ctx.getSystemPrompt(), expected);
      if (${JSON.stringify(mode)} === "custom") {
        assert.ok(expected.startsWith("User custom system prompt"));
      } else if (${JSON.stringify(mode)} === "custom-matching") {
        assert.ok(expected.startsWith(${JSON.stringify(identity)}));
      } else {
        assert.ok(expected.startsWith(${JSON.stringify(claudeIdentity)}));
        assert.ok(!expected.includes("<docs>"));
        assert.ok(!expected.includes("Pi documentation"));
      }
      if (${JSON.stringify(mode)} !== "no-addendum") {
        assert.ok(expected.includes("<addendum>\\nUser append sentinel\\n</addendum>"));
      }
      assert.ok(expected.includes("<cwd>\\n" + ctx.cwd + "\\n</cwd>"));
      writeFileSync(1, "ANTHROPIC_SMOKE_OK\\n");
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
        "--offline", "--no-session", "--no-extensions", "--no-mcp",
        "--no-skills", "--no-prompt-templates", "--no-themes",
        "--no-context-files", "--no-approve",
        "-e", setup,
        "-e", entry,
        "-e", probe,
        "--provider", "anthropic", "--model", "smoke", "--tools", "bash",
        ...(mode === "no-addendum" ? [] : ["--append-system-prompt", "User append sentinel"]),
        ...(mode === "custom" ? ["--system-prompt", "User custom system prompt"] : []),
        ...(mode === "custom-matching" ? ["--system-prompt", identity] : []),
        "-p", "Inspect the assembled prompt.",
      ], {
        cwd: root,
        env: { ...env, PI_CODING_AGENT_DIR: root },
        encoding: "utf8",
        timeout: 20000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /ANTHROPIC_SMOKE_OK/);
      assert.doesNotMatch(result.stderr, /Failed to load extension|override skipped/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
