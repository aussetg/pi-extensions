import type {
  WorkflowOperationKind,
  WorkflowOperationRecord,
  WorkflowOperationBoundaryRecord,
  WorkflowScopeKind,
  WorkflowStructuralJoinLaneRecord,
  WorkflowStructuralJoinRecord,
} from "../persistence/run-database-types.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";

export const WORKFLOW_ROOT_SCOPE_SEED = stableHash({
  kind: "workflow-root-scope",
});

export interface WorkflowCausalOperationIdentity {
  path: string;
  kind: WorkflowOperationKind;
  semanticInputHash: string;
}

export function workflowLaneSeed(input: {
  parentPreviousCallKey: string;
  ownerOperationPath: string;
  ownerKind: "parallel" | "map";
  childKind: Exclude<WorkflowScopeKind, "root">;
  laneKey?: string;
}): string {
  const expectedChild = input.ownerKind === "parallel"
    ? "parallel-branch"
    : "map-item";
  if (input.childKind !== expectedChild) {
    throw new TypeError(`Workflow ${input.ownerKind} cannot own ${input.childKind}`);
  }
  if (!input.laneKey) {
    throw new TypeError(`Workflow ${input.ownerKind} lane requires a key`);
  }
  return stableHash({
    kind: "workflow-lane-seed",
    parentPreviousCallKey: input.parentPreviousCallKey,
    ownerOperationPath: input.ownerOperationPath,
    ownerKind: input.ownerKind,
    childKind: input.childKind,
    laneKey: input.laneKey,
  });
}

export function workflowFreshCallKey(input: {
  runId: string;
  previousCallKey: string;
  operation: WorkflowCausalOperationIdentity;
  semanticKey: string;
  outcome: WorkflowOperationBoundaryRecord["outcome"];
  completionAuthority: WorkflowOperationBoundaryRecord["completionAuthority"];
  replayPolicy: WorkflowOperationBoundaryRecord["replayPolicy"];
  result: JsonValue | JsonObject;
}): string {
  if (input.completionAuthority === "structural-join") {
    throw new TypeError("Structural calls require workflowStructuralJoinKey()");
  }
  return stableHash({
    kind: "workflow-call",
    runId: input.runId,
    previousCallKey: input.previousCallKey,
    operation: causalOperation(input.operation),
    semanticKey: input.semanticKey,
    outcome: input.outcome,
    completionAuthority: input.completionAuthority,
    replayPolicy: input.replayPolicy,
    resultHash: workflowCausalResultHash(input.result),
  });
}

export function workflowStructuralJoinKey(input: {
  previousCallKey: string;
  operation: WorkflowCausalOperationIdentity;
  semanticKey: string;
  policyHash: string;
  outputOrder: readonly string[];
  lanes: readonly Pick<WorkflowStructuralJoinLaneRecord,
    "laneKey" | "terminalKey" | "outcome">[];
} & (
  | { outcome?: "success"; result: JsonValue; failure?: never }
  | { outcome: "failure"; result?: never; failure: JsonObject }
)): string {
  if (
    input.operation.kind !== "parallel"
    && input.operation.kind !== "map"
  ) {
    throw new TypeError(`Workflow ${input.operation.kind} is not structural`);
  }
  const outcome = input.outcome ?? "success";
  const terminal = outcome === "success" ? input.result : input.failure;
  return stableHash({
    kind: "workflow-structural-join",
    previousCallKey: input.previousCallKey,
    operation: causalOperation(input.operation),
    semanticKey: input.semanticKey,
    policyHash: input.policyHash,
    outcome,
    outputOrder: [...input.outputOrder],
    lanes: input.lanes.map((lane) => ({
      laneKey: lane.laneKey,
      terminalKey: lane.terminalKey,
      outcome: lane.outcome,
    })),
    resultHash: workflowCausalResultHash(terminal!),
  });
}

/**
 * Physical checkpoint IDs are target-run receipts, not semantic output.
 * Cross-run replay remints that receipt while preserving the exact logical
 * result and therefore the source call key.
 */
export function workflowCausalResultHash(
  result: JsonValue | JsonObject,
): string {
  if (
    result
    && typeof result === "object"
    && !Array.isArray(result)
    && "checkpoint" in result
  ) {
    const { checkpoint: _checkpoint, ...semantic } = result;
    return stableHash(semantic);
  }
  return stableHash(result);
}

export function workflowOperationIdentity(
  operation: Pick<WorkflowOperationRecord, "path" | "kind" | "semanticInputHash">,
): WorkflowCausalOperationIdentity {
  return {
    path: operation.path,
    kind: operation.kind,
    semanticInputHash: operation.semanticInputHash,
  };
}

export function sameWorkflowJoin(
  left: WorkflowStructuralJoinRecord,
  right: {
    kind: WorkflowStructuralJoinRecord["kind"];
    previousCallKey: string;
    policyHash: string;
    outputOrder: readonly string[];
    joinKey: string;
    lanes: readonly Pick<WorkflowStructuralJoinLaneRecord,
      "laneKey" | "terminalKey" | "outcome">[];
  },
): boolean {
  return left.kind === right.kind
    && left.previousCallKey === right.previousCallKey
    && left.policyHash === right.policyHash
    && left.joinKey === right.joinKey
    && equalStrings(left.outputOrder, right.outputOrder)
    && left.lanes.length === right.lanes.length
    && left.lanes.every((lane, index) => {
      const current = right.lanes[index];
      return current !== undefined
        && lane.laneKey === current.laneKey
        && lane.terminalKey === current.terminalKey
        && lane.outcome === current.outcome;
    });
}

function causalOperation(value: WorkflowCausalOperationIdentity) {
  return {
    path: value.path,
    kind: value.kind,
    semanticInputHash: value.semanticInputHash,
  };
}

function equalStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}
