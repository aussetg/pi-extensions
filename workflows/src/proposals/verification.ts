import type { HostCommandExecutorDescriptor } from "../commands/executor.js";
import { deepFreezeJson } from "../definition/canonical-json.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { PROPOSAL_PROCESS_ROLES, type ProposalProcessAbsenceEvidence, type ProposalVerificationResult } from "./settlement-contract.js";
import { PROPOSAL_VERIFICATION_FORMAT_VERSION } from "./verification-policy.js";
import {
  normalizeVerificationProfile,
  type VerificationProfileDefinition,
  type VerificationProfileSnapshot,
} from "../verification/profiles.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;

export interface ProposalVerificationPlannedCheck {
  name: string;
  gate: "tests" | "diagnostics";
  commandId: string | null;
  notApplicable: string | null;
  checkPlanHash: string;
}

export interface ProposalVerificationPlan {
  format: "pi-workflow-proposal-verification-plan";
  formatVersion: typeof PROPOSAL_VERIFICATION_FORMAT_VERSION;
  verificationAttemptId: string;
  transitionId: string;
  selectionId: string;
  finalObjectId: string;
  finalObjectReceiptHash: string;
  physicalPolicyHash: string;
  projectionPolicyHash: string;
  verificationPolicyHash: string;
  sourceProfileHash: string;
  executorHash: string;
  profileBindingHash: string;
  cleanSource: "fresh-f-derivative";
  checks: ProposalVerificationPlannedCheck[];
  createdAt: string;
  planHash: string;
}

export interface ProposalVerificationCheckExecution {
  name: string;
  outcome: "passed" | "failed" | "error";
  exitCode: number | null;
  evidenceArtifactHash: string;
  unit: string | null;
  startedAt: string;
  completedAt: string;
  executionHash: string;
}

export interface ProposalVerificationExecution {
  verificationAttemptId: string;
  transitionId: string;
  selectionId: string;
  finalObjectId: string;
  finalObjectReceiptHash: string;
  profileBindingHash: string;
  executorHash: string;
  cleanSource: "fresh-f-derivative";
  proposalExposed: false;
  verificationWritesDiscarded: true;
  checks: ProposalVerificationCheckExecution[];
  units: string[];
  verifierAbsent: true;
  startedAt: string;
  completedAt: string;
}

export interface ProposalVerificationFinalView {
  objectId: string;
  path: string;
  cwd: string;
  receiptHash: string;
  readOnly: true;
}

export interface ProposalCleanVerificationExecutor {
  describe(): HostCommandExecutorDescriptor;
  verify(input: {
    plan: ProposalVerificationPlan;
    profile: VerificationProfileSnapshot;
    final: ProposalVerificationFinalView;
    evidenceDirectory: string;
    signal?: AbortSignal;
  }): Promise<ProposalVerificationExecution>;
}

export interface ProposalVerificationBoundaryEvidence {
  format: "pi-workflow-proposal-verification-boundary";
  formatVersion: typeof PROPOSAL_VERIFICATION_FORMAT_VERSION;
  verificationAttemptId: string;
  transitionId: string;
  selectionId: string;
  finalObjectId: string;
  finalObjectReceiptHash: string;
  profileBindingHash: string;
  executorHash: string;
  cleanSource: "fresh-f-derivative";
  proposalExposed: false;
  verificationWritesDiscarded: true;
  finalRevalidatedBefore: true;
  finalRevalidatedAfter: true;
  checks: ProposalVerificationCheckExecution[];
  units: string[];
  verifierAbsent: true;
  startedAt: string;
  completedAt: string;
  productionAdmission: false;
  evidenceHash: string;
}

export interface ProposalProcessAbsenceProbeResult {
  entries: Array<{
    role: (typeof PROPOSAL_PROCESS_ROLES)[number];
    units: string[];
    residentPids: number[];
    absent: boolean;
  }>;
  evidenceArtifactHash: string;
  checkedAt: string;
}

export interface ProposalSettlementReview {
  format: "pi-workflow-proposal-settlement-review";
  formatVersion: typeof PROPOSAL_VERIFICATION_FORMAT_VERSION;
  transitionId: string;
  selectionId: string;
  proposalObjectId: string;
  finalObject: {
    objectId: string;
    receiptHash: string;
    authorityHash: string;
    readOnly: true;
  };
  policies: {
    physicalPolicyHash: string;
    selectionPolicyHash: string;
    projectionPolicyHash: string;
    verificationPolicyHash: string;
    verificationProfileHash: string;
  };
  projectedDelta: Array<{
    path: string;
    changeId: string;
    operation: "create" | "delete" | "replace";
    beforeStateHash: string;
    proposalStateHash: string;
    finalStateHash: string;
    bytesCopied: number;
    mode: number | null;
    entryReceiptHash: string;
  }>;
  publisherEvidence: {
    manifestHash: string;
    publicationAttemptId: string;
    publicationReceiptHash: string;
    publisherExecutableHash: string;
    publisherProcessEvidenceHash: string;
    publisherAbsent: true;
    synchronized: true;
  };
  finalPolicy: {
    inspectionHash: string;
    inspectorExecutableHash: string;
    evidenceArtifactHash: string;
    outcome: "passed" | "failed";
    selectedStatesMatch: boolean;
    unselectedProposalStateAbsent: boolean;
    globalTopologySupported: boolean;
  };
  verification: ProposalVerificationResult;
  processAbsence: ProposalProcessAbsenceEvidence | null;
  readyForSettlement: boolean;
  proposalPathExposed: false;
  fileContentsIncluded: false;
  reviewHash: string;
}

export function normalizeProposalVerificationProfile(
  input: unknown,
): VerificationProfileSnapshot {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Proposal verification profile is invalid");
  }
  const {
    id,
    namespace,
    path,
    hash,
    ...definitionInput
  } = input as Record<string, unknown>;
  if (
    namespace !== "builtin"
    && namespace !== "user"
    && namespace !== "project"
  ) {
    throw new TypeError("Proposal verification profile namespace is invalid");
  }
  if (
    typeof id !== "string"
    || id !== `${namespace}:${String(definitionInput.name)}`
    || typeof path !== "string"
    || path.length === 0
    || typeof hash !== "string"
    || !HASH.test(hash)
  ) {
    throw new TypeError("Proposal verification profile identity is invalid");
  }
  const definition = normalizeVerificationProfile(
    definitionInput,
    path,
  );
  if (
    hash !== stableHash({ namespace, definition })
    || stableJson(definition) !== stableJson(definitionInput)
  ) {
    throw new TypeError("Proposal verification profile snapshot changed");
  }
  return deepFreezeJson(
    structuredClone(input) as unknown as JsonValue,
  ) as unknown as VerificationProfileSnapshot;
}

export type { VerificationProfileDefinition };
