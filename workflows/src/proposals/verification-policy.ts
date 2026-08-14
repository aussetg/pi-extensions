import { deepFreezeJson } from "../definition/canonical-json.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import {
  PROPOSAL_PHYSICAL_POLICY_HASH,
} from "./settlement-contract.js";
import { PROPOSAL_SELECTION_POLICY_HASH } from "./selection-policy.js";
import { PROPOSAL_PROJECTION_POLICY_HASH } from "./projection-policy.js";

export const PROPOSAL_VERIFICATION_FORMAT_VERSION = 1 as const;

export const PROPOSAL_VERIFICATION_LIMITS = deepFreezeJson({
  maximumChecks: DEFINITION_LIMITS.verificationCommands * 2 + 2,
  maximumCheckEvidenceBytes: DEFINITION_LIMITS.commandStreamBytes * 2,
  maximumReviewBytes: 16 * 1024 * 1024,
  maximumUnitsPerRole: 32,
  maximumResidentPidsPerRole: 4_096,
  maximumAttemptMilliseconds: DEFINITION_LIMITS.commandTimeoutMs * 2,
} as unknown as JsonValue) as unknown as {
  readonly maximumChecks: number;
  readonly maximumCheckEvidenceBytes: number;
  readonly maximumReviewBytes: number;
  readonly maximumUnitsPerRole: 32;
  readonly maximumResidentPidsPerRole: 4_096;
  readonly maximumAttemptMilliseconds: number;
};

/**
 * Verification has one executor boundary selected by its exact descriptor
 * hash. The service does not choose a containment implementation or retain a
 * fallback.
 */
export const PROPOSAL_VERIFICATION_POLICY = deepFreezeJson({
  format: "pi-workflow-proposal-verification-policy",
  formatVersion: PROPOSAL_VERIFICATION_FORMAT_VERSION,
  physicalPolicyHash: PROPOSAL_PHYSICAL_POLICY_HASH,
  selectionPolicyHash: PROPOSAL_SELECTION_POLICY_HASH,
  projectionPolicyHash: PROPOSAL_PROJECTION_POLICY_HASH,
  source: {
    exactImmutableFinalRequired: true,
    finalRevalidatedBeforeAndAfter: true,
    cleanSource: "fresh-per-check-disposable-copy-of-F",
    proposalExposed: false,
    proposalPathAcceptedByExecutor: false,
    verificationWritesDiscarded: true,
  },
  executor: {
    mechanism: "reviewed-systemd-native-command-with-disposable-project-copy",
    unitKind: "verification",
    commandArguments: "fixed-profile-argv-without-shell-substitution",
    network: "none",
    credentials: "cleared-command-environment",
    freshDerivativePerCheck: true,
    unitCollectedBeforeResult: true,
    exactExecutorDescriptorBound: true,
    runtimeFallback: false,
  },
  checks: {
    gates: ["tests", "diagnostics"],
    notApplicableIsExplicitEvidence: true,
    nonzeroExit: "failed",
    timeoutCancellationOutputLimitOrInfrastructureFailure: "error",
    output: "bounded-and-content-addressed",
    aggregate: "error-before-failed-before-passed",
  },
  settlementReview: {
    evidence: [
      "exact-projected-delta",
      "publisher-evidence",
      "final-policy-result",
      "verification-result",
      "process-absence-result",
    ],
    authority: "host",
    admittedOnlyWhenAllEvidencePasses: true,
    staleSelection: "fail",
  },
  retention: {
    immutableProposalRetained: true,
    curatedAndFinalBoundToFixedSelection: true,
    failedVerificationsRetainedByVerificationIdentity: true,
  },
  limits: PROPOSAL_VERIFICATION_LIMITS,
  productionAdmission: false,
} as unknown as JsonValue);

export const PROPOSAL_VERIFICATION_POLICY_HASH = stableHash(
  PROPOSAL_VERIFICATION_POLICY,
);
