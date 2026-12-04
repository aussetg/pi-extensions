import { deepFreezeJson } from "../definition/canonical-json.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { PROPOSAL_PHYSICAL_POLICY_HASH } from "./settlement-contract.js";

/**
 * Selection is a fixed host policy. It promotes every observed project
 * change except mechanically protected entries. Workflow source and agents
 * do not participate.
 */
const PROPOSAL_SELECTION_POLICY = deepFreezeJson({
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
