const PROPOSAL_NATIVE_WORKFLOW_IDS = new Set([
  "builtin:coding",
  "builtin:execute-plan",
  "builtin:goal",
  "builtin:optimize",
]);

/** Mutation workflows that use the single proposal producer/receiver lifecycle. */
export function isProposalNativeWorkflow(workflowId: string): boolean {
  return PROPOSAL_NATIVE_WORKFLOW_IDS.has(workflowId);
}
