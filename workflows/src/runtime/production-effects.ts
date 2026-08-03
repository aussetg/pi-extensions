import fs from "node:fs";
import path from "node:path";
import type {
  AgentContextBundle,
  AgentEventSink,
  AgentExecutionRequest,
  AgentExecutionResult,
  AgentExecutor,
  AgentProtocolHandle,
  AgentProfileSnapshot,
  AgentRouteSnapshot,
  AgentToolDescriptor,
  AgentWorkspaceHandle,
} from "../agents/executor.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentProtocolServer } from "../agents/sdk-protocol-server.js";
import type { HostCommandExecutor, HostCommandResult } from "../commands/executor.js";
import type { CommandProfileSnapshot } from "../commands/profiles.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import {
  WorkflowAgentEffectExecutionError,
  type WorkflowAgentEffectExecutor,
  type WorkflowAgentExecutionRequest,
  type WorkflowAskExecutor,
  type WorkflowCommandEffectExecutor,
  type WorkflowStaticEffectBinding,
} from "./effect-adapters.js";
import { WorkflowHumanSuspension } from "./semantic-engine.js";
import type { AgentFinishRecord } from "./durable-types.js";

export interface WorkflowProductionAgentExecutorOptions {
  resolveWorkspace?: (
    request: WorkflowAgentExecutionRequest,
    fallback: AgentWorkspaceHandle,
  ) => AgentWorkspaceHandle | Promise<AgentWorkspaceHandle>;
  additionalTools?: (
    request: WorkflowAgentExecutionRequest,
  ) => ToolDefinition[] | Promise<ToolDefinition[]>;
  augmentPrompt?: (
    request: WorkflowAgentExecutionRequest,
    prompt: string,
  ) => string | Promise<string>;
  afterFinish?: (
    request: WorkflowAgentExecutionRequest,
    finish: AgentFinishRecord,
  ) => void | Promise<void>;
  beforeFinish?: (
    request: WorkflowAgentExecutionRequest,
  ) => void | Promise<void>;
}

/** Production bridge from reviewed agent descriptors to the supervised SDK worker. */
export class WorkflowProductionAgentExecutor implements WorkflowAgentEffectExecutor {
  constructor(
    private readonly executor: AgentExecutor,
    private readonly protocol: AgentProtocolServer,
    private readonly launchWorkspace: {
      root: string;
      cwd: string;
      objectId: string;
      authorityHash: string;
      mutationHead: string;
    },
    private readonly eventSink: AgentEventSink = { emit: async () => undefined },
    private readonly options: WorkflowProductionAgentExecutorOptions = {},
  ) {}

