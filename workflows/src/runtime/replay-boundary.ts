import type { WorkflowRunDatabaseReader } from "../persistence/run-database.js";
import type {
  WorkflowOperationBoundaryRecord,
  WorkflowOperationRecord,
  WorkflowPhysicalWorkspaceCheckpointRecord,
  WorkflowScopeRecord,
  WorkflowScopeWorkspaceRecord,
  WorkflowStructuralJoinRecord,
  WorkflowWorkspaceEdgeRecord,
} from "../persistence/run-database-types.js";
import { stableHash } from "../utils/hashes.js";

const CHECKPOINT_ID = /^checkpoint_[a-f0-9]{32}$/u;
const MAXIMUM_REPLAY_OPERATIONS = 10_000;

type WorkflowReplayBoundaryReader = Pick<
  WorkflowRunDatabaseReader,
  | "readRun"
  | "readScope"
  | "readOperation"
  | "readOperationAt"
  | "readOperationBoundary"
  | "readStructuralJoin"
  | "readScopeWorkspace"
  | "readPhysicalWorkspaceCheckpoint"
  | "listPhysicalWorkspaceCheckpoints"
  | "listChildScopes"
  | "listWorkspaceEdges"
>;

export interface WorkflowReplayBoundaryCheckpoint {
  checkpointId: string;
  checkpointHash: string;
  ownerOperationId: string;
  operationId: string;
  scopeId: string;
  kind: "operation" | "fork" | "lane";
  selected: boolean;
}

export interface WorkflowReplayBoundaryOperation {
  operationId: string;
  scopeId: string;
  scopePath: string;
  cursor: number;
  path: string;
  kind: WorkflowOperationRecord["kind"];
  semanticInputHash: string;
  previousCallKey: string;
  semanticKey: string;
  callKey: string;
  outcome: WorkflowOperationBoundaryRecord["outcome"];
  resultHash: string;
  completionAuthority: WorkflowOperationBoundaryRecord["completionAuthority"];
  replayPolicy: WorkflowOperationBoundaryRecord["replayPolicy"];
  checkpointId?: string;
  joinKey?: string;
}

/**
 * One exact semantic replay frontier and the immutable checkpoint closure
 * needed to reach it. `operationIds` contains successful calls and any
 * terminal failed lane call closed by a successful collected join.
 */
export interface WorkflowReplayBoundary {
  format: "pi-workflow-replay-boundary";
  formatVersion: 2;
  sourceRunId: string;
  checkpointId: string;
  checkpointHash: string;
  operationId: string;
  scopeId: string;
  cursor: number;
  callKey: string;
  operationIds: string[];
  operations: WorkflowReplayBoundaryOperation[];
  checkpoints: WorkflowReplayBoundaryCheckpoint[];
  boundaryHash: string;
}

export class WorkflowReplayBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowReplayBoundaryError";
  }
}

/**
 * Resolve a caller-selected checkpoint into a closed semantic prefix.
 *
 * A normal operation checkpoint ends reuse after that operation. A completed
 * structural operation is represented by its fork checkpoint and includes
 * every terminal lane's checkpoint and outcome. A synthetic lane-terminal
 * checkpoint is evidence for its join, never a standalone replay boundary.
 */
export function resolveWorkflowReplayBoundary(
  source: WorkflowReplayBoundaryReader,
  checkpointId: string,
): WorkflowReplayBoundary {
  if (!CHECKPOINT_ID.test(checkpointId)) {
    throw new WorkflowReplayBoundaryError(
      "Replay checkpoint must be one exact checkpoint id",
    );
  }
  const resolver = new ReplayBoundaryResolver(source, checkpointId);
  return resolver.resolve();
}

export function workflowReplayBoundaryIncludesOperation(
  boundary: WorkflowReplayBoundary,
  operationId: string,
): boolean {
  return boundary.operationIds.includes(operationId);
}

class ReplayBoundaryResolver {
  private readonly run;
  private readonly checkpointsByOperation = new Map<
    string,
    WorkflowPhysicalWorkspaceCheckpointRecord
  >();
  private readonly includedCheckpoints = new Map<
    string,
    WorkflowReplayBoundaryCheckpoint
  >();
  private readonly includedOperations = new Map<
    string,
    {
      operation: WorkflowOperationRecord;
      call: WorkflowOperationBoundaryRecord;
    }
  >();
  private readonly edges: WorkflowWorkspaceEdgeRecord[];

