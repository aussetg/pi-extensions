import fs from "node:fs";
import path from "node:path";
import { WorkflowReplayArtifactImporter } from "../artifacts/replay.js";
import { readAgentEvidenceBoundary } from "../evidence/agent-evidence.js";
import type {
  CompleteWorkflowStructuralJoinInput,
  WorkflowAgentHandoffRecord,
  WorkflowOperationRecord,
  WorkflowOperationBoundaryRecord,
  WorkflowPhysicalWorkspaceCheckpointRecord,
  WorkflowScopeRecord,
} from "../persistence/run-database-types.js";
import {
  WorkflowRunDatabase,
  WorkflowRunDatabaseReader,
  WorkflowRunDatabaseRevisionConflictError,
} from "../persistence/run-database.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import {
  sameWorkflowJoin,
  workflowCausalResultHash,
  workflowOperationIdentity,
  workflowStructuralJoinKey,
} from "./causal-identity.js";
import {
  resolveWorkflowReplayBoundary,
  type WorkflowReplayBoundary,
} from "./replay-boundary.js";
import type {
  WorkflowWorkspaceCheckpoint,
  WorkflowWorkspaceGraph,
} from "../workspaces/workspace-graph.js";

const MAX_REVISION_RETRIES = 16;

export type WorkflowCausalReplayFaultPoint =
  | "after-artifacts-materialized"
  | "after-checkpoint-imported"
  | "after-handoff-imported"
  | "after-call-commit"
  | "after-join-commit";

export type WorkflowReplayMissCode =
  | "scope-unavailable"
  | "scope-seed-changed"
  | "scope-prefix-changed"
  | "source-prefix-ended"
  | "operation-changed"
  | "semantic-key-changed"
  | "completion-authority-changed"
  | "replay-policy-changed"
  | "boundary-reached"
  | "source-failed"
  | "non-replayable";

export interface WorkflowReplayMiss {
  kind: "miss";
  code: WorkflowReplayMissCode;
  path: string;
  reason: string;
}

export interface WorkflowReplayHit {
  kind: "hit";
  operation: WorkflowOperationRecord;
  call: WorkflowOperationBoundaryRecord;
  result: JsonValue;
  source: {
    runId: string;
    operationId: string;
    scopePath: string;
    cursor: number;
    callKey: string;
  };
  artifacts: number;
}

export interface WorkflowReplayFailure {
  kind: "failure";
  operation: WorkflowOperationRecord;
  call: WorkflowOperationBoundaryRecord;
  failure: JsonObject;
  source: WorkflowReplayHit["source"];
  artifacts: number;
}

export type WorkflowReplayDecision =
  | WorkflowReplayMiss
  | WorkflowReplayHit
  | WorkflowReplayFailure;

export interface WorkflowReplayCallRequest {
  operationId: string;
  semanticKey: string;
  completionAuthority: Exclude<WorkflowOperationBoundaryRecord["completionAuthority"], "structural-join">;
  replayPolicy: WorkflowOperationBoundaryRecord["replayPolicy"];
  at: string;
  signal?: AbortSignal;
}

export interface WorkflowStructuralJoinCompletion
  extends Omit<CompleteWorkflowStructuralJoinInput,
    "expectedRevision" | "callKey" | "joinKey" | "replay"> {}

export interface WorkflowStructuralJoinResult {
  operation: WorkflowOperationRecord;
  joinKey: string;
  replayedSourceJoin: boolean;
}

export class WorkflowCausalReplayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowCausalReplayError";
  }
}

/** One explicit source run. Eligibility is reconstructed from durable target replay evidence. */
export class WorkflowCausalReplay implements Disposable {
  private readonly artifacts: WorkflowReplayArtifactImporter;
  private readonly boundaryOperationIds: ReadonlySet<string>;
  private closed = false;

  private constructor(
    readonly targetRunDir: string,
    readonly sourceRunDir: string,
    readonly target: WorkflowRunDatabase,
    readonly source: WorkflowRunDatabaseReader,
    readonly boundary: WorkflowReplayBoundary,
    private readonly workspaces: WorkflowWorkspaceGraph,
    private readonly sourceRevision: number,
    private readonly faultInjector?: (point: WorkflowCausalReplayFaultPoint) => void,
  ) {
    this.artifacts = new WorkflowReplayArtifactImporter(sourceRunDir, source, targetRunDir, target);
    this.boundaryOperationIds = new Set(boundary.operationIds);
  }

