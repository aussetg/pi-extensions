import {
  canonicalJsonObject,
  deepFreezeJson,
} from "../definition/canonical-json.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import {
  PROPOSAL_PHYSICAL_POLICY_HASH,
  PROPOSAL_PROCESS_ROLES,
  PROPOSAL_STATE_RECORD_HASH_DOMAINS,
  assertProposalStatusTransition,
  createProposalFailure,
  createProposalRecoveryRecord,
  createProposalSettlement,
  createProposalStatusTransition,
  deriveProposalObjectBinding,
  isGitAuthorityProposalPath,
  normalizeProposalSettlementAttempt,
  normalizeProposalFailure,
  normalizeProposalFinalInspection,
  normalizeProposalObservedInventory,
  normalizeProposalPhysicalObjectBinding,
  normalizeProposalPhysicalObjectReceipt,
  normalizeProposalProcessAbsenceEvidence,
  normalizeProposalProtectedSet,
  normalizeProposalPublicationManifest,
  normalizeProposalPublicationReceipt,
  normalizeProposalSelection,
  normalizeProposalSettlement,
  normalizeProposalStatusTransition,
  normalizeProposalSettlementReservation,
  normalizeProposalVerificationResult,
} from "./settlement-contract.js";
import {
  PROPOSAL_FAILURE_CLASSES,
  PROPOSAL_SETTLEMENT_FORMAT_VERSION,
  PROPOSAL_SETTLEMENT_STATUSES,
  type AnyProposalSettlementCommand,
  type ProposalSettlementCommandAttempt,
  type ProposalSettlementCommandResult,
  type ProposalCommittedCommand,
  type ProposalFailureClass,
  type ProposalFailureRecord,
  type ProposalFinalInspection,
  type ProposalObservedChange,
  type ProposalPhysicalObjectBinding,
  type ProposalPhysicalObjectReceipt,
  type ProposalPhysicalObservation,
  type ProposalProcessAbsenceEvidence,
  type ProposalProtectedChange,
  type ProposalPublicationManifest,
  type ProposalPublicationReceipt,
  type ProposalRecoveryRecord,
  type ProposalSelectionObjectBindings,
  type ProposalSelection,
  type ProposalSettlementReservation,
  type ProposalSettlementState,
  type ProposalSettlementStatus,
  type ProposalVerificationResult,
} from "./settlement-types.js";
import { createFixedProposalSelection } from "./selection-policy.js";

const STATE_LIMITS = Object.freeze({
  maxBytes: 96 * 1024 * 1024,
  maxDepth: 20,
  maxNodes: 1_500_000,
  maxStringScalars: 65_536,
});
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const COMMAND_ID = /^command_[a-f0-9]{32}$/u;
const ATTEMPT_ID = /^attempt_[a-f0-9]{32}$/u;

/**
 * A reduction never mutates its input. Rejected deliveries append only audit
 * evidence; they leave the semantic revision and lifecycle facts unchanged.
 */
export interface ProposalSettlementReduction {
  state: ProposalSettlementState;
  attempt: ProposalSettlementCommandResult;
  replayedAttempt: boolean;
}

class ProposalReducerRejection extends Error {
  constructor(
    readonly failureClass: ProposalFailureClass,
    message: string,
  ) {
    super(message);
    this.name = "ProposalReducerRejection";
  }
}

export function createProposalSettlementState(
  input: ProposalSettlementReservation,
): ProposalSettlementState {
  const reservation = normalizeProposalSettlementReservation(input);
  if (reservation.policyHash !== PROPOSAL_PHYSICAL_POLICY_HASH) {
    throw new TypeError("Proposal reservation uses another policy");
  }
  const initial = createProposalStatusTransition({
    transitionId: reservation.transitionId,
    from: null,
    to: "preparing",
    causeId: reservation.reservationHash,
    semanticRevision: 0,
    transitionedAt: reservation.reservedAt,
  });
  return sealState({
    format: "pi-workflow-proposal-settlement-state",
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    reservation,
    status: "preparing",
    revision: 0,
    transitions: [initial],
    objectReceipts: [],
    inventory: null,
    protectedSet: null,
    selection: null,
    selectionObjects: null,
    publicationManifests: [],
    publicationReceipts: [],
    finalInspections: [],
    verifications: [],
    processAbsenceEvidence: [],
    failures: [],
    settlement: null,
    committedCommands: [],
    attempts: [],
  });
}

export function reduceProposalSettlement(
  inputState: ProposalSettlementState,
  inputAttempt: ProposalSettlementCommandAttempt,
): ProposalSettlementReduction {
  const state = normalizeProposalSettlementState(inputState);
  const delivery = normalizeProposalSettlementAttempt(inputAttempt);
  const command = delivery.command;

  const replayed = state.attempts.find(
    attempt => attempt.attemptId === delivery.attemptId,
  );
  if (replayed) {
    if (
      replayed.commandId !== command.commandId
      || replayed.commandHash !== command.commandHash
      || replayed.recordedAt !== delivery.attemptedAt
    ) {
      throw new TypeError(
        `Proposal attempt ${delivery.attemptId} changed identity`,
      );
    }
    return { state, attempt: replayed, replayedAttempt: true };
  }

  const priorAttempt = state.attempts.find(
    attempt => attempt.commandId === command.commandId,
  );
  const committed = state.committedCommands.find(
    entry => entry.commandId === command.commandId,
  );
  if (
    priorAttempt
    && priorAttempt.commandHash !== command.commandHash
    || committed
    && committed.commandHash !== command.commandHash
  ) {
    return rejectAttempt(
      state,
      delivery,
      "duplicate-delivery-conflict",
      "A proposal command id was reused with different content",
    );
  }
  if (committed) {
    const result = createAttemptResult({
      delivery,
      observedRevision: state.revision,
      resultRevision: state.revision,
      outcome: "duplicate",
      failureClass: null,
      status: state.status,
    });
    return {
      state: sealState({
        ...stateBody(state),
        revision: state.revision,
        attempts: [...state.attempts, result],
      }),
      attempt: result,
      replayedAttempt: false,
    };
  }
  if (command.transitionId !== state.reservation.transitionId) {
    return rejectAttempt(
      state,
      delivery,
      "evidence-mismatch",
      "Proposal command belongs to another transition",
    );
  }
  if (
    command.policyHash !== state.reservation.policyHash
    || command.policyHash !== PROPOSAL_PHYSICAL_POLICY_HASH
  ) {
    return rejectAttempt(
      state,
      delivery,
      "policy-mismatch",
      "Proposal command uses another policy",
    );
  }
  if (command.expectedRevision !== state.revision) {
    return rejectAttempt(
      state,
      delivery,
      "stale-revision",
      `Proposal command expected revision ${command.expectedRevision}, not ${state.revision}`,
    );
  }

  try {
    const nextRevision = state.revision + 1;
    const applied = applyCommand(state, command, delivery, nextRevision);
    const result = createAttemptResult({
      delivery,
      observedRevision: state.revision,
      resultRevision: nextRevision,
      outcome: "applied",
      failureClass: null,
      status: applied.status,
    });
    const next = sealState({
      ...applied,
      revision: nextRevision,
      committedCommands: [
        ...state.committedCommands,
        {
          commandId: command.commandId,
          commandHash: command.commandHash,
          resultRevision: nextRevision,
        },
      ],
      attempts: [...state.attempts, result],
    });
    if (next.status === "accepted") assertAcceptedProposalState(next);
    return { state: next, attempt: result, replayedAttempt: false };
  } catch (error) {
    if (error instanceof ProposalReducerRejection) {
      return rejectAttempt(
        state,
        delivery,
        error.failureClass,
        error.message,
      );
    }
    if (error instanceof TypeError) {
      return rejectAttempt(
        state,
        delivery,
        "evidence-mismatch",
        error.message,
      );
    }
    throw error;
  }
}

