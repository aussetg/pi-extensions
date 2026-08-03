import { deepFreezeJson } from "../definition/canonical-json.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import {
  PROPOSAL_HANDOFF_LIMITS,
  PROPOSAL_HANDOFF_POLICY_HASH,
} from "./handoff-contract.js";
import { PROPOSAL_CURATION_POLICY_HASH } from "./curation-contract.js";
import { PROPOSAL_PROJECTION_POLICY_HASH } from "./projection-policy.js";

export const PROPOSAL_VERIFICATION_FORMAT_VERSION = 1 as const;

export const PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION = Object.freeze({
  acknowledge: "proposal_acknowledge",
  reject: "proposal_reject",
  revise: "proposal_revise",
} as const);

export const PROPOSAL_VERIFICATION_LIMITS = deepFreezeJson({
  maximumChecks: DEFINITION_LIMITS.verificationCommands * 2 + 2,
  maximumCheckEvidenceBytes: DEFINITION_LIMITS.commandStreamBytes * 2,
  maximumReviewBytes: 16 * 1024 * 1024,
  maximumSummaryScalars:
    PROPOSAL_HANDOFF_LIMITS.message.maximumTextScalars,
  maximumUnitsPerRole: 32,
  maximumResidentPidsPerRole: 4_096,
  maximumAttemptMilliseconds: DEFINITION_LIMITS.commandTimeoutMs * 2,
} as unknown as JsonValue) as unknown as {
  readonly maximumChecks: number;
  readonly maximumCheckEvidenceBytes: number;
  readonly maximumReviewBytes: number;
  readonly maximumSummaryScalars: number;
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
  handoffPolicyHash: PROPOSAL_HANDOFF_POLICY_HASH,
  curationPolicyHash: PROPOSAL_CURATION_POLICY_HASH,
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
  receiver: {
    presentation: [
      "exact-projected-delta",
      "publisher-evidence",
      "final-policy-result",
      "verification-result",
      "process-absence-result",
    ],
    dispositions: ["acknowledge", "reject", "revise"],
    staleReview: "reject",
    staleSelection: "reject",
    exactReceiverSessionRequired: true,
    acknowledgementUsesHandoffRecord: true,
    tools: PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION,
  },
  revision: {
    immutableProposalRetained: true,
    newSelectionRevisionRequired: true,
    newCandidateAndFinalIdentitiesRequired: true,
    failedFinalsRetainedBySelectionIdentity: true,
    failedVerificationsRetainedByVerificationIdentity: true,
  },
  limits: PROPOSAL_VERIFICATION_LIMITS,
  productionAdmission: false,
} as unknown as JsonValue);

export const PROPOSAL_VERIFICATION_POLICY_HASH = stableHash(
  PROPOSAL_VERIFICATION_POLICY,
);
