import crypto from "node:crypto";
import type { HostCommandExecutorDescriptor } from "../commands/executor.js";
import { deepFreezeJson, scalarLength } from "../definition/canonical-json.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  PROPOSAL_HANDOFF_POLICY_HASH,
  PROPOSAL_PROCESS_ROLES,
  normalizeProposalFinalInspection,
  normalizeProposalPhysicalObjectReceipt,
  normalizeProposalProcessAbsenceEvidence,
  normalizeProposalPublicationManifest,
  normalizeProposalPublicationReceipt,
  normalizeProposalSelectionRevision,
  normalizeProposalVerificationResult,
  type ProposalProcessAbsenceEvidence,
  type ProposalTransitionState,
  type ProposalVerificationResult,
} from "./handoff-contract.js";
import { PROPOSAL_CURATION_POLICY_HASH } from "./curation-contract.js";
import { PROPOSAL_PROJECTION_POLICY_HASH } from "./projection-policy.js";
import {
  PROPOSAL_VERIFICATION_FORMAT_VERSION,
  PROPOSAL_VERIFICATION_LIMITS,
  PROPOSAL_VERIFICATION_POLICY_HASH,
} from "./verification-policy.js";
import {
  normalizeVerificationProfile,
  type VerificationProfileDefinition,
  type VerificationProfileSnapshot,
} from "../verification/profiles.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const ATTEMPT_ID = /^verification_attempt_[a-f0-9]{32}$/u;
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const SELECTION_ID = /^selection_[a-f0-9]{32}$/u;
const TRANSITION_ID = /^transition_[a-f0-9]{32}$/u;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._:@/+~-]{0,255}$/u;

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
  selectionRevision: number;
  finalObjectId: string;
  finalObjectReceiptHash: string;
  handoffPolicyHash: string;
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