function applyCommand(
  state: ProposalSettlementState,
  command: AnyProposalSettlementCommand,
  delivery: ProposalSettlementCommandAttempt,
  nextRevision: number,
): Omit<ProposalSettlementState, "stateHash" | "revision"> {
  if (state.status === "accepted" || state.status === "rejected") {
    reject("invalid-transition", `Proposal transition is already ${state.status}`);
  }
  const body = stateBody(state);
  switch (command.kind) {
    case "record-object":
      return recordObject(
        body,
        command.payload.receipt as ProposalPhysicalObjectReceipt,
        command,
        nextRevision,
      );
    case "record-inventory":
      return recordInventory(
        body,
        command.payload.inventory,
        command.payload.protectedSet,
        command,
        nextRevision,
      );
    case "record-publication":
      return recordPublication(
        body,
        command.payload.manifest as ProposalPublicationManifest,
        command.payload.receipt as ProposalPublicationReceipt,
      );
    case "record-final-inspection":
      return recordFinalInspection(
        body,
        command.payload.inspection as ProposalFinalInspection,
      );
    case "record-verification":
      return recordVerification(
        body,
        command.payload.verification as ProposalVerificationResult,
      );
    case "record-process-absence":
      return recordProcessAbsence(
        body,
        command.payload.evidence as ProposalProcessAbsenceEvidence,
      );
    case "mark-physical-ready":
      return markPhysicalReady(body, command, nextRevision);
    case "settle":
      return settle(
        body,
        command.payload.settledAt as string,
        command,
        nextRevision,
      );
    case "reject":
      return rejectTransition(
        body,
        command.payload.failure as ProposalFailureRecord,
        command,
        delivery,
        nextRevision,
      );
  }
}

function recordObject(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
  input: ProposalPhysicalObjectReceipt,
  command: AnyProposalSettlementCommand,
  nextRevision: number,
): Omit<ProposalSettlementState, "stateHash" | "revision"> {
  const binding = allBindings(state).find(
    entry => entry.objectId === input.objectId,
  );
  if (!binding) {
    reject("orphaned-physical-object", "Object receipt has no reservation");
  }
  const receipt = normalizeProposalPhysicalObjectReceipt(input, binding);
  if (state.objectReceipts.some(entry => entry.objectId === receipt.objectId)) {
    reject("duplicate-delivery-conflict", "Object receipt already exists");
  }
  if (receipt.role === "W") {
    requireStatus(state.status, ["preparing"], "writable object receipt");
  } else if (receipt.role === "P") {
    requireStatus(state.status, ["preparing"], "proposal object receipt");
    const updated = {
      ...state,
      objectReceipts: [...state.objectReceipts, receipt],
    };
    return transitionStatus(
      updated,
      "proposal-ready",
      command,
      nextRevision,
    );
  } else {
    requireStatus(state.status, ["projecting"], `${receipt.role} object receipt`);
    const current = currentSelectionObjects(state);
    if (
      !current
      || ![current.curatedObject.objectId, current.finalObject.objectId]
        .includes(receipt.objectId)
    ) {
      reject("stale-selection", "Object receipt belongs to a stale selection");
    }
    if (
      receipt.role === "F"
      && !currentPublication(state)
    ) {
      reject("publisher-failure", "F cannot precede publication");
    }
  }
  return {
    ...state,
    objectReceipts: [...state.objectReceipts, receipt],
  };
}

function recordInventory(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
  inventoryInput: unknown,
  protectedInput: unknown,
  command: AnyProposalSettlementCommand,
  nextRevision: number,
): Omit<ProposalSettlementState, "stateHash" | "revision"> {
  requireStatus(state.status, ["proposal-ready"], "observed inventory");
  if (state.inventory || state.protectedSet) {
    reject("duplicate-delivery-conflict", "Proposal inventory already exists");
  }
  if (!receiptFor(state, state.reservation.proposalObject.objectId)) {
    reject("incomplete-inventory", "Proposal object has no physical receipt");
  }
  const inventory = normalizeProposalObservedInventory(inventoryInput);
  const protectedSet = normalizeProposalProtectedSet(
    protectedInput,
    inventory,
  );
  if (
    inventory.transitionId !== state.reservation.transitionId
    || inventory.sourceObjectId !== state.reservation.source.objectId
    || inventory.proposalObjectId
      !== state.reservation.proposalObject.objectId
  ) {
    reject("evidence-mismatch", "Observed inventory lineage changed");
  }
  validateMechanicalProtection(inventory.entries, protectedSet.entries);
  const protectedIds = new Set(
    protectedSet.entries.map(entry => entry.changeId),
  );
  const selectedUnsupported = inventory.entries.some(
    entry => !protectedIds.has(entry.changeId)
      && entry.after.kind === "unsupported",
  );
  if (selectedUnsupported) {
    reject(
      "unsupported-selected-state",
      "Fixed selection includes unsupported proposal state",
    );
  }
  const selection = createFixedProposalSelection({
    inventory,
    protectedSet,
    createdAt: command.issuedAt,
  });
  const curatedObject = deriveProposalObjectBinding({
    transitionId: state.reservation.transitionId,
    role: "C",
    selectionId: selection.selectionId,
    sourceObjectId: state.reservation.source.objectId,
    policyHash: state.reservation.policyHash,
  });
  const finalObject = deriveProposalObjectBinding({
    transitionId: state.reservation.transitionId,
    role: "F",
    selectionId: selection.selectionId,
    sourceObjectId: curatedObject.objectId,
    policyHash: state.reservation.policyHash,
  });
  return transitionStatus({
    ...state,
    inventory,
    protectedSet,
    selection,
    selectionObjects: {
      selectionId: selection.selectionId,
      curatedObject,
      finalObject,
    },
  }, "projecting", command, nextRevision);
}