  async execute(request: WorkflowAgentExecutionRequest) {
    const authority = agentAuthority(request.binding);
    const executionId = request.attempt.executionId;
    if (!executionId) throw new Error("Workflow agent attempt lacks an execution id");
    const fallbackWorkspace: AgentWorkspaceHandle = {
      mode: "read-only",
      root: this.launchWorkspace.root,
      cwd: this.launchWorkspace.cwd,
      authorityHash: this.launchWorkspace.authorityHash,
      workspace: {
        kind: "snapshot",
        workspaceId: `snapshot_${this.launchWorkspace.objectId.slice(4)}`,
        objectId: this.launchWorkspace.objectId,
        authorityHash: this.launchWorkspace.authorityHash,
        mutationHead: this.launchWorkspace.mutationHead,
      },
    };
    const persistedFinish = await this.protocol.finish(executionId);
    const workspace = !persistedFinish && this.options.resolveWorkspace
      ? await this.options.resolveWorkspace(request, fallbackWorkspace)
      : fallbackWorkspace;
    let observed: AgentExecutionResult | undefined;
    let protocolHandle: AgentProtocolHandle | undefined;
    try {
      let finish = persistedFinish;
      if (!finish) {
        const additionalTools = this.options.additionalTools
          ? await this.options.additionalTools(request)
          : [];
        assertAdditionalAgentTools(authority.tools, additionalTools);
        protocolHandle = await this.protocol.authorize({
          executionId,
          operationId: request.operation.operationId,
          attemptId: request.attempt.attemptId,
          outputSchema: request.descriptor.output,
          workspace: {
            mode: workspace.mode,
            root: workspace.root,
            cwd: workspace.cwd,
            workspaceId: workspace.workspace.workspaceId,
            objectId: workspace.workspace.objectId,
            authorityHash: workspace.workspace.authorityHash,
            mutationHead: workspace.workspace.mutationHead,
          },
          network: request.descriptor.network,
          ...(additionalTools.length ? { additionalTools } : {}),
          ...(this.options.beforeFinish
            ? { beforeFinish: async () => await this.options.beforeFinish!(request) }
            : {}),
          signal: request.signal,
        });
        finish = await this.protocol.finish(executionId);
      }
      if (!finish) {
        const context: AgentContextBundle = { entries: [], hash: stableHash([]) };
        const sessionPath = path.join(
          this.protocol.runDir,
          "sessions",
          executionId,
          "session.jsonl",
        );
        const resume = await fs.promises.lstat(sessionPath)
          .then(stat => {
            if (!stat.isFile() || stat.isSymbolicLink()) {
              throw new Error("Persisted agent session is unsafe");
            }
            return true;
          })
          .catch(error => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
          });
        let prompt = [
          request.descriptor.instructions,
          request.prompt,
          "Finish by calling finish_work with exactly the requested structured result.",
        ].filter(Boolean).join("\n\n");
        if (!resume && this.options.augmentPrompt) {
          prompt = await this.options.augmentPrompt(request, prompt);
        }
        const commonRequest = {
          runId: request.run.runId,
          operationId: request.operation.operationId,
          operationPath: request.operation.path,
          attemptId: request.attempt.attemptId,
          executionId,
          profile: authority.profile,
          route: authority.route,
          tools: authority.tools,
          network: request.descriptor.network,
          outputSchema: request.descriptor.output,
          workspace,
          inputs: request.inputs,
          context,
          protocol: protocolHandle!,
          semanticCallKey: request.binding.hash,
          safety: request.run.safety,
        } as const;
        const executionRequest: AgentExecutionRequest = resume
          ? {
              ...commonRequest,
              instruction: { kind: "resume" },
              session: {
                agentSessionId:
                  `session_${stableHash({ executionId }).slice(7, 39)}`,
                piSessionPath: `sessions/${executionId}/session.jsonl`,
                resume: true,
              },
            }
          : {
              ...commonRequest,
              instruction: { kind: "initial-task", task: prompt },
              session: {
                agentSessionId:
                  `session_${stableHash({ executionId }).slice(7, 39)}`,
                piSessionPath:
                  `sessions/${executionId}/session.jsonl`,
                resume: false,
              },
            };
        const handle = await this.executor.start(executionRequest, this.eventSink);
        try {
          observed = await handle.wait();
        } finally {
          await handle.dispose?.().catch(() => undefined);
        }
        if (observed.outcome !== "finished") {
          throw new WorkflowAgentEffectExecutionError(
            `Workflow agent ended ${observed.outcome}${
              "reason" in observed && observed.reason
                ? `: ${observed.reason.summary}`
                : ""
            }`,
            structuredClone(observed.usage) as unknown as JsonObject,
            observed.resources
              ? structuredClone(observed.resources) as unknown as JsonObject
              : undefined,
          );
        }
        finish = await this.protocol.finish(executionId);
      }
      if (
        !finish
        || finish.value === undefined
        || typeof finish.value !== "object"
        || Array.isArray(finish.value)
      ) {
        throw new Error("Workflow agent completed without its finish_work receipt");
      }
      await this.options.afterFinish?.(request, finish);
      const telemetryUsage = this.protocol.database
        .readAgentTelemetry(request.attempt.attemptId)?.progress.usage;
      return {
        finish: {
          receiptId: `${executionId}-${finish.toolCallId}`,
          outputSchemaHash: finish.schemaHash,
          output: finish.value as JsonObject,
        },
        published: await this.protocol.published(executionId),
        ...((observed?.usage ?? telemetryUsage)
          ? { usage: structuredClone(observed?.usage ?? telemetryUsage!) as unknown as JsonObject }
          : {}),
        ...(observed?.resources
          ? { resources: structuredClone(observed.resources) as unknown as JsonObject }
          : {}),
      };
    } finally {
      if (protocolHandle) this.protocol.revoke(executionId);
      await removeWorkflowAgentTransientStaging({
        runDir: this.protocol.runDir,
        executionId,
        inputRoot: request.inputs.root,
      }).catch(() => undefined);
    }
  }
}