  static async open(input: {
    targetRunDir: string;
    target: WorkflowRunDatabase;
    sourceRunDir: string;
    sourceCheckpointId: string;
    sourceCheckpointHash: string;
    sourceBoundaryHash: string;
    workspaces: WorkflowWorkspaceGraph;
    faultInjector?: (point: WorkflowCausalReplayFaultPoint) => void;
  }): Promise<WorkflowCausalReplay> {
    const targetRunDir = await realRunDirectory(input.targetRunDir, "target");
    const sourceRunDir = await realRunDirectory(input.sourceRunDir, "source");
    if (sourceRunDir === targetRunDir) throw new WorkflowCausalReplayError("Replay source is the target run");
    if (path.resolve(input.target.databasePath) !== path.join(targetRunDir, "run.sqlite")) {
      throw new WorkflowCausalReplayError("Replay target database is outside its run directory");
    }
    const source = WorkflowRunDatabaseReader.open(path.join(sourceRunDir, "run.sqlite"));
    try {
      input.target.validateIntegrity();
      const sourceEvidence = source.readSnapshot((reader) => {
        reader.validateIntegrity();
        return {
          run: reader.readRun(),
          boundary: resolveWorkflowReplayBoundary(
            reader,
            input.sourceCheckpointId,
          ),
        };
      });
      const sourceRun = sourceEvidence.run;
      const targetRun = input.target.readRun();
      if (sourceRun.runId === targetRun.runId) {
        throw new WorkflowCausalReplayError("Replay source has the target run id");
      }
      if (sourceRun.status !== "completed") {
        throw new WorkflowCausalReplayError(
          "Replay source is not completed",
        );
      }
      if (sourceRun.workflow.id !== targetRun.workflow.id) {
        throw new WorkflowCausalReplayError("Replay source belongs to another installed workflow");
      }
      if (sourceRun.workflow.runtimeApiHash !== targetRun.workflow.runtimeApiHash) {
        throw new WorkflowCausalReplayError("Replay source uses another workflow runtime API");
      }
      const boundary = sourceEvidence.boundary;
      if (
        boundary.checkpointHash !== input.sourceCheckpointHash
        || boundary.boundaryHash !== input.sourceBoundaryHash
      ) {
        throw new WorkflowCausalReplayError(
          "Replay boundary changed after launch admission",
        );
      }
      return new WorkflowCausalReplay(
        targetRunDir,
        sourceRunDir,
        input.target,
        source,
        boundary,
        input.workspaces,
        sourceRun.revision,
        input.faultInjector,
      );
    } catch (error) {
      source.close();
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.source.close();
  }

  [Symbol.dispose](): void { this.close(); }

  async tryReplayCall(request: WorkflowReplayCallRequest): Promise<WorkflowReplayDecision> {
    request.signal?.throwIfAborted();
    this.assertOpen();
    this.assertSourceUnchanged();
    const operation = this.target.readOperation(request.operationId);
    if (!operation) throw new WorkflowCausalReplayError(`Unknown replay target operation ${request.operationId}`);
    if (operation.status === "completed" || operation.status === "failed") {
      return this.readExistingDecision(operation, request);
    }
    if (operation.status !== "running" && operation.status !== "waiting") {
      throw new WorkflowCausalReplayError(`Replay target operation ${operation.path} is ${operation.status}`);
    }
    if (operation.kind === "parallel" || operation.kind === "map") {
      throw new WorkflowCausalReplayError("Structural operations complete through causal joins");
    }
    const match = this.matchSourceCall(operation, request);
    if (match.kind === "miss") return match;
    const prepared = await this.prepareReplayedCall(
      operation,
      match.sourceScope,
      match.sourceOperation,
      match.sourceCall,
      request,
    );
    const artifacts = await this.artifacts.importOperation(
      match.sourceOperation.operationId,
      request.at,
    );
    this.fault("after-artifacts-materialized");
    const replay = {
      sourceRunId: this.source.readRun().runId,
      sourceOperationId: match.sourceOperation.operationId,
      sourceScopePath: match.sourceScope.path,
      sourceCursor: match.sourceOperation.cursor,
      sourceCallKey: match.sourceCall.callKey,
    };
    request.signal?.throwIfAborted();
    this.assertSourceUnchanged();
    let completed: WorkflowOperationRecord | undefined;
    for (let retry = 0; retry < MAX_REVISION_RETRIES; retry++) {
      try {
        completed = this.target.completeCall({
          expectedRevision: this.target.readRun().revision,
          operationId: operation.operationId,
          previousCallKey: match.sourceCall.previousCallKey,
          semanticKey: request.semanticKey,
          callKey: match.sourceCall.callKey,
          outcome: prepared.outcome,
          completionAuthority: request.completionAuthority,
          replayPolicy: prepared.outcome === "success"
            ? request.replayPolicy
            : "never",
          ...(prepared.outcome === "success"
            ? { result: prepared.result }
            : { failure: prepared.failure }),
          ...(artifacts.length > 0 ? { artifacts } : {}),
          replay,
          at: request.at,
        });
        break;
      } catch (error) {
        if (error instanceof WorkflowRunDatabaseRevisionConflictError) continue;
        const current = this.target.readOperation(operation.operationId);
        if (current?.status === "completed" || current?.status === "failed") {
          return this.readExistingDecision(current, request);
        }
        throw error;
      }
    }
    if (!completed) throw new WorkflowCausalReplayError("Could not commit replay after repeated revision races");
    this.fault("after-call-commit");
    const call = this.target.readOperationBoundary(completed.operationId)!;
    const source = {
      runId: replay.sourceRunId,
      operationId: replay.sourceOperationId,
      scopePath: replay.sourceScopePath,
      cursor: replay.sourceCursor,
      callKey: replay.sourceCallKey,
    };
    return prepared.outcome === "success"
      ? {
          kind: "hit",
          operation: completed,
          call,
          result: structuredClone(prepared.result),
          source,
          artifacts: artifacts.length,
        }
      : {
          kind: "failure",
          operation: completed,
          call,
          failure: structuredClone(prepared.failure),
          source,
          artifacts: artifacts.length,
        };
  }

  /**
   * Import the fork before the semantic engine creates target lanes. If this
   * is the selected structural boundary, also move root W to that exact fork
   * before any later fresh operation can observe it.
   */
  async prepareStructure(input: {
    operation: WorkflowOperationRecord;
    signal: AbortSignal;
  }): Promise<void> {
    input.signal.throwIfAborted();
    this.assertOpen();
    this.assertSourceUnchanged();
    const match = this.matchBoundaryOperation(input.operation);
    if (!match) return;
    if (
      match.sourceOperation.kind !== "parallel"
      && match.sourceOperation.kind !== "map"
    ) {
      throw new WorkflowCausalReplayError(
        `Replay structure ${input.operation.path} changed kind`,
      );
    }
    const checkpoint = this.sourceCheckpointForOperation(
      match.sourceOperation.operationId,
      `${match.sourceOperation.operationId}:fork`,
    );
    if (checkpoint.checkpointId === this.boundary.checkpointId) {
      await this.workspaces.seedReplayBoundary({
        sourceRunId: this.source.readRun().runId,
        sourceScopePath: match.sourceScope.path,
        sourceCheckpoint: checkpoint,
        targetOperationId: input.operation.operationId,
        targetCheckpointOperationId:
          `${input.operation.operationId}:fork`,
        signal: input.signal,
      });
    } else {
      await this.workspaces.importReplayCheckpoint({
        sourceRunId: this.source.readRun().runId,
        sourceScopePath: match.sourceScope.path,
        sourceCheckpoint: checkpoint,
        targetOperationId: input.operation.operationId,
        targetScopeId: input.operation.scopeId,
        targetCheckpointOperationId:
          `${input.operation.operationId}:fork`,
        advanceWorkspace: true,
        signal: input.signal,
      });
    }
    this.fault("after-checkpoint-imported");
  }

  /** Import one source lane's exact observational terminal checkpoint. */
  async prepareLaneTerminal(input: {
    operation: WorkflowOperationRecord;
    scope: WorkflowScopeRecord;
    outcome: "success" | "failure" | "cancelled";
    terminalKey: string;
    signal: AbortSignal;
  }): Promise<void> {
    input.signal.throwIfAborted();
    this.assertOpen();
    this.assertSourceUnchanged();
    const match = this.matchBoundaryOperation(input.operation);
    if (!match) return;
    const sourceScope = this.source.readScopeByPath(input.scope.path);
    const sourceJoin = this.source.readStructuralJoin(
      match.sourceOperation.operationId,
    );
    const sourceLane = sourceJoin?.lanes.find(
      lane => lane.scopeId === sourceScope?.scopeId,
    );
    if (
      !sourceScope
      || sourceScope.ownerOperationId !== match.sourceOperation.operationId
      || sourceScope.laneKey !== input.scope.laneKey
      || !sourceLane
      || sourceLane.laneKey !== input.scope.laneKey
      || sourceLane.outcome !== input.outcome
      || sourceLane.terminalKey !== input.terminalKey
      || sourceScope.terminalKey !== input.terminalKey
      || scopeLaneOutcome(sourceScope.status) !== input.outcome
    ) {
      throw new WorkflowCausalReplayError(
        `Replay lane ${input.scope.path} changed structural identity`,
      );
    }
    const sourceCheckpointOperationId =
      `${match.sourceOperation.operationId}:lane-${
        sourceScope.scopeId.slice("scope_".length)
      }`;
    const checkpoint = this.sourceCheckpointForOperation(
      match.sourceOperation.operationId,
      sourceCheckpointOperationId,
    );
    await this.workspaces.importReplayCheckpoint({
      sourceRunId: this.source.readRun().runId,
      sourceScopePath: sourceScope.path,
      sourceCheckpoint: checkpoint,
      targetOperationId: input.operation.operationId,
      targetScopeId: input.scope.scopeId,
      targetCheckpointOperationId:
        `${input.operation.operationId}:lane-${
          input.scope.scopeId.slice("scope_".length)
        }`,
      advanceWorkspace: true,
      signal: input.signal,
    });
    this.fault("after-checkpoint-imported");
  }

  private async prepareReplayedCall(
    targetOperation: WorkflowOperationRecord,
    sourceScope: WorkflowScopeRecord,
    sourceOperation: WorkflowOperationRecord,
    sourceCall: WorkflowOperationBoundaryRecord,
    request: WorkflowReplayCallRequest,
  ): Promise<
    | {
        outcome: "success";
        result: JsonValue;
        checkpoint?: WorkflowWorkspaceCheckpoint;
      }
    | {
        outcome: "failure";
        failure: JsonObject;
        checkpoint?: WorkflowWorkspaceCheckpoint;
      }
  > {
    let checkpoint: WorkflowWorkspaceCheckpoint | undefined;
    if (sourceCall.checkpointId) {
      const sourceCheckpoint = this.source.readPhysicalWorkspaceCheckpoint(
        sourceCall.checkpointId,
      );
      if (
        !sourceCheckpoint
        || sourceCheckpoint.ownerOperationId !== sourceOperation.operationId
        || sourceCheckpoint.scopeId !== sourceOperation.scopeId
      ) {
        throw new WorkflowCausalReplayError(
          `Replay source operation ${sourceOperation.path} lost its checkpoint`,
        );
      }
      if (sourceCheckpoint.checkpointId === this.boundary.checkpointId) {
        await this.workspaces.seedReplayBoundary({
          sourceRunId: this.source.readRun().runId,
          sourceScopePath: sourceScope.path,
          sourceCheckpoint,
          targetOperationId: targetOperation.operationId,
          signal: request.signal ?? new AbortController().signal,
        });
        checkpoint = await this.workspaces.importReplayCheckpoint({
          sourceRunId: this.source.readRun().runId,
          sourceScopePath: sourceScope.path,
          sourceCheckpoint,
          targetOperationId: targetOperation.operationId,
          targetScopeId: targetOperation.scopeId,
          signal: request.signal ?? new AbortController().signal,
        });
      } else {
        checkpoint = await this.workspaces.importReplayCheckpoint({
          sourceRunId: this.source.readRun().runId,
          sourceScopePath: sourceScope.path,
          sourceCheckpoint,
          targetOperationId: targetOperation.operationId,
          targetScopeId: targetOperation.scopeId,
          signal: request.signal ?? new AbortController().signal,
        });
      }
      this.fault("after-checkpoint-imported");
    }
    const terminal = sourceCall.outcome === "success"
      ? sourceOperation.result
      : sourceOperation.failure;
    if (terminal === undefined) {
      throw new WorkflowCausalReplayError(
        `Replay source operation ${sourceOperation.path} lost its terminal value`,
      );
    }
    const remapped = remapReplayCheckpoint(terminal, checkpoint);
    if (
      targetOperation.kind === "agent"
      && sourceCall.outcome === "success"
    ) {
      if (!checkpoint) {
        throw new WorkflowCausalReplayError(
          `Replay agent ${sourceOperation.path} lacks a checkpoint`,
        );
      }
      await this.importAgentHandoff({
        targetOperation,
        sourceOperation,
        checkpoint,
      });
      this.fault("after-handoff-imported");
    } else if (
      targetOperation.kind === "command"
      && sourceCall.outcome === "success"
    ) {
      await this.importCommandAttempt({
        targetOperation,
        sourceOperation,
        committedAt: sourceCall.committedAt,
      });
    }
    return sourceCall.outcome === "success"
      ? {
          outcome: "success",
          result: remapped,
          ...(checkpoint ? { checkpoint } : {}),
        }
      : {
          outcome: "failure",
          failure: remapped as JsonObject,
          ...(checkpoint ? { checkpoint } : {}),
        };
  }

  private async importAgentHandoff(input: {
    targetOperation: WorkflowOperationRecord;
    sourceOperation: WorkflowOperationRecord;
    checkpoint: WorkflowWorkspaceCheckpoint;
  }): Promise<void> {
    const sourceHandoff = this.source.readAgentHandoff(
      input.sourceOperation.operationId,
    );
    const sourceAttempt = sourceHandoff
      ? this.source.readAttempt(sourceHandoff.attemptId)
      : undefined;
    if (
      !sourceHandoff
      || !sourceAttempt
      || sourceAttempt.operationId !== input.sourceOperation.operationId
      || sourceAttempt.executionId !== sourceHandoff.executionId
      || sourceHandoff.checkpointId
        !== input.sourceOperation.checkpointId
    ) {
      throw new WorkflowCausalReplayError(
        `Replay agent ${input.sourceOperation.path} lost its handoff`,
      );
    }
    const targetAttemptId = `attempt_${stableHash({
      runId: input.targetOperation.runId,
      operationId: input.targetOperation.operationId,
      effect: "agent",
    }).slice(7, 39)}`;
    const targetExecutionId = `execution_${stableHash({
      attemptId: targetAttemptId,
    }).slice(7, 39)}`;
    const at = input.checkpoint.createdAt;
    let targetAttempt = this.target.readAttempt(targetAttemptId);
    if (!targetAttempt) {
      for (let retry = 0; retry < MAX_REVISION_RETRIES; retry++) {
        try {
          targetAttempt = this.target.insertAttempt(
            this.target.readRun().revision,
            {
              attemptId: targetAttemptId,
              runId: input.targetOperation.runId,
              operationId: input.targetOperation.operationId,
              number: 1,
              effect: "agent",
              executionId: targetExecutionId,
              status: "completed",
              usage: structuredClone(sourceAttempt.usage),
              ...(sourceAttempt.resources
                ? { resources: structuredClone(sourceAttempt.resources) }
                : {}),
              createdAt: at,
              updatedAt: at,
              endedAt: at,
            },
          );
          break;
        } catch (error) {
          if (
            error instanceof WorkflowRunDatabaseRevisionConflictError
          ) {
            continue;
          }
          const existing = this.target.readAttempt(targetAttemptId);
          if (existing) {
            targetAttempt = existing;
            break;
          }
          throw error;
        }
      }
    }
    if (
      !targetAttempt
      || targetAttempt.operationId !== input.targetOperation.operationId
      || targetAttempt.executionId !== targetExecutionId
      || targetAttempt.status !== "completed"
    ) {
      throw new WorkflowCausalReplayError(
        `Replay agent ${input.targetOperation.path} changed its target attempt`,
      );
    }
    await this.copyAgentEvidence(
      sourceHandoff,
      input.targetOperation.operationId,
      targetExecutionId,
    );
    this.target.recordAgentHandoff({
      operationId: input.targetOperation.operationId,
      attemptId: targetAttemptId,
      executionId: targetExecutionId,
      toolCallId: sourceHandoff.toolCallId,
      instructionHash: sourceHandoff.instructionHash,
      outputSchemaHash: sourceHandoff.outputSchemaHash,
      finishSchemaHash: sourceHandoff.finishSchemaHash,
      evidenceBoundaryHash: sourceHandoff.evidenceBoundaryHash,
      checkpointId: input.checkpoint.checkpointId,
      output: structuredClone(sourceHandoff.output),
      handoff: sourceHandoff.handoff,
      committedAt: at,
    });
  }

  private async importCommandAttempt(input: {
    targetOperation: WorkflowOperationRecord;
    sourceOperation: WorkflowOperationRecord;
    committedAt: string;
  }): Promise<void> {
    const sourceAttemptId = `attempt_${stableHash({
      runId: input.sourceOperation.runId,
      operationId: input.sourceOperation.operationId,
      effect: "command",
    }).slice(7, 39)}`;
    const sourceAttempt = this.source.readAttempt(sourceAttemptId);
    if (
      !sourceAttempt
      || sourceAttempt.operationId !== input.sourceOperation.operationId
      || sourceAttempt.effect !== "command"
      || sourceAttempt.status !== "completed"
    ) {
      throw new WorkflowCausalReplayError(
        `Replay command ${input.sourceOperation.path} lost its attempt`,
      );
    }
    const targetAttemptId = `attempt_${stableHash({
      runId: input.targetOperation.runId,
      operationId: input.targetOperation.operationId,
      effect: "command",
    }).slice(7, 39)}`;
    const targetExecutionId = `execution_${stableHash({
      attemptId: targetAttemptId,
    }).slice(7, 39)}`;
    let targetAttempt = this.target.readAttempt(targetAttemptId);
    if (!targetAttempt) {
      for (let retry = 0; retry < MAX_REVISION_RETRIES; retry++) {
        try {
          targetAttempt = this.target.insertAttempt(
            this.target.readRun().revision,
            {
              attemptId: targetAttemptId,
              runId: input.targetOperation.runId,
              operationId: input.targetOperation.operationId,
              number: 1,
              effect: "command",
              executionId: targetExecutionId,
              status: "completed",
              usage: structuredClone(sourceAttempt.usage),
              ...(sourceAttempt.resources
                ? { resources: structuredClone(sourceAttempt.resources) }
                : {}),
              createdAt: input.committedAt,
              updatedAt: input.committedAt,
              endedAt: input.committedAt,
            },
          );
          break;
        } catch (error) {
          if (
            error instanceof WorkflowRunDatabaseRevisionConflictError
          ) {
            continue;
          }
          const existing = this.target.readAttempt(targetAttemptId);
          if (existing) {
            targetAttempt = existing;
            break;
          }
          throw error;
        }
      }
    }
    if (
      !targetAttempt
      || targetAttempt.operationId !== input.targetOperation.operationId
      || targetAttempt.executionId !== targetExecutionId
      || targetAttempt.effect !== "command"
      || targetAttempt.status !== "completed"
    ) {
      throw new WorkflowCausalReplayError(
        `Replay command ${input.targetOperation.path} changed its target attempt`,
      );
    }
  }

  private async copyAgentEvidence(
    sourceHandoff: WorkflowAgentHandoffRecord,
    targetOperationId: string,
    targetExecutionId: string,
  ): Promise<void> {
    const sourceEvidence = path.join(
      this.sourceRunDir,
      "evidence",
      "agents",
      sourceHandoff.operationId,
    );
    const targetEvidence = path.join(
      this.targetRunDir,
      "evidence",
      "agents",
      targetOperationId,
    );
    const sourceBoundary = await readAgentEvidenceBoundary(
      sourceEvidence,
      sourceHandoff.evidenceBoundaryHash,
    );
    if (sourceBoundary.hash !== sourceHandoff.evidenceBoundaryHash) {
      throw new WorkflowCausalReplayError(
        `Replay agent ${sourceHandoff.operationId} changed evidence`,
      );
    }
    await copyReplayTree(sourceEvidence, targetEvidence);
    const copiedBoundary = await readAgentEvidenceBoundary(
      targetEvidence,
      sourceHandoff.evidenceBoundaryHash,
    );
    if (copiedBoundary.hash !== sourceHandoff.evidenceBoundaryHash) {
      throw new WorkflowCausalReplayError(
        `Replay agent ${targetOperationId} copied different evidence`,
      );
    }
    for (const directory of ["sessions", "outputs"] as const) {
      const source = path.join(
        this.sourceRunDir,
        directory,
        sourceHandoff.executionId,
      );
      if (!await exists(source)) continue;
      await copyReplayTree(
        source,
        path.join(this.targetRunDir, directory, targetExecutionId),
      );
    }
  }

  private matchBoundaryOperation(
    targetOperation: WorkflowOperationRecord,
  ): {
    sourceScope: WorkflowScopeRecord;
    sourceOperation: WorkflowOperationRecord;
  } | undefined {
    const scopeMatch = this.matchScopePrefix(targetOperation);
    if (scopeMatch.kind === "miss") {
      if (this.targetPositionIsInsideBoundary(targetOperation)) {
        throw new WorkflowCausalReplayError(
          `Replay drift at ${targetOperation.path}: ${scopeMatch.reason}`,
        );
      }
      return undefined;
    }
    const sourceOperation = this.source.readOperationAt(
      scopeMatch.sourceScope.scopeId,
      targetOperation.cursor,
    );
    if (
      !sourceOperation
      || !this.boundaryOperationIds.has(sourceOperation.operationId)
    ) {
      return undefined;
    }
    if (
      sourceOperation.path !== targetOperation.path
      || sourceOperation.kind !== targetOperation.kind
      || sourceOperation.semanticInputHash
        !== targetOperation.semanticInputHash
    ) {
      throw new WorkflowCausalReplayError(
        `Replay drift at ${targetOperation.path}: operation identity changed inside the selected boundary`,
      );
    }
    return {
      sourceScope: scopeMatch.sourceScope,
      sourceOperation,
    };
  }

  private targetPositionIsInsideBoundary(
    targetOperation: WorkflowOperationRecord,
  ): boolean {
    const targetScope = this.target.readScope(targetOperation.scopeId);
    const sourceScope = targetScope
      ? this.source.readScopeByPath(targetScope.path)
      : undefined;
    const sourceOperation = sourceScope
      ? this.source.readOperationAt(
          sourceScope.scopeId,
          targetOperation.cursor,
        )
      : undefined;
    return Boolean(
      sourceOperation
      && this.boundaryOperationIds.has(sourceOperation.operationId),
    );
  }

  private sourceCheckpointForOperation(
    ownerOperationId: string,
    checkpointOperationId: string,
  ): WorkflowPhysicalWorkspaceCheckpointRecord {
    const checkpoint = this.source.listPhysicalWorkspaceCheckpoints()
      .find(candidate =>
        candidate.operationId === checkpointOperationId);
    const boundaryCheckpoint = checkpoint
      ? this.boundary.checkpoints.find(candidate =>
          candidate.checkpointId === checkpoint.checkpointId)
      : undefined;
    if (
      !checkpoint
      || checkpoint.ownerOperationId !== ownerOperationId
      || !boundaryCheckpoint
      || boundaryCheckpoint.checkpointHash !== checkpoint.checkpointHash
    ) {
      throw new WorkflowCausalReplayError(
        `Replay operation ${ownerOperationId} lost checkpoint ${checkpointOperationId}`,
      );
    }
    return checkpoint;
  }

  completeStructuralJoin(input: WorkflowStructuralJoinCompletion): WorkflowStructuralJoinResult {
    this.assertOpen();
    this.assertSourceUnchanged();
    const operation = this.target.readOperation(input.operationId);
    if (!operation) throw new WorkflowCausalReplayError(`Unknown structural operation ${input.operationId}`);
    const joinKey = workflowStructuralJoinKey({
      previousCallKey: input.previousCallKey,
      operation: workflowOperationIdentity(operation),
      semanticKey: input.semanticKey,
      policyHash: input.policyHash,
      outputOrder: input.outputOrder,
      lanes: input.lanes,
      result: input.result!,
    });
    if (operation.status === "completed") {
      const call = this.target.readOperationBoundary(operation.operationId);
      const join = this.target.readStructuralJoin(operation.operationId);
      if (!call || !join || call.callKey !== joinKey || join.joinKey !== joinKey
        || workflowCausalResultHash(operation.result!)
          !== workflowCausalResultHash(input.result!)) {
        throw new WorkflowCausalReplayError(`Completed structural join ${operation.path} changed identity`);
      }
      return {
        operation,
        joinKey,
        replayedSourceJoin: call.replay?.sourceRunId === this.source.readRun().runId,
      };
    }
    const replay = this.matchSourceJoin(operation, { ...input, joinKey });
    this.assertSourceUnchanged();
    for (let retry = 0; retry < MAX_REVISION_RETRIES; retry++) {
      try {
        const completed = this.target.completeStructuralJoin({
          ...input,
          expectedRevision: this.target.readRun().revision,
          callKey: joinKey,
          joinKey,
          ...(replay ? { replay } : {}),
        });
        this.fault("after-join-commit");
        return { operation: completed, joinKey, replayedSourceJoin: Boolean(replay) };
      } catch (error) {
        if (error instanceof WorkflowRunDatabaseRevisionConflictError) continue;
        throw error;
      }
    }
    throw new WorkflowCausalReplayError("Could not commit structural join after repeated revision races");
  }

  private matchSourceCall(
    targetOperation: WorkflowOperationRecord,
    request: WorkflowReplayCallRequest,
  ): WorkflowReplayMiss | {
    kind: "match";
    sourceScope: WorkflowScopeRecord;
    sourceOperation: WorkflowOperationRecord;
    sourceCall: WorkflowOperationBoundaryRecord;
  } {
    const match = this.matchBoundaryOperation(targetOperation);
    if (!match) {
      return miss(
        "boundary-reached",
        targetOperation.path,
        `selected checkpoint ${this.boundary.checkpointId} ends reuse before this operation`,
      );
    }
    const sourceOperation = match.sourceOperation;
    const sourceCall = this.source.readOperationBoundary(sourceOperation.operationId);
    if (!sourceCall) {
      throw new WorkflowCausalReplayError(
        `Replay drift at ${targetOperation.path}: source call disappeared`,
      );
    }
    if (
      sourceCall.outcome === "success"
        ? sourceOperation.status !== "completed"
          || sourceCall.replayPolicy === "never"
        : sourceOperation.status !== "failed"
          || sourceCall.replayPolicy !== "never"
    ) {
      throw new WorkflowCausalReplayError(
        `Replay drift at ${targetOperation.path}: source terminal call is invalid`,
      );
    }
    if (sourceCall.previousCallKey !== this.targetPreviousCallKey(
      targetOperation,
    )) {
      throw new WorkflowCausalReplayError(
        `Replay drift at ${targetOperation.path}: causal predecessor changed`,
      );
    }
    if (sourceCall.semanticKey !== request.semanticKey) {
      throw new WorkflowCausalReplayError(
        `Replay drift at ${targetOperation.path}: effect semantic key changed`,
      );
    }
    if (sourceCall.completionAuthority !== request.completionAuthority) {
      throw new WorkflowCausalReplayError(
        `Replay drift at ${targetOperation.path}: completion authority changed`,
      );
    }
    if (
      sourceCall.outcome === "success"
      && sourceCall.replayPolicy !== request.replayPolicy
    ) {
      throw new WorkflowCausalReplayError(
        `Replay drift at ${targetOperation.path}: effect replay policy changed`,
      );
    }
    if (
      (
        sourceCall.outcome === "success"
          ? sourceOperation.result
          : sourceOperation.failure
      ) === undefined
      || workflowCausalResultHash(
        sourceCall.outcome === "success"
          ? sourceOperation.result!
          : sourceOperation.failure!,
      )
        !== sourceCall.resultHash
    ) {
      throw new WorkflowCausalReplayError(
        `Source operation ${sourceOperation.path} terminal value is corrupt`,
      );
    }
    return {
      kind: "match",
      sourceScope: match.sourceScope,
      sourceOperation,
      sourceCall,
    };
  }

  private matchScopePrefix(targetOperation: WorkflowOperationRecord): WorkflowReplayMiss | {
    kind: "match";
    sourceScope: WorkflowScopeRecord;
    previousCallKey: string;
  } {
    const targetScope = this.target.readScope(targetOperation.scopeId);
    if (!targetScope) throw new WorkflowCausalReplayError(`Target scope for ${targetOperation.path} is missing`);
    const sourceScope = this.source.readScopeByPath(targetScope.path);
    if (!sourceScope) return miss("scope-unavailable", targetOperation.path, "source has no corresponding causal scope");
    if (sourceScope.kind !== targetScope.kind || sourceScope.seedKey !== targetScope.seedKey) {
      return miss("scope-seed-changed", targetOperation.path, "causal scope seed changed");
    }
    const sourceRunId = this.source.readRun().runId;
    let previousCallKey = targetScope.seedKey;
    for (let cursor = 0; cursor < targetOperation.cursor; cursor++) {
      const targetPrior = this.target.readOperationAt(targetScope.scopeId, cursor);
      const sourcePrior = this.source.readOperationAt(sourceScope.scopeId, cursor);
      if (!targetPrior || !sourcePrior) {
        return miss("scope-prefix-changed", targetOperation.path, "causal scope prefix is incomplete");
      }
      const targetCall = this.target.readOperationBoundary(targetPrior.operationId);
      const sourceCall = this.source.readOperationBoundary(sourcePrior.operationId);
      if (!targetCall || !sourceCall || !targetCall.replay
        || targetCall.replay.sourceRunId !== sourceRunId
        || targetCall.replay.sourceOperationId !== sourcePrior.operationId
        || targetCall.replay.sourceScopePath !== sourceScope.path
        || targetCall.replay.sourceCursor !== cursor
        || targetCall.callKey !== sourceCall.callKey
        || targetCall.previousCallKey !== previousCallKey) {
        return miss("scope-prefix-changed", targetOperation.path, "earlier call ended this lane's replay prefix");
      }
      previousCallKey = targetCall.callKey;
    }
    return { kind: "match", sourceScope, previousCallKey };
  }

  private matchSourceJoin(
    operation: WorkflowOperationRecord,
    target: WorkflowStructuralJoinCompletion & { joinKey: string },
  ): NonNullable<WorkflowOperationBoundaryRecord["replay"]> | undefined {
    const match = this.matchBoundaryOperation(operation);
    if (!match) return undefined;
    const sourceOperation = match.sourceOperation;
    const sourceCall = this.source.readOperationBoundary(sourceOperation.operationId);
    const sourceJoin = this.source.readStructuralJoin(sourceOperation.operationId);
    if (!sourceCall || !sourceJoin || sourceCall.outcome !== "success"
      || sourceCall.completionAuthority !== "structural-join"
      || sourceCall.semanticKey !== target.semanticKey
      || sourceCall.previousCallKey !== target.previousCallKey
      || sourceOperation.result === undefined
      || workflowCausalResultHash(sourceOperation.result)
        !== workflowCausalResultHash(target.result!)
      || !sameWorkflowJoin(sourceJoin, target)) {
      throw new WorkflowCausalReplayError(
        `Replay drift at ${operation.path}: structural join changed inside the selected boundary`,
      );
    }
    return {
      sourceRunId: this.source.readRun().runId,
      sourceOperationId: sourceOperation.operationId,
      sourceScopePath: match.sourceScope.path,
      sourceCursor: sourceOperation.cursor,
      sourceCallKey: sourceCall.callKey,
    };
  }

  private readExistingDecision(
    operation: WorkflowOperationRecord,
    request: WorkflowReplayCallRequest,
  ): WorkflowReplayHit | WorkflowReplayFailure {
    const call = this.target.readOperationBoundary(operation.operationId);
    const terminal = call?.outcome === "success"
      ? operation.result
      : operation.failure;
    if (!call?.replay || call.replay.sourceRunId !== this.source.readRun().runId
      || call.semanticKey !== request.semanticKey
      || (
        call.outcome === "success"
          ? call.replayPolicy !== request.replayPolicy
          : call.replayPolicy !== "never"
      )
      || call.completionAuthority !== request.completionAuthority
      || terminal === undefined
      || !this.boundaryOperationIds.has(call.replay.sourceOperationId)) {
      throw new WorkflowCausalReplayError(
        `Terminal operation ${operation.path} is not this replay decision`,
      );
    }
    const source = {
      runId: call.replay.sourceRunId,
      operationId: call.replay.sourceOperationId,
      scopePath: call.replay.sourceScopePath,
      cursor: call.replay.sourceCursor,
      callKey: call.replay.sourceCallKey,
    };
    const artifacts = this.target.listOperationArtifacts(
      operation.operationId,
    ).length;
    return call.outcome === "success"
      ? {
          kind: "hit",
          operation,
          call,
          result: structuredClone(operation.result!),
          source,
          artifacts,
        }
      : {
          kind: "failure",
          operation,
          call,
          failure: structuredClone(operation.failure!),
          source,
          artifacts,
        };
  }

  private assertOpen(): void {
    if (this.closed) throw new WorkflowCausalReplayError("Workflow causal replay is closed");
  }

  private targetPreviousCallKey(
    operation: WorkflowOperationRecord,
  ): string {
    const scope = this.target.readScope(operation.scopeId);
    if (!scope) {
      throw new WorkflowCausalReplayError(
        `Replay target scope for ${operation.path} disappeared`,
      );
    }
    if (operation.cursor === 0) return scope.seedKey;
    const previous = this.target.readOperationAt(
      scope.scopeId,
      operation.cursor - 1,
    );
    if (!previous?.callKey) {
      throw new WorkflowCausalReplayError(
        `Replay target prefix for ${operation.path} is incomplete`,
      );
    }
    return previous.callKey;
  }

  private assertSourceUnchanged(): void {
    if (this.source.readRun().revision !== this.sourceRevision) {
      throw new WorkflowCausalReplayError("Replay source changed after its evidence snapshot opened");
    }
  }

  private fault(point: WorkflowCausalReplayFaultPoint): void {
    this.faultInjector?.(point);
  }
}

function miss(code: WorkflowReplayMissCode, pathValue: string, reason: string): WorkflowReplayMiss {
  return { kind: "miss", code, path: pathValue, reason };
}

function scopeLaneOutcome(
  status: WorkflowScopeRecord["status"],
): "success" | "failure" | "cancelled" {
  if (status === "completed") return "success";
  if (status === "failed") return "failure";
  if (status === "cancelled") return "cancelled";
  throw new WorkflowCausalReplayError(
    "Replay source lane is not terminal",
  );
}

async function realRunDirectory(input: string, label: string): Promise<string> {
  const requested = path.resolve(input);
  const stat = await fs.promises.lstat(requested);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.promises.realpath(requested) !== requested) {
    throw new WorkflowCausalReplayError(`Replay ${label} run directory is unsafe`);
  }
  const database = await fs.promises.lstat(path.join(requested, "run.sqlite"));
  if (!database.isFile() || database.isSymbolicLink()) {
    throw new WorkflowCausalReplayError(`Replay ${label} database is unsafe`);
  }
  return requested;
}

