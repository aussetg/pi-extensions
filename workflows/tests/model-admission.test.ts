import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { WorkflowNamedService } from "../src/runtime/named-workflow-service.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});

const model = {
  provider: "openai-codex", id: "fixture", name: "Never contacted",
  api: "openai-codex-responses", baseUrl: "https://example.invalid",
  reasoning: true, input: ["text"], contextWindow: 8192, maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  compat: {
    supportsOpenAIGrammarTools: true, supportsAdditionalTools: true,
    supportsToolSearch: true, supportsMidConvoSystemMessages: true,
  },
};
const unsupported = { ...model, id: "unrelated", compat: { arbitraryPayload: "private" } };

async function fixture(agents = true) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-model-admission-"));
  roots.push(root);
  const agentDir = path.join(root, "agent"), project = path.join(root, "project");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  await fs.promises.mkdir(path.join(agentDir, "workflow"), { recursive: true });
  await fs.promises.mkdir(project);
  await fs.promises.writeFile(path.join(agentDir, "workflow/probe.flow.ts"), `
import { agent, schema as s, workflow } from "pi/workflows";
${agents ? 'const inspect = agent({ profile: "builtin:auditor", output: s.object({}) });' : ""}
export default workflow({ description: "Model admission fixture", input: s.object({}), output: s.object({}),
  async run(${agents ? "flow" : "_flow"}, _input) {
    ${agents ? 'await flow.agent(inspect, { prompt: "Inspect without edits." });' : ""}
    return {};
  } });
`);
  let models: unknown[] = [model, unsupported];
  const ctx = {
    cwd: project, mode: "rpc", model,
    isProjectTrusted: () => false,
    modelRegistry: { getAvailable: () => models },
    sessionManager: { getSessionId: () => "test" },
  } as unknown as ExtensionContext;
  const service = new WorkflowNamedService({ getThinkingLevel: () => "off" } as unknown as ExtensionAPI);
  await service.refreshDefinitions(ctx);
  const definition = service.registry.resolve("user:probe");
  const review = () => service.reviewLaunch({
    name: definition.id, args: {}, expectedDefinitionHash: definition.definitionHash,
  }, ctx);
  return { review, setModels: (value: unknown[]) => { models = value; } };
}

it("validates only routed models; unrelated catalog metadata cannot block or alter a launch", async () => {
  const f = await fixture();
  const withUnrelated = await f.review();
  f.setModels([model]);
  expect(await f.review()).toEqual(withUnrelated);
  f.setModels([{ ...model, compat: unsupported.compat }]);
  await expect(f.review()).rejects.toThrow("Agent resource model compatibility setting is unsafe");
});

it("does not snapshot models for workflows without agents", async () => {
  const f = await fixture(false);
  f.setModels([{ ...unsupported, provider: model.provider, id: model.id }]);
  await expect(f.review()).resolves.toHaveProperty("reviewHash");
});
