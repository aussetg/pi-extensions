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
import type { AgentProtocolServer } from "../agents/sdk-protocol-server.js";
import type { HostCommandExecutor, HostCommandResult } from "../commands/executor.js";
import type { CommandProfileSnapshot } from "../commands/profiles.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import type {
  WorkflowOperationRecord,
} from "../persistence/run-database-types.js";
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
import {
  finalizeAgentEvidence,
  materializeAgentEvidence,
} from "../evidence/agent-evidence.js";

export interface WorkflowProductionAgentExecutorOptions {
  resolveWorkspace?: (
    request: WorkflowAgentExecutionRequest,
    fallback: AgentWorkspaceHandle,
  ) => AgentWorkspaceHandle | Promise<AgentWorkspaceHandle>;
  afterFinish?: (
    request: WorkflowAgentExecutionRequest,
    finish: AgentFinishRecord,
  ) => JsonObject | undefined | Promise<JsonObject | undefined>;
  resolveEvidenceWorkspace?: (
    request: WorkflowAgentExecutionRequest,
    operation: WorkflowOperationRecord,
  ) => Promise<{
    checkpointId: string;
    root: string;
  } | undefined>;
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
      root: "/workspace",
      cwd: workerCwd(
        this.launchWorkspace.root,
        this.launchWorkspace.cwd,
      ),
      hostRoot: this.launchWorkspace.root,
      hostCwd: this.launchWorkspace.cwd,
      authorityHash: this.launchWorkspace.authorityHash,
      workspace: {
        kind: "checkpoint",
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
      let prompt = [
        request.descriptor.instructions,
        request.prompt,
        "Finish by calling finish_work with the requested structured output and a concise downstream handoff.",
      ].filter(Boolean).join("\n\n");
      const evidence = await materializeAgentEvidence({
        runDir: this.protocol.runDir,
        database: this.protocol.database,
        operation: request.operation,
        executionId,
        instruction: prompt,
        profileId: authority.profile.id,
        routeId: authority.route.id,
        ...(this.options.resolveEvidenceWorkspace
          ? {
              resolveWorkspace: async operation =>
                await this.options.resolveEvidenceWorkspace!(
                  request,
                  operation,
                ),
            }
          : {}),
      });
      let finish = persistedFinish;
      if (!finish) {
        protocolHandle = await this.protocol.authorize({
          executionId,
          operationId: request.operation.operationId,
          attemptId: request.attempt.attemptId,
          outputSchema: request.descriptor.output,
          workspace: {
            mode: workspace.mode,
            root: workspace.hostRoot,
            cwd: workspace.hostCwd,
            workspaceId: workspace.workspace.workspaceId,
            objectId: workspace.workspace.objectId,
            authorityHash: workspace.workspace.authorityHash,
            mutationHead: workspace.workspace.mutationHead,
          },
          network: request.descriptor.network,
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
          evidence,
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
      this.protocol.database.recordAgentHandoff({
        operationId: request.operation.operationId,
        attemptId: request.attempt.attemptId,
        executionId,
        toolCallId: finish.toolCallId,
        instructionHash: stableHash({
          format: "pi-workflow-agent-instruction",
          instruction: prompt,
        }),
        outputSchemaHash: finish.outputSchemaHash,
        finishSchemaHash: finish.schemaHash,
        evidenceIndexHash: evidence.hash,
        output: structuredClone(finish.value) as JsonObject,
        handoff: finish.handoff,
        committedAt: finish.committedAt,
      });
      await finalizeAgentEvidence(evidence, finish);
      const checkpoint = await this.options.afterFinish?.(request, finish);
      const telemetryUsage = this.protocol.database
        .readAgentTelemetry(request.attempt.attemptId)?.progress.usage;
      return {
        finish: {
          receiptId: `${executionId}-${finish.toolCallId}`,
          outputSchemaHash: finish.outputSchemaHash,
          output: finish.value as JsonObject,
          handoff: finish.handoff,
        },
        published: await this.protocol.published(executionId),
        ...((observed?.usage ?? telemetryUsage)
          ? { usage: structuredClone(observed?.usage ?? telemetryUsage!) as unknown as JsonObject }
          : {}),
        ...(observed?.resources
          ? { resources: structuredClone(observed.resources) as unknown as JsonObject }
          : {}),
        ...(checkpoint ? { checkpoint } : {}),
      };
    } finally {
      if (protocolHandle) this.protocol.revoke(executionId);
      await removeWorkflowAgentTransientStaging({
        runDir: this.protocol.runDir,
        executionId,
      }).catch(() => undefined);
    }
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
        responseId: interaction.interactionId,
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

function workerCwd(root: string, cwd: string): string {
  const relative = path.relative(path.resolve(root), path.resolve(cwd));
  if (
    relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new Error("Workflow workspace cwd escapes its root");
  }
  return relative && relative !== "."
    ? path.posix.join(
        "/workspace",
        ...relative.split(path.sep),
      )
    : "/workspace";
}

async function removeWorkflowAgentTransientStaging(options: {
  runDir: string;
  executionId: string;
}): Promise<void> {
  const runDir = path.resolve(options.runDir);
  const sessionRoot = path.join(runDir, "sessions", options.executionId);
  const transient = [
    path.join(runDir, "outputs", options.executionId),
    path.join(sessionRoot, "worker-config.json"),
    path.join(sessionRoot, "worker-result.json"),
    path.join(sessionRoot, "home"),
  ];
  await Promise.all(transient.map(target =>
    fs.promises.rm(target, { recursive: true, force: true })));
}
