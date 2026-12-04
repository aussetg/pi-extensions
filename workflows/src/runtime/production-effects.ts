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
  type WorkflowAgentExecutionResult,
  type WorkflowAskExecutor,
  type WorkflowCommandEffectExecutor,
  type WorkflowStaticEffectBinding,
} from "./effect-adapters.js";
import { WorkflowHumanSuspension } from "./semantic-engine.js";
import type { AgentFinishRecord } from "./durable-types.js";
import { materializeAgentEvidence, type PrivateJoinedWorkspaceEvidence } from "../evidence/agent-evidence.js";
import { WorkflowAgentFinalizationSuspension } from "./agent-finalization-wait.js";
import {
  AGENT_RESOURCE_CAPSULE_MANIFEST,
  AGENT_RESOURCE_CAPSULE_MOUNT,
  agentResourceCapsuleId,
  assertAgentResourceCapsuleBinding,
  verifyAgentResourceCapsule,
} from "../agents/resource-capsule.js";
import { READ } from "./held.js";

export interface WorkflowProductionAgentExecutorOptions {
  /** Private workers mount the bounded admitted collection, not one role. */
  capsuleCollection?: boolean;
  /** Independent SDK storage and owner-fenced completion. Omitted by the
   * legacy one-epoch process, which must still suspend for an outer fence. */
  scopedExecution?: {
    stateRoot: string;
    notesRoot: string;
    joinedWorkspaces: readonly PrivateJoinedWorkspaceEvidence[];
    finalize(request: WorkflowAgentExecutionRequest): Promise<WorkflowAgentExecutionResult>;
  };
  resolveWorkspace: (
    request: WorkflowAgentExecutionRequest,
  ) => AgentWorkspaceHandle | Promise<AgentWorkspaceHandle>;
  resolveEvidenceWorkspace?: (
    request: WorkflowAgentExecutionRequest,
    operation: WorkflowOperationRecord,
  ) => Promise<{
    checkpointId: string;
    root: string;
  } | undefined>;
  resolveEvidenceCheckpoint?: (
    request: WorkflowAgentExecutionRequest,
    checkpointId: string,
  ) => Promise<{ root: string }>;
}

/** Connect reviewed agent descriptors to the private worker owner and evidence. */
export class WorkflowProductionAgentExecutor implements WorkflowAgentEffectExecutor {
  constructor(
    private readonly executor: AgentExecutor,
    private readonly protocol: AgentProtocolServer,
    private readonly eventSink: AgentEventSink = protocol.eventSink,
    private readonly options: WorkflowProductionAgentExecutorOptions,
  ) {}