  constructor(
    private readonly source: WorkflowReplayBoundaryReader,
    private readonly selectedCheckpointId: string,
  ) {
    this.run = source.readRun();
    for (const checkpoint of source.listPhysicalWorkspaceCheckpoints()) {
      if (checkpoint.runId !== this.run.runId) {
        throw new WorkflowReplayBoundaryError(
          "Replay checkpoint catalog names another run",
        );
      }
      if (this.checkpointsByOperation.has(checkpoint.operationId)) {
        throw new WorkflowReplayBoundaryError(
          `Replay checkpoint operation ${checkpoint.operationId} is ambiguous`,
        );
      }
      this.checkpointsByOperation.set(checkpoint.operationId, checkpoint);
    }
    this.edges = source.listWorkspaceEdges();
  }

  resolve(): WorkflowReplayBoundary {
    const selected = this.source.readPhysicalWorkspaceCheckpoint(
      this.selectedCheckpointId,
    );
    if (!selected || selected.runId !== this.run.runId) {
      throw new WorkflowReplayBoundaryError(
        `Replay checkpoint ${this.selectedCheckpointId} is unavailable`,
      );
    }
    const selectedKind = checkpointKind(selected);
    if (selectedKind === "lane") {
      throw new WorkflowReplayBoundaryError(
        "A lane-terminal checkpoint cannot be a standalone replay boundary",
      );
    }
    const operation = this.source.readOperation(selected.ownerOperationId);
    const call = operation
      ? this.source.readOperationBoundary(operation.operationId)
      : undefined;
    if (
      !operation
      || operation.runId !== this.run.runId
      || operation.scopeId !== selected.scopeId
      || operation.status !== "completed"
      || !call
      || call.outcome !== "success"
      || operation.checkpointId !== selected.checkpointId
      || call.checkpointId !== selected.checkpointId
      || (
        selectedKind === "fork"
        && operation.kind !== "parallel"
        && operation.kind !== "map"
      )
    ) {
      throw new WorkflowReplayBoundaryError(
        "Replay checkpoint is not the boundary of one completed operation",
      );
    }

    const scope = this.source.readScope(operation.scopeId);
    if (!scope || scope.runId !== this.run.runId) {
      throw new WorkflowReplayBoundaryError(
        "Replay boundary scope is unavailable",
      );
    }
    if (scope.parentScopeId) {
      throw new WorkflowReplayBoundaryError(
        "A branch-lane checkpoint cannot be a standalone replay boundary",
      );
    }
    this.collectScopePrefix(scope, operation.cursor);
    this.includeCheckpoint(selected, true);

    const operations = [...this.includedOperations.values()]
      .sort((left, right) =>
        left.operation.ordinal - right.operation.ordinal
        || left.operation.operationId.localeCompare(
          right.operation.operationId,
        ))
      .map(({ operation: candidate, call: candidateCall }) => {
        const candidateScope = this.source.readScope(candidate.scopeId);
        if (!candidateScope) {
          throw new WorkflowReplayBoundaryError(
            `Replay operation ${candidate.path} lost its scope`,
          );
        }
        const join = candidate.kind === "parallel"
          || candidate.kind === "map"
          ? this.source.readStructuralJoin(candidate.operationId)
          : undefined;
        return {
          operationId: candidate.operationId,
          scopeId: candidate.scopeId,
          scopePath: candidateScope.path,
          cursor: candidate.cursor,
          path: candidate.path,
          kind: candidate.kind,
          semanticInputHash: candidate.semanticInputHash,
          previousCallKey: candidateCall.previousCallKey,
          semanticKey: candidateCall.semanticKey,
          callKey: candidateCall.callKey,
          outcome: candidateCall.outcome,
          resultHash: candidateCall.resultHash,
          completionAuthority: candidateCall.completionAuthority,
          replayPolicy: candidateCall.replayPolicy,
          ...(candidateCall.checkpointId
            ? { checkpointId: candidateCall.checkpointId }
            : {}),
          ...(join ? { joinKey: join.joinKey } : {}),
        };
      });
    const operationIds = operations.map(candidate => candidate.operationId);
    const checkpoints = [...this.includedCheckpoints.values()]
      .sort((left, right) =>
        left.checkpointId.localeCompare(right.checkpointId));
    const body = {
      format: "pi-workflow-replay-boundary" as const,
      formatVersion: 2 as const,
      sourceRunId: this.run.runId,
      checkpointId: selected.checkpointId,
      checkpointHash: selected.checkpointHash,
      operationId: operation.operationId,
      scopeId: operation.scopeId,
      cursor: operation.cursor,
      callKey: call.callKey,
      operationIds,
      operations,
      checkpoints,
    };
    return {
      ...body,
      boundaryHash: stableHash(body),
    };
  }

