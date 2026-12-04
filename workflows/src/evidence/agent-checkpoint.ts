import type { PrivateCheckpointReceipt } from "../runtime/private-workspace.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { PRIVATE_AGENT_EPOCH_LIMIT } from "../runtime/private-epoch.js";

/**
 * An association in private execution evidence, not a physical checkpoint row
 * or permission to create, accept, publish or retire a storage object.
 * The lifecycle owner supplies capture only after its own capture/recovery
 * checks. Parsing this value does not repeat those physical checks.
 */
export interface AgentCheckpoint {
  format: "pi-workflow-agent-private-checkpoint";
  runId: string;
  operationId: string;
  attemptId: string;
  executionId: string;
  capture: PrivateCheckpointReceipt;
  checkpointId: string;
  checkpointHash: string;
}

export function agentCheckpoint(input: Omit<AgentCheckpoint, "format" | "checkpointId" | "checkpointHash">): AgentCheckpoint {
  const capture = input.capture;
  if (!capture || Object.keys(capture).sort().join(",") !== [
    "accountingHash", "admissionHash", "disposition", "format", "generation",
    "intentHash", "objectName", "observationHash", "runId",
  ].sort().join(",")
    || capture.format !== "pi-workflow-private-checkpoint-complete"
    || capture.disposition !== "captured-not-accepted" || !Number.isSafeInteger(capture.generation)
    || capture.generation < 1 || capture.generation > PRIVATE_AGENT_EPOCH_LIMIT
    || capture.runId !== input.runId || !/^flow_[a-f0-9]{32}$/u.test(input.runId)
    || !/^obj_[a-f0-9]{32}$/u.test(capture.objectName)
    || [capture.accountingHash, capture.admissionHash, capture.intentHash, capture.observationHash]
      .some(hash => typeof hash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(hash))
    || [input.operationId, input.attemptId, input.executionId]
      .some(id => typeof id !== "string" || !/^[a-z][a-z0-9_]{0,127}$/u.test(id))) {
    throw new Error("Invalid private agent checkpoint association");
  }
  const body = {
    format: "pi-workflow-agent-private-checkpoint" as const,
    runId: input.runId, operationId: input.operationId,
    attemptId: input.attemptId, executionId: input.executionId,
    capture: structuredClone(capture),
  };
  const checkpointHash = stableHash(body);
  return { ...body, checkpointId: `checkpoint_${checkpointHash.slice(7, 39)}`, checkpointHash };
}

export function assertAgentCheckpoint(value: unknown): AgentCheckpoint {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid private agent checkpoint");
  }
  const expected = agentCheckpoint(value as AgentCheckpoint);
  if (stableJson(value) !== stableJson(expected)) throw new Error("Private agent checkpoint changed identity");
  return expected;
}
