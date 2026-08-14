import type { WorkflowCapability } from "../definition/workflow-types.js";

export type WorkflowProposalAuthority =
  | "ordinary"
  | "workspace"
  | "settlement";

/**
 * Derive physical proposal authority from the reviewed capability surface.
 *
 * Read agents need Q/W/checkpoint authority even when their final workspace
 * will be discarded. Proposal writers additionally receive automatic
 * settlement authority. Workflow names and namespaces do not participate.
 */
export function workflowProposalAuthority(
  capabilities: readonly (WorkflowCapability | string)[],
): WorkflowProposalAuthority {
  if (capabilities.includes("proposal-write")) return "settlement";
  if (capabilities.includes("read-project")) return "workspace";
  return "ordinary";
}

export function workflowUsesPrivilegedWorkspace(
  capabilities: readonly (WorkflowCapability | string)[],
): boolean {
  return workflowProposalAuthority(capabilities) !== "ordinary";
}

export function workflowSettlesProposal(
  capabilities: readonly (WorkflowCapability | string)[],
): boolean {
  return workflowProposalAuthority(capabilities) === "settlement";
}