function recordPublication(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
  manifestInput: ProposalPublicationManifest,
  receiptInput: ProposalPublicationReceipt,
): Omit<ProposalSettlementState, "stateHash" | "revision"> {
  requireStatus(state.status, ["projecting"], "proposal publication");
  const selection = requiredCurrentSelection(state);
  const objects = requiredCurrentSelectionObjects(state);
  if (!state.inventory || !state.protectedSet) {
    reject("incomplete-inventory", "Publication requires complete O/H");
  }
  const curatedReceipt = receiptFor(state, objects.curatedObject.objectId);
  if (!curatedReceipt || curatedReceipt.role !== "C") {
    reject("publisher-failure", "Curated snapshot C is not receipted");
  }
  if (currentPublication(state)) {
    reject("duplicate-delivery-conflict", "Selection is already published");
  }
  const manifest = normalizeProposalPublicationManifest(manifestInput, {
    selection,
    inventory: state.inventory,
    protectedSet: state.protectedSet,
    curatedObject: objects.curatedObject,
    finalObject: objects.finalObject,
  });
  if (
    manifest.policyHash !== state.reservation.policyHash
    || manifest.sourceObjectId !== state.reservation.source.objectId
  ) {
    reject("policy-mismatch", "Publication manifest uses another policy or Q");
  }
  const receipt = normalizeProposalPublicationReceipt(receiptInput, manifest);
  if (receipt.curatedAuthorityHash !== curatedReceipt.authorityHash) {
    reject("publisher-failure", "Publisher receipt names another C authority");
  }
  if (manifest.createdAt > receipt.completedAt) {
    reject("publisher-failure", "Publication completed before its manifest");
  }
  return {
    ...state,
    publicationManifests: [...state.publicationManifests, manifest],
    publicationReceipts: [...state.publicationReceipts, receipt],
  };
}

function recordFinalInspection(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
  input: ProposalFinalInspection,
): Omit<ProposalSettlementState, "stateHash" | "revision"> {
  requireStatus(state.status, ["projecting"], "final inspection");
  const selection = requiredCurrentSelection(state);
  const objects = requiredCurrentSelectionObjects(state);
  const publication = requiredCurrentPublication(state);
  const finalReceipt = receiptFor(state, objects.finalObject.objectId);
  if (!finalReceipt || finalReceipt.role !== "F" || !finalReceipt.readOnly) {
    reject("final-policy-failure", "Final F is not exact and immutable");
  }
  if (currentFinalInspection(state)) {
    reject("duplicate-delivery-conflict", "Selection is already inspected");
  }
  const inspection = normalizeProposalFinalInspection(input);
  if (
    inspection.transitionId !== state.reservation.transitionId
    || inspection.selectionId !== selection.selectionId
    || inspection.finalObjectId !== objects.finalObject.objectId
    || inspection.finalObjectReceiptHash !== finalReceipt.receiptHash
    || inspection.manifestHash !== publication.manifest.manifestHash
    || inspection.publicationReceiptHash !== publication.receipt.receiptHash
    || inspection.policyHash !== state.reservation.policyHash
  ) {
    reject("evidence-mismatch", "Final inspection binding changed");
  }
  return {
    ...state,
    finalInspections: [...state.finalInspections, inspection],
  };
}

function recordVerification(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
  input: ProposalVerificationResult,
): Omit<ProposalSettlementState, "stateHash" | "revision"> {
  requireStatus(state.status, ["projecting"], "clean verification");
  const selection = requiredCurrentSelection(state);
  const objects = requiredCurrentSelectionObjects(state);
  const finalReceipt = receiptFor(state, objects.finalObject.objectId);
  if (!finalReceipt || !finalReceipt.readOnly) {
    reject("verification-failure", "Verification F is not immutable");
  }
  if (currentVerification(state)) {
    reject("duplicate-delivery-conflict", "Selection is already verified");
  }
  const verification = normalizeProposalVerificationResult(input);
  if (
    verification.transitionId !== state.reservation.transitionId
    || verification.selectionId !== selection.selectionId
    || verification.finalObjectId !== objects.finalObject.objectId
    || verification.finalObjectReceiptHash !== finalReceipt.receiptHash
    || verification.policyHash !== state.reservation.policyHash
  ) {
    reject("evidence-mismatch", "Verification binding changed");
  }
  return {
    ...state,
    verifications: [...state.verifications, verification],
  };
}

function recordProcessAbsence(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
  input: ProposalProcessAbsenceEvidence,
): Omit<ProposalSettlementState, "stateHash" | "revision"> {
  requireStatus(state.status, ["projecting"], "process-absence evidence");
  const selection = requiredCurrentSelection(state);
  const objects = requiredCurrentSelectionObjects(state);
  if (currentProcessAbsence(state)) {
    reject(
      "duplicate-delivery-conflict",
      "Selection already has process-absence evidence",
    );
  }
  const evidence = normalizeProposalProcessAbsenceEvidence(input);
  if (
    evidence.transitionId !== state.reservation.transitionId
    || evidence.selectionId !== selection.selectionId
    || evidence.finalObjectId !== objects.finalObject.objectId
  ) {
    reject("evidence-mismatch", "Process-absence binding changed");
  }
  return {
    ...state,
    processAbsenceEvidence: [...state.processAbsenceEvidence, evidence],
  };
}

function markPhysicalReady(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
  command: AnyProposalSettlementCommand,
  nextRevision: number,
): Omit<ProposalSettlementState, "stateHash" | "revision"> {
  requireStatus(state.status, ["projecting"], "physical-ready transition");
  assertCurrentPhysicalEvidence(state);
  return transitionStatus(state, "physical-ready", command, nextRevision);
}