  private collectScopePrefix(
    scope: WorkflowScopeRecord,
    maximumCursor: number,
  ): void {
    for (let cursor = 0; cursor <= maximumCursor; cursor++) {
      const operation = this.source.readOperationAt(scope.scopeId, cursor);
      if (!operation) {
        throw new WorkflowReplayBoundaryError(
          `Replay scope ${scope.path} ends before the selected boundary`,
        );
      }
      const call = this.source.readOperationBoundary(operation.operationId);
      if (
        operation.status !== "completed"
        || !call
        || call.outcome !== "success"
      ) {
        throw new WorkflowReplayBoundaryError(
          `Replay scope ${scope.path} has a non-successful call before the selected boundary`,
        );
      }
      this.includeReplayOperation(operation, call);
    }
  }

  private collectSuccessfulScopePrefix(scope: WorkflowScopeRecord): void {
    for (let cursor = 0; cursor < MAXIMUM_REPLAY_OPERATIONS; cursor++) {
      const operation = this.source.readOperationAt(scope.scopeId, cursor);
      if (!operation) return;
      const call = this.source.readOperationBoundary(operation.operationId);
      if (
        operation.status !== "completed"
        || !call
        || call.outcome !== "success"
      ) {
        return;
      }
      this.includeReplayOperation(operation, call);
    }
    throw new WorkflowReplayBoundaryError(
      `Replay scope ${scope.path} exceeds the operation limit`,
    );
  }

  private collectTerminalLanePrefix(
    scope: WorkflowScopeRecord,
    outcome: "failure" | "cancelled",
  ): void {
    for (let cursor = 0; cursor < MAXIMUM_REPLAY_OPERATIONS; cursor++) {
      const operation = this.source.readOperationAt(scope.scopeId, cursor);
      if (!operation) return;
      const call = this.source.readOperationBoundary(operation.operationId);
      if (
        operation.status === "completed"
        && call?.outcome === "success"
      ) {
        this.includeReplayOperation(operation, call);
        continue;
      }
      if (
        outcome === "failure"
        && operation.status === "failed"
        && call?.outcome === "failure"
      ) {
        if (this.source.readOperationAt(scope.scopeId, cursor + 1)) {
          throw new WorkflowReplayBoundaryError(
            `Replay lane ${scope.path} has operations after its failure`,
          );
        }
        this.includeReplayOperation(operation, call);
        return;
      }
      if (
        outcome === "cancelled"
        && operation.status === "cancelled"
        && !call
      ) {
        return;
      }
      throw new WorkflowReplayBoundaryError(
        `Replay lane ${scope.path} has an invalid terminal call`,
      );
    }
    throw new WorkflowReplayBoundaryError(
      `Replay scope ${scope.path} exceeds the operation limit`,
    );
  }

  private includeReplayOperation(
    operation: WorkflowOperationRecord,
    call: WorkflowOperationBoundaryRecord,
  ): void {
    const prior = this.includedOperations.get(operation.operationId);
    if (prior) return;
    if (
      operation.runId !== this.run.runId
      || call.operationId !== operation.operationId
      || call.scopeId !== operation.scopeId
      || call.cursor !== operation.cursor
      || (
        call.outcome === "success"
          ? operation.status !== "completed"
          : operation.status !== "failed"
      )
    ) {
      throw new WorkflowReplayBoundaryError(
        `Replay operation ${operation.path} changed causal identity`,
      );
    }
    if (
      call.outcome === "success"
        ? call.replayPolicy !== "immutable"
        : call.replayPolicy !== "never"
    ) {
      throw new WorkflowReplayBoundaryError(
        `Replay operation ${operation.path} is not checkpoint-replayable`,
      );
    }
    if (this.includedOperations.size >= MAXIMUM_REPLAY_OPERATIONS) {
      throw new WorkflowReplayBoundaryError(
        "Replay boundary exceeds the operation limit",
      );
    }
    this.includedOperations.set(operation.operationId, { operation, call });

    if (operation.checkpointId) {
      const checkpoint = this.source.readPhysicalWorkspaceCheckpoint(
        operation.checkpointId,
      );
      if (
        !checkpoint
        || checkpoint.ownerOperationId !== operation.operationId
        || checkpoint.scopeId !== operation.scopeId
      ) {
        throw new WorkflowReplayBoundaryError(
          `Replay operation ${operation.path} lost its checkpoint`,
        );
      }
      this.includeCheckpoint(checkpoint, false);
    }
    if (operation.kind === "parallel" || operation.kind === "map") {
      this.includeCompletedJoin(operation, call);
    }
  }

