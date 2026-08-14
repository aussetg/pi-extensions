import { deepFreezeJson } from "../definition/canonical-json.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import {
  PROPOSAL_PHYSICAL_POLICY_HASH,
  createProposalSelection,
} from "./settlement-contract.js";
import type {
  ProposalObservedInventory,
  ProposalProtectedSet,
  ProposalSelection,
} from "./settlement-types.js";

/**
 * Selection is a fixed host policy. It promotes every observed project
 * change except mechanically protected entries. Workflow source and agents
 * do not participate.
 */
export const PROPOSAL_SELECTION_POLICY = deepFreezeJson({
  format: "pi-workflow-fixed-selection-policy",
  formatVersion: 1,
  physicalPolicyHash: PROPOSAL_PHYSICAL_POLICY_HASH,
  productionAdmission: false,
  selection: {
    observedProjectChanges: "promote-exact",
    protectedChanges: "retain-source-exact",
    artifactPublication: "none",
    authority: "host",
  },
} as unknown as JsonValue);

export const PROPOSAL_SELECTION_POLICY_HASH = stableHash(
  PROPOSAL_SELECTION_POLICY,
);

export function createFixedProposalSelection(input: {
  inventory: ProposalObservedInventory;
  protectedSet: ProposalProtectedSet;
  createdAt: string;
}): ProposalSelection {
  return createProposalSelection({
    inventory: input.inventory,
    protectedSet: input.protectedSet,
    createdAt: input.createdAt,
  });
}
