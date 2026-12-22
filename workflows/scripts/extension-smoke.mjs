import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

// Node can resolve the development SDK packages and misses failures in Pi's
// embedded virtual-module loader. Exercise the real bootstrap in a fresh Pi,
// without credentials, inference, privileged admission or the user's state.
const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-extension-smoke-"));
let child;
try {
  const project = path.join(root, "project"), agentDir = path.join(root, "agent");
  await fs.mkdir(project);
  await fs.mkdir(path.join(agentDir, "workflow"), { recursive: true });
  const source = `import { schema as s, workflow } from "pi/workflows";
export default workflow({ description: "Inert extension smoke test",
  input: s.object({}), output: s.object({}),
  async run(_flow, _input) { return {}; } });`;
  await fs.writeFile(path.join(agentDir, "workflow/probe.flow.ts"), `
import { agent, schema as s, workflow } from "pi/workflows";
const inspect = agent({ profile: "builtin:auditor", output: s.object({}) });
export default workflow({ description: "Inert launch preparation smoke test",
  input: s.object({}), output: s.object({}),
  async run(flow, _input) { await flow.agent(inspect, { prompt: "Never executed." }); return {}; } });`);
  const runtime = await fs.realpath(new URL("../dist", import.meta.url));
  const { version } = JSON.parse(await fs.readFile(path.join(runtime, "runtime.json"), "utf8"));
  const serviceUrl = `${pathToFileURL(path.join(runtime, "src/runtime/named-workflow-service.js")).href}?v=${version}`;
  const bootstrapUrl = new URL("../index.ts", import.meta.url).href;
  // Treat this build as sealed, whatever is installed on the host.
  const { releaseHash } = JSON.parse(await fs.readFile(path.join(runtime, "release.json"), "utf8"));
  const releases = path.join(root, "releases");
  await fs.mkdir(path.join(releases, releaseHash.slice("sha256:".length)), { recursive: true });
  const reportFile = path.join(root, "report.json");
  const extension = path.join(root, "smoke.ts");
  await fs.writeFile(extension, `
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import bootstrap from ${JSON.stringify(bootstrapUrl)};
export default async function (pi) {
  const tools = new Map();
  await bootstrap({ ...pi, registerTool(tool) { tools.set(tool.name, tool); pi.registerTool(tool); } }, ${JSON.stringify(releases)});
  pi.on("session_start", async (_event, ctx) => {
    try {
      assert(tools.has("workflow"));
      const draft = tools.get("workflow_draft");
      const call = params => draft.execute("smoke", params, undefined, undefined, ctx);
      const created = await call({ action: "create", namespace: "user", name: "smoke", source: ${JSON.stringify(source)} });
      const checked = await call({ action: "validate", namespace: "user", name: "smoke" });
      assert.equal(checked.details.review.valid, true, JSON.stringify(checked.details.review));
      const replaced = await call({ action: "replace", namespace: "user", name: "smoke",
        expectedDraftHash: created.details.sourceHash, source: ${JSON.stringify(source)} + "\\n" });
      assert.notEqual(replaced.details.sourceHash, created.details.sourceHash);
      await assert.rejects(call({ action: "replace", namespace: "user", name: "smoke",
        expectedDraftHash: created.details.sourceHash, source: ${JSON.stringify(source)} }), /changed/);
      const model = {
        provider: "openai-codex", id: "fixture", name: "Never contacted", api: "openai-codex-responses",
        baseUrl: "https://example.invalid", reasoning: true, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024,
        compat: { supportsAdditionalTools: true, supportsMidConvoSystemMessages: true },
      };
      const unrelated = { ...model, id: "unrelated", compat: { arbitraryPayload: "refuse if selected" } };
      // Import only after draft validation: preloading this service can mask a
      // broken lazy import by priming Jiti's transformed module cache.
      const { WorkflowNamedService } = await import(${JSON.stringify(serviceUrl)});
      const service = new WorkflowNamedService(pi);
      const context = { ...ctx, model, modelRegistry: { getAvailable: () => [model, unrelated] },
        isProjectTrusted: () => false };
      await service.refreshDefinitions(context);
      const ref = service.registry.resolve("user:probe");
      const review = await service.reviewLaunch({
        name: ref.id, args: {}, expectedDefinitionHash: ref.definitionHash,
      }, context);
      assert.equal(typeof review.reviewHash, "string");
      service.detachContext();
      await fs.writeFile(${JSON.stringify(reportFile)}, JSON.stringify({ ok: true }));
    } catch (error) {
      await fs.writeFile(${JSON.stringify(reportFile)}, JSON.stringify({ ok: false, error: error.stack ?? String(error) }));
    }
  });
}
`);
  child = spawn(process.env.PI_WORKFLOW_SMOKE_PI ?? "/usr/bin/pi", [
    "--mode", "rpc", "--no-session", "--no-extensions", "--extension", extension,
    "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes",
  ], {
    cwd: project,
    env: { HOME: root, PI_CODING_AGENT_DIR: agentDir, PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "", spawnError;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", chunk => { output = (output + chunk).slice(-16_384); });
  }
  child.on("error", error => { spawnError = error; });
  const deadline = Date.now() + 30_000;
  let report;
  while (Date.now() < deadline) {
    try { report = JSON.parse(await fs.readFile(reportFile, "utf8")); break; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (spawnError) throw spawnError;
    if (child.exitCode !== null || child.signalCode !== null) break;
    await delay(50);
  }
  assert(report?.ok, `Pi extension smoke failed: ${report?.error ?? output}`);
  const runs = await fs.readdir(path.join(agentDir, "workflow/runs")).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  assert.deepEqual(runs, [], "The extension smoke must not admit a workflow run");
  console.log("Pi extension smoke passed: catalog, draft validation/CAS, launch preparation.");
} finally {
  if (child && child.exitCode === null && child.signalCode === null && child.pid) {
    const closed = once(child, "close");
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
    try { await closed; } finally { clearTimeout(kill); }
  }
  await fs.rm(root, { recursive: true, force: true });
}
