import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createWorkflowExtension } from "../src/extension.js";
import { WorkflowNamedService } from "../src/runtime/named-workflow-service.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});
const source = (key: string) => `import { schema as s, workflow } from "pi/workflows";
  export default workflow({ description: "Schema refresh fixture",
    input: s.object({ ${key}: s.string() }), output: s.object({}),
    async run(_flow, _input) { return {}; } });`;

it("refreshes the actual extension catalog after source, policy, profile and trust changes without duplicating hooks", async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-tool-catalog-"));
  roots.push(root);
  const agent = path.join(root, "agent");
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  const user = path.join(agent, "workflow");
  const project = path.join(root, ".pi", "workflows");
  const profiles = path.join(root, ".pi", "measurements");
  for (const dir of [user, project, profiles]) await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(user, "local.flow.ts"), source("old"));
  await fs.promises.writeFile(path.join(user, "registry.json"), '{"model":["local"]}');
  await fs.promises.writeFile(path.join(project, "trusted.flow.ts"), source("projectValue"));
  await fs.promises.writeFile(path.join(project, "registry.json"), '{"model":["trusted"]}');
  vi.spyOn(WorkflowNamedService.prototype, "restoreAsyncNotifications").mockResolvedValue();
  const hooks = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const tools: any[] = [];
  const commands = new Map<string, any>();
  const pi = {
    on: (name: string, hook: any) => hooks.set(name, [...(hooks.get(name) ?? []), hook]),
    registerTool: (tool: any) => tools.push(tool),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    registerShortcut: vi.fn(), registerMessageRenderer: vi.fn(), registerEntryRenderer: vi.fn(),
    getThinkingLevel: () => "low", getActiveTools: () => ["workflow", "workflow_draft"],
  } as unknown as ExtensionAPI;
  let trusted = true;
  const ctx = {
    cwd: root, mode: "rpc", hasUI: false, isProjectTrusted: () => trusted,
    sessionManager: { getSessionId: () => "session" }, ui: { notify: vi.fn() },
  } as unknown as ExtensionContext;
  const fire = async (name: string) => {
    for (const hook of hooks.get(name) ?? []) await hook({}, ctx);
  };
  const workflowTools = () => tools.filter(tool => tool.name === "workflow");
  const latest = () => workflowTools().at(-1);
  const branch = (name: string) => latest().parameters.oneOf.find((b: any) => b.properties.name.enum.includes(name));
  await createWorkflowExtension(pi, ctx);
  expect(branch("user:local").properties.args.required).toEqual(["old"]);
  expect(branch("project:trusted")).toBeDefined();
  await fire("before_agent_start");
  expect(workflowTools()).toHaveLength(1);

  // Promotion's existing refreshDefinitions route updates the advertised schema.
  await fs.promises.writeFile(path.join(user, "local.flow.ts"), source("new"));
  await commands.get("flow").handler("list", ctx);
  expect(branch("user:local").properties.args.required).toEqual(["new"]);
  await fs.promises.writeFile(path.join(user, "added.flow.ts"), source("added"));
  await fs.promises.writeFile(path.join(user, "registry.json"), '{"model":["added","local"]}');
  await fire("before_agent_start");
  expect(branch("user:added")).toBeDefined();

  await fs.promises.writeFile(path.join(profiles, "bench.json"), JSON.stringify({
    name: "bench", description: "Fresh metric", argv: ["/usr/bin/true"], timeoutMs: 1000,
    outputs: { score: { extract: { kind: "json-path", path: "$.score" } } },
  }));
  await fire("before_agent_start");
  expect(branch("builtin:optimize").properties.args.properties.evaluator.enum).toContain("project:bench");
  await fs.promises.rm(path.join(profiles, "bench.json"));
  await fire("before_agent_start");
  expect(branch("builtin:optimize").properties.args.properties.evaluator.enum).not.toContain("project:bench");

  await fs.promises.writeFile(path.join(user, "registry.json"), '{"model":["added"]}');
  await fire("before_agent_start");
  expect(branch("user:local")).toBeUndefined();
  await fs.promises.rm(path.join(user, "added.flow.ts"));
  await fire("before_agent_start");
  expect(branch("user:added")).toBeUndefined();
  trusted = false;
  await fire("session_info_changed");
  expect(branch("project:trusted")).toBeUndefined();
  expect(hooks.get("tool_result")).toHaveLength(1);
  await fire("session_shutdown");
});
