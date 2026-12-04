import type { ParsedWorkflow } from "../definition/workflow-types.js";
import { assertWorkflowStaticEffectResources, type WorkflowStaticEffectResources } from "./effect-adapters.js";
import { PRIVATE_AGENT_EPOCH_LIMIT } from "./private-epoch.js";

/** Original private admission only. A reported binding hash is a selector,
 * never authority to add a descriptor, widen access, or choose a physical tree.
 * Each native epoch consumes one selection before the SDK can run tools. */
export function privateAgentAccess(workflow: ParsedWorkflow, resources: WorkflowStaticEffectResources) {
  assertWorkflowStaticEffectResources(workflow, resources);
  if (workflow.operations.length < 1 || workflow.operations.length > PRIVATE_AGENT_EPOCH_LIMIT
    || !workflow.operations.some(operation => operation.method === "agent")
    || workflow.operations.some(operation => !["agent", "command", "measureProposal", "settleExperiment", "unroll", "item", "map", "parallel"].includes(operation.method))
    || workflow.descriptors.some(d => d.kind === "agent-task"
      ? !["read", "write"].includes(d.access) : !["read-only", "temporary"].includes(d.effect))) {
    throw new Error("Private execution requires agent-only control");
  }
  // A descriptor grant selects access, never a tree. The scoped owner must
  // separately hold the lane's derivative and an exclusive live SDK lease.
  const admitted = new Map(workflow.descriptors.flatMap(descriptor => {
    if (descriptor.kind !== "agent-task") return [];
    return [[descriptor.identity.sourceSite, Object.freeze({
      descriptorSourceSite: descriptor.identity.sourceSite,
      descriptorHash: descriptor.identity.definitionHash,
      bindingHash: resources.agents[descriptor.identity.sourceSite]!.hash,
      access: descriptor.access,
      scope: "private-project" as const,
    })] as const];
  }));
  return (site: unknown, hash: unknown) => {
    const grant = typeof site === "string" ? admitted.get(site) : undefined;
    if (!grant || grant.bindingHash !== hash) throw new Error("Private agent access is not admitted");
    return grant;
  };
}
