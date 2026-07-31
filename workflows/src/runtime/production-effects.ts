import fs from "node:fs";
import path from "node:path";
import type {
  AgentContextBundle,
  AgentEventSink,
  AgentExecutionResult,
  AgentExecutionRequest,
  AgentExecutor,
  AgentProtocolHandle,
  AgentProfileSnapshot,
  AgentRouteSnapshot,
  AgentToolDescriptor,
  AgentWorkspaceHandle,
} from "../agents/executor.js";
import type { AgentProtocolServer } from "../agents/sdk-protocol-server.js";
import { materializeWorkflowAgentInputs } from "../artifacts/agent-inputs.js";
import { workflowArtifactManifest } from "../artifacts/manifest.js";
import { WorkflowEffectProductFactory } from "../artifacts/products.js";
import type { HostCommandExecutor, HostCommandResult } from "../commands/executor.js";
import type { CommandProfileSnapshot } from "../commands/profiles.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import type { WorkflowAgentDescriptor } from "../definition/workflow-types.js";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import type { WorkflowInvocationSnapshot } from "../persistence/workflow-invocation.js";
import type { JsonObject, JsonSchema, JsonValue } from "../types.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { cloneStorageFile } from "../utils/storage-clone.js";
import type { VerificationProfileSnapshot, VerificationCommandGate } from "../verification/profiles.js";
import { verificationCommandProfile } from "../verification/environment.js";
import {
  generateCandidateReviewDiff,
  WorkflowCandidateReviewDiffError,
} from "../candidates/review-diff.js";
import {
  WorkflowAgentEffectExecutionError,
  type WorkflowAgentEffectExecutor,
  type WorkflowAgentExecutionRequest,
  type WorkflowApplyExecutor,
  type WorkflowAskExecutor,
  type WorkflowCommandEffectExecutor,
  type WorkflowStaticEffectBinding,
  type WorkflowVerificationExecutor,
} from "./effect-adapters.js";
import { WorkflowHumanSuspension } from "./semantic-engine.js";
import { withWorkflowApplyLock } from "../workspaces/apply-lock.js";
import {
  BtrfsNativeHelper,
  BtrfsNativeHelperError,
  type BtrfsPhysicalAuthorityV1,
} from "../workspaces/btrfs-native.js";
import {
  WorkflowBtrfsObjectStore,
  mintWorkflowSubvolumeActionId,
  mintWorkflowSubvolumeObjectId,
} from "../workspaces/btrfs-object-store.js";
import { WorkflowBtrfsProjectStorage } from "../workspaces/btrfs-project-storage.js";
import {
  fingerprintWorkflowPath,
  sameWorkflowPathFingerprint,
} from "../workspaces/mutations.js";

export type WorkflowApprovalMode = "auto-approve" | "require-approval";

export const DEFAULT_WORKFLOW_APPROVAL_MODE: WorkflowApprovalMode = "auto-approve";

