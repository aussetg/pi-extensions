import type { JsonObject } from "../types.js";

export function agentFinalizationReason(operationId: string): JsonObject {
  return {
    category: "agent-protocol",
    code: "agent-awaiting-finalization",
    summary: "SDK finished; awaiting private checkpoint and evidence finalization",
    retryable: false,
    operationId,
  };
}

/** Unprivileged semantic suspension, never a fence or checkpoint permission. */
export class WorkflowAgentFinalizationSuspension extends Error {
  readonly failure: JsonObject;
  constructor(readonly operationId: string) {
    super("Agent execution is awaiting finalization");
    this.name = "WorkflowAgentFinalizationSuspension";
    this.failure = agentFinalizationReason(operationId);
  }
}
