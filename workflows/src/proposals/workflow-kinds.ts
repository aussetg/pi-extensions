export const PROPOSAL_NATIVE_WORKFLOW_IDS = Object.freeze([
  "builtin:coding",
  "builtin:execute-plan",
  "builtin:goal",
  "builtin:optimize",
] as const);

const PROPOSAL_NATIVE_WORKFLOW_ID_SET = new Set<string>(
  PROPOSAL_NATIVE_WORKFLOW_IDS,
);

/** Mutation workflows that use the host-owned proposal lifecycle. */
export function isProposalNativeWorkflow(workflowId: string): boolean {
  return PROPOSAL_NATIVE_WORKFLOW_ID_SET.has(workflowId);
}