function assertAdditionalAgentTools(
  admitted: AgentToolDescriptor[],
  definitions: ToolDefinition[],
): void {
  const byName = new Map(admitted.map(tool => [tool.name, tool]));
  const seen = new Set<string>();
  for (const definition of definitions) {
    const descriptor = byName.get(definition.name);
    if (
      seen.has(definition.name)
      || !descriptor
      || descriptor.schemaHash !== stableHash(definition.parameters).slice(7)
    ) {
      throw new Error(`Additional agent tool ${definition.name} differs from launch authority`);
    }
    seen.add(definition.name);
  }
  const required = admitted.filter(tool =>
    tool.name.startsWith("changes_")
      || tool.name.startsWith("clarification_")
      || tool.name.startsWith("producer_")
      || tool.name.startsWith("proposal_"));
  if (required.some(tool => !seen.has(tool.name))) {
    throw new Error("Proposal agent lacks one admitted additional tool");
  }
}

export class WorkflowProductionCommandExecutor
implements WorkflowCommandEffectExecutor {
  constructor(
    private readonly runDir: string,
    private readonly executor: HostCommandExecutor,
    private readonly launchWorkspace: { root: string; cwd: string },
  ) {}

  async execute(
    request: Parameters<WorkflowCommandEffectExecutor["execute"]>[0],
  ) {
    const authority = record(request.binding.authority, "command authority");
    const profile = authority.profile as unknown as CommandProfileSnapshot;
    if (!profile || profile.hash !== request.binding.authority.profileHash) {
      throw new Error("Pinned command profile is corrupt");
    }
    const started = Date.now();
    const result = await this.executor.execute({
      runId: request.run.runId,
      operationPath: request.operation.path,
      attempt: request.attempt.number,
      executionId: request.attempt.executionId!,
      runDir: this.runDir,
      workspaceRoot: this.launchWorkspace.root,
      cwd: this.launchWorkspace.cwd,
      profile,
      arguments: request.args,
      effect: request.descriptor.effect,
      safety: request.run.safety,
      maximumOutputBytes: Math.min(
        profile.outputLimitBytes,
        request.run.safety.outputBytes,
      ),
      inlineLimitBytes: Math.min(
        profile.outputLimitBytes,
        DEFINITION_LIMITS.commandInlineBytes,
      ),
    }, request.signal);
    return {
      ok: result.status === "completed" && result.exitCode === 0,
      exitCode: result.exitCode ?? -1,
      durationMs: duration(result, started),
      output: commandValue(request.descriptor.output, result),
      ...(result.stderr.length
        ? { stderrPreview: result.stderr.toString("utf8").slice(0, 8_000) }
        : {}),
      ...(result.resources
        ? { resources: JSON.parse(JSON.stringify(result.resources)) as JsonObject }
        : {}),
    };
  }
}