function remapReplayCheckpoint(
  value: JsonValue,
  checkpoint: WorkflowWorkspaceCheckpoint | undefined,
): JsonValue {
  const result = structuredClone(value);
  if (!checkpoint) return result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new WorkflowCausalReplayError(
      "Replay checkpointed result is not structured",
    );
  }
  if (!("checkpoint" in result)) {
    throw new WorkflowCausalReplayError(
      "Replay checkpointed result lost its checkpoint receipt",
    );
  }
  result.checkpoint = structuredClone(
    checkpoint,
  ) as unknown as JsonValue;
  return result;
}

async function copyReplayTree(
  source: string,
  target: string,
): Promise<void> {
  const sourceStatus = await fs.promises.lstat(source);
  if (!sourceStatus.isDirectory() || sourceStatus.isSymbolicLink()) {
    throw new WorkflowCausalReplayError(
      "Replay evidence source is unsafe",
    );
  }
  if (await exists(target)) {
    const targetStatus = await fs.promises.lstat(target);
    if (!targetStatus.isDirectory() || targetStatus.isSymbolicLink()) {
      throw new WorkflowCausalReplayError(
        "Replay evidence target changed type",
      );
    }
    return;
  }
  const temporary = `${target}.replay`;
  await fs.promises.rm(temporary, { recursive: true, force: true });
  await fs.promises.mkdir(path.dirname(target), {
    recursive: true,
    mode: 0o700,
  });
  try {
    await fs.promises.cp(source, temporary, {
      recursive: true,
      dereference: false,
      errorOnExist: true,
      verbatimSymlinks: true,
    });
    await rejectSymlinks(temporary);
    await fs.promises.rename(temporary, target);
  } catch (error) {
    await fs.promises.rm(temporary, {
      recursive: true,
      force: true,
    }).catch(() => undefined);
    if (await exists(target)) return;
    throw error;
  }
}

async function rejectSymlinks(root: string): Promise<void> {
  const pending = [root];
  let entries = 0;
  while (pending.length) {
    const current = pending.pop()!;
    for (const entry of await fs.promises.readdir(current, {
      withFileTypes: true,
    })) {
      entries++;
      if (entries > 100_000 || entry.isSymbolicLink()) {
        throw new WorkflowCausalReplayError(
          "Replay evidence tree is unsafe",
        );
      }
      if (entry.isDirectory()) {
        pending.push(path.join(current, entry.name));
      } else if (!entry.isFile()) {
        throw new WorkflowCausalReplayError(
          "Replay evidence tree contains a special file",
        );
      }
    }
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