function settle(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
  settledAt: string,
  command: AnyProposalSettlementCommand,
  nextRevision: number,
): Omit<ProposalSettlementState, "stateHash" | "revision"> {
  requireStatus(state.status, ["physical-ready"], "proposal settlement");
  if (state.settlement) {
    reject("duplicate-delivery-conflict", "Proposal is already settled");
  }
  assertCurrentPhysicalEvidence(state);
  const selection = requiredCurrentSelection(state);
  const finalReceipt = requiredFinalReceipt(state);
  const publication = requiredCurrentPublication(state);
  const inspection = requiredPassingInspection(state);
  const verification = requiredPassingVerification(state);
  const processAbsence = requiredCompleteProcessAbsence(state);
  if (!state.inventory || !state.protectedSet) {
    reject("incomplete-inventory", "Settlement lacks O, I, or H");
  }
  const settlement = createProposalSettlement({
    transitionId: state.reservation.transitionId,
    projectId: state.reservation.projectId,
    priorAcceptedObjectId: state.reservation.source.objectId,
    acceptedObjectId: finalReceipt.objectId,
    acceptedObjectReceiptHash: finalReceipt.receiptHash,
    inventoryHash: state.inventory.inventoryHash,
    protectedSetHash: state.protectedSet.protectedSetHash,
    selectionId: selection.selectionId,
    manifestHash: publication.manifest.manifestHash,
    publicationReceiptHash: publication.receipt.receiptHash,
    finalInspectionHash: inspection.inspectionHash,
    verificationResultHash: verification.resultHash,
    processAbsenceHash: processAbsence.processAbsenceHash,
    policyHash: state.reservation.policyHash,
    settledAt,
  });
  return transitionStatus(
    { ...state, settlement },
    "accepted",
    command,
    nextRevision,
  );
}

function rejectTransition(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
  input: ProposalFailureRecord,
  command: AnyProposalSettlementCommand,
  delivery: ProposalSettlementCommandAttempt,
  nextRevision: number,
): Omit<ProposalSettlementState, "stateHash" | "revision"> {
  const failure = normalizeProposalFailure(input);
  if (
    failure.transitionId !== state.reservation.transitionId
    || failure.attemptId !== delivery.attemptId
  ) {
    reject("evidence-mismatch", "Rejection failure identity changed");
  }
  if (state.failures.some(entry => entry.failureId === failure.failureId)) {
    reject("duplicate-delivery-conflict", "Proposal failure already exists");
  }
  return transitionStatus(
    { ...state, failures: [...state.failures, failure] },
    "rejected",
    command,
    nextRevision,
  );
}

function assertCurrentPhysicalEvidence(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
): void {
  requiredCurrentSelection(state);
  requiredCurrentSelectionObjects(state);
  requiredCurrentPublication(state);
  requiredFinalReceipt(state);
  requiredPassingInspection(state);
  requiredPassingVerification(state);
  requiredCompleteProcessAbsence(state);
}

function requiredFinalReceipt(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
): ProposalPhysicalObjectReceipt {
  const objects = requiredCurrentSelectionObjects(state);
  const receipt = receiptFor(state, objects.finalObject.objectId);
  if (!receipt || receipt.role !== "F" || !receipt.readOnly) {
    reject("final-policy-failure", "Exact immutable F is missing");
  }
  return receipt;
}

function requiredPassingInspection(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
): ProposalFinalInspection {
  const inspection = currentFinalInspection(state);
  if (
    !inspection
    || inspection.outcome !== "passed"
    || !inspection.selectedStatesMatch
    || !inspection.unselectedProposalStateAbsent
    || !inspection.globalTopologySupported
  ) {
    reject("final-policy-failure", "Final inspection has not passed");
  }
  return inspection;
}

function requiredPassingVerification(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
): ProposalVerificationResult {
  const verification = currentVerification(state);
  if (!verification || verification.outcome !== "passed") {
    reject("verification-failure", "Clean verification has not passed");
  }
  return verification;
}

function requiredCompleteProcessAbsence(
  state: Omit<ProposalSettlementState, "stateHash" | "revision">,
): ProposalProcessAbsenceEvidence {
  const evidence = currentProcessAbsence(state);
  if (
    !evidence
    || !evidence.complete
    || evidence.entries.length !== PROPOSAL_PROCESS_ROLES.length
    || evidence.entries.some(entry =>
      !entry.absent || entry.residentPids.length !== 0)
  ) {
    reject(
      "process-absence-failure",
      "Complete process-absence evidence is missing",
    );
  }
  return evidence;
}

function validateMechanicalProtection(
  changes: readonly ProposalObservedChange[],
  protectedChanges: readonly ProposalProtectedChange[],
): void {
  const protectedById = new Map(
    protectedChanges.map(entry => [entry.changeId, entry]),
  );
  for (const change of changes) {
    const required = requiredProtectionReasons(change);
    const actual = protectedById.get(change.changeId);
    if (required.length === 0) {
      continue;
    }
    if (
      !actual
      || required.some(reason => !actual.reasons.includes(reason))
    ) {
      reject(
        "incomplete-inventory",
        `Mechanically protected change ${change.path} is absent from H`,
      );
    }
  }
}

function requiredProtectionReasons(
  change: ProposalObservedChange,
): ProposalProtectedChange["reasons"] {
  const reasons = new Set<ProposalProtectedChange["reasons"][number]>();
  if (isGitAuthorityProposalPath(change.path)) {
    reasons.add("private-git-state");
  }
  for (const state of [change.before, change.after]) {
    if (state.kind === "unsupported") reasons.add("unsupported-type");
    if (
      (state.kind === "file" || state.kind === "symlink")
      && state.linkCount !== 1
    ) {
      reasons.add("hard-link");
    }
    if ("mode" in state && (state.mode & 0o7000) !== 0) {
      reasons.add("unsupported-mode");
    }
    if (state.kind === "file" && state.sparse) {
      reasons.add("unsupported-inode-property");
    }
  }
  return [...reasons].sort();
}

function transitionStatus<T extends Omit<
  ProposalSettlementState,
  "stateHash" | "revision"
>>(
  state: T,
  to: ProposalSettlementStatus,
  command: AnyProposalSettlementCommand,
  nextRevision: number,
): T {
  if (state.status === to) return state;
  assertProposalStatusTransition(state.status, to);
  const transition = createProposalStatusTransition({
    transitionId: state.reservation.transitionId,
    from: state.status,
    to,
    causeId: command.commandId,
    semanticRevision: nextRevision,
    transitionedAt: command.issuedAt,
  });
  return {
    ...state,
    status: to,
    transitions: [...state.transitions, transition],
  };
}

function requireStatus(
  status: ProposalSettlementStatus,
  expected: readonly ProposalSettlementStatus[],
  operation: string,
): void {
  if (!expected.includes(status)) {
    reject(
      "invalid-transition",
      `Cannot perform ${operation} while proposal is ${status}`,
    );
  }
}

function reject(
  failureClass: ProposalFailureClass,
  message: string,
): never {
  throw new ProposalReducerRejection(failureClass, message);
}

function currentSelection(
  state: Pick<ProposalSettlementState, "selection">,
): ProposalSelection | undefined {
  return state.selection ?? undefined;
}

