import { describe, expect, it } from "vitest";
import { parseFlowCommand } from "../src/commands/flow-command-parser.js";
import type { WorkflowRunDatabaseReader } from "../src/persistence/run-database.js";
import type {
  WorkflowOperationBoundaryRecord,
  WorkflowOperationRecord,
  WorkflowPhysicalWorkspaceCheckpointRecord,
  WorkflowRunRecord,
  WorkflowScopeRecord,
  WorkflowScopeWorkspaceRecord,
  WorkflowStructuralJoinRecord,
  WorkflowWorkspaceEdgeRecord,
} from "../src/persistence/run-database-types.js";
import {
  resolveWorkflowReplayBoundary,
} from "../src/runtime/replay-boundary.js";
import { workflowCausalResultHash } from "../src/runtime/causal-identity.js";

const AT = "2026-08-01T12:00:00.000Z";
const RUN_ID = id("flow", "1");
const ROOT_SCOPE_ID = id("scope", "2");

describe("workflow replay boundary", () => {
  it("requires one explicit checkpoint for replay but not fresh-run", () => {
    const checkpointId = id("checkpoint", "3");
    expect(parseFlowCommand(
      `replay ${RUN_ID} --checkpoint ${checkpointId} --async`,
    )).toEqual({
      action: "replay",
      sourceRunRef: RUN_ID,
      checkpointId,
      mode: "async",
    });
    expect(() => parseFlowCommand(`replay ${RUN_ID}`))
      .toThrow("Usage: /flow replay RUN --checkpoint CHECKPOINT");
    expect(() => parseFlowCommand(
      `fresh-run ${RUN_ID} --checkpoint ${checkpointId}`,
    )).toThrow("Unknown workflow launch option: --checkpoint");
    expect(parseFlowCommand(`fresh-run ${RUN_ID}`)).toEqual({
      action: "fresh-run",
      sourceRunRef: RUN_ID,
      mode: "await",
    });
  });

  it("closes a sequential prefix at the selected operation", () => {
    const source = fixture();
    const first = source.addOperation({
      scopeId: ROOT_SCOPE_ID,
      cursor: 0,
      ordinal: 0,
      digit: "3",
    });
    const selected = source.addOperation({
      scopeId: ROOT_SCOPE_ID,
      cursor: 1,
      ordinal: 1,
      digit: "4",
    });
    const after = source.addOperation({
      scopeId: ROOT_SCOPE_ID,
      cursor: 2,
      ordinal: 2,
      digit: "5",
    });

    const boundary = resolveWorkflowReplayBoundary(
      source.reader(),
      selected.checkpoint.checkpointId,
    );

    expect(boundary.checkpointId).toBe(selected.checkpoint.checkpointId);
    expect(boundary.operationId).toBe(selected.operation.operationId);
    expect(boundary.operationIds).toEqual([
      first.operation.operationId,
      selected.operation.operationId,
    ]);
    expect(boundary.operationIds).not.toContain(after.operation.operationId);
    expect(boundary.checkpoints).toEqual([
      checkpointBoundary(first.checkpoint, false),
      checkpointBoundary(selected.checkpoint, true),
    ].sort((left, right) =>
      left.checkpointId.localeCompare(right.checkpointId)));
    expect(boundary.boundaryHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
  });

  it("rejects operation and terminal checkpoints inside a branch lane", () => {
    const source = fixture();
    const join = source.addStructure({ digit: "3" });
    const lane = source.addScope({
      digit: "4",
      path: "run/parallel-0/lane-a",
      parentScopeId: ROOT_SCOPE_ID,
      ownerOperationId: join.operation.operationId,
      siblingOrdinal: 0,
      laneKey: "a",
    });
    const laneCall = source.addOperation({
      scopeId: lane.scopeId,
      cursor: 0,
      ordinal: 1,
      digit: "5",
    });
    const terminal = source.addLaneTerminalCheckpoint({
      structure: join.operation,
      scope: lane,
      digit: "6",
    });

    expect(() => resolveWorkflowReplayBoundary(
      source.reader(),
      laneCall.checkpoint.checkpointId,
    )).toThrow("branch-lane checkpoint cannot be a standalone");
    expect(() => resolveWorkflowReplayBoundary(
      source.reader(),
      terminal.checkpointId,
    )).toThrow("lane-terminal checkpoint cannot be a standalone");
  });

  it("binds a completed join to its fork and lane-terminal closure", () => {
    const source = fixture();
    const before = source.addOperation({
      scopeId: ROOT_SCOPE_ID,
      cursor: 0,
      ordinal: 0,
      digit: "3",
    });
    const join = source.addStructure({
      digit: "4",
      cursor: 1,
      ordinal: 1,
    });
    const laneA = source.addScope({
      digit: "5",
      path: "run/parallel-1/lane-a",
      parentScopeId: ROOT_SCOPE_ID,
      ownerOperationId: join.operation.operationId,
      siblingOrdinal: 0,
      laneKey: "a",
    });
    const laneB = source.addScope({
      digit: "6",
      path: "run/parallel-1/lane-b",
      parentScopeId: ROOT_SCOPE_ID,
      ownerOperationId: join.operation.operationId,
      siblingOrdinal: 1,
      laneKey: "b",
    });
    const callA = source.addOperation({
      scopeId: laneA.scopeId,
      cursor: 0,
      ordinal: 2,
      digit: "7",
    });
    const callB = source.addOperation({
      scopeId: laneB.scopeId,
      cursor: 0,
      ordinal: 3,
      digit: "8",
    });
    const terminalA = source.addLaneTerminalCheckpoint({
      structure: join.operation,
      scope: laneA,
      digit: "9",
    });
    const terminalB = source.addLaneTerminalCheckpoint({
      structure: join.operation,
      scope: laneB,
      digit: "a",
    });
    source.closeStructure({
      structure: join.operation,
      fork: join.checkpoint,
      lanes: [
        { scope: laneA, terminal: terminalA },
        { scope: laneB, terminal: terminalB },
      ],
    });

    const boundary = resolveWorkflowReplayBoundary(
      source.reader(),
      join.checkpoint.checkpointId,
    );

    expect(boundary.operationIds).toEqual([
      before.operation.operationId,
      join.operation.operationId,
      callA.operation.operationId,
      callB.operation.operationId,
    ]);
    expect(new Set(boundary.checkpoints.map(entry => entry.checkpointId)))
      .toEqual(new Set([
        before.checkpoint.checkpointId,
        join.checkpoint.checkpointId,
        callA.checkpoint.checkpointId,
        callB.checkpoint.checkpointId,
        terminalA.checkpointId,
        terminalB.checkpointId,
      ]));
    expect(boundary.checkpoints.find(entry =>
      entry.checkpointId === join.checkpoint.checkpointId)?.selected).toBe(true);
    expect(boundary.checkpoints.filter(entry => entry.kind === "lane"))
      .toHaveLength(2);
  });

  it("fails closed when a join omits terminal lane evidence", () => {
    const source = fixture();
    const join = source.addStructure({ digit: "3" });
    const lane = source.addScope({
      digit: "4",
      path: "run/parallel-0/lane-a",
      parentScopeId: ROOT_SCOPE_ID,
      ownerOperationId: join.operation.operationId,
      siblingOrdinal: 0,
      laneKey: "a",
    });
    source.addOperation({
      scopeId: lane.scopeId,
      cursor: 0,
      ordinal: 1,
      digit: "5",
    });
    const terminal = source.addLaneTerminalCheckpoint({
      structure: join.operation,
      scope: lane,
      digit: "6",
    });
    source.closeStructure({
      structure: join.operation,
      fork: join.checkpoint,
      lanes: [{ scope: lane, terminal }],
      omitJoinEvidence: true,
    });

    expect(() => resolveWorkflowReplayBoundary(
      source.reader(),
      join.checkpoint.checkpointId,
    )).toThrow("lacks its terminal checkpoint closure");
  });

  it("binds a failed lane as terminal observational evidence", () => {
    const source = fixture();
    const join = source.addStructure({ digit: "3" });
    const lane = source.addScope({
      digit: "4",
      path: "run/parallel-0/lane-a",
      parentScopeId: ROOT_SCOPE_ID,
      ownerOperationId: join.operation.operationId,
      siblingOrdinal: 0,
      laneKey: "a",
    });
    const failed = source.addFailedOperation({
      scopeId: lane.scopeId,
      cursor: 0,
      ordinal: 1,
      digit: "5",
    });
    const terminal = source.addLaneTerminalCheckpoint({
      structure: join.operation,
      scope: lane,
      digit: "6",
    });
    source.closeStructure({
      structure: join.operation,
      fork: join.checkpoint,
      lanes: [{ scope: lane, terminal }],
      laneOutcome: "failure",
    });

    const boundary = resolveWorkflowReplayBoundary(
      source.reader(),
      join.checkpoint.checkpointId,
    );
    expect(boundary.operationIds).toContain(
      join.operation.operationId,
    );
    expect(boundary.operations).toContainEqual(
      expect.objectContaining({
        operationId: failed.operation.operationId,
        outcome: "failure",
        replayPolicy: "never",
      }),
    );
    expect(boundary.checkpoints).toContainEqual(
      expect.objectContaining({
        checkpointId: terminal.checkpointId,
        kind: "lane",
      }),
    );
  });
});

function fixture() {
  const scopes = new Map<string, WorkflowScopeRecord>();
  const operations = new Map<string, WorkflowOperationRecord>();
  const calls = new Map<string, WorkflowOperationBoundaryRecord>();
  const checkpoints = new Map<
    string,
    WorkflowPhysicalWorkspaceCheckpointRecord
  >();
  const joins = new Map<string, WorkflowStructuralJoinRecord>();
  const workspaces = new Map<string, WorkflowScopeWorkspaceRecord>();
  const edges: WorkflowWorkspaceEdgeRecord[] = [];
  const root = scope({
    scopeId: ROOT_SCOPE_ID,
    path: "run",
    kind: "root",
    siblingOrdinal: 0,
  });
  scopes.set(root.scopeId, root);
  const run = {
    runId: RUN_ID,
    rootScopeId: ROOT_SCOPE_ID,
  } as WorkflowRunRecord;

  return {
    addScope(input: {
      digit: string;
      path: string;
      parentScopeId: string;
      ownerOperationId: string;
      siblingOrdinal: number;
      laneKey: string;
    }) {
      const record = scope({
        ...input,
        scopeId: id("scope", input.digit),
        kind: "parallel-branch",
      });
      scopes.set(record.scopeId, record);
      return record;
    },
    addOperation(input: {
      scopeId: string;
      cursor: number;
      ordinal: number;
      digit: string;
    }) {
      const operationId = id("operation", input.digit);
      const checkpointId = id("checkpoint", input.digit);
      const operation = operationRecord({
        operationId,
        scopeId: input.scopeId,
        cursor: input.cursor,
        ordinal: input.ordinal,
        kind: "agent",
        checkpointId,
      });
      const call = callRecord(operation, checkpointId);
      const checkpoint = checkpointRecord({
        checkpointId,
        ownerOperationId: operationId,
        operationId,
        scopeId: input.scopeId,
      });
      operations.set(operationId, operation);
      calls.set(operationId, call);
      checkpoints.set(checkpointId, checkpoint);
      return { operation, call, checkpoint };
    },
    addFailedOperation(input: {
      scopeId: string;
      cursor: number;
      ordinal: number;
      digit: string;
    }) {
      const operationId = id("operation", input.digit);
      const failure = {
        category: "agent",
        code: "worker-failed",
        summary: "worker failed",
        retryable: false,
      };
      const completed = operationRecord({
        operationId,
        scopeId: input.scopeId,
        cursor: input.cursor,
        ordinal: input.ordinal,
        kind: "agent",
        checkpointId: id("checkpoint", input.digit),
      });
      const {
        result: _result,
        checkpointId: _checkpointId,
        ...operationBody
      } = completed;
      const operation: WorkflowOperationRecord = {
        ...operationBody,
        status: "failed",
        failure,
      };
      const successfulCall = callRecord(
        completed,
        id("checkpoint", input.digit),
      );
      const {
        checkpointId: _callCheckpointId,
        ...callBody
      } = successfulCall;
      const call: WorkflowOperationBoundaryRecord = {
        ...callBody,
        outcome: "failure",
        replayPolicy: "never",
        resultHash: workflowCausalResultHash(failure),
      };
      operations.set(operationId, operation);
      calls.set(operationId, call);
      return { operation, call };
    },
    addStructure(input: {
      digit: string;
      cursor?: number;
      ordinal?: number;
    }) {
      const operationId = id("operation", input.digit);
      const checkpointId = id("checkpoint", input.digit);
      const operation = operationRecord({
        operationId,
        scopeId: ROOT_SCOPE_ID,
        cursor: input.cursor ?? 0,
        ordinal: input.ordinal ?? 0,
        kind: "parallel",
        checkpointId,
      });
      const call = {
        ...callRecord(operation, checkpointId),
        completionAuthority: "structural-join" as const,
      };
      const checkpoint = checkpointRecord({
        checkpointId,
        ownerOperationId: operationId,
        operationId: `${operationId}:fork`,
        scopeId: ROOT_SCOPE_ID,
      });
      operations.set(operationId, operation);
      calls.set(operationId, call);
      checkpoints.set(checkpointId, checkpoint);
      return { operation, call, checkpoint };
    },
    addLaneTerminalCheckpoint(input: {
      structure: WorkflowOperationRecord;
      scope: WorkflowScopeRecord;
      digit: string;
    }) {
      const checkpoint = checkpointRecord({
        checkpointId: id("checkpoint", input.digit),
        ownerOperationId: input.structure.operationId,
        operationId: `${input.structure.operationId}:lane-${
          input.scope.scopeId.slice("scope_".length)
        }`,
        scopeId: input.scope.scopeId,
      });
      checkpoints.set(checkpoint.checkpointId, checkpoint);
      return checkpoint;
    },
    closeStructure(input: {
      structure: WorkflowOperationRecord;
      fork: WorkflowPhysicalWorkspaceCheckpointRecord;
      lanes: Array<{
        scope: WorkflowScopeRecord;
        terminal: WorkflowPhysicalWorkspaceCheckpointRecord;
      }>;
      omitJoinEvidence?: boolean;
      laneOutcome?: "success" | "failure" | "cancelled";
    }) {
      const laneOutcome = input.laneOutcome ?? "success";
      joins.set(input.structure.operationId, {
        operationId: input.structure.operationId,
        runId: RUN_ID,
        scopeId: input.structure.scopeId,
        cursor: input.structure.cursor,
        kind: "parallel",
        previousCallKey: hash("1"),
        policyHash: hash("2"),
        outputOrder: input.lanes.map(lane => lane.scope.laneKey!),
        joinKey: calls.get(input.structure.operationId)!.callKey,
        lanes: input.lanes.map((lane, ordinal) => ({
          ordinal,
          laneKey: lane.scope.laneKey!,
          scopeId: lane.scope.scopeId,
          terminalKey: hash(String(ordinal + 3)),
          outcome: laneOutcome,
        })),
        committedAt: AT,
      });
      edges.push(edgeRecord({
        digit: "b",
        kind: "join",
        operationId: input.structure.operationId,
        parentScopeId: input.structure.scopeId,
        sourceCheckpointId: input.fork.checkpointId,
      }));
      for (const [index, lane] of input.lanes.entries()) {
        const terminalKey = hash(String(index + 3));
        scopes.set(lane.scope.scopeId, {
          ...lane.scope,
          status: laneOutcome === "success"
            ? "completed"
            : laneOutcome === "failure"
              ? "failed"
              : "cancelled",
          terminalKey,
          ...(laneOutcome === "success"
            ? {}
            : {
                failure: {
                  category: "structure",
                  code: laneOutcome,
                  summary: `lane ${laneOutcome}`,
                  retryable: false,
                },
              }),
        });
        workspaces.set(lane.scope.scopeId, workspaceRecord({
          scopeId: lane.scope.scopeId,
          digit: String(index + 1),
          forkCheckpointId: input.fork.checkpointId,
          currentCheckpointId: lane.terminal.checkpointId,
        }));
        edges.push(edgeRecord({
          digit: String(index + 1),
          kind: "fork",
          operationId: input.structure.operationId,
          parentScopeId: input.structure.scopeId,
          childScopeId: lane.scope.scopeId,
          sourceCheckpointId: input.fork.checkpointId,
        }));
        if (!input.omitJoinEvidence) {
          edges.push(edgeRecord({
            digit: String(index + 5),
            kind: "join-evidence",
            operationId: input.structure.operationId,
            parentScopeId: input.structure.scopeId,
            childScopeId: lane.scope.scopeId,
            sourceCheckpointId: lane.terminal.checkpointId,
            laneTerminalKey: terminalKey,
            laneOutcome,
          }));
        }
      }
    },
    reader() {
      return {
        readRun: () => run,
        readScope: (scopeId: string) => scopes.get(scopeId),
        readOperation: (operationId: string) => operations.get(operationId),
        readOperationAt: (scopeId: string, cursor: number) =>
          [...operations.values()].find(operation =>
            operation.scopeId === scopeId && operation.cursor === cursor),
        readOperationBoundary: (operationId: string) =>
          calls.get(operationId),
        readStructuralJoin: (operationId: string) => joins.get(operationId),
        readScopeWorkspace: (scopeId: string) => workspaces.get(scopeId),
        readPhysicalWorkspaceCheckpoint: (checkpointId: string) =>
          checkpoints.get(checkpointId),
        listPhysicalWorkspaceCheckpoints: () => [...checkpoints.values()],
        listChildScopes: (operationId: string) =>
          [...scopes.values()]
            .filter(candidate => candidate.ownerOperationId === operationId)
            .sort((left, right) =>
              left.siblingOrdinal - right.siblingOrdinal),
        listWorkspaceEdges: () => edges,
      } as unknown as WorkflowRunDatabaseReader;
    },
  };
}

function operationRecord(input: {
  operationId: string;
  scopeId: string;
  cursor: number;
  ordinal: number;
  kind: "agent" | "parallel";
  checkpointId: string;
}): WorkflowOperationRecord {
  return {
    operationId: input.operationId,
    runId: RUN_ID,
    scopeId: input.scopeId,
    cursor: input.cursor,
    path: `run/${input.ordinal}`,
    kind: input.kind,
    ordinal: input.ordinal,
    sourceSite: `site:${input.ordinal}`,
    semanticInputHash: hash("1"),
    status: "completed",
    result: {},
    checkpointId: input.checkpointId,
    createdAt: AT,
    updatedAt: AT,
    endedAt: AT,
  };
}

function callRecord(
  operation: WorkflowOperationRecord,
  checkpointId: string,
): WorkflowOperationBoundaryRecord {
  return {
    operationId: operation.operationId,
    runId: RUN_ID,
    scopeId: operation.scopeId,
    cursor: operation.cursor,
    previousCallKey: hash("1"),
    semanticKey: hash("2"),
    callKey: hash("3"),
    outcome: "success",
    completionAuthority: "finish-work",
    replayPolicy: "immutable",
    resultHash: hash("4"),
    checkpointId,
    committedAt: AT,
  };
}

function checkpointRecord(input: {
  checkpointId: string;
  ownerOperationId: string;
  operationId: string;
  scopeId: string;
}): WorkflowPhysicalWorkspaceCheckpointRecord {
  return {
    ...input,
    runId: RUN_ID,
    generationId: id("generation", "c"),
    objectId: id("obj", "d"),
    stateHash: hash("5"),
    inventoryHash: hash("6"),
    changedPaths: [],
    createdAt: AT,
    checkpointHash: hash(input.checkpointId.at(-1)!),
    roots: [],
  };
}

function scope(
  input: Pick<
    WorkflowScopeRecord,
    | "scopeId"
    | "path"
    | "kind"
    | "siblingOrdinal"
    | "parentScopeId"
    | "ownerOperationId"
    | "laneKey"
  >,
): WorkflowScopeRecord {
  return {
    ...input,
    runId: RUN_ID,
    seedKey: hash("7"),
    status: "completed",
    terminalKey: hash("8"),
    createdAt: AT,
    endedAt: AT,
  };
}

function workspaceRecord(input: {
  scopeId: string;
  digit: string;
  forkCheckpointId: string;
  currentCheckpointId: string;
}): WorkflowScopeWorkspaceRecord {
  return {
    scopeId: input.scopeId,
    runId: RUN_ID,
    generationId: id("generation", input.digit),
    objectId: id("obj", input.digit),
    forkCheckpointId: input.forkCheckpointId,
    currentCheckpointId: input.currentCheckpointId,
    state: "dormant",
    authorityHash: hash("9"),
    createdAt: AT,
    updatedAt: AT,
    recordHash: hash("a"),
  };
}

function edgeRecord(input: {
  digit: string;
  kind: "fork" | "join-evidence" | "join";
  operationId: string;
  parentScopeId: string;
  childScopeId?: string;
  sourceCheckpointId: string;
  laneTerminalKey?: string;
  laneOutcome?: "success" | "failure" | "cancelled";
}): WorkflowWorkspaceEdgeRecord {
  return {
    edgeId: id("edge", input.digit),
    runId: RUN_ID,
    kind: input.kind,
    operationId: input.operationId,
    parentScopeId: input.parentScopeId,
    ...(input.childScopeId ? { childScopeId: input.childScopeId } : {}),
    sourceCheckpointId: input.sourceCheckpointId,
    ...(input.laneTerminalKey
      ? { laneTerminalKey: input.laneTerminalKey }
      : {}),
    ...(input.laneOutcome ? { laneOutcome: input.laneOutcome } : {}),
    createdAt: AT,
    edgeHash: hash("b"),
  };
}

function checkpointBoundary(
  checkpoint: WorkflowPhysicalWorkspaceCheckpointRecord,
  selected: boolean,
) {
  return {
    checkpointId: checkpoint.checkpointId,
    checkpointHash: checkpoint.checkpointHash,
    ownerOperationId: checkpoint.ownerOperationId,
    operationId: checkpoint.operationId,
    scopeId: checkpoint.scopeId,
    kind: "operation",
    selected,
  };
}

function id(prefix: string, digit: string): string {
  return `${prefix}_${digit.repeat(32)}`;
}

function hash(digit: string): string {
  return `sha256:${digit.repeat(64)}`;
}