  private includeCompletedJoin(
    operation: WorkflowOperationRecord,
    call: WorkflowOperationBoundaryRecord,
  ): void {
    const join = this.source.readStructuralJoin(operation.operationId);
    const fork = this.requireCheckpoint(
      `${operation.operationId}:fork`,
      `Replay structure ${operation.path} lacks its fork checkpoint`,
    );
    if (
      !join
      || call.completionAuthority !== "structural-join"
      || operation.checkpointId !== fork.checkpointId
      || fork.scopeId !== operation.scopeId
      || fork.ownerOperationId !== operation.operationId
    ) {
      throw new WorkflowReplayBoundaryError(
        `Replay structure ${operation.path} lacks a closed join boundary`,
      );
    }
    this.includeCheckpoint(fork, false);
    const children = this.source.listChildScopes(operation.operationId);
    const childById = new Map(children.map(child => [child.scopeId, child]));
    if (
      children.length !== join.lanes.length
      || !this.hasEdge({
        kind: "join",
        operationId: operation.operationId,
        parentScopeId: operation.scopeId,
        sourceCheckpointId: fork.checkpointId,
      })
    ) {
      throw new WorkflowReplayBoundaryError(
        `Replay structure ${operation.path} has an incomplete fork/join closure`,
      );
    }
    for (const lane of join.lanes) {
      const child = childById.get(lane.scopeId);
      if (
        !child
        || child.parentScopeId !== operation.scopeId
        || child.ownerOperationId !== operation.operationId
        || child.terminalKey !== lane.terminalKey
        || scopeLaneOutcome(child.status) !== lane.outcome
      ) {
        throw new WorkflowReplayBoundaryError(
          `Replay structure ${operation.path} has an invalid lane closure`,
        );
      }
      const workspace = this.requireForkedWorkspace(
        operation,
        child,
        fork,
      );
      if (lane.outcome === "success") {
        this.collectSuccessfulScopePrefix(child);
      } else {
        this.collectTerminalLanePrefix(child, lane.outcome);
      }
      this.includeLaneCheckpoint(operation, child, workspace, lane);
    }
  }

  private requireForkedWorkspace(
    operation: WorkflowOperationRecord,
    child: WorkflowScopeRecord,
    fork: WorkflowPhysicalWorkspaceCheckpointRecord,
  ): WorkflowScopeWorkspaceRecord {
    const workspace = this.source.readScopeWorkspace(child.scopeId);
    if (
      !workspace
      || workspace.forkCheckpointId !== fork.checkpointId
      || !this.hasEdge({
        kind: "fork",
        operationId: operation.operationId,
        parentScopeId: operation.scopeId,
        childScopeId: child.scopeId,
        sourceCheckpointId: fork.checkpointId,
      })
    ) {
      throw new WorkflowReplayBoundaryError(
        `Replay lane ${child.path} lacks its fork checkpoint`,
      );
    }
    return workspace;
  }

