import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { privateCommandExecutorDescriptor } from "../../src/commands/executor-descriptor.js";
import { sdkAgentWorkerDescriptor } from "../../src/agents/sdk-descriptor.js";
import { WorkflowRegistry } from "../../src/registry/structured-workflows.js";
import { prepareWorkflowLaunchTemplate } from "../../src/runtime/workflow-launch-template.js";
import { createWorkflowScheduleDefinition, WORKFLOW_SCHEDULE_FORMAT_VERSION, WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
  WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS, WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES } from "../../src/schedules/contracts.js";
import { WorkflowScheduleStore } from "../../src/schedules/store.js";
import { workflowScheduleLaunchTemplateBinding } from "../../src/schedules/template-store.js";
import { DEFAULT_WORKFLOW_SAFETY_CONFIGURATION } from "../../src/runtime/workflow-run-materializer.js";

export const AT = "2026-10-04T12:00:00.000Z", EXPIRY = "2026-10-04T12:00:01.000Z";
export const SCHEDULE_ID = `schedule_${"1".repeat(32)}` as const;
export const HASH = `sha256:${"a".repeat(64)}`;
const SOURCE = `import { schema as s, workflow } from "pi/workflows";
export default workflow({ description: "Schedule recovery fixture", input: s.object({}), output: s.object({}),
  async run(_flow, _input) { return {}; } });`;
const AGENT_SOURCE = `import { agent, schema as s, workflow } from "pi/workflows";
const inspect = agent({ profile: "builtin:auditor", access: "read", output: s.object({ summary: s.string() }) });
export default workflow({ description: "Schedule capsule fixture", input: s.object({}), output: s.object({ summary: s.string() }),
  async run(flow, _input) { const result = await flow.agent(inspect, { prompt: "Inspect." }); return result.output; } });`;

export async function scheduleFixture(capsule = false, source?: string) {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "schedule-review-")));
  const agentDir = path.join(root, "agent"), project = path.join(root, "project");
  const user = path.join(agentDir, "workflow");
  await fs.promises.mkdir(user, { recursive: true });
  await fs.promises.mkdir(project);
  await fs.promises.writeFile(path.join(user, "probe.flow.ts"), source ?? (capsule ? AGENT_SOURCE : SOURCE));
  const registry = new WorkflowRegistry();
  // The registry's user directory follows this explicit fixture path.
  await registry.refresh(project, { userDir: user, builtinDir: path.join(root, "no-builtins"), includeProject: false });
  const model = { provider: "openai" as const, id: "offline-fixture", name: "Never contacted", api: "openai-completions" as const,
    baseUrl: "https://example.invalid", reasoning: false, input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 };
  const modelId = `${model.provider}/${model.id}`;
  const template = await prepareWorkflowLaunchTemplate({
    definition: registry.resolve("user:probe"), input: {}, authority: "schedule", cwd: project,
    projectTrusted: true, agentDir, thinking: "off", availableModels: [modelId],
    availableModelSnapshots: { [modelId]: model }, defaultModel: modelId,
    agentExecutor: sdkAgentWorkerDescriptor(), commandExecutor: privateCommandExecutorDescriptor(),
    measurementEnvironment: { id: "linux-host" },
  });
  const definition = createWorkflowScheduleDefinition({
    formatVersion: WORKFLOW_SCHEDULE_FORMAT_VERSION, scheduleRuntimeApiHash: WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
    scheduleId: SCHEDULE_ID, name: "probe", createdAt: AT, creator: { authority: "user", actor: "fixture" },
    template: workflowScheduleLaunchTemplateBinding(template),
    project: { root: project, cwd: ".", device: "1", inode: "1", projectTrusted: true },
    calendar: { onCalendar: "*-*-* 00:00:00 UTC", timezone: "UTC", catchUp: "none" },
    execution: { overlap: "skip", minimumSpacingMs: WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
      maximumConsecutiveFailures: WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES, lease: { maximumRuns: 10, validUntil: EXPIRY } },
    safety: DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
  });
  const store = new WorkflowScheduleStore({ root: path.join(agentDir, "workflow/schedules") });
  await store.create({ definition, template, initialStatus: "enabled" });
  return { root, agentDir, project, template, definition, store };
}