  async execute(request: WorkflowAgentExecutionRequest): Promise<WorkflowAgentExecutionResult> {
    request.signal.throwIfAborted();
    const authority = agentAuthority(request.binding);
    const executionId = request.attempt.executionId;
    if (!executionId) throw new Error("Workflow agent attempt lacks an execution id");
    const completion = this.protocol.database.readAgentCompletion(request.operation.operationId);
    if (completion) {
      if (completion.attemptId !== request.attempt.attemptId || completion.executionId !== executionId) {
        throw new Error("Agent completion belongs to another execution");
      }
      throw new WorkflowAgentFinalizationSuspension(request.operation.operationId);
    }
    const persistedFinish = await this.protocol.finish(executionId);
    if (persistedFinish) throw new Error("Unfinalized SDK finish requires reconciliation, not agent restart");
    let observed: AgentExecutionResult | undefined;
    let protocolHandle: AgentProtocolHandle | undefined;
    try {
      let prompt = [
        request.descriptor.instructions,
        request.prompt,
        request.descriptor.access === "read"
          ? "The current scope workspace is mounted read-only at /workspace. It is current mutable-scope state, not immutable incoming evidence."
          : "The current scope workspace is mounted read-write at /workspace.",
        "Finish by calling finish_work with the requested structured output and a concise downstream handoff.",
      ].filter(Boolean).join("\n\n");
      const evidence = await materializeAgentEvidence({
        runDir: this.protocol.runDir,
        database: this.protocol.database,
        operation: request.operation,
        executionId,
        instruction: prompt,
        notesDirectory: path.join(this.options.scopedExecution?.notesRoot ?? "/evidence", "current/notes"),
        ...(this.options.scopedExecution ? { privateJoinedWorkspaces: this.options.scopedExecution.joinedWorkspaces } : {}),
        authority: {
          staticBindingHash: request.binding.hash,
          descriptor: {
            sourceSite: request.descriptor.identity.sourceSite,
            definitionHash: request.descriptor.identity.definitionHash,
            access: request.descriptor.access,
            network: request.descriptor.network,
            outputSchemaHash: stableHash(request.descriptor.output),
          },
          profile: {
            id: authority.profile.id,
            hash: authority.profile.hash,
          },
          route: {
            id: authority.route.id,
            hash: authority.route.hash,
            provider: authority.route.provider,
            model: authority.route.model,
            thinking: authority.route.thinking,
          },
          tools: structuredClone(authority.tools) as unknown as JsonValue,
          capsule: {
            bindingHash: String(authority.capsule.hash),
            capsuleHash: String(authority.capsule.capsuleHash),
          },
          safety: structuredClone(request.run.safety) as unknown as JsonValue,
        },
        ...(this.options.resolveEvidenceWorkspace
          ? {
              resolveWorkspace: async operation =>
                await this.options.resolveEvidenceWorkspace!(
                  request,
                  operation,
                ),
            }
          : {}),
        ...(this.options.resolveEvidenceCheckpoint
          ? {
              resolveCheckpoint: async checkpointId =>
                await this.options.resolveEvidenceCheckpoint!(
                  request,
                  checkpointId,
                ),
            }
          : {}),
      });
      let finish: AgentFinishRecord | undefined;
      let workspace: AgentWorkspaceHandle | undefined;
      if (!finish) {
        workspace = await this.options.resolveWorkspace(request);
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
            generationAnchorHash:
              workspace.workspace.generationAnchorHash,
          },
          network: request.descriptor.network,
          provider: authority.route.provider,
          signal: request.signal,
        });
        finish = await this.protocol.finish(executionId);
      }
      if (!finish) {
        const context: AgentContextBundle = { entries: [], hash: stableHash([]) };
        const capsuleBinding = assertAgentResourceCapsuleBinding(
          authority.capsule,
        );
        const capsuleId = agentResourceCapsuleId(
          capsuleBinding.capsuleHash,
        );
        const capsuleRoot = this.options.capsuleCollection
          ? `${AGENT_RESOURCE_CAPSULE_MOUNT}/${capsuleId}` as const
          : AGENT_RESOURCE_CAPSULE_MOUNT;
        const capsuleManifest = await verifyAgentResourceCapsule(
          capsuleRoot,
          capsuleBinding.capsuleHash,
        );
        if (
          capsuleManifest.models.length !== 1
          || `${capsuleManifest.models[0]!.provider}/${
            capsuleManifest.models[0]!.id
          }` !== authority.route.model
        ) {
          throw new Error("Agent resource capsule model differs from its route");
        }
        const sessionPath = path.join(
          this.options.scopedExecution?.stateRoot ?? "/state",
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
        if (resume && this.options.scopedExecution) throw new Error("Private scoped SDK cannot resume an existing session");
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
          workspace: workspace!,
          evidence,
          context,
          resources: {
            capsuleId,
            capsuleHash: capsuleManifest.capsuleHash,
            hostRoot: capsuleRoot,
            root: capsuleRoot,
            manifestPath:
              `${capsuleRoot}/${AGENT_RESOURCE_CAPSULE_MANIFEST}`,
            entrypoints: capsuleManifest.extensions.map(extension =>
              `${capsuleRoot}/${extension.entrypoint}`),
            model: capsuleManifest.models[0]!,
          },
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
        request.signal.throwIfAborted();
        const handle = await this.executor.start(executionRequest, this.eventSink);
        let executionError: unknown;
        try { observed = await handle.wait(); }
        catch (error) { executionError = error; throw error; }
        finally {
          try { await handle.dispose?.(); }
          catch (error) {
            if (executionError !== undefined) throw new AggregateError([executionError, error], "Agent execution and disposal failed");
            throw error;
          }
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
      if (!observed || observed.outcome !== "finished" || !observed.transcriptComplete) {
        throw new Error("SDK completion lacks a complete observed transcript; retain for reconciliation");
      }
      request.signal.throwIfAborted();
      // Snapshot the actual SDK session into durable evidence while still
      // unprivileged. This is semantic evidence, not a writer fence. Root must
      // drain the whole issued group before any physical checkpoint.
      const session = await fs.promises.open(
        path.join(this.options.scopedExecution?.stateRoot ?? "/state", "sessions", executionId, "session.jsonl"), READ,
      );
      let bytes: Buffer;
      let sessionFailure: unknown;
      try {
        const before = await session.stat();
        if (!before.isFile() || before.nlink !== 1 || before.size === 0
          || before.size > Math.min(request.run.safety.outputBytes, 64 * 1024 * 1024)) {
          throw new Error("SDK completion session is unsafe or exceeds its bound");
        }
        const buffer = Buffer.alloc(before.size + 1);
        let used = 0;
        while (used < buffer.length) {
          const chunk = await session.read(buffer, used, buffer.length - used, used);
          if (chunk.bytesRead === 0) break;
          used += chunk.bytesRead;
        }
        bytes = buffer.subarray(0, used);
        const after = await session.stat();
        if (bytes.length !== before.size || before.size !== after.size
          || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
          throw new Error("SDK completion session changed during preservation");
        }
      } catch (error) { sessionFailure = error; throw error; }
      finally {
        try { await session.close(); }
        catch (error) {
          if (sessionFailure !== undefined) throw new AggregateError([sessionFailure, error], "SDK session preservation and close failed");
          throw error;
        }
      }
      const stored = await this.protocol.artifacts.putBytes({ kind: "agent-session", bytes });
      request.signal.throwIfAborted();
      this.protocol.database.recordAgentCompletion({
        runId: request.run.runId, operationId: request.operation.operationId,
        attemptId: request.attempt.attemptId, executionId, finish,
        sessionArtifactDigest: stored.record.digest, inputIndexHash: evidence.inputIndexHash,
        usage: structuredClone(observed.usage) as unknown as JsonObject,
        ...(observed.resources ? { resources: structuredClone(observed.resources) as unknown as JsonObject } : {}),
        transcriptComplete: observed.transcriptComplete, recordedAt: new Date().toISOString(),
        ...(this.options.scopedExecution ? { finalization: "scope-local" as const } : {}),
      });
      if (this.options.scopedExecution) return await this.options.scopedExecution.finalize(request);
      throw new WorkflowAgentFinalizationSuspension(request.operation.operationId);
    } finally {
      if (protocolHandle) this.protocol.revoke(executionId);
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
  capsule: JsonObject;
} {
  const value = record(binding.authority, "agent authority");
  const profile = value.profile as AgentProfileSnapshot;
  const route = value.route as AgentRouteSnapshot;
  const tools = value.tools as AgentToolDescriptor[];
  const capsule = value.capsule as JsonObject;
  if (
    !profile
    || !route
    || !Array.isArray(tools)
    || !capsule
    || typeof capsule !== "object"
    || Array.isArray(capsule)
    || profile.hash !== value.profileHash
    || route.hash !== value.routeHash
    || capsule.hash !== value.capsuleHash
  ) {
    throw new Error("Pinned agent authority is corrupt");
  }
  return { profile, route, tools, capsule };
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
