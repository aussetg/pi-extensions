import { normalizeProposalMeasurementResult } from "../proposals/experiment-domain.js";
import { stableHash } from "../utils/hashes.js";

/** Semantic evidence only. Unlike physical checkpoint rows, this association
 * cannot authorize reconstruction, rollback, acceptance or removal. */
export function privateMeasurementAssociation(value: unknown) {
  const result = normalizeProposalMeasurementResult(value);
  if (result.checkpoint.operationId !== result.operationId) throw new Error("Private measurement changed operation");
  return {
    format: "pi-workflow-private-measurement-association",
    operationId: result.operationId, scopeId: result.checkpoint.scopeId,
    checkpointHash: result.checkpoint.checkpointHash, resultHash: stableHash(result),
  };
}