function requiredCurrentSelection(
  state: Pick<ProposalSettlementState, "selection">,
): ProposalSelection {
  const selection = currentSelection(state);
  if (!selection) reject("stale-selection", "Proposal has no current selection");
  return selection;
}

function currentSelectionObjects(
  state: Pick<ProposalSettlementState, "selectionObjects" | "selection">,
): ProposalSelectionObjectBindings | undefined {
  const selection = currentSelection(state);
  return selection && state.selectionObjects?.selectionId
      === selection.selectionId
    ? state.selectionObjects
    : undefined;
}

function requiredCurrentSelectionObjects(
  state: Pick<ProposalSettlementState, "selectionObjects" | "selection">,
): ProposalSelectionObjectBindings {
  const objects = currentSelectionObjects(state);
  if (!objects) {
    reject("stale-selection", "Current selection has no reserved C/F");
  }
  return objects;
}

function currentPublication(
  state: Pick<
    ProposalSettlementState,
    "selection" | "publicationManifests" | "publicationReceipts"
  >,
): { manifest: ProposalPublicationManifest; receipt: ProposalPublicationReceipt } | undefined {
  const selection = currentSelection(state);
  if (!selection) return undefined;
  const manifest = state.publicationManifests.find(
    entry => entry.selectionId === selection.selectionId,
  );
  if (!manifest) return undefined;
  const receipt = state.publicationReceipts.find(
    entry => entry.manifestHash === manifest.manifestHash,
  );
  return receipt ? { manifest, receipt } : undefined;
}

function requiredCurrentPublication(
  state: Pick<
    ProposalSettlementState,
    "selection" | "publicationManifests" | "publicationReceipts"
  >,
): { manifest: ProposalPublicationManifest; receipt: ProposalPublicationReceipt } {
  const publication = currentPublication(state);
  if (!publication) {
    reject("publisher-failure", "Current selection has no publication receipt");
  }
  return publication;
}

function currentFinalInspection(
  state: Pick<ProposalSettlementState, "selection" | "finalInspections">,
): ProposalFinalInspection | undefined {
  const selection = currentSelection(state);
  return selection
    ? state.finalInspections.find(
        entry => entry.selectionId === selection.selectionId,
      )
    : undefined;
}

function currentVerification(
  state: Pick<ProposalSettlementState, "selection" | "verifications">,
): ProposalVerificationResult | undefined {
  const selection = currentSelection(state);
  return selection
    ? state.verifications.find(
        entry => entry.selectionId === selection.selectionId,
      )
    : undefined;
}

function currentProcessAbsence(
  state: Pick<
    ProposalSettlementState,
    "selection" | "processAbsenceEvidence"
  >,
): ProposalProcessAbsenceEvidence | undefined {
  const selection = currentSelection(state);
  return selection
    ? state.processAbsenceEvidence.find(
        entry => entry.selectionId === selection.selectionId,
      )
    : undefined;
}

function receiptFor(
  state: Pick<ProposalSettlementState, "objectReceipts">,
  objectId: string,
): ProposalPhysicalObjectReceipt | undefined {
  return state.objectReceipts.find(entry => entry.objectId === objectId);
}

function allBindings(
  state: Pick<
    ProposalSettlementState,
    "reservation" | "selectionObjects"
  >,
): ProposalPhysicalObjectBinding[] {
  return [
    state.reservation.writableObject,
    state.reservation.proposalObject,
    ...(state.selectionObjects
      ? [
          state.selectionObjects.curatedObject,
          state.selectionObjects.finalObject,
        ]
      : []),
  ];
}

function rejectAttempt(
  state: ProposalSettlementState,
  delivery: ProposalSettlementCommandAttempt,
  failureClass: ProposalFailureClass,
  summary: string,
): ProposalSettlementReduction {
  const result = createAttemptResult({
    delivery,
    observedRevision: state.revision,
    resultRevision: state.revision,
    outcome: "rejected",
    failureClass,
    status: state.status,
  });
  const failure = createProposalFailure({
    transitionId: state.reservation.transitionId,
    attemptId: delivery.attemptId,
    failureClass,
    retryable: retryableFailure(failureClass),
    summary,
    details: {
      commandId: delivery.command.commandId,
      commandHash: delivery.command.commandHash,
      expectedRevision: delivery.command.expectedRevision,
      observedRevision: state.revision,
      status: state.status,
    },
    occurredAt: delivery.attemptedAt,
  });
  const next = sealState({
    ...stateBody(state),
    revision: state.revision,
    failures: [...state.failures, failure],
    attempts: [...state.attempts, result],
  });
  return { state: next, attempt: result, replayedAttempt: false };
}

function retryableFailure(failureClass: ProposalFailureClass): boolean {
  return [
    "incomplete-inventory",
    "publisher-failure",
    "verification-failure",
    "stale-revision",
    "stale-selection",
    "unresolved-physical-work",
    "settlement-failure",
  ].includes(failureClass);
}

function createAttemptResult(input: {
  delivery: ProposalSettlementCommandAttempt;
  observedRevision: number;
  resultRevision: number;
  outcome: ProposalSettlementCommandResult["outcome"];
  failureClass: ProposalFailureClass | null;
  status: ProposalSettlementStatus;
}): ProposalSettlementCommandResult {
  const body = {
    format: "pi-workflow-proposal-settlement-command-result" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    attemptId: input.delivery.attemptId,
    commandId: input.delivery.command.commandId,
    commandHash: input.delivery.command.commandHash,
    observedRevision: input.observedRevision,
    resultRevision: input.resultRevision,
    outcome: input.outcome,
    failureClass: input.failureClass,
    status: input.status,
    recordedAt: input.delivery.attemptedAt,
  };
  return deepFreezeJson({
    ...body,
    resultHash: stateRecordHash("command-attempt-result", body),
  } as unknown as JsonValue) as unknown as ProposalSettlementCommandResult;
}

function stateBody(
  state: ProposalSettlementState,
): Omit<ProposalSettlementState, "stateHash" | "revision"> {
  const { stateHash: _stateHash, revision: _revision, ...body } = state;
  return structuredClone(body);
}

function sealState(
  input: Omit<ProposalSettlementState, "stateHash">,
): ProposalSettlementState {
  const body = canonicalJsonObject(input, STATE_LIMITS);
  return deepFreezeJson({
    ...body,
    stateHash: stateRecordHash("transition-state", body),
  }) as unknown as ProposalSettlementState;
}

