import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
const runtime = fileURLToPath(new URL("./runtime.md", import.meta.url));

for (const mode of ["default", "no-addendum", "custom", "mismatch"]) {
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
    let prompt = event.systemPrompt;
    if (${JSON.stringify(mode)} === "mismatch") {
      prompt = prompt.replace("- Main documentation:", "- Renamed documentation:");
    }
    globalThis.guidanceBefore = "Earlier extension\\n\\n" + prompt + "\\n\\nEarlier extension suffix";
    return { systemPrompt: globalThis.guidanceBefore };
  });
  pi.on("before_provider_request", () => { process.exit(2); });
}`);
      writeFileSync(after, `
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.on("before_agent_start", (event) => ({
    systemPrompt: event.systemPrompt + "\\n\\nLater extension",
  }));
  pi.on("before_agent_start", (event, ctx) => {
    try {
      assert.equal(event.systemPrompt, ctx.getSystemPrompt());
      if (${JSON.stringify(mode)} === "default" || ${JSON.stringify(mode)} === "no-addendum") {
        assert.ok(event.systemPrompt.startsWith("Earlier extension\\n\\n"));
        assert.ok(event.systemPrompt.endsWith("\\n\\nLater extension"));
        assert.ok(event.systemPrompt.includes("Pi documentation and runtime"));
        assert.ok(event.systemPrompt.includes(${JSON.stringify(runtime)}));
        assert.ok(event.systemPrompt.includes("Read the sections and examples needed for the current task."));
        assert.ok(event.systemPrompt.includes("- bash:"));
        if (${JSON.stringify(mode)} !== "no-addendum") {
          assert.ok(event.systemPrompt.includes("User append sentinel"));
        }
        assert.ok(event.systemPrompt.includes("<cwd>\\n" + ctx.cwd + "\\n</cwd>"));
        // Pi's preamble can change; only the documentation may differ.
        const withoutDocs = (prompt) => prompt.replace(/<docs>\\n[\\s\\S]*?\\n<\\/docs>/, "");
        assert.equal(
          withoutDocs(event.systemPrompt),
          withoutDocs(globalThis.guidanceBefore + "\\n\\nLater extension"),
        );
        assert.ok(event.systemPrompt.includes("<docs>\\nPi documentation and runtime"));
        assert.ok(!event.systemPrompt.includes("Always read pi .md files completely"));
      } else {
        assert.equal(event.systemPrompt, globalThis.guidanceBefore + "\\n\\nLater extension");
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
      if (mode === "mismatch") {
        assert.equal((result.stderr.match(/override skipped/g) ?? []).length, 1, result.stderr);
      } else {
        assert.doesNotMatch(result.stderr, /pi-guidance:|Failed to load extension/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
