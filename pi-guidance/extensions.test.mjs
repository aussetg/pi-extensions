import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Pi loads extension directories in filesystem order, so neither may depend on running first.
const extensions = ["pi-guidance", "rich-tools"].map((name) =>
  fileURLToPath(new URL(`../${name}/index.ts`, import.meta.url)));

for (const provider of ["anthropic", "smoke"]) {
  for (const order of [extensions, extensions.toReversed()]) {
    const names = order.map((path) => path.split("/").at(-2)).join(", ");
    test(`${provider} prompt keeps every section when loaded as ${names}`, () => {
      const dir = mkdtempSync(join(tmpdir(), "pi-guidance-order-"));
      try {
        const probe = join(dir, "probe.ts");
        writeFileSync(probe, `
import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.registerProvider(${JSON.stringify(provider)}, {
    baseUrl: "http://127.0.0.1:1", apiKey: "smoke", api: "openai-completions",
    models: [{
      id: "smoke", name: "smoke", reasoning: false, input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32000, maxTokens: 100,
    }],
  });
  // What the provider is sent, after every handler; exits before inference.
  pi.on("before_provider_request", (event) => {
    writeFileSync(1, event.payload.messages[0].content);
    process.exit(0);
  });
}`);
        const env = Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith("PI_PATCH_BRIDGE_")),
        );
        const result = spawnSync("/usr/bin/pi", [
          "--offline", "--no-session", "--no-extensions", "--no-mcp", "--no-skills",
          "--no-prompt-templates", "--no-themes", "--no-context-files", "--approve",
          "-e", probe, ...order.flatMap((path) => ["-e", path]),
          "--provider", provider, "--model", "smoke", "-p", "Inspect the request.",
        ], { cwd: dir, env: { ...env, PI_CODING_AGENT_DIR: dir }, encoding: "utf8", timeout: 20000 });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        const prompt = result.stdout;
        const count = (text) => prompt.split(text).length - 1;
        for (const tag of ["tools", "rules", "model", "cwd", "tool_profile", "patch_bridge"]) {
          assert.equal(count(`\n<${tag}>\n`), 1, tag);
        }
        assert.equal(count("Pi documentation (read only"), 0);
        assert.equal(count("Pi documentation and runtime"), provider === "anthropic" ? 0 : 1);
        assert.equal(prompt.startsWith("You are a Claude agent"), provider === "anthropic");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}
