import type { ProposalMeasurementResult } from "./experiment-domain.js";

/** The final captured tree must still be the accepted measurement, including
 * topology and files outside the caller's write paths. No later edit is free. */
export function assertFinalExperimentState(
  best: ProposalMeasurementResult,
  stateHash: string,
  changedPaths: readonly string[],
): void {
  if (!best.evaluation.acceptable || !best.evaluation.scopeValid
    || stateHash !== best.checkpoint.stateHash
    || changedPaths.some(path => !best.writePaths.some(prefix =>
      path === prefix || path.startsWith(`${prefix}/`)))) {
    throw new Error("Final proposal is not the exact accepted measured best within admitted write paths");
  }
}