export function normalizeProposalSettlementState(
  input: unknown,
): ProposalSettlementState {
  const value = canonicalJsonObject(input, STATE_LIMITS);
  exactKeys(value, [
    "format", "formatVersion", "reservation", "status", "revision",
    "transitions", "objectReceipts", "inventory", "protectedSet", "selection",
    "selectionObjects", "publicationManifests",
    "publicationReceipts", "finalInspections", "verifications",
    "processAbsenceEvidence", "failures", "settlement", "committedCommands",
    "attempts", "stateHash",
  ], "proposal transition state");
  if (
    value.format !== "pi-workflow-proposal-settlement-state"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal state machine uses another format");
  }
  const reservation = normalizeProposalSettlementReservation(value.reservation);
  if (reservation.policyHash !== PROPOSAL_PHYSICAL_POLICY_HASH) {
    throw new TypeError("Proposal state machine uses another policy");
  }
  if (!isStatus(value.status)) {
    throw new TypeError("Invalid proposal state-machine status");
  }
  assertNonNegativeInteger(value.revision, "proposal semantic revision");
  const transitions = normalizeArray(
    value.transitions,
    "proposal status transitions",
    normalizeProposalStatusTransition,
  );
  if (transitions.length === 0) {
    throw new TypeError("Proposal state has no initial transition");
  }
  let status: ProposalSettlementStatus | null = null;
  let priorRevision = -1;
  for (const transition of transitions) {
    if (
      transition.transitionId !== reservation.transitionId
      || transition.from !== status
      || transition.semanticRevision <= priorRevision
    ) {
      throw new TypeError("Proposal status transition chain is invalid");
    }
    status = transition.to;
    priorRevision = transition.semanticRevision;
  }
  if (status !== value.status) {
    throw new TypeError("Proposal status differs from transition history");
  }
  const selectionObjects = normalizeSelectionObjectBindings(
    value.selectionObjects,
    reservation,
  );
  const bindings = [
    reservation.writableObject,
    reservation.proposalObject,
    ...(selectionObjects
      ? [selectionObjects.curatedObject, selectionObjects.finalObject]
      : []),
  ];
  const bindingById = new Map(bindings.map(entry => [entry.objectId, entry]));
  const objectReceipts = normalizeArray(
    value.objectReceipts,
    "proposal object receipts",
    receipt => {
      const unbound = normalizeProposalPhysicalObjectReceipt(receipt);
      const binding = bindingById.get(unbound.objectId);
      if (!binding) {
        throw new TypeError("Proposal state contains an orphaned object receipt");
      }
      return normalizeProposalPhysicalObjectReceipt(unbound, binding);
    },
  );
  assertUnique(objectReceipts, entry => entry.objectId, "proposal object receipts");

  const inventory = value.inventory === null
    ? null
    : normalizeProposalObservedInventory(value.inventory);
  const protectedSet = value.protectedSet === null
    ? null
    : normalizeProposalProtectedSet(value.protectedSet, inventory ?? undefined);
  if ((inventory === null) !== (protectedSet === null)) {
    throw new TypeError("Proposal O and H must commit together");
  }
  const selection = value.selection === null
    ? null
    : normalizeProposalSelection(
        value.selection,
        inventory && protectedSet ? { inventory, protectedSet } : undefined,
      );
  if (
    Boolean(inventory) !== Boolean(selection)
    || Boolean(selectionObjects) !== Boolean(selection)
    || selection
      && selectionObjects?.selectionId !== selection.selectionId
  ) {
    throw new TypeError("Proposal fixed selection authority is inconsistent");
  }
  const publicationManifests = normalizeArray(
    value.publicationManifests,
    "proposal publication manifests",
    normalizeProposalPublicationManifest,
  );
  const publicationReceipts = normalizeArray(
    value.publicationReceipts,
    "proposal publication receipts",
    normalizeProposalPublicationReceipt,
  );
  const finalInspections = normalizeArray(
    value.finalInspections,
    "proposal final inspections",
    normalizeProposalFinalInspection,
  );
  const verifications = normalizeArray(
    value.verifications,
    "proposal verifications",
    normalizeProposalVerificationResult,
  );
  const processAbsenceEvidence = normalizeArray(
    value.processAbsenceEvidence,
    "proposal process-absence evidence",
    normalizeProposalProcessAbsenceEvidence,
  );
  const failures = normalizeArray(
    value.failures,
    "proposal failures",
    normalizeProposalFailure,
  );
  assertUnique(failures, entry => entry.failureId, "proposal failures");
  const settlement = value.settlement === null
    ? null
    : normalizeProposalSettlement(value.settlement);
  const committedCommands = normalizeCommittedCommands(value.committedCommands);
  const attempts = normalizeAttemptResults(value.attempts);
  assertUnique(
    committedCommands,
    entry => entry.commandId,
    "proposal committed commands",
  );
  assertUnique(attempts, entry => entry.attemptId, "proposal command attempts");
  if (value.revision !== committedCommands.length) {
    throw new TypeError("Proposal revision differs from committed commands");
  }
  for (const command of committedCommands) {
    const result = attempts.find(
      attempt =>
        attempt.commandId === command.commandId
        && attempt.outcome === "applied",
    );
    if (
      !result
      || result.commandHash !== command.commandHash
      || result.resultRevision !== command.resultRevision
    ) {
      throw new TypeError("Committed proposal command has no applied attempt");
    }
  }
  const { stateHash, ...body } = value;
  assertHash(stateHash, "proposal state hash");
  if (stateHash !== stateRecordHash("transition-state", body)) {
    throw new TypeError("Proposal state hash changed");
  }
  const result = deepFreezeJson({
    ...value,
    reservation,
    transitions,
    objectReceipts,
    inventory,
    protectedSet,
    selection,
    selectionObjects,
    publicationManifests,
    publicationReceipts,
    finalInspections,
    verifications,
    processAbsenceEvidence,
    failures,
    settlement,
    committedCommands,
    attempts,
  } as unknown as JsonValue) as unknown as ProposalSettlementState;
  if (result.status === "accepted") assertAcceptedProposalState(result);
  if ((result.status === "accepted") !== Boolean(result.settlement)) {
    throw new TypeError("Proposal accepted status and settlement differ");
  }
  return result;
}