export class WorkflowProductionAskExecutor implements WorkflowAskExecutor {
  constructor(
    private readonly database: WorkflowRunDatabase,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async ask(request: Parameters<WorkflowAskExecutor["ask"]>[0]) {
    const body = {
      kind: "ask",
      operationId: request.operation.operationId,
      prompt: request.prompt,
      ...(request.title ? { title: request.title } : {}),
      responseSchema: request.responseSchema,
    } as JsonObject;
    const challengeHash = stableHash(body);
    const interactionId = `interaction_${
      stableHash({ operationId: request.operation.operationId, challengeHash })
        .slice(7, 39)
    }`;
    let interaction = this.database.readHumanInteraction(interactionId);
    if (!interaction) {
      interaction = this.database.requestHumanInteraction({
        expectedRevision: this.database.readRun().revision,
        interactionId,
        operationId: request.operation.operationId,
        kind: "ask",
        challengeHash,
        request: body,
        at: timestamp(this.now),
      });
    }
    if (interaction.status === "answered" && interaction.response !== undefined) {
      return {
        response: structuredClone(interaction.response),
        approvalId: interaction.interactionId,
      };
    }
    if (interaction.status !== "waiting") {
      throw new Error(`Workflow ask interaction is ${interaction.status}`);
    }
    throw new WorkflowHumanSuspension(interaction.interactionId, {
      category: "human",
      code: "ask-waiting",
      summary: "Workflow is waiting for a human response",
      retryable: true,
      interactionId: interaction.interactionId,
    });
  }
}

function agentAuthority(binding: WorkflowStaticEffectBinding): {
  profile: AgentProfileSnapshot;
  route: AgentRouteSnapshot;
  tools: AgentToolDescriptor[];
} {
  const value = record(binding.authority, "agent authority");
  const profile = value.profile as AgentProfileSnapshot;
  const route = value.route as AgentRouteSnapshot;
  const tools = value.tools as AgentToolDescriptor[];
  if (
    !profile
    || !route
    || !Array.isArray(tools)
    || profile.hash !== value.profileHash
    || route.hash !== value.routeHash
  ) {
    throw new Error("Pinned agent authority is corrupt");
  }
  return { profile, route, tools };
}

function commandValue(
  mode: "summary" | "text" | "json",
  result: HostCommandResult,
): JsonValue {
  if (mode === "summary") {
    return {
      status: result.status,
      exitCode: result.exitCode ?? null,
    };
  }
  const text = result.stdout.toString("utf8");
  if (mode === "text") return text;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    throw new Error("Command profile returned invalid JSON output");
  }
}

function duration(result: HostCommandResult, fallbackStart: number): number {
  const start = Date.parse(result.startedAt);
  const end = Date.parse(result.endedAt);
  return Number.isFinite(start) && Number.isFinite(end)
    ? Math.max(0, end - start)
    : Math.max(0, Date.now() - fallbackStart);
}

function record(value: unknown, label: string): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, any>;
}

function timestamp(now: () => Date): string {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("Workflow effect clock is invalid");
  }
  return value.toISOString();
}

async function removeWorkflowAgentTransientStaging(options: {
  runDir: string;
  executionId: string;
  inputRoot: string;
}): Promise<void> {
  const runDir = path.resolve(options.runDir);
  const sessionRoot = path.join(runDir, "sessions", options.executionId);
  const transient = [
    path.join(runDir, "outputs", options.executionId),
    path.join(sessionRoot, "worker-config.json"),
    path.join(sessionRoot, "worker-result.json"),
    path.join(sessionRoot, "home"),
  ];
  const inputRoot = path.resolve(options.inputRoot);
  const sessions = path.join(runDir, "sessions");
  const relative = path.relative(sessions, inputRoot);
  if (
    ["inputs", "review-inputs"].includes(path.basename(inputRoot))
    && relative !== ""
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  ) {
    transient.push(inputRoot);
  }
  await Promise.all(transient.map(target =>
    fs.promises.rm(target, { recursive: true, force: true })));
}
