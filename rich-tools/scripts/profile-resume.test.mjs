import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const feedback = fileURLToPath(new URL("../../code-feedback/index.ts", import.meta.url));
const claude = "anthropic/claude-opus-5-5";
const gpt = "openai/gpt-5.2";
for (const editors of [["edit", "write"], ["write"], ["edit"], []]) {
  test(`GPT cold resume returns exactly the previous Claude editors: [${editors}]`, () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-editor-resume-"));
    try {
      const saved = join(dir, "saved.jsonl");
      const timestamp = new Date().toISOString();
      writeFileSync(saved, [
        { type: "session", version: 3, id: "editor-test", cwd: dir, timestamp },
        { type: "message", id: "00000001", parentId: null, timestamp, message: {
          role: "system", content: "", timestamp: Date.now(),
          toolsAdded: ["bash", ...editors].map(name => ({ name, description: name, parameters: { type: "object" } })),
        } },
      ].map(e => JSON.stringify(e)).join("\n") + "\n");
      const probe = join(dir, "probe.ts");
      writeFileSync(probe, `import { writeFileSync } from "node:fs";
        export default function(pi) {
          pi.on("before_provider_request", () => {
            writeFileSync(1, JSON.stringify(pi.getActiveTools().filter(n => ["edit","write","apply_patch"].includes(n)).sort()));
            process.exit(0);
          });
          if (process.env.SWITCH_BACK) pi.on("session_start", async (_event, ctx) => {
            if (!await pi.setModel(ctx.modelRegistry.find("anthropic", "claude-opus-5-5"))) process.exit(2);
          });
        }`);
      for (const resume of [false, true]) {
        const result = spawnSync("/usr/bin/pi", [
          "--offline", "--no-extensions", "--no-mcp", "--no-context-files", "--no-skills",
          "--no-approve", "-e", extension, "-e", probe, "--session", saved, "--model", gpt, "-p", "probe",
        ], { cwd: dir, env: { HOME: dir, PATH: "/usr/bin", PI_CODING_AGENT_DIR: join(dir, "agent"),
          OPENAI_API_KEY: "unused", ANTHROPIC_API_KEY: "unused", ...(resume ? { SWITCH_BACK: "1" } : {}) },
          encoding: "utf8", timeout: 20000 });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), resume ? editors : editors.length ? ["apply_patch"] : []);
        if (!resume && editors.length) {
          const branch = readFileSync(saved, "utf8").trim().split("\n").map(line => JSON.parse(line));
          assert.deepEqual(branch.findLast(e => e.customType === "rich-tools:hidden-editors")?.data, editors);
          assert.ok(branch.some(e => e.message?.toolsAdded?.some(t => t.name === "apply_patch")));
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
for (const [model, tools, removed = []] of [
  [claude, ["bash", "lsp", "web_search", "view_image", "edit", "write"]],
  [claude, ["bash", "web_search", "edit", "write"], ["view_image", "lsp"]],
  [claude, ["ls", "find", "grep", "edit", "view_image"], ["bash", "write", "lsp", "web_search"]],
  [gpt, ["apply_patch", "lsp", "web_search", "bash", "view_image"]],
  [gpt, ["web_search", "bash"], ["view_image", "apply_patch", "lsp"]],
  ["zai/glm-5.3", ["analyze_image", "write", "lsp", "bash"], ["edit", "web_search"]],
  [claude, [], ["bash", "edit", "write", "lsp", "web_search", "view_image"]],
]) {
  test(`offline Pi resume preserves the loadout and prompt order: ${model} [${tools}]`, () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-profile-resume-"));
    try {
      const timestamp = new Date().toISOString();
      const saved = join(dir, "saved.jsonl");
      const probe = join(dir, "probe.ts");
      writeFileSync(saved, [
        { type: "session", version: 3, id: "resume-test", cwd: dir, timestamp },
        { type: "message", id: "00000001", parentId: null, timestamp, message: {
          role: "system", content: "", timestamp: Date.now(),
          toolsAdded: [...removed, ...tools].map(name => ({ name, description: name, parameters: { type: "object" } })),
        } },
        ...(removed.length ? [{ type: "message", id: "00000002", parentId: "00000001", timestamp,
          message: { role: "system", content: "", timestamp: Date.now(), toolsRemoved: removed.map(name => ({ name })) } }] : []),
      ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
      writeFileSync(probe, `
        import { writeFileSync } from "node:fs";
        export default function(pi) {
          pi.on("before_agent_start", event => {
            const section = event.systemPrompt.match(/<tools>\\n([\\s\\S]*?)\\n<\\/tools>/)?.[1] ?? "";
            const prompt = Array.from(section.matchAll(/^- ([\\w]+):/gm), m => m[1]);
            writeFileSync(1, JSON.stringify([pi.getActiveTools(), prompt]));
            process.exit(0);
          });
          pi.on("before_provider_request", () => process.exit(2));
        }
      `);
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PI_PATCH_BRIDGE_")));
      const run = spawnSync("/usr/bin/pi", [
        "--offline", "--no-extensions", "--no-mcp", "--no-context-files", "--no-skills",
        "--no-approve", "-e", extension, "-e", feedback, "-e", probe, "--session", saved,
        "--model", model, "--api-key", "unused", "-p", "probe",
      ], { cwd: dir, env: { ...env, PI_CODING_AGENT_DIR: join(dir, "agent") }, encoding: "utf8", timeout: 20000 });
      assert.ifError(run.error);
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(JSON.parse(run.stdout), [tools, tools]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