export function assertAcceptedProposalState(
  state: ProposalSettlementState,
): void {
  if (state.status !== "accepted") {
    throw new TypeError("Proposal transition is not accepted");
  }
  const settlement = state.settlement;
  if (!settlement) throw new TypeError("Accepted proposal has no settlement");
  assertCurrentPhysicalEvidence(stateBody(state));
  const selection = requiredCurrentSelection(state);
  const finalReceipt = requiredFinalReceipt(stateBody(state));
  const publication = requiredCurrentPublication(state);
  const inspection = requiredPassingInspection(state);
  const verification = requiredPassingVerification(state);
  const processAbsence = requiredCompleteProcessAbsence(state);
  if (
    settlement.transitionId !== state.reservation.transitionId
    || settlement.projectId !== state.reservation.projectId
    || settlement.priorAcceptedObjectId !== state.reservation.source.objectId
    || settlement.acceptedObjectId !== finalReceipt.objectId
    || settlement.acceptedObjectReceiptHash !== finalReceipt.receiptHash
    || settlement.selectionId !== selection.selectionId
    || settlement.manifestHash !== publication.manifest.manifestHash
    || settlement.publicationReceiptHash !== publication.receipt.receiptHash
    || settlement.finalInspectionHash !== inspection.inspectionHash
    || settlement.verificationResultHash !== verification.resultHash
    || settlement.processAbsenceHash !== processAbsence.processAbsenceHash
    || settlement.policyHash !== state.reservation.policyHash
  ) {
    throw new TypeError("Accepted proposal settlement evidence is not exact");
  }
}

export function classifyProposalRecovery(input: {
  state: ProposalSettlementState | null;
  physicalObjects: ProposalPhysicalObservation[];
  classifiedAt: string;
}): ProposalRecoveryRecord {
  const state = input.state
    ? normalizeProposalSettlementState(input.state)
    : null;
  const observations = normalizePhysicalObservations(input.physicalObjects);
  const physicalInventoryHash = stateRecordHash(
    "physical-recovery-inventory",
    observations,
  );
  const existingObjectIds = observations
    .filter(entry => entry.exists)
    .map(entry => entry.objectId)
    .sort();
  if (!state) {
    return createProposalRecoveryRecord({
      transitionId: null,
      semanticStatus: null,
      semanticRevision: null,
      stateHash: null,
      physicalInventoryHash,
      objectIds: existingObjectIds,
      classification: existingObjectIds.length === 0
        ? "absent"
        : "orphaned-physical-object",
      failureClass: existingObjectIds.length === 0
        ? null
        : "orphaned-physical-object",
      resumeStatus: null,
      classifiedAt: input.classifiedAt,
    });
  }

  const bindings = allBindings(state);
  const bindingById = new Map(bindings.map(entry => [entry.objectId, entry]));
  const observationById = new Map(
    observations.map(entry => [entry.objectId, entry]),
  );
  const receiptById = new Map(
    state.objectReceipts.map(entry => [entry.objectId, entry]),
  );
  const orphan = observations.some(entry =>
    entry.exists
    && (
      entry.transitionId !== state.reservation.transitionId
      || !bindingById.has(entry.objectId)
    ));
  let unresolved = observations.length !== bindings.length;
  for (const binding of bindings) {
    const observation = observationById.get(binding.objectId);
    const receipt = receiptById.get(binding.objectId);
    if (
      !observation
      || observation.transitionId !== state.reservation.transitionId
      || observation.bindingHash !== binding.bindingHash
    ) {
      unresolved = true;
      continue;
    }
    if (observation.exists && !receipt) {
      unresolved = true;
      continue;
    }
    if (observation.exists && receipt) {
      if (
        observation.readOnly !== receipt.readOnly
        || observation.receiptHash !== receipt.receiptHash
      ) {
        unresolved = true;
      }
    } else if (receipt) {
      const currentObjects = currentSelectionObjects(state);
      const finalExists = currentObjects
        ? Boolean(receiptById.get(currentObjects.finalObject.objectId))
        : false;
      const mustExist = receipt.role === "P"
        || receipt.role === "F"
        || receipt.role === "W" && state.status === "preparing"
        || receipt.role === "C"
          && receipt.objectId === currentObjects?.curatedObject.objectId
          && state.status === "projecting"
          && !finalExists;
      if (mustExist) unresolved = true;
    } else if (
      !observation.exists
      && (
        observation.readOnly !== null
        || observation.receiptHash !== null
      )
    ) {
      unresolved = true;
    }
  }

  const classification = orphan
    ? "orphaned-physical-object"
    : unresolved
      ? "unresolved-physical-work"
      : recoveryForStatus(state.status);
  const failureClass = classification === "orphaned-physical-object"
    ? "orphaned-physical-object"
    : classification === "unresolved-physical-work"
      ? "unresolved-physical-work"
      : null;
  const resumeStatus = classification === "resume-preparing"
    ? "preparing"
    : classification === "proposal-unresolved"
      ? "proposal-ready"
      : classification === "resume-projecting"
        ? "projecting"
        : classification === "resume-settlement"
          ? "physical-ready"
          : null;
  return createProposalRecoveryRecord({
    transitionId: state.reservation.transitionId,
    semanticStatus: state.status,
    semanticRevision: state.revision,
    stateHash: state.stateHash,
    physicalInventoryHash,
    objectIds: existingObjectIds,
    classification,
    failureClass,
    resumeStatus,
    classifiedAt: input.classifiedAt,
  });
}

function normalizeSelectionObjectBindings(
  input: unknown,
  reservation: ProposalSettlementReservation,
): ProposalSelectionObjectBindings | null {
  if (input === null) return null;
  const value = canonicalJsonObject(input, STATE_LIMITS);
    exactKeys(value, [
      "selectionId", "curatedObject", "finalObject",
    ], "proposal selection object bindings");
    if (
      typeof value.selectionId !== "string"
      || !/^selection_[a-f0-9]{32}$/u.test(value.selectionId)
    ) {
      throw new TypeError("Invalid selection object binding id");
    }
    const curatedObject = normalizeProposalPhysicalObjectBinding(
      value.curatedObject,
    );
    const finalObject = normalizeProposalPhysicalObjectBinding(
      value.finalObject,
    );
    if (
      curatedObject.transitionId !== reservation.transitionId
      || curatedObject.role !== "C"
      || curatedObject.selectionId !== value.selectionId
      || curatedObject.sourceObjectId !== reservation.source.objectId
      || finalObject.transitionId !== reservation.transitionId
      || finalObject.role !== "F"
      || finalObject.selectionId !== value.selectionId
      || finalObject.sourceObjectId !== curatedObject.objectId
      || curatedObject.policyHash !== reservation.policyHash
      || finalObject.policyHash !== reservation.policyHash
    ) {
      throw new TypeError("Selection C/F reservation is inconsistent");
    }
  return deepFreezeJson({
    selectionId: value.selectionId,
    curatedObject,
    finalObject,
  } as unknown as JsonValue) as unknown as ProposalSelectionObjectBindings;
}

