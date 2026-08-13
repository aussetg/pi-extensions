export const PROPOSAL_NATIVE_WORKFLOW_IDS = Object.freeze([
  "builtin:coding",
  "builtin:execute-plan",
  "builtin:goal",
  "builtin:optimize",
  "builtin:package-audit",
  "builtin:research",
] as const);

export const PROPOSAL_MUTATION_WORKFLOW_IDS = Object.freeze([
  "builtin:coding",
  "builtin:execute-plan",
  "builtin:goal",
  "builtin:optimize",
] as const);

const PROPOSAL_NATIVE_WORKFLOW_ID_SET = new Set<string>(
  PROPOSAL_NATIVE_WORKFLOW_IDS,
);
const PROPOSAL_MUTATION_WORKFLOW_ID_SET = new Set<string>(
  PROPOSAL_MUTATION_WORKFLOW_IDS,
);

/** Built-ins admitted to the host-owned ancestor-snapshot lifecycle. */
export function isProposalNativeWorkflow(workflowId: string): boolean {
  return PROPOSAL_NATIVE_WORKFLOW_ID_SET.has(workflowId);
}

/** Built-ins whose workspace can be verified and applied to the live project. */
export function isProposalMutationWorkflow(workflowId: string): boolean {
  return PROPOSAL_MUTATION_WORKFLOW_ID_SET.has(workflowId);
}