export interface WorkflowProductionApplyExecutorOptions {
  approvalMode?: WorkflowApprovalMode;
  now?: () => Date;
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
  ) {}

  async execute(request: WorkflowAgentExecutionRequest) {
    const authority = agentAuthority(request.binding);
    const executionId = request.attempt.executionId;
    if (!executionId) throw new Error("Workflow agent attempt lacks an execution id");
    const workspace: AgentWorkspaceHandle = request.workspace
      ? request.workspace.record.state === "mutable"
        ? {
          mode: "candidate",
          root: request.workspace.root,
          cwd: request.workspace.cwd,
          authorityHash: request.workspace.authorityHash,
          workspace: {
            kind: "candidate",
            workspaceId: request.workspace.record.workspaceId,
            objectId: request.workspace.object.objectId,
            authorityHash: request.workspace.authorityHash,
            mutationHead: request.workspace.mutationHead,
            lineageHash: request.workspace.record.baseLineageHash,
            writeScopeHash: request.workspace.record.writeScopeHash,
          },
        }
        : {
            mode: "read-only",
            root: request.workspace.root,
            cwd: request.workspace.cwd,
            authorityHash: request.workspace.authorityHash,
            workspace: {
              kind: "snapshot",
              workspaceId: request.workspace.record.workspaceId,
              objectId: request.workspace.object.objectId,
              authorityHash: request.workspace.authorityHash,
              mutationHead: request.workspace.mutationHead,
            },
          }
      : {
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
    let observed: AgentExecutionResult | undefined;
    let protocolHandle: AgentProtocolHandle | undefined;
    try {
      let finish = await this.protocol.finish(executionId);
      if (!finish) {
        protocolHandle = await this.protocol.authorize({
          executionId,
          operationId: request.operation.operationId,
          attemptId: request.attempt.attemptId,
          outputSchema: request.descriptor.output,
          workspace: {
            mode: workspace.mode === "candidate" ? "candidate" : "read-only",
            root: workspace.root,
            cwd: workspace.cwd,
            workspaceId: workspace.workspace.workspaceId,
            objectId: workspace.workspace.objectId,
            authorityHash: workspace.workspace.authorityHash,
            mutationHead: workspace.workspace.mutationHead,
          },
          network: request.descriptor.network,
          signal: request.signal,
        });
        // Authorization and receipt inspection are separate awaits. Recheck
        // before launch so a recovered terminal receipt always wins.
        finish = await this.protocol.finish(executionId);
      }
      if (!finish) {
        const context: AgentContextBundle = { entries: [], hash: stableHash([]) };
        const prompt = [
          request.descriptor.instructions,
          request.prompt,
          "Finish by calling finish_work with exactly the requested structured result.",
        ].filter(Boolean).join("\n\n");
        const executionRequest: AgentExecutionRequest = {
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
          instruction: { kind: "initial-task", task: prompt },
          session: {
            agentSessionId: `session_${stableHash({ executionId }).slice(7, 39)}`,
            piSessionPath: `sessions/${executionId}/session.jsonl`,
            resume: false,
          },
        };
        const handle = await this.executor.start(executionRequest, this.eventSink);
        let outcome: AgentExecutionResult;
        try {
          outcome = await handle.wait();
        } finally {
          await handle.dispose?.().catch(() => undefined);
        }
        if (outcome.outcome !== "finished") {
          throw new WorkflowAgentEffectExecutionError(
            `Workflow agent ended ${outcome.outcome}${"reason" in outcome && outcome.reason ? `: ${outcome.reason.summary}` : ""}`,
            structuredClone(outcome.usage) as unknown as JsonObject,
            outcome.resources
              ? structuredClone(outcome.resources) as unknown as JsonObject
              : undefined,
          );
        }
        observed = outcome;
        finish = await this.protocol.finish(executionId);
      }
      if (!finish || finish.value === undefined || typeof finish.value !== "object" || Array.isArray(finish.value)) {
        throw new Error("Workflow agent completed without its exact finish_work receipt");
      }
      const telemetryUsage = this.protocol.database
        .readAgentTelemetry(request.attempt.attemptId)
        ?.progress.usage;
      return {
        finish: {
          receiptId: `${executionId}-${finish.toolCallId}`,
          outputSchemaHash: finish.schemaHash,
          output: finish.value as JsonObject,
        },
        published: await this.protocol.published(executionId),
        ...((observed?.usage ?? telemetryUsage) ? {
          usage: structuredClone(observed?.usage ?? telemetryUsage!) as unknown as JsonObject,
        } : {}),
        ...(observed?.resources ? {
          resources: structuredClone(observed.resources) as unknown as JsonObject,
        } : {}),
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

export class WorkflowProductionCommandExecutor implements WorkflowCommandEffectExecutor {
  constructor(
    private readonly runDir: string,
    private readonly executor: HostCommandExecutor,
    private readonly launchWorkspace: { root: string; cwd: string },
  ) {}

  async execute(request: Parameters<WorkflowCommandEffectExecutor["execute"]>[0]) {
    const authority = record(request.binding.authority, "command authority");
    const profile = authority.profile as unknown as CommandProfileSnapshot;
    if (!profile || profile.hash !== request.binding.authority.profileHash) throw new Error("Pinned command profile is corrupt");
    const root = request.workspace?.root ?? this.launchWorkspace.root;
    const cwd = request.workspace?.cwd ?? this.launchWorkspace.cwd;
    const started = Date.now();
    const result = await this.executor.execute({
      runId: request.run.runId,
      operationPath: request.operation.path,
      attempt: request.attempt.number,
      executionId: request.attempt.executionId!,
      runDir: this.runDir,
      workspaceRoot: root,
      cwd,
      profile,
      arguments: request.args,
      effect: request.descriptor.effect,
      safety: request.run.safety,
      maximumOutputBytes: Math.min(profile.outputLimitBytes, request.run.safety.outputBytes),
      inlineLimitBytes: Math.min(profile.outputLimitBytes, DEFINITION_LIMITS.commandInlineBytes),
    }, request.signal);
    return {
      ok: result.status === "completed" && result.exitCode === 0,
      exitCode: result.exitCode ?? -1,
      durationMs: duration(result, started),
      output: commandValue(request.descriptor.output, result),
      ...(result.stderr.length ? { stderrPreview: result.stderr.toString("utf8").slice(0, 8_000) } : {}),
      ...(result.resources ? { resources: JSON.parse(JSON.stringify(result.resources)) as JsonObject } : {}),
    };
  }
}

export class WorkflowProductionAskExecutor implements WorkflowAskExecutor {
  constructor(private readonly database: WorkflowRunDatabase, private readonly now: () => Date = () => new Date()) {}

  async ask(request: Parameters<WorkflowAskExecutor["ask"]>[0]) {
    const body = {
      kind: "ask",
      operationId: request.operation.operationId,
      prompt: request.prompt,
      ...(request.title ? { title: request.title } : {}),
      responseSchema: request.responseSchema,
    } as JsonObject;
    const challengeHash = stableHash(body);
    const interactionId = `interaction_${stableHash({ operationId: request.operation.operationId, challengeHash }).slice(7, 39)}`;
    let interaction = this.database.readHumanInteraction(interactionId);
    if (!interaction) interaction = this.database.requestHumanInteraction({
      expectedRevision: this.database.readRun().revision,
      interactionId,
      operationId: request.operation.operationId,
      kind: "ask",
      challengeHash,
      request: body,
      at: timestamp(this.now),
    });
    if (interaction.status === "answered" && interaction.response !== undefined) {
      return { response: structuredClone(interaction.response), approvalId: interaction.interactionId };
    }
    if (interaction.status !== "waiting") throw new Error(`Workflow ask interaction is ${interaction.status}`);
    throw new WorkflowHumanSuspension(interaction.interactionId, {
      category: "human", code: "ask-waiting", summary: "Workflow is waiting for a human response",
      retryable: true, interactionId: interaction.interactionId,
    });
  }
}

export class WorkflowProductionVerificationExecutor implements WorkflowVerificationExecutor {
  constructor(
    private readonly runDir: string,
    private readonly command: HostCommandExecutor,
    private readonly agent: WorkflowProductionAgentExecutor,
    private readonly products: WorkflowEffectProductFactory,
    private readonly invocation: Pick<WorkflowInvocationSnapshot, "workflowId" | "input">,
  ) {}

  async verify(request: Parameters<WorkflowVerificationExecutor["verify"]>[0]) {
    const authority = record(request.binding.authority, "verification authority");
    const profile = authority.profile as unknown as VerificationProfileSnapshot;
    if (!profile || profile.hash !== request.binding.authority.profileHash) throw new Error("Pinned verification profile is corrupt");
    const evidence: JsonObject = {};
    const failures: string[] = [];
    if (request.workspace.object.objectId !== request.candidate.finalObjectId
      || request.workspace.authorityHash !== request.workspace.object.bindingHash
      || request.workspace.mutationHead !== request.candidate.mutationHead) {
      throw new Error("Frozen candidate object changed before verification");
    }
    if (profile.diffInspection.requireChanges && request.candidate.changedPaths.length === 0) failures.push("candidate has no changes");
    if (request.candidate.changedPaths.length > profile.diffInspection.maximumChangedPaths) failures.push("too many changed paths");
    for (const state of request.candidate.pathStates) {
      if (state.finalFingerprint.kind !== "file") continue;
      const file = path.join(request.workspace.root, state.path);
      const bytes = await fs.promises.readFile(file);
      if (bytes.byteLength > profile.diffInspection.maximumFileBytes) {
        failures.push(`${state.path} is too large`);
      }
      if (sha256(bytes) !== state.finalFingerprint.digest) {
        throw new Error(`Frozen candidate path changed at ${state.path}`);
      }
      if (profile.diffInspection.forbidSecrets
        && /(?:api[_-]?key|secret|private[_-]?key)\s*[:=]/iu.test(
          bytes.toString("utf8"),
        )) {
        failures.push(`${state.path} resembles a secret`);
      }
    }
    evidence.tests = await this.runGate("tests", profile.tests, request, failures);
    evidence.diagnostics = await this.runGate("diagnostics", profile.diagnostics, request, failures);
    if ("profile" in profile.adversarialReview) {
      const reviewer = record(authority.reviewer, "verification reviewer authority");
      const descriptor: WorkflowAgentDescriptor = {
        kind: "agent-task",
        binding: "verificationReviewer",
        identity: {
          kind: "agent-task",
          sourceSite: "verification-reviewer",
          definitionHash: stableHash(reviewer),
        },
        profile: (reviewer.profile as any).id,
        output: reviewSchema(),
        workspace: "candidate",
        network: "none",
        instructions: profile.adversarialReview.instructions,
        location: { line: 1, column: 1 },
      };
      const reviewInputs = path.join(this.runDir, "sessions", request.operation.operationId, "review-inputs");
      const metadata = this.products.store.database.readArtifact(
        request.candidate.changesArtifactDigest,
      );
      if (!metadata) throw new Error("Candidate diff metadata is unavailable for adversarial review");
      const context = await this.products.store.putJson({
        kind: "verification-review-context",
        value: {
          workflowId: this.invocation.workflowId,
          input: this.invocation.input,
          candidateOutput: request.candidate.output,
          changedPaths: request.candidate.changedPaths,
          gates: {
            tests: evidence.tests,
            diagnostics: evidence.diagnostics,
          },
          deterministicFailures: failures,
        },
      });
      const maximumDiffBytes = Math.min(
        request.run.safety.outputBytes,
        DEFINITION_LIMITS.agentInputTotalBytes - metadata.bytes - context.record.bytes,
      );
      try {
        const diff = await this.captureReviewDiff(
          request,
          maximumDiffBytes,
          path.dirname(reviewInputs),
        );
        const reviewArtifacts = workflowArtifactManifest(this.products, {
          candidateDiff: this.products.artifact(diff),
          candidateMetadata: this.products.artifact(metadata),
          verificationContext: this.products.artifact(context.record),
        });
        const inputs = await materializeWorkflowAgentInputs({
          store: this.products.store,
          root: reviewInputs,
          manifest: reviewArtifacts,
        });
        const result = await this.agent.execute({
          run: request.run,
          operation: request.operation,
          attempt: request.attempt,
          descriptor,
          binding: {
            selector: descriptor.profile,
            authority: reviewer,
            hash: stableHash({ selector: descriptor.profile, authority: reviewer }),
          },
          prompt: [
            "Inspect the exact candidate workspace and all three attached inputs.",
        "candidateDiff is a bounded Git binary patch for every ledger-recorded changed path.",
        "candidateMetadata is the authoritative mutation delta; paths absent from it were not durably mutated.",
            "verificationContext contains the reviewed workflow input, candidate claims, changed paths, and configured gate results.",
            "Judge the delta against that exact objective and evidence. Do not require unrelated or unconfigured repository-wide checks.",
            "Report passed only when the delta is safe, correct, scoped, and adequately tested.",
          ].join("\n"),
          artifacts: reviewArtifacts,
          inputs,
          workspace: request.workspace,
          signal: request.signal,
        });
        evidence.review = result.finish.output;
        if (result.finish.output.status !== "passed") {
          failures.push(`adversarial review ${String(result.finish.output.status)}`);
        }
      } catch (error) {
        if (!(error instanceof WorkflowCandidateReviewDiffError)) throw error;
        evidence.review = { status: "blocked", summary: error.message };
        failures.push(`adversarial review blocked: ${error.message}`);
      }
    }
    return {
      status: failures.length ? "failed" as const : "passed" as const,
      environmentHash: String(authority.environmentHash),
      evidence: { ...evidence, failures },
    };
  }

  private async runGate(
    name: "tests" | "diagnostics",
    gate: VerificationCommandGate,
    request: Parameters<WorkflowVerificationExecutor["verify"]>[0],
    failures: string[],
  ): Promise<JsonValue> {
    if (!Array.isArray(gate)) return { notApplicable: gate.notApplicable };
    const results: JsonValue[] = [];
    for (const command of gate) {
      const profile = verificationCommandProfile((request.binding.authority.profile as any).id, name, command);
      const result = await this.command.execute({
        runId: request.run.runId,
        operationPath: `${request.operation.path}/${name}:${command.id}`,
        attempt: request.attempt.number,
        executionId: `verification_${stableHash({ operation: request.operation.operationId, name, id: command.id }).slice(7, 39)}`,
        runDir: this.runDir,
        workspaceRoot: request.workspace.root,
        cwd: request.workspace.cwd,
        profile,
        arguments: {},
        effect: "read-only",
        safety: request.run.safety,
        maximumOutputBytes: Math.min(profile.outputLimitBytes, request.run.safety.outputBytes),
        inlineLimitBytes: Math.min(profile.outputLimitBytes, DEFINITION_LIMITS.commandInlineBytes),
        unitKind: "verification",
      }, request.signal);
      const passed = result.status === "completed" && result.exitCode === 0;
      if (!passed) failures.push(`${name}:${command.id} failed`);
      results.push({ id: command.id, passed, status: result.status, exitCode: result.exitCode ?? null });
    }
    return results;
  }

  private async captureReviewDiff(
    request: Parameters<WorkflowVerificationExecutor["verify"]>[0],
    maximumBytes: number,
    temporaryRoot: string,
  ) {
    const workspace = request.workspace.record;
    if (workspace.runId !== request.run.runId
      || workspace.workspaceId !== request.candidate.workspaceId
      || workspace.state !== "frozen") {
      throw new Error("Candidate review workspace authority is corrupt");
    }
    const database = this.products.store.database;
    const baseline = database.readSubvolumeObject(workspace.baseObjectId);
    const candidate = database.readSubvolumeObject(
      request.candidate.finalObjectId,
    );
    if (!baseline || !candidate || !baseline.authority.readOnly
      || !candidate.authority.readOnly
      || candidate.bindingHash !== request.workspace.authorityHash) {
      throw new Error("Candidate review object authority is unavailable");
    }
    const baselineRoot = containedRunPath(
      this.runDir,
      path.join("trees", baseline.storageName),
    );
    const text = await generateCandidateReviewDiff({
      baselineRoot,
      candidateRoot: request.workspace.root,
      temporaryRoot,
      maximumBytes,
      changedPaths: request.candidate.changedPaths,
      signal: request.signal,
    });
    return (await this.products.store.putText({
      kind: "candidate-review-diff",
      text,
      maximumBytes,
      metadata: {
        baseObjectId: baseline.objectId,
        baseAuthorityHash: baseline.bindingHash,
        candidateObjectId: candidate.objectId,
        candidateAuthorityHash: candidate.bindingHash,
        mutationHead: request.candidate.mutationHead,
      },
    })).record;
  }
}

export class WorkflowProductionApplyExecutor implements WorkflowApplyExecutor {
  private readonly approvalMode: WorkflowApprovalMode;
  private readonly now: () => Date;
  private readonly helper = new BtrfsNativeHelper();
  private readonly objects: WorkflowBtrfsObjectStore;
  private readonly project: WorkflowBtrfsProjectStorage;

  constructor(
    private readonly database: WorkflowRunDatabase,
    runDir: string,
    private readonly sourceRoot: string,
    options: WorkflowProductionApplyExecutorOptions = {},
  ) {
    this.approvalMode = options.approvalMode ?? DEFAULT_WORKFLOW_APPROVAL_MODE;
    if (this.approvalMode !== "auto-approve"
      && this.approvalMode !== "require-approval") {
      throw new TypeError("Workflow approval mode is invalid");
    }
    this.now = options.now ?? (() => new Date());
    const runId = database.readRun().runId;
    this.objects = new WorkflowBtrfsObjectStore(
      runDir,
      runId,
      database,
      this.helper,
      this.now,
    );
    this.project = new WorkflowBtrfsProjectStorage(
      runDir,
      runId,
      database,
      this.helper,
      this.now,
    );
  }

  async apply(request: Parameters<WorkflowApplyExecutor["apply"]>[0]) {
    let interaction = this.database.readHumanInteractionByOperation(request.operation.operationId);
    if (!interaction) {
      const observed = await observeApplyPaths(
        this.sourceRoot,
        request.candidate.pathStates,
      );
      const requestBody = {
        kind: "apply",
        operationId: request.operation.operationId,
        candidateId: request.candidate.candidateId,
        candidateObjectId: request.candidate.finalObjectId,
        candidateMutationHead: request.candidate.mutationHead,
        verificationBindingHash: request.verification.bindingHash,
        changedPaths: request.candidate.changedPaths,
        observedPathStatesHash: stableHash(observed),
        approvalMode: this.approvalMode,
      } as JsonObject;
      const challengeHash = stableHash(requestBody);
      const interactionId = `interaction_${stableHash({ operationId: request.operation.operationId, challengeHash }).slice(7, 39)}`;
      const interactionRequest = {
        expectedRevision: this.database.readRun().revision,
        interactionId,
        operationId: request.operation.operationId,
        challengeHash,
        request: requestBody,
        at: timestamp(this.now),
      };
      interaction = this.approvalMode === "auto-approve"
        ? this.database.autoApproveApplyInteraction(interactionRequest)
        : this.database.requestHumanInteraction({
            ...interactionRequest,
            kind: "apply",
          });
    }
    if (interaction.status === "waiting") throw new WorkflowHumanSuspension(interaction.interactionId, {
      category: "human", code: "apply-waiting", summary: "Workflow is waiting for exact apply approval",
      retryable: true, interactionId: interaction.interactionId,
    });
    if (interaction.status === "rejected") throw new Error("Exact workflow apply was rejected by the human");
    if (interaction.status !== "approved") throw new Error(`Workflow apply interaction is ${interaction.status}`);

    let preApplyObjectId: string | undefined;
    await withWorkflowApplyLock(this.sourceRoot, request.signal, async () => {
      const binding = this.database.readProjectBinding();
      if (!binding || path.resolve(binding.canonicalRoot)
        !== path.resolve(this.sourceRoot)) {
        throw new Error("Workflow apply project binding is unavailable");
      }
      await this.project.validateBinding(binding, request.signal);
      const candidateObject = this.database.readSubvolumeObject(
        request.candidate.finalObjectId,
      );
      if (!candidateObject || candidateObject.role !== "candidate"
        || candidateObject.bindingHash !== request.workspace.authorityHash) {
        throw new Error("Workflow apply candidate object is unavailable");
      }
      await this.objects.validateObject(candidateObject, request.signal);
      const prior = this.database.listSubvolumeActions().find(action =>
        action.kind === "snapshot"
          && action.targetRole === "pre-apply"
          && action.ownerKind === "apply"
          && action.ownerId === request.operation.operationId);
      const preApply = prior
        ? await this.objects.recoverSnapshot(prior.actionId, {
            liveSourcePath: this.sourceRoot,
            signal: request.signal,
          })
        : await this.objects.createSnapshot({
            actionId: mintWorkflowSubvolumeActionId(),
            objectId: mintWorkflowSubvolumeObjectId(),
            source: {
              kind: "live",
              path: this.sourceRoot,
              authority: binding.liveAuthority,
            },
            role: "pre-apply",
            lifecycle: "retained",
            readOnly: true,
            ownerKind: "apply",
            ownerId: request.operation.operationId,
            signal: request.signal,
          });
      await applyWorkflowCandidatePaths({
        sourceRoot: this.sourceRoot,
        sourceAuthority: binding.liveAuthority,
        candidateRoot: request.workspace.root,
        candidateAuthorityHash: candidateObject.bindingHash,
        pathStates: request.candidate.pathStates,
        helper: this.helper,
        signal: request.signal,
      });
      await this.project.validateBinding(binding, request.signal);
      preApplyObjectId = preApply.objectId;
    });
    const receiptId = `apply_${stableHash({
      interactionId: interaction.interactionId,
      candidateId: request.candidate.candidateId,
      challengeHash: interaction.challengeHash,
    }).slice(7, 39)}`;
    const result = {
      receiptId,
      approvalId: interaction.interactionId,
      candidateId: request.candidate.candidateId,
      verificationBindingHash: request.verification.bindingHash,
      preApplyObjectId: preApplyObjectId!,
      changedPaths: [...request.candidate.changedPaths],
    };
    return { ...result, authorityHash: stableHash({ ...result }) };
  }
}

function agentAuthority(binding: WorkflowStaticEffectBinding): {
  profile: AgentProfileSnapshot; route: AgentRouteSnapshot; tools: AgentToolDescriptor[];
} {
  const value = record(binding.authority, "agent authority");
  const profile = value.profile as AgentProfileSnapshot;
  const route = value.route as AgentRouteSnapshot;
  const tools = value.tools as AgentToolDescriptor[];
  if (!profile || !route || !Array.isArray(tools)
    || profile.hash !== value.profileHash || route.hash !== value.routeHash) {
    throw new Error("Pinned agent authority is corrupt");
  }
  return { profile, route, tools };
}

function commandValue(mode: "summary" | "text" | "json", result: HostCommandResult): JsonValue {
  if (mode === "summary") return { status: result.status, exitCode: result.exitCode ?? null };
  const text = result.stdout.toString("utf8");
  if (mode === "text") return text;
  try { return JSON.parse(text) as JsonValue; }
  catch { throw new Error("Command profile returned invalid JSON output"); }
}

function duration(result: HostCommandResult, fallbackStart: number): number {
  const start = Date.parse(result.startedAt); const end = Date.parse(result.endedAt);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : Math.max(0, Date.now() - fallbackStart);
}

function reviewSchema(): JsonSchema {
  return {
    type: "object", additionalProperties: false, required: ["status", "summary"],
    properties: {
      status: { type: "string", enum: ["passed", "failed", "blocked"] },
      summary: { type: "string", minLength: 1, maxLength: 8_000 },
    },
  };
}

export async function applyWorkflowCandidatePaths(options: {
  sourceRoot: string;
  sourceAuthority: BtrfsPhysicalAuthorityV1;
  candidateRoot: string;
  candidateAuthorityHash: string;
  pathStates: readonly import(
    "../persistence/run-database-types.js"
  ).WorkflowCandidatePathStateRecord[];
  helper: BtrfsNativeHelper;
  signal: AbortSignal;
}): Promise<void> {
  const states = [...options.pathStates].sort((left, right) =>
    Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")));
  for (const state of states) {
    options.signal.throwIfAborted();
    const target = safePath(options.sourceRoot, state.path);
    const candidate = safePath(options.candidateRoot, state.path);
    await assertSafeApplyAncestors(options.sourceRoot, target);
    const candidateState = await fingerprintWorkflowPath(candidate);
    if (!sameWorkflowPathFingerprint(
      candidateState,
      state.finalFingerprint,
    )) {
      throw new Error(`Candidate object differs at ${state.path}`);
    }
    await applyWorkflowPath({
      root: options.sourceRoot,
      rootAuthority: options.sourceAuthority,
      target,
      candidate,
      launchState: state.launchFingerprint,
      pathState: state.finalFingerprint,
      authorityHash: options.candidateAuthorityHash,
      relativePath: state.path,
      helper: options.helper,
      signal: options.signal,
    });
    const settled = await fingerprintWorkflowPath(target);
    if (!sameWorkflowPathFingerprint(settled, state.finalFingerprint)) {
      throw new Error(`Live project differs after apply at ${state.path}`);
    }
  }
  await options.helper.sync(options.sourceRoot);
  for (const state of states) {
    const settled = await fingerprintWorkflowPath(
      safePath(options.sourceRoot, state.path),
    );
    if (!sameWorkflowPathFingerprint(settled, state.finalFingerprint)) {
      throw new Error(
        `Live project changed while finalizing apply at ${state.path}`,
      );
    }
  }
}

async function assertSafeApplyAncestors(rootInput: string, targetInput: string): Promise<void> {
  const root = path.resolve(rootInput);
  const target = path.resolve(targetInput);
  const relative = path.relative(root, path.dirname(target));
  if (relative === "") return;
  let current = root;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      const stat = await fs.promises.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`Workflow apply ancestor is unsafe: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`Workflow apply ancestor is missing: ${current}`);
      }
      throw error;
    }
  }
}

async function applyWorkflowPath(input: {
  root: string;
  rootAuthority: BtrfsPhysicalAuthorityV1;
  target: string;
  candidate: string;
  launchState: JsonObject;
  pathState: JsonObject;
  authorityHash: string;
  relativePath: string;
  helper: BtrfsNativeHelper;
  signal: AbortSignal;
}): Promise<void> {
  if (!["absent", "file", "symlink"].includes(String(input.pathState.kind))) {
    throw new Error("Workflow apply does not admit directory mutations");
  }
  const parentRelative = path.posix.dirname(input.relativePath);
  const targetName = path.posix.basename(input.relativePath);
  const residueTag = stableHash({
    authorityHash: input.authorityHash,
    path: input.relativePath,
  }).slice(7, 31);
  const stageName = `.pi-workflow-apply-${residueTag}.stage`;
  const retiredName = `.pi-workflow-apply-${residueTag}.retired`;
  if (targetName === stageName || targetName === retiredName) {
    throw new Error("Workflow apply residue name collides with its target");
  }
  const parent = path.dirname(input.target);
  const stage = path.join(parent, stageName);
  const retired = path.join(parent, retiredName);
  const rename = async (
    fromName: string,
    toName: string,
    mode: "exchange" | "noreplace",
  ) => {
    input.signal.throwIfAborted();
    await input.helper.renameWithinSubvolume({
      rootPath: input.root,
      expectedRoot: input.rootAuthority,
      parentRelative,
      fromName,
      toName,
      mode,
      signal: input.signal,
    });
  };

  if (input.pathState.kind === "absent") {
    await publishWorkflowDeletion({
      ...input,
      targetName,
      stage,
      stageName,
      retired,
      retiredName,
      rename,
    });
    return;
  }
  await publishWorkflowReplacement({
    ...input,
    targetName,
    stage,
    stageName,
    retired,
    retiredName,
    rename,
  });
}

interface WorkflowApplyPublication {
  root: string;
  rootAuthority: BtrfsPhysicalAuthorityV1;
  target: string;
  candidate: string;
  launchState: JsonObject;
  pathState: JsonObject;
  authorityHash: string;
  relativePath: string;
  helper: BtrfsNativeHelper;
  signal: AbortSignal;
  targetName: string;
  stage: string;
  stageName: string;
  retired: string;
  retiredName: string;
  rename(
    fromName: string,
    toName: string,
    mode: "exchange" | "noreplace",
  ): Promise<void>;
}

async function publishWorkflowReplacement(
  input: WorkflowApplyPublication,
): Promise<void> {
  let live = await fingerprintWorkflowPath(input.target);
  let staged = await fingerprintWorkflowPath(input.stage);
  const retired = await fingerprintWorkflowPath(input.retired);
  if (retired.kind !== "absent") {
    throw new Error(
      `Workflow apply has an unexpected retired residue at ${input.relativePath}`,
    );
  }
  if (sameWorkflowPathFingerprint(live, input.pathState)) {
    await removeKnownApplyResidue(
      input.stage,
      staged,
      [input.launchState, input.pathState],
      input.relativePath,
    );
    return;
  }
  if (!sameWorkflowPathFingerprint(live, input.launchState)) {
    await removeKnownApplyResidue(
      input.stage,
      staged,
      [input.launchState, input.pathState],
      input.relativePath,
    );
    throw new Error(`Live project conflicts with apply at ${input.relativePath}`);
  }

  if (!sameWorkflowPathFingerprint(staged, input.pathState)) {
    if (staged.kind !== "absent") {
      await removeKnownApplyResidue(
        input.stage,
        staged,
        [input.launchState],
        input.relativePath,
      );
    }
    await stageWorkflowReplacement(input);
    staged = await fingerprintWorkflowPath(input.stage);
    if (!sameWorkflowPathFingerprint(staged, input.pathState)) {
      throw new Error(
        `Workflow apply staging differs at ${input.relativePath}`,
      );
    }
  }

  if (input.launchState.kind === "absent") {
    try {
      await input.rename(input.stageName, input.targetName, "noreplace");
      return;
    } catch (error) {
      if (!isNativeErrno(error, 17)) throw error;
      live = await fingerprintWorkflowPath(input.target);
      if (sameWorkflowPathFingerprint(live, input.pathState)) {
        await removeKnownApplyResidue(
          input.stage,
          await fingerprintWorkflowPath(input.stage),
          [input.pathState],
          input.relativePath,
        );
        return;
      }
      await removeKnownApplyResidue(
        input.stage,
        await fingerprintWorkflowPath(input.stage),
        [input.pathState],
        input.relativePath,
      );
      throw new Error(
        `Live project conflicts with apply at ${input.relativePath}`,
      );
    }
  }

  await input.rename(input.stageName, input.targetName, "exchange");
  const exchanged = await fingerprintWorkflowPath(input.stage);
  if (
    sameWorkflowPathFingerprint(exchanged, input.launchState)
    || sameWorkflowPathFingerprint(exchanged, input.pathState)
  ) {
    await removeKnownApplyResidue(
      input.stage,
      exchanged,
      [input.launchState, input.pathState],
      input.relativePath,
    );
    return;
  }

  await input.rename(input.stageName, input.targetName, "exchange");
  const restored = await fingerprintWorkflowPath(input.target);
  const rollbackStage = await fingerprintWorkflowPath(input.stage);
  if (
    !sameWorkflowPathFingerprint(restored, exchanged)
    || !sameWorkflowPathFingerprint(rollbackStage, input.pathState)
  ) {
    throw new Error(
      `Workflow apply could not restore a raced path at ${input.relativePath}`,
    );
  }
  await removeKnownApplyResidue(
    input.stage,
    rollbackStage,
    [input.pathState],
    input.relativePath,
  );
  throw new Error(`Live project conflicts with apply at ${input.relativePath}`);
}

async function publishWorkflowDeletion(
  input: WorkflowApplyPublication,
): Promise<void> {
  const markerContent = Buffer.from(
    `pi-workflow-delete-v1 ${stableHash({
      authorityHash: input.authorityHash,
      path: input.relativePath,
    })}\n`,
    "utf8",
  );
  const markerState: JsonObject = {
    format: "pi-workflow-path-v1",
    kind: "file",
    mode: 0o600,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    xattrs: [],
    bytes: markerContent.length,
    digest: sha256(markerContent),
  };
  let live = await fingerprintWorkflowPath(input.target);
  let staged = await fingerprintWorkflowPath(input.stage);
  let retired = await fingerprintWorkflowPath(input.retired);

  if (live.kind === "absent") {
    await removeKnownApplyResidue(
      input.stage,
      staged,
      [input.launchState, markerState],
      input.relativePath,
    );
    await removeKnownApplyResidue(
      input.retired,
      retired,
      [markerState],
      input.relativePath,
    );
    return;
  }
  if (
    !sameWorkflowPathFingerprint(live, input.launchState)
    && !sameWorkflowPathFingerprint(live, markerState)
  ) {
    await removeKnownApplyResidue(
      input.stage,
      staged,
      [input.launchState, markerState],
      input.relativePath,
    );
    await removeKnownApplyResidue(
      input.retired,
      retired,
      [markerState],
      input.relativePath,
    );
    throw new Error(`Live project conflicts with apply at ${input.relativePath}`);
  }
  if (retired.kind !== "absent") {
    if (!sameWorkflowPathFingerprint(retired, markerState)) {
      throw new Error(
        `Workflow apply has an unexpected retired residue at ${input.relativePath}`,
      );
    }
    await fs.promises.unlink(input.retired);
    retired = await fingerprintWorkflowPath(input.retired);
  }

  if (sameWorkflowPathFingerprint(live, input.launchState)) {
    if (!sameWorkflowPathFingerprint(staged, markerState)) {
      if (staged.kind !== "absent") {
        await removeKnownApplyResidue(
          input.stage,
          staged,
          [input.launchState],
          input.relativePath,
        );
      }
      await stageWorkflowDeleteMarker(input.stage, markerContent);
    }
    await input.rename(input.stageName, input.targetName, "exchange");
    const exchanged = await fingerprintWorkflowPath(input.stage);
    if (!sameWorkflowPathFingerprint(exchanged, input.launchState)) {
      await input.rename(input.stageName, input.targetName, "exchange");
      const restored = await fingerprintWorkflowPath(input.target);
      const rollbackStage = await fingerprintWorkflowPath(input.stage);
      if (
        !sameWorkflowPathFingerprint(restored, exchanged)
        || !sameWorkflowPathFingerprint(rollbackStage, markerState)
      ) {
        throw new Error(
          `Workflow apply could not restore a raced path at ${input.relativePath}`,
        );
      }
      await removeKnownApplyResidue(
        input.stage,
        rollbackStage,
        [markerState],
        input.relativePath,
      );
      throw new Error(
        `Live project conflicts with apply at ${input.relativePath}`,
      );
    }
    live = await fingerprintWorkflowPath(input.target);
    staged = exchanged;
  }

  if (!sameWorkflowPathFingerprint(live, markerState)) {
    throw new Error(
      `Workflow apply deletion marker changed at ${input.relativePath}`,
    );
  }
  if (!sameWorkflowPathFingerprint(staged, input.launchState)) {
    throw new Error(
      `Workflow apply preserved an unexpected residue at ${input.relativePath}`,
    );
  }
  try {
    await input.rename(input.targetName, input.retiredName, "noreplace");
  } catch (error) {
    if (!isNativeErrno(error, 2)) throw error;
  }
  retired = await fingerprintWorkflowPath(input.retired);
  if (retired.kind !== "absent"
    && !sameWorkflowPathFingerprint(retired, markerState)) {
    try {
      await input.rename(input.retiredName, input.targetName, "noreplace");
    } catch {
      throw new Error(
        `Workflow apply preserved a raced deletion at ${input.relativePath}`,
      );
    }
    await removeKnownApplyResidue(
      input.stage,
      await fingerprintWorkflowPath(input.stage),
      [input.launchState],
      input.relativePath,
    );
    throw new Error(`Live project conflicts with apply at ${input.relativePath}`);
  }
  await removeKnownApplyResidue(
    input.stage,
    await fingerprintWorkflowPath(input.stage),
    [input.launchState],
    input.relativePath,
  );
  await removeKnownApplyResidue(
    input.retired,
    retired,
    [markerState],
    input.relativePath,
  );
}

async function stageWorkflowReplacement(
  input: WorkflowApplyPublication,
): Promise<void> {
  if (input.pathState.kind === "symlink") {
    await fs.promises.symlink(
      await fs.promises.readlink(input.candidate),
      input.stage,
    );
    return;
  }
  await cloneStorageFile(input.candidate, input.stage);
  await fs.promises.chmod(input.stage, Number(input.pathState.mode));
  const file = await fs.promises.open(input.stage, fs.constants.O_RDONLY);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function stageWorkflowDeleteMarker(
  stage: string,
  content: Buffer,
): Promise<void> {
  const file = await fs.promises.open(stage, "wx", 0o600);
  try {
    await file.writeFile(content);
    await file.chmod(0o600);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function removeKnownApplyResidue(
  residue: string,
  observed: JsonObject,
  allowed: readonly JsonObject[],
  relativePath: string,
): Promise<void> {
  if (observed.kind === "absent") return;
  if (!allowed.some(value =>
    sameWorkflowPathFingerprint(observed, value))) {
    throw new Error(
      `Workflow apply preserved an unexpected residue at ${relativePath}`,
    );
  }
  await fs.promises.unlink(residue);
}

function isNativeErrno(
  error: unknown,
  errno: number,
): error is BtrfsNativeHelperError {
  return error instanceof BtrfsNativeHelperError && error.errno === errno;
}

async function observeApplyPaths(
  root: string,
  pathStates: readonly import(
    "../persistence/run-database-types.js"
  ).WorkflowCandidatePathStateRecord[],
): Promise<JsonObject> {
  const observations: Record<string, JsonValue> = {};
  for (const state of pathStates) {
    observations[state.path] = await fingerprintWorkflowPath(
      safePath(root, state.path),
    );
  }
  return observations;
}

function safePath(rootInput: string, relative: string): string {
  const root = path.resolve(rootInput);
  const target = path.resolve(root, relative);
  const rel = path.relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error("Workflow apply path escapes project root");
  }
  return target;
}

function containedRunPath(runDirInput: string, relative: string): string {
  const runDir = path.resolve(runDirInput);
  const target = path.resolve(runDir, relative);
  const contained = path.relative(runDir, target);
  if (!contained || contained === ".." || contained.startsWith(`..${path.sep}`)
    || path.isAbsolute(contained)) {
    throw new Error("Workflow candidate workspace path escapes its run");
  }
  return target;
}

function isAgentInputStaging(runDirInput: string, targetInput: string): boolean {
  const sessions = path.join(path.resolve(runDirInput), "sessions");
  const target = path.resolve(targetInput);
  const relative = path.relative(sessions, target);
  return ["inputs", "review-inputs"].includes(path.basename(target))
    && relative !== ""
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

/**
 * Remove launch-only trees after process settlement. Input bundles and private
 * home directories may be read-only, so make directories removable without
 * ever following a symlink before deleting them.
 */
export async function removeWorkflowAgentTransientStaging(options: {
  runDir: string;
  executionId: string;
  inputRoot: string;
}): Promise<void> {
  const runDir = path.resolve(options.runDir);
  const sessionRoot = containedRunPath(
    runDir,
    `sessions/${options.executionId}`,
  );
  const transient = [
    containedRunPath(runDir, `outputs/${options.executionId}`),
    path.join(sessionRoot, "worker-config.json"),
    path.join(sessionRoot, "worker-result.json"),
    path.join(sessionRoot, "home"),
  ];
  if (isAgentInputStaging(runDir, options.inputRoot)) {
    transient.push(path.resolve(options.inputRoot));
  }
  const settled = await Promise.allSettled(transient.map(removeTransientTree));
  const failures = settled.flatMap(result =>
    result.status === "rejected" ? [result.reason] : []);
  if (failures.length) {
    throw new AggregateError(failures, "Could not remove all agent staging");
  }
}

async function removeTransientTree(target: string): Promise<void> {
  await makeTransientTreeRemovable(target);
  await fs.promises.rm(target, { recursive: true, force: true });
}

async function makeTransientTreeRemovable(target: string): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return;
  await fs.promises.chmod(target, 0o700);
  for (const name of await fs.promises.readdir(target)) {
    await makeTransientTreeRemovable(path.join(target, name));
  }
}

function record(value: unknown, label: string): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value as Record<string, any>;
}

function timestamp(now: () => Date): string {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error("Workflow host clock is invalid");
  return value.toISOString();
}