  private includeLaneCheckpoint(
    operation: WorkflowOperationRecord,
    child: WorkflowScopeRecord,
    workspace: WorkflowScopeWorkspaceRecord,
    lane: WorkflowStructuralJoinRecord["lanes"][number],
  ): void {
    const expectedOperationId = `${operation.operationId}:lane-${
      child.scopeId.slice("scope_".length)
    }`;
    const checkpoint = workspace.currentCheckpointId
      ? this.source.readPhysicalWorkspaceCheckpoint(
          workspace.currentCheckpointId,
        )
      : undefined;
    if (
      !checkpoint
      || checkpoint.operationId !== expectedOperationId
      || checkpoint.ownerOperationId !== operation.operationId
      || checkpoint.scopeId !== child.scopeId
      || !this.hasEdge({
        kind: "join-evidence",
        operationId: operation.operationId,
        parentScopeId: operation.scopeId,
        childScopeId: child.scopeId,
        sourceCheckpointId: checkpoint.checkpointId,
        laneTerminalKey: lane.terminalKey,
        laneOutcome: lane.outcome,
      })
    ) {
      throw new WorkflowReplayBoundaryError(
        `Replay lane ${child.path} lacks its terminal checkpoint closure`,
      );
    }
    this.includeCheckpoint(checkpoint, false);
  }

  private requireCheckpoint(
    operationId: string,
    message: string,
  ): WorkflowPhysicalWorkspaceCheckpointRecord {
    const checkpoint = this.checkpointsByOperation.get(operationId);
    if (!checkpoint) throw new WorkflowReplayBoundaryError(message);
    return checkpoint;
  }

  private includeCheckpoint(
    checkpoint: WorkflowPhysicalWorkspaceCheckpointRecord,
    selected: boolean,
  ): void {
    const entry: WorkflowReplayBoundaryCheckpoint = {
      checkpointId: checkpoint.checkpointId,
      checkpointHash: checkpoint.checkpointHash,
      ownerOperationId: checkpoint.ownerOperationId,
      operationId: checkpoint.operationId,
      scopeId: checkpoint.scopeId,
      kind: checkpointKind(checkpoint),
      selected,
    };
    const prior = this.includedCheckpoints.get(checkpoint.checkpointId);
    if (prior) {
      if (
        prior.checkpointHash !== entry.checkpointHash
        || prior.ownerOperationId !== entry.ownerOperationId
        || prior.operationId !== entry.operationId
        || prior.scopeId !== entry.scopeId
        || prior.kind !== entry.kind
      ) {
        throw new WorkflowReplayBoundaryError(
          `Replay checkpoint ${checkpoint.checkpointId} changed identity`,
        );
      }
      if (selected && !prior.selected) {
        this.includedCheckpoints.set(checkpoint.checkpointId, {
          ...prior,
          selected: true,
        });
      }
      return;
    }
    this.includedCheckpoints.set(checkpoint.checkpointId, entry);
  }

  private hasEdge(
    expected: Pick<
      WorkflowWorkspaceEdgeRecord,
      | "kind"
      | "operationId"
      | "parentScopeId"
      | "sourceCheckpointId"
    > & {
      childScopeId?: string;
      laneTerminalKey?: string;
      laneOutcome?: WorkflowWorkspaceEdgeRecord["laneOutcome"];
    },
  ): boolean {
    return this.edges.some(edge =>
      edge.kind === expected.kind
      && edge.operationId === expected.operationId
      && edge.parentScopeId === expected.parentScopeId
      && edge.childScopeId === expected.childScopeId
      && edge.sourceCheckpointId === expected.sourceCheckpointId
      && edge.laneTerminalKey === expected.laneTerminalKey
      && edge.laneOutcome === expected.laneOutcome);
  }
}

function scopeLaneOutcome(
  status: WorkflowScopeRecord["status"],
): "success" | "failure" | "cancelled" {
  if (status === "completed") return "success";
  if (status === "failed") return "failure";
  if (status === "cancelled") return "cancelled";
  throw new WorkflowReplayBoundaryError(
    "Replay structural lane is not terminal",
  );
}

function checkpointKind(
  checkpoint: WorkflowPhysicalWorkspaceCheckpointRecord,
): WorkflowReplayBoundaryCheckpoint["kind"] {
  if (checkpoint.operationId === checkpoint.ownerOperationId) {
    return "operation";
  }
  if (checkpoint.operationId === `${checkpoint.ownerOperationId}:fork`) {
    return "fork";
  }
  if (checkpoint.operationId.startsWith(
    `${checkpoint.ownerOperationId}:lane-`,
  )) {
    return "lane";
  }
  throw new WorkflowReplayBoundaryError(
    `Replay checkpoint ${checkpoint.checkpointId} has an unknown boundary role`,
  );
}
