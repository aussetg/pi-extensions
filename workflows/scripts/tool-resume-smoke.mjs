import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "workflow-tool-resume-"));
try {
  const names = ["workflow", "workflow_draft"];
  // Treat this build as sealed, whatever is installed on the host.
  const { releaseHash } = JSON.parse(readFileSync(new URL("../dist/release.json", import.meta.url), "utf8"));
  const releases = join(dir, "releases");
  mkdirSync(join(releases, releaseHash.slice("sha256:".length)), { recursive: true });
  const workflows = join(dir, "workflows.ts");
  writeFileSync(workflows, `import bootstrap from ${JSON.stringify(new URL("../index.ts", import.meta.url).href)};
    export default pi => bootstrap(pi, ${JSON.stringify(releases)});`);
  const probe = join(dir, "probe.ts");
  writeFileSync(probe, `import { writeFileSync } from "node:fs";
    export default function(pi) {
      pi.on("before_agent_start", () => {
        const names = ${JSON.stringify(names)};
        const registered = pi.getAllTools().filter(t => names.includes(t.name));
        if (registered.length !== 2 || registered.some(t => t.description.includes("has not started"))) process.exit(2);
        writeFileSync(1, JSON.stringify(pi.getActiveTools().filter(n => names.includes(n)).sort()));
        process.exit(0);
      });
      pi.on("before_provider_request", () => process.exit(3));
    }`);
  for (const removed of [[], [names[0]], [names[1]], names]) {
    const saved = join(dir, "saved.jsonl");
    const timestamp = new Date().toISOString();
    writeFileSync(saved, [
      { type: "session", version: 3, id: "workflow-resume", cwd: dir, timestamp },
      { type: "message", id: "00000001", parentId: null, timestamp, message: {
        role: "system", content: "", timestamp: Date.now(),
        toolsAdded: names.map(name => ({ name, description: name, parameters: { type: "object" } })),
      } },
      { type: "message", id: "00000002", parentId: "00000001", timestamp, message: {
        role: "system", content: "", timestamp: Date.now(), toolsRemoved: removed.map(name => ({ name })),
      } },
    ].map(e => JSON.stringify(e)).join("\n") + "\n");
    const result = spawnSync(process.env.PI_WORKFLOW_SMOKE_PI ?? "/usr/bin/pi", [
      "--offline", "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files", "--no-approve",
      "-e", workflows, "-e", probe,
      "--session", saved, "--model", "anthropic/claude-opus-5-5", "--api-key", "unused", "-p", "probe",
    ], { cwd: dir, env: { HOME: dir, PATH: "/usr/bin", PI_CODING_AGENT_DIR: join(dir, "agent") },
      encoding: "utf8", timeout: 30000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), names.filter(name => !removed.includes(name)));
  }
  console.log("Workflow resume passed: both enabled, each removed independently, both removed.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
