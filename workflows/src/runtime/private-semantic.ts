import type { PrivateRunReport } from "./private-run-report.js";
import type { WorkflowSemanticRunOutcome } from "./semantic-engine.js";

/** One finalized scoped agent, matched by the owner against its held capture. */
export interface PrivateAgentAssociation {
  operationId: string;
  attemptId: string;
  executionId: string;
  checkpointId: string;
  checkpointHash: string;
}

/** Reported semantic facts, not attestation or permission for physical effects. */
export interface PrivateSemanticResult {
  outcome: WorkflowSemanticRunOutcome;
  /** Evidence/handoff only. The semantic operation and run remain waiting. */
  finalizedAgent?: PrivateAgentAssociation;
  /** Separate scoped SDKs, each matched against still-held owner captures. */
  scopedAgents?: PrivateAgentAssociation[];
  /** Presentation only: per-agent outcome and usage, validated by root. */
  report?: PrivateRunReport;
}