function normalizeCommittedCommands(
  input: unknown,
): ProposalCommittedCommand[] {
  if (!Array.isArray(input)) {
    throw new TypeError("Proposal committed commands must be an array");
  }
  return input.map((entry, index) => {
    const value = canonicalJsonObject(entry, STATE_LIMITS);
    exactKeys(value, [
      "commandId", "commandHash", "resultRevision",
    ], "proposal committed command");
    assertPattern(value.commandId, COMMAND_ID, "proposal command id");
    assertHash(value.commandHash, "proposal command hash");
    assertPositiveInteger(value.resultRevision, "proposal command result revision");
    if (value.resultRevision !== index + 1) {
      throw new TypeError("Proposal committed command revisions are not contiguous");
    }
    return deepFreezeJson(value) as unknown as ProposalCommittedCommand;
  });
}

function normalizeAttemptResults(
  input: unknown,
): ProposalSettlementCommandResult[] {
  if (!Array.isArray(input)) {
    throw new TypeError("Proposal command attempts must be an array");
  }
  return input.map(entry => {
    const value = canonicalJsonObject(entry, STATE_LIMITS);
    exactKeys(value, [
      "format", "formatVersion", "attemptId", "commandId", "commandHash",
      "observedRevision", "resultRevision", "outcome", "failureClass",
      "status", "recordedAt", "resultHash",
    ], "proposal command attempt result");
    if (
      value.format !== "pi-workflow-proposal-settlement-command-result"
      || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
    ) {
      throw new TypeError("Proposal command attempt result uses another format");
    }
    assertPattern(value.attemptId, ATTEMPT_ID, "proposal attempt id");
    assertPattern(value.commandId, COMMAND_ID, "proposal command id");
    assertHash(value.commandHash, "proposal command hash");
    assertNonNegativeInteger(
      value.observedRevision,
      "proposal observed revision",
    );
    assertNonNegativeInteger(value.resultRevision, "proposal result revision");
    if (!["applied", "duplicate", "rejected"].includes(String(value.outcome))) {
      throw new TypeError("Invalid proposal command-attempt outcome");
    }
    if (value.outcome === "rejected") {
      if (
        typeof value.failureClass !== "string"
        || !PROPOSAL_FAILURE_CLASSES.includes(
          value.failureClass as ProposalFailureClass,
        )
      ) {
        throw new TypeError("Rejected proposal attempt lacks a failure class");
      }
    } else if (value.failureClass !== null) {
      throw new TypeError("Successful proposal attempt has a failure class");
    }
    if (!isStatus(value.status)) {
      throw new TypeError("Invalid proposal attempt result status");
    }
    assertIsoDate(value.recordedAt, "proposal attempt result time");
    const { resultHash, ...body } = value;
    assertHash(resultHash, "proposal attempt result hash");
    if (resultHash !== stateRecordHash("command-attempt-result", body)) {
      throw new TypeError("Proposal command attempt result hash changed");
    }
    return deepFreezeJson(value) as unknown as ProposalSettlementCommandResult;
  });
}

function normalizePhysicalObservations(
  input: unknown,
): ProposalPhysicalObservation[] {
  if (!Array.isArray(input)) {
    throw new TypeError("Proposal physical observations must be an array");
  }
  const observations = input.map(entry => {
    const value = canonicalJsonObject(entry, STATE_LIMITS);
    exactKeys(value, [
      "transitionId", "objectId", "bindingHash", "exists", "readOnly",
      "receiptHash",
    ], "proposal physical observation");
    assertPattern(
      value.transitionId,
      /^transition_[a-f0-9]{32}$/u,
      "physical observation transition id",
    );
    assertPattern(value.objectId, OBJECT_ID, "physical observation object id");
    assertHash(value.bindingHash, "physical observation binding hash");
    if (typeof value.exists !== "boolean") {
      throw new TypeError("Invalid physical observation existence");
    }
    if (value.exists) {
      if (typeof value.readOnly !== "boolean") {
        throw new TypeError("Existing physical object lacks mutability evidence");
      }
      assertHash(value.receiptHash, "physical observation receipt hash");
    } else if (value.readOnly !== null || value.receiptHash !== null) {
      throw new TypeError("Absent physical object retains physical evidence");
    }
    return deepFreezeJson(value) as unknown as ProposalPhysicalObservation;
  }).sort((left, right) => left.objectId.localeCompare(right.objectId));
  assertUnique(
    observations,
    entry => entry.objectId,
    "proposal physical observations",
  );
  return observations;
}

function recoveryForStatus(
  status: ProposalSettlementStatus,
): ProposalRecoveryRecord["classification"] {
  switch (status) {
    case "preparing":
      return "resume-preparing";
    case "proposal-ready":
      return "proposal-unresolved";
    case "projecting":
      return "resume-projecting";
    case "physical-ready":
      return "resume-settlement";
    case "accepted":
      return "accepted";
    case "rejected":
      return "retained-rejected";
  }
}

function stateRecordHash(domain: string, value: unknown): string {
  if (!PROPOSAL_STATE_RECORD_HASH_DOMAINS.includes(
    domain as (typeof PROPOSAL_STATE_RECORD_HASH_DOMAINS)[number],
  )) {
    throw new TypeError(
      `Unregistered proposal state-record-hash domain ${domain}`,
    );
  }
  return stableHash({
    format: "pi-workflow-proposal-state-record-hash",
    domain,
    value,
  });
}

function normalizeArray<T>(
  input: unknown,
  label: string,
  normalize: (entry: unknown) => T,
): T[] {
  if (!Array.isArray(input)) throw new TypeError(`${label} must be an array`);
  // Do not pass Array.map's index and source-array arguments into canonical
  // normalizers whose later parameters are optional evidence bindings.
  return input.map(entry => normalize(entry));
}

function exactKeys(
  value: JsonObject,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length
    || actual.some((key, index) => key !== wanted[index])
  ) {
    throw new TypeError(`${label} fields are not exact`);
  }
}

function assertUnique<T>(
  entries: readonly T[],
  identity: (entry: T) => string,
  label: string,
): void {
  const ids = entries.map(identity);
  if (new Set(ids).size !== ids.length) {
    throw new TypeError(`${label} contain duplicate identities`);
  }
}

function assertPattern(
  value: unknown,
  pattern: RegExp,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertHash(value: unknown, label: string): asserts value is string {
  assertPattern(value, /^sha256:[a-f0-9]{64}$/u, label);
}

function assertIsoDate(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string") throw new TypeError(`Invalid ${label}`);
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertNonNegativeInteger(
  value: unknown,
  label: string,
): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertPositiveInteger(
  value: unknown,
  label: string,
): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function isStatus(value: unknown): value is ProposalSettlementStatus {
  return typeof value === "string"
    && PROPOSAL_SETTLEMENT_STATUSES.includes(
      value as ProposalSettlementStatus,
    );
}