export interface ProposalReceiverVerificationReview {
  format: "pi-workflow-proposal-receiver-verification-review";
  formatVersion: typeof PROPOSAL_VERIFICATION_FORMAT_VERSION;
  transitionId: string;
  selectionId: string;
  selectionRevision: number;
  parentSelectionId: string | null;
  receiverSessionId: string;
  proposalObjectId: string;
  finalObject: {
    objectId: string;
    receiptHash: string;
    authorityHash: string;
    readOnly: true;
  };
  policies: {
    handoffPolicyHash: string;
    curationPolicyHash: string;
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
  artifactSelectionHashes: string[];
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
  readyForAcknowledgement: boolean;
  allowedDispositions: Array<"acknowledge" | "reject" | "revise">;
  proposalPathExposed: false;
  fileContentsIncluded: false;
  reviewHash: string;
}

export function mintProposalVerificationAttemptId(): string {
  return `verification_attempt_${crypto.randomBytes(16).toString("hex")}`;
}

export function proposalVerificationExecutorHash(
  descriptor: HostCommandExecutorDescriptor,
): string {
  if (
    !descriptor
    || typeof descriptor.id !== "string"
    || typeof descriptor.sandbox !== "string"
    || !descriptor.id
    || !descriptor.sandbox
  ) {
    throw new TypeError("Proposal verification executor descriptor is invalid");
  }
  return stableHash({
    format: "pi-workflow-proposal-verification-executor",
    id: descriptor.id,
    sandbox: descriptor.sandbox,
  });
}

export function proposalVerificationProfileBindingHash(
  profileInput: VerificationProfileSnapshot,
  descriptor: HostCommandExecutorDescriptor,
): string {
  const profile = normalizeProposalVerificationProfile(profileInput);
  return stableHash({
    format: "pi-workflow-proposal-verification-profile-binding",
    verificationPolicyHash: PROPOSAL_VERIFICATION_POLICY_HASH,
    sourceProfileHash: profile.hash,
    executorHash: proposalVerificationExecutorHash(descriptor),
  });
}

export function normalizeProposalVerificationProfile(
  input: VerificationProfileSnapshot,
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
  } = input;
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

export function createProposalVerificationPlan(input: {
  state: ProposalTransitionState;
  profile: VerificationProfileSnapshot;
  executor: HostCommandExecutorDescriptor;
  verificationAttemptId?: string;
  createdAt: string;
}): ProposalVerificationPlan {
  const profile = normalizeProposalVerificationProfile(input.profile);
  const state = input.state;
  const selection = state.selections.at(-1);
  const objects = selection
    ? state.selectionObjects.find(entry =>
        entry.selectionId === selection.selectionId)
    : undefined;
  const finalReceipt = objects
    ? state.objectReceipts.find(entry =>
        entry.objectId === objects.finalObject.objectId)
    : undefined;
  const inspection = selection
    ? state.finalInspections.find(entry =>
        entry.selectionId === selection.selectionId)
    : undefined;
  if (
    state.status !== "curating"
    || !selection
    || !objects
    || !finalReceipt
    || finalReceipt.role !== "F"
    || !finalReceipt.readOnly
    || !inspection
    || inspection.outcome !== "passed"
    || !inspection.selectedStatesMatch
    || !inspection.unselectedProposalStateAbsent
    || !inspection.globalTopologySupported
  ) {
    throw new TypeError(
      "Clean verification requires one currently inspected immutable F",
    );
  }
  const verificationAttemptId = input.verificationAttemptId
    ?? mintProposalVerificationAttemptId();
  if (!ATTEMPT_ID.test(verificationAttemptId)) {
    throw new TypeError("Proposal verification attempt id is invalid");
  }
  isoTime(input.createdAt, "proposal verification plan time");
  const executorHash = proposalVerificationExecutorHash(input.executor);
  const profileBindingHash = proposalVerificationProfileBindingHash(
    profile,
    input.executor,
  );
  const checks = plannedChecks(profile);
  const body = {
    format: "pi-workflow-proposal-verification-plan" as const,
    formatVersion: PROPOSAL_VERIFICATION_FORMAT_VERSION,
    verificationAttemptId,
    transitionId: state.reservation.transitionId,
    selectionId: selection.selectionId,
    selectionRevision: selection.revision,
    finalObjectId: objects.finalObject.objectId,
    finalObjectReceiptHash: finalReceipt.receiptHash,
    handoffPolicyHash: state.reservation.policyHash,
    projectionPolicyHash: PROPOSAL_PROJECTION_POLICY_HASH,
    verificationPolicyHash: PROPOSAL_VERIFICATION_POLICY_HASH,
    sourceProfileHash: profile.hash,
    executorHash,
    profileBindingHash,
    cleanSource: "fresh-f-derivative" as const,
    checks,
    createdAt: input.createdAt,
  };
  return deepFreezeJson({
    ...body,
    planHash: stableHash({
      format: "pi-workflow-proposal-verification-plan-hash",
      value: body,
    }),
  } as unknown as JsonValue) as unknown as ProposalVerificationPlan;
}

export function normalizeProposalVerificationBoundary(
  input: unknown,
  plan: ProposalVerificationPlan,
): ProposalVerificationBoundaryEvidence {
  const value = record(input, "proposal verification boundary");
  exactKeys(value, [
    "format",
    "formatVersion",
    "verificationAttemptId",
    "transitionId",
    "selectionId",
    "finalObjectId",
    "finalObjectReceiptHash",
    "profileBindingHash",
    "executorHash",
    "cleanSource",
    "proposalExposed",
    "verificationWritesDiscarded",
    "finalRevalidatedBefore",
    "finalRevalidatedAfter",
    "checks",
    "units",
    "verifierAbsent",
    "startedAt",
    "completedAt",
    "productionAdmission",
    "evidenceHash",
  ], "proposal verification boundary");
  if (
    value.format !== "pi-workflow-proposal-verification-boundary"
    || value.formatVersion !== PROPOSAL_VERIFICATION_FORMAT_VERSION
    || value.verificationAttemptId !== plan.verificationAttemptId
    || value.transitionId !== plan.transitionId
    || value.selectionId !== plan.selectionId
    || value.finalObjectId !== plan.finalObjectId
    || value.finalObjectReceiptHash !== plan.finalObjectReceiptHash
    || value.profileBindingHash !== plan.profileBindingHash
    || value.executorHash !== plan.executorHash
    || value.cleanSource !== "fresh-f-derivative"
    || value.proposalExposed !== false
    || value.verificationWritesDiscarded !== true
    || value.finalRevalidatedBefore !== true
    || value.finalRevalidatedAfter !== true
    || value.verifierAbsent !== true
    || value.productionAdmission !== false
  ) {
    throw new TypeError("Proposal verification boundary changed authority");
  }
  if (
    !Array.isArray(value.checks)
    || value.checks.length !== plan.checks.length
    || value.checks.length < 1
    || value.checks.length > PROPOSAL_VERIFICATION_LIMITS.maximumChecks
  ) {
    throw new TypeError("Proposal verification check coverage changed");
  }
  const checks = value.checks.map(normalizeCheckExecution);
  for (let index = 0; index < checks.length; index++) {
    const check = checks[index]!;
    const planned = plan.checks[index]!;
    if (
      check.name !== planned.name
      || (
        planned.commandId === null
        && (
          check.outcome !== "passed"
          || check.exitCode !== null
          || check.unit !== null
        )
      )
      || (
        planned.commandId !== null
        && (
          check.unit === null
          || (check.outcome === "passed" && check.exitCode !== 0)
          || (
            check.outcome === "failed"
            && (check.exitCode === null || check.exitCode === 0)
          )
        )
      )
    ) {
      throw new TypeError("Proposal verification check order changed");
    }
  }
  if (
    !Array.isArray(value.units)
    || value.units.some(unit =>
      typeof unit !== "string"
      || unit.length === 0
      || unit.length > 255
      || unit.includes("\0"))
  ) {
    throw new TypeError("Proposal verification units are invalid");
  }
  const units = sortedUnique(value.units as string[]);
  const checkUnits = sortedUnique(
    checks.flatMap(check => check.unit ? [check.unit] : []),
  );
  if (
    stableJson(units) !== stableJson(value.units)
    || stableJson(units) !== stableJson(checkUnits)
  ) {
    throw new TypeError("Proposal verification units are not canonical");
  }
  isoChronology(
    value.startedAt,
    value.completedAt,
    "proposal verification boundary",
  );
  if (
    Date.parse(String(value.completedAt)) - Date.parse(String(value.startedAt))
      > PROPOSAL_VERIFICATION_LIMITS.maximumAttemptMilliseconds
  ) {
    throw new TypeError("Proposal verification boundary exceeded its deadline");
  }
  if (!HASH.test(String(value.evidenceHash))) {
    throw new TypeError("Proposal verification boundary hash is invalid");
  }
  const { evidenceHash, ...body } = value;
  if (
    evidenceHash !== stableHash({
      format: "pi-workflow-proposal-verification-boundary-hash",
      value: body,
    })
  ) {
    throw new TypeError("Proposal verification boundary hash changed");
  }
  return deepFreezeJson({
    ...value,
    checks,
    units,
  } as unknown as JsonValue) as unknown as ProposalVerificationBoundaryEvidence;
}

export function createProposalVerificationBoundary(input: {
  plan: ProposalVerificationPlan;
  execution: ProposalVerificationExecution;
  finalRevalidatedBefore: true;
  finalRevalidatedAfter: true;
}): ProposalVerificationBoundaryEvidence {
  const execution = input.execution;
  const body = {
    format: "pi-workflow-proposal-verification-boundary" as const,
    formatVersion: PROPOSAL_VERIFICATION_FORMAT_VERSION,
    verificationAttemptId: execution.verificationAttemptId,
    transitionId: execution.transitionId,
    selectionId: execution.selectionId,
    finalObjectId: execution.finalObjectId,
    finalObjectReceiptHash: execution.finalObjectReceiptHash,
    profileBindingHash: execution.profileBindingHash,
    executorHash: execution.executorHash,
    cleanSource: execution.cleanSource,
    proposalExposed: execution.proposalExposed,
    verificationWritesDiscarded: execution.verificationWritesDiscarded,
    finalRevalidatedBefore: input.finalRevalidatedBefore,
    finalRevalidatedAfter: input.finalRevalidatedAfter,
    checks: execution.checks,
    units: execution.units,
    verifierAbsent: execution.verifierAbsent,
    startedAt: execution.startedAt,
    completedAt: execution.completedAt,
    productionAdmission: false as const,
  };
  return normalizeProposalVerificationBoundary({
    ...body,
    evidenceHash: stableHash({
      format: "pi-workflow-proposal-verification-boundary-hash",
      value: body,
    }),
  }, input.plan);
}

export function createProposalReceiverVerificationReview(
  state: ProposalTransitionState,
  selectionIdInput?: string,
): ProposalReceiverVerificationReview {
  const selection = selectionIdInput
    ? state.selections.find(entry => entry.selectionId === selectionIdInput)
    : state.selections.at(-1);
  if (!selection) {
    throw new TypeError("Proposal verification review has no selection");
  }
  const normalizedSelection = normalizeProposalSelectionRevision(selection);
  const objects = state.selectionObjects.find(entry =>
    entry.selectionId === normalizedSelection.selectionId);
  const manifestInput = state.publicationManifests.find(entry =>
    entry.selectionId === normalizedSelection.selectionId);
  const receiptInput = manifestInput
    ? state.publicationReceipts.find(entry =>
        entry.manifestHash === manifestInput.manifestHash)
    : undefined;
  const finalReceiptInput = objects
    ? state.objectReceipts.find(entry =>
        entry.objectId === objects.finalObject.objectId)
    : undefined;
  const inspectionInput = state.finalInspections.find(entry =>
    entry.selectionId === normalizedSelection.selectionId);
  const verificationInput = state.verifications.find(entry =>
    entry.selectionId === normalizedSelection.selectionId);
  if (
    !objects
    || !manifestInput
    || !receiptInput
    || !finalReceiptInput
    || !inspectionInput
    || !verificationInput
  ) {
    throw new TypeError(
      "Proposal verification review lacks exact physical evidence",
    );
  }
  const manifest = normalizeProposalPublicationManifest(manifestInput);
  const publication = normalizeProposalPublicationReceipt(
    receiptInput,
    manifest,
  );
  const finalReceipt = normalizeProposalPhysicalObjectReceipt(
    finalReceiptInput,
    objects.finalObject,
  );
  const inspection = normalizeProposalFinalInspection(inspectionInput);
  const verification = normalizeProposalVerificationResult(verificationInput);
  const processInput = state.processAbsenceEvidence.find(entry =>
    entry.selectionId === normalizedSelection.selectionId);
  const processAbsence = processInput
    ? normalizeProposalProcessAbsenceEvidence(processInput)
    : null;
  if (
    manifest.selectionRevision !== normalizedSelection.revision
    || manifest.finalBindingHash !== objects.finalObject.bindingHash
    || finalReceipt.objectId !== objects.finalObject.objectId
    || !finalReceipt.readOnly
    || inspection.finalObjectReceiptHash !== finalReceipt.receiptHash
    || inspection.manifestHash !== manifest.manifestHash
    || inspection.publicationReceiptHash !== publication.receiptHash
    || verification.finalObjectId !== finalReceipt.objectId
    || verification.finalObjectReceiptHash !== finalReceipt.receiptHash
    || verification.policyHash !== state.reservation.policyHash
    || (processAbsence
      && (
        processAbsence.finalObjectId !== finalReceipt.objectId
        || processAbsence.transitionId !== state.reservation.transitionId
      ))
  ) {
    throw new TypeError("Proposal verification review evidence is stale");
  }
  const publicationByChange = new Map(
    publication.entries.map(entry => [entry.changeId, entry]),
  );
  const projectedDelta = manifest.entries.map(entry => {
    const receipt = publicationByChange.get(entry.changeId);
    if (
      !receipt
      || receipt.path !== entry.path
      || receipt.beforeStateHash !== entry.beforeStateHash
      || receipt.sourceStateHash !== entry.proposalStateHash
    ) {
      throw new TypeError("Proposal verification review delta changed");
    }
    return {
      path: entry.path,
      changeId: entry.changeId,
      operation: entry.operation,
      beforeStateHash: entry.beforeStateHash,
      proposalStateHash: entry.proposalStateHash,
      finalStateHash: receipt.resultStateHash,
      bytesCopied: receipt.bytesCopied,
      mode: receipt.mode,
      entryReceiptHash: receipt.entryReceiptHash,
    };
  });
  const readyForAcknowledgement = verification.outcome === "passed"
    && inspection.outcome === "passed"
    && inspection.selectedStatesMatch
    && inspection.unselectedProposalStateAbsent
    && inspection.globalTopologySupported
    && processAbsence?.complete === true
    && processAbsence.entries.every(entry =>
      entry.absent && entry.residentPids.length === 0);
  const allowedDispositions:
  Array<"acknowledge" | "reject" | "revise"> =
    readyForAcknowledgement
      ? ["acknowledge", "reject", "revise"]
      : ["reject", "revise"];
  const body = {
    format: "pi-workflow-proposal-receiver-verification-review" as const,
    formatVersion: PROPOSAL_VERIFICATION_FORMAT_VERSION,
    transitionId: state.reservation.transitionId,
    selectionId: normalizedSelection.selectionId,
    selectionRevision: normalizedSelection.revision,
    parentSelectionId: normalizedSelection.parentSelectionId,
    receiverSessionId: normalizedSelection.receiverSessionId,
    proposalObjectId: normalizedSelection.proposalObjectId,
    finalObject: {
      objectId: finalReceipt.objectId,
      receiptHash: finalReceipt.receiptHash,
      authorityHash: finalReceipt.authorityHash,
      readOnly: true as const,
    },
    policies: {
      handoffPolicyHash: state.reservation.policyHash,
      curationPolicyHash: PROPOSAL_CURATION_POLICY_HASH,
      projectionPolicyHash: PROPOSAL_PROJECTION_POLICY_HASH,
      verificationPolicyHash: PROPOSAL_VERIFICATION_POLICY_HASH,
      verificationProfileHash: verification.profileHash,
    },
    projectedDelta,
    artifactSelectionHashes: normalizedSelection.artifactSelections
      .map(entry => entry.selectionHash)
      .sort(),
    publisherEvidence: {
      manifestHash: manifest.manifestHash,
      publicationAttemptId: publication.publicationAttemptId,
      publicationReceiptHash: publication.receiptHash,
      publisherExecutableHash: publication.publisherExecutableHash,
      publisherProcessEvidenceHash: publication.processEvidenceHash,
      publisherAbsent: true as const,
      synchronized: true as const,
    },
    finalPolicy: {
      inspectionHash: inspection.inspectionHash,
      inspectorExecutableHash: inspection.inspectorExecutableHash,
      evidenceArtifactHash: inspection.evidenceArtifactHash,
      outcome: inspection.outcome,
      selectedStatesMatch: inspection.selectedStatesMatch,
      unselectedProposalStateAbsent:
        inspection.unselectedProposalStateAbsent,
      globalTopologySupported: inspection.globalTopologySupported,
    },
    verification,
    processAbsence,
    readyForAcknowledgement,
    allowedDispositions,
    proposalPathExposed: false as const,
    fileContentsIncluded: false as const,
  };
  const review = {
    ...body,
    reviewHash: stableHash({
      format: "pi-workflow-proposal-receiver-verification-review-hash",
      value: body,
    }),
  };
  if (
    Buffer.byteLength(stableJson(review), "utf8")
      > PROPOSAL_VERIFICATION_LIMITS.maximumReviewBytes
  ) {
    throw new TypeError("Proposal receiver verification review is too large");
  }
  return deepFreezeJson(
    review as unknown as JsonValue,
  ) as unknown as ProposalReceiverVerificationReview;
}

export function proposalVerificationResultFromBoundary(input: {
  plan: ProposalVerificationPlan;
  boundary: ProposalVerificationBoundaryEvidence;
}): Omit<
  ProposalVerificationResult,
  "format" | "formatVersion" | "verificationId" | "resultHash" | "checks"
> & {
  checks: Array<{
    name: string;
    outcome: "passed" | "failed" | "error";
    exitCode: number | null;
    evidenceArtifactHash: string;
  }>;
} {
  const boundary = normalizeProposalVerificationBoundary(
    input.boundary,
    input.plan,
  );
  const outcome = boundary.checks.some(check => check.outcome === "error")
    ? "error"
    : boundary.checks.some(check => check.outcome === "failed")
      ? "failed"
      : "passed";
  return {
    transitionId: input.plan.transitionId,
    selectionId: input.plan.selectionId,
    finalObjectId: input.plan.finalObjectId,
    finalObjectReceiptHash: input.plan.finalObjectReceiptHash,
    policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    profileHash: input.plan.profileBindingHash,
    cleanSource: boundary.cleanSource,
    verificationWritesDiscarded: true,
    outcome,
    checks: boundary.checks.map(check => ({
      name: check.name,
      outcome: check.outcome,
      exitCode: check.exitCode,
      evidenceArtifactHash: check.evidenceArtifactHash,
    })),
    startedAt: boundary.startedAt,
    completedAt: boundary.completedAt,
  };
}

function plannedChecks(
  profile: VerificationProfileSnapshot,
): ProposalVerificationPlannedCheck[] {
  const checks: ProposalVerificationPlannedCheck[] = [];
  for (const gate of ["tests", "diagnostics"] as const) {
    const configured = profile[gate];
    if (Array.isArray(configured)) {
      for (const command of configured) {
        checks.push(plannedCheck({
          name: `${gate}:${command.id}`,
          gate,
          commandId: command.id,
          notApplicable: null,
        }));
      }
    } else {
      checks.push(plannedCheck({
        name: `${gate}:not-applicable`,
        gate,
        commandId: null,
        notApplicable: configured.notApplicable,
      }));
    }
  }
  if (
    checks.length < 1
    || checks.length > PROPOSAL_VERIFICATION_LIMITS.maximumChecks
  ) {
    throw new TypeError("Proposal verification plan exceeds its check limit");
  }
  return checks;
}

function plannedCheck(
  input: Omit<ProposalVerificationPlannedCheck, "checkPlanHash">,
): ProposalVerificationPlannedCheck {
  const body = structuredClone(input);
  return {
    ...body,
    checkPlanHash: stableHash({
      format: "pi-workflow-proposal-verification-check-plan",
      value: body,
    }),
  };
}

function normalizeCheckExecution(
  input: unknown,
): ProposalVerificationCheckExecution {
  const value = record(input, "proposal verification check execution");
  exactKeys(value, [
    "name",
    "outcome",
    "exitCode",
    "evidenceArtifactHash",
    "unit",
    "startedAt",
    "completedAt",
    "executionHash",
  ], "proposal verification check execution");
  if (
    typeof value.name !== "string"
    || !SAFE_NAME.test(value.name)
    || !["passed", "failed", "error"].includes(String(value.outcome))
    || (
      value.exitCode !== null
      && (
        !Number.isSafeInteger(value.exitCode)
        || Number(value.exitCode) < 0
        || Number(value.exitCode) > 255
      )
    )
    || !HASH.test(String(value.evidenceArtifactHash))
    || (
      value.unit !== null
      && (
        typeof value.unit !== "string"
        || value.unit.length === 0
        || value.unit.length > 255
        || value.unit.includes("\0")
      )
    )
  ) {
    throw new TypeError("Proposal verification check execution is invalid");
  }
  isoChronology(
    value.startedAt,
    value.completedAt,
    "proposal verification check execution",
  );
  if (!HASH.test(String(value.executionHash))) {
    throw new TypeError("Proposal verification check execution hash is invalid");
  }
  const { executionHash, ...body } = value;
  if (
    executionHash !== stableHash({
      format: "pi-workflow-proposal-verification-check-execution-hash",
      value: body,
    })
  ) {
    throw new TypeError("Proposal verification check execution hash changed");
  }
  return deepFreezeJson(
    value as unknown as JsonValue,
  ) as unknown as ProposalVerificationCheckExecution;
}

function record(input: unknown, label: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError(`${label} must be an object`);
  }
  return structuredClone(input) as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const canonical = [...expected].sort();
  if (actual.length !== canonical.length
    || actual.some((key, index) => key !== canonical[index])) {
    throw new TypeError(`${label} has unknown or missing fields`);
  }
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort((left, right) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")));
}

function isoChronology(start: unknown, end: unknown, label: string): void {
  isoTime(start, `${label} start`);
  isoTime(end, `${label} end`);
  if (String(start) > String(end)) {
    throw new TypeError(`${label} ends before it starts`);
  }
}

function isoTime(value: unknown, label: string): void {
  if (
    typeof value !== "string"
    || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError(`${label} is invalid`);
  }
}

export function assertProposalVerificationSummary(
  value: string,
): string {
  if (
    typeof value !== "string"
    || value.length === 0
    || value.includes("\0")
    || scalarLength(value)
      > PROPOSAL_VERIFICATION_LIMITS.maximumSummaryScalars
  ) {
    throw new TypeError("Proposal verification disposition summary is invalid");
  }
  return value;
}

export function assertProposalVerificationIdentity(input: {
  transitionId: string;
  selectionId: string;
  finalObjectId: string;
}): void {
  if (
    !TRANSITION_ID.test(input.transitionId)
    || !SELECTION_ID.test(input.selectionId)
    || !OBJECT_ID.test(input.finalObjectId)
  ) {
    throw new TypeError("Proposal verification identity is invalid");
  }
}

export type { VerificationProfileDefinition };
