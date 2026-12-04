import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { privateCommandExecutorDescriptor } from "../src/commands/executor-descriptor.js";
import { sdkAgentWorkerDescriptor } from "../src/agents/sdk-descriptor.js";
import { WorkflowRegistry } from "../src/registry/structured-workflows.js";
import { prepareWorkflowLaunchTemplate } from "../src/runtime/workflow-launch-template.js";

const roots: string[] = [];
const ambient = process.env.PI_CODING_AGENT_DIR;
afterEach(async () => {
  if (ambient === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = ambient;
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});

const model = { provider: "openai" as const, id: "offline-fixture", name: "Never contacted", api: "openai-completions" as const,
  baseUrl: "https://example.invalid", reasoning: false, input: ["text" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 };
const modelId = `${model.provider}/${model.id}`;
const flow = (profile: string, network: "none" | "research") => `import { agent, schema as s, workflow } from "pi/workflows";
const inspect = agent({ profile: "${profile}", access: "read", network: "${network}", output: s.object({ summary: s.string() }) });
export default workflow({ description: "Agent directory fixture", input: s.object({}), output: s.object({ summary: s.string() }),
  async run(flow, _input) { const result = await flow.agent(inspect, { prompt: "Inspect." }); return result.output; } });`;

async function prepare(source: string, setup: (agentDir: string) => Promise<void> = async () => {}) {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "launch-agent-dir-")));
  roots.push(root);
  const agentDir = path.join(root, "agent"), project = path.join(root, "project"), user = path.join(agentDir, "workflow");
  await fs.promises.mkdir(user, { recursive: true });
  await fs.promises.mkdir(project);
  await fs.promises.writeFile(path.join(user, "probe.flow.ts"), source);
  // The ambient agent directory routes every profile to a model that is not available.
  const ambientDir = path.join(root, "ambient");
  await fs.promises.mkdir(path.join(ambientDir, "workflow"), { recursive: true });
  await fs.promises.writeFile(path.join(ambientDir, "workflow/routes.json"), JSON.stringify({ routes: {
    "builtin:auditor": { model: "openai/ambient-only", thinking: "off" },
    "builtin:researcher": { model: "openai/ambient-only", thinking: "off" },
  } }));
  process.env.PI_CODING_AGENT_DIR = ambientDir;
  await setup(agentDir);
  const registry = new WorkflowRegistry();
  await registry.refresh(project, { userDir: user, builtinDir: path.join(root, "no-builtins"), includeProject: false });
  return prepareWorkflowLaunchTemplate({
    definition: registry.resolve("user:probe"), input: {}, authority: "user", cwd: project,
    projectTrusted: true, agentDir, thinking: "off", availableModels: [modelId],
    availableModelSnapshots: { [modelId]: model }, defaultModel: modelId,
    agentExecutor: sdkAgentWorkerDescriptor(), commandExecutor: privateCommandExecutorDescriptor(),
    measurementEnvironment: { id: "linux-host" },
  });
}

it("routes agents from the explicit agent directory, not the ambient one", async () => {
  await expect(prepare(flow("builtin:auditor", "none"))).resolves.toBeTruthy();
  await expect(prepare(flow("builtin:auditor", "none"), async agentDir => {
    await fs.promises.writeFile(path.join(agentDir, "workflow/routes.json"), JSON.stringify({ routes: {
      "builtin:auditor": { model: "openai/explicit-only", thinking: "off" },
    } }));
  })).rejects.toThrow("Model openai/explicit-only routed for builtin:auditor is unavailable");
});

it("uses the shared kagi.json from the explicit agent directory before admission", async () => {
  await expect(prepare(flow("builtin:researcher", "research")))
    .rejects.toThrow(/Research unavailable: missing: .*\/agent\/kagi\.json/u);
  await expect(prepare(flow("builtin:researcher", "research"), async agentDir => {
    await fs.promises.writeFile(path.join(agentDir, "kagi.json"), "{}", { mode: 0o600 });
  })).rejects.toThrow("Research unavailable: Invalid host research configuration");
  await expect(prepare(flow("builtin:researcher", "research"), async agentDir => {
    await fs.promises.writeFile(path.join(agentDir, "kagi.json"),
      JSON.stringify({ apiKey: "dummy-key" }), { mode: 0o600 });
  })).resolves.toBeTruthy();
});
