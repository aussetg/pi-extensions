import type { JsonObject } from "../types.js";

/** Durable JSON shapes for the receiver-acknowledged proposal lifecycle. */
export const PROPOSAL_HANDOFF_FORMAT_VERSION = 1 as const;

export const PROPOSAL_TRANSITION_STATUSES = Object.freeze([
  "preparing",
  "proposal-ready",
  "curating",
  "physical-ready",
  "accepted",
  "rejected",
] as const);

export type ProposalTransitionStatus =
  (typeof PROPOSAL_TRANSITION_STATUSES)[number];

export const PROPOSAL_OBJECT_ROLES = Object.freeze([
  "Q",
  "W",
  "P",
  "C",
  "F",
] as const);

export type ProposalObjectRole = (typeof PROPOSAL_OBJECT_ROLES)[number];

export const PROPOSAL_FAILURE_CLASSES = Object.freeze([
  "incomplete-inventory",
  "protected-selection",
  "unsupported-selected-state",
  "publisher-failure",
  "final-policy-failure",
  "verification-failure",
  "stale-acknowledgement",
  "unresolved-physical-work",
  "orphaned-physical-object",
  "invalid-transition",
  "stale-revision",
  "stale-selection",
  "duplicate-delivery-conflict",
  "evidence-mismatch",
  "policy-mismatch",
  "process-absence-failure",
  "settlement-failure",
  "retention-limit",
] as const);

export type ProposalFailureClass =
  (typeof PROPOSAL_FAILURE_CLASSES)[number];

export const PROPOSAL_RECOVERY_CLASSIFICATIONS = Object.freeze([
  "absent",
  "resume-preparing",
  "proposal-unresolved",
  "resume-curating",
  "resume-settlement",
  "accepted",
  "retained-rejected",
  "unresolved-physical-work",
  "orphaned-physical-object",
] as const);

export type ProposalRecoveryClassification =
  (typeof PROPOSAL_RECOVERY_CLASSIFICATIONS)[number];

export const PROPOSAL_SETTLEMENT_CLASSIFICATIONS = Object.freeze([
  "not-started",
  "ready",
  "committed",
  "rolled-back",
  "failed",
] as const);

export type ProposalSettlementClassification =
  (typeof PROPOSAL_SETTLEMENT_CLASSIFICATIONS)[number];

export const PROPOSAL_PROCESS_ROLES = Object.freeze([
  "writer",
  "send-broker",
  "collector",
  "parser",
  "publisher",
  "inspector",
  "launcher",
  "temporary-privilege",
] as const);

export type ProposalProcessRole = (typeof PROPOSAL_PROCESS_ROLES)[number];

export const PROPOSAL_PROTECTION_REASONS = Object.freeze([
  "host-git-authority",
  "private-git-state",
  "unsupported-type",
  "hard-link",
  "unsupported-mode",
  "xattr",
  "acl",
  "file-capability",
  "unsupported-inode-property",
  "nested-subvolume",
  "received-subvolume",
  "unsafe-symlink",
] as const);

export type ProposalProtectionReason =
  (typeof PROPOSAL_PROTECTION_REASONS)[number];

export interface ProposalSourceCheckpointReference {
  role: "Q";
  objectId: string;
  receiptHash: string;
  authorityHash: string;
  acceptedLineageHash: string;
  readOnly: true;
}

export interface ProposalPhysicalObjectBinding {
  format: "pi-workflow-proposal-object-binding";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  transitionId: string;
  objectId: string;
  storageName: string;
  role: Exclude<ProposalObjectRole, "Q">;
  selectionRevision: number | null;
  selectionId: string | null;
  sourceObjectId: string;
  expectedReadOnly: boolean;
  policyHash: string;
  bindingHash: string;
}

export interface ProposalPhysicalAuthority {
  filesystemUuid: string;
  metadataUuid: string;
  subvolumeUuid: string;
  parentUuid: string;
  receivedUuid: string;
  subvolumeId: string;
  generation: string;
}

export interface ProposalPhysicalObjectReceipt {
  format: "pi-workflow-proposal-object-receipt";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  transitionId: string;
  objectId: string;
  role: Exclude<ProposalObjectRole, "Q">;
  bindingHash: string;
  authority: ProposalPhysicalAuthority;
  authorityHash: string;
  readOnly: boolean;
  inspectionHash: string;
  createdAt: string;
  receiptHash: string;
}

export interface ProposalTransitionReservation {
  format: "pi-workflow-proposal-transition";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  transitionId: string;
  projectId: string;
  source: ProposalSourceCheckpointReference;
  producerTaskId: string;
  producerSessionId: string;
  policyHash: string;
  writableObject: ProposalPhysicalObjectBinding;
  proposalObject: ProposalPhysicalObjectBinding;
  reservedAt: string;
  reservationHash: string;
}

export type ProposalPathState =
  | {
      kind: "absent";
      stateHash: string;
    }
  | {
      kind: "directory";
      mode: number;
      metadataHash: string;
      stateHash: string;
    }
  | {
      kind: "file";
      mode: number;
      bytes: number;
      contentHash: string;
      metadataHash: string;
      linkCount: number;
      sparse: boolean;
      stateHash: string;
    }
  | {
      kind: "symlink";
      mode: number;
      targetBytes: number;
      targetHash: string;
      metadataHash: string;
      linkCount: number;
      stateHash: string;
    }
  | {
      kind: "unsupported";
      objectType:
        | "fifo"
        | "socket"
        | "block-device"
        | "character-device"
        | "subvolume"
        | "unknown";
      mode: number;
      metadataHash: string;
      stateHash: string;
    };

export interface ProposalObservedChange {
  changeId: string;
  path: string;
  operation: "create" | "delete" | "replace";
  before: ProposalPathState;
  after: ProposalPathState;
  dependencyPaths: string[];
  changeHash: string;
}

export interface ProposalObservedInventory {
  format: "pi-workflow-proposal-observed-inventory";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  transitionId: string;
  sourceObjectId: string;
  proposalObjectId: string;
  collectorReceiptHash: string;
  parserReceiptHash: string;
  comparisonReceiptHash: string;
  complete: true;
  entries: ProposalObservedChange[];
  createdAt: string;
  inventoryHash: string;
}

export interface ProposalProtectedChange {
  protectionId: string;
  changeId: string;
  path: string;
  reasons: ProposalProtectionReason[];
  protectionHash: string;
}

export interface ProposalProtectedSet {
  format: "pi-workflow-proposal-protected-set";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  transitionId: string;
  inventoryHash: string;
  entries: ProposalProtectedChange[];
  createdAt: string;
  protectedSetHash: string;
}

export interface ProposalIntentPath {
  path: string;
  scope: "exact" | "prefix";
}

export interface ProposalClaimedCheck {
  label: string;
  command: string | null;
  outcome: "passed" | "failed" | "not-run" | "unknown";
}

export interface ProposalProducerHandoffBody {
  summary: string;
  details: string;
  intendedPaths: ProposalIntentPath[];
  artifactPaths: ProposalIntentPath[];
  noisePaths: ProposalIntentPath[];
  checks: ProposalClaimedCheck[];
  unresolvedQuestions: string[];
}

export interface ProposalReceiverNoteBody {
  summary: string;
  selectionId: string | null;
  changeIds: string[];
  unresolvedQuestions: string[];
}

export interface ProposalClarificationRequestBody {
  clarificationId: string;
  question: string;
  paths: string[];
  changeIds: string[];
}

export interface ProposalClarificationAnswerBody {
  clarificationId: string;
  requestMessageId: string;
  answer: string;
  paths: string[];
  changeIds: string[];
}

export interface ProposalMessageBodies {
  "producer-handoff": ProposalProducerHandoffBody;
  "receiver-note": ProposalReceiverNoteBody;
  "clarification-request": ProposalClarificationRequestBody;
  "clarification-answer": ProposalClarificationAnswerBody;
}

export type ProposalMessageKind = keyof ProposalMessageBodies;
export type ProposalMessageSenderRole = "producer" | "receiver";

export type ProposalMessageRecord<K extends ProposalMessageKind = ProposalMessageKind> = {
  format: "pi-workflow-proposal-message";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  messageId: string;
  transitionId: string;
  proposalObjectId: string;
  kind: K;
  senderRole: ProposalMessageSenderRole;
  senderSessionId: string;
  causalParentIds: string[];
  body: ProposalMessageBodies[K];
  createdAt: string;
  messageHash: string;
};

export type AnyProposalMessageRecord = {
  [K in ProposalMessageKind]: ProposalMessageRecord<K>;
}[ProposalMessageKind];

export interface ProposalMessageDelivery {
  format: "pi-workflow-proposal-message-delivery";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  deliveryId: string;
  messageId: string;
  recipientRole: ProposalMessageSenderRole;
  recipientSessionId: string;
  status: "pending" | "delivered" | "failed";
  attemptId: string;
  failureHash: string | null;
  recordedAt: string;
  deliveryHash: string;
}

export interface ProposalProjectDecision {
  decisionId: string;
  action: "promote" | "discard" | "defer" | "protected";
  scope: "exact" | "prefix";
  path: string;
  changeIds: string[];
  reason: string;
  decisionHash: string;
}

export interface ProposalArtifactSelection {
  artifactSelectionId: string;
  scope: "exact" | "prefix";
  path: string;
  changeIds: string[];
  name: string;
  mediaType:
    | "text/plain; charset=utf-8"
    | "application/json"
    | "application/octet-stream";
  reason: string;
  selectionHash: string;
}

export interface ProposalSelectionRevision {
  format: "pi-workflow-proposal-selection";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  transitionId: string;
  proposalObjectId: string;
  inventoryHash: string;
  protectedSetHash: string;
  revision: number;
  parentSelectionId: string | null;
  receiverSessionId: string;
  projectDecisions: ProposalProjectDecision[];
  artifactSelections: ProposalArtifactSelection[];
  createdAt: string;
  selectionId: string;
  selectionHash: string;
}

export interface ProposalPublicationManifestEntry {
  path: string;
  changeId: string;
  operation: "create" | "delete" | "replace";
  beforeStateHash: string;
  proposalStateHash: string;
  entryHash: string;
}

export interface ProposalPublicationManifest {
  format: "pi-workflow-proposal-publication-manifest";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  transitionId: string;
  selectionId: string;
  selectionRevision: number;
  sourceObjectId: string;
  proposalObjectId: string;
  candidateBindingHash: string;
  finalBindingHash: string;
  policyHash: string;
  entries: ProposalPublicationManifestEntry[];
  createdAt: string;
  manifestHash: string;
}

export interface ProposalPublicationEntryReceipt {
  path: string;
  changeId: string;
  beforeStateHash: string;
  sourceStateHash: string;
  resultStateHash: string;
  bytesCopied: number;
  mode: number | null;
  entryReceiptHash: string;
}

export interface ProposalPublicationReceipt {
  format: "pi-workflow-proposal-publication-receipt";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  publicationAttemptId: string;
  transitionId: string;
  selectionId: string;
  manifestHash: string;
  publisherExecutableHash: string;
  candidateAuthorityHash: string;
  entries: ProposalPublicationEntryReceipt[];
  synchronized: true;
  publisherAbsent: true;
  processEvidenceHash: string;
  completedAt: string;
  receiptHash: string;
}

export interface ProposalFinalInspection {
  format: "pi-workflow-proposal-final-inspection";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  inspectionId: string;
  transitionId: string;
  selectionId: string;
  finalObjectId: string;
  finalObjectReceiptHash: string;
  manifestHash: string;
  publicationReceiptHash: string;
  policyHash: string;
  inspectorExecutableHash: string;
  outcome: "passed" | "failed";
  selectedStatesMatch: boolean;
  unselectedProposalStateAbsent: boolean;
  globalTopologySupported: boolean;
  evidenceArtifactHash: string;
  inspectedAt: string;
  inspectionHash: string;
}

export interface ProposalVerificationCheck {
  checkId: string;
  name: string;
  outcome: "passed" | "failed" | "error";
  exitCode: number | null;
  evidenceArtifactHash: string;
  checkHash: string;
}

export interface ProposalVerificationResult {
  format: "pi-workflow-proposal-verification";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  verificationId: string;
  transitionId: string;
  selectionId: string;
  finalObjectId: string;
  finalObjectReceiptHash: string;
  policyHash: string;
  profileHash: string;
  cleanSource: "immutable-f" | "fresh-f-derivative";
  verificationWritesDiscarded: true;
  outcome: "passed" | "failed" | "error";
  checks: ProposalVerificationCheck[];
  startedAt: string;
  completedAt: string;
  resultHash: string;
}

export interface ProposalProcessAbsenceEntry {
  role: ProposalProcessRole;
  units: string[];
  residentPids: number[];
  absent: boolean;
  entryHash: string;
}

export interface ProposalProcessAbsenceEvidence {
  format: "pi-workflow-proposal-process-absence";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  transitionId: string;
  selectionId: string;
  finalObjectId: string;
  entries: ProposalProcessAbsenceEntry[];
  complete: boolean;
  evidenceArtifactHash: string;
  checkedAt: string;
  processAbsenceHash: string;
}

export interface ProposalReceiverAcknowledgement {
  format: "pi-workflow-proposal-acknowledgement";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  acknowledgementId: string;
  transitionId: string;
  selectionId: string;
  selectionRevision: number;
  finalObjectId: string;
  finalObjectReceiptHash: string;
  policyHash: string;
  finalInspectionHash: string;
  verificationResultHash: string;
  processAbsenceHash: string;
  receiverSessionId: string;
  disposition: "acknowledge" | "reject" | "revise";
  summary: string;
  acknowledgedAt: string;
  acknowledgementHash: string;
}

export interface ProposalFailureRecord {
  format: "pi-workflow-proposal-failure";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  failureId: string;
  transitionId: string;
  attemptId: string;
  failureClass: ProposalFailureClass;
  retryable: boolean;
  summary: string;
  details: JsonObject;
  occurredAt: string;
  failureHash: string;
}

export interface ProposalSettlementRecord {
  format: "pi-workflow-proposal-settlement";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  settlementId: string;
  transitionId: string;
  projectId: string;
  priorAcceptedObjectId: string;
  acceptedObjectId: string;
  acceptedObjectReceiptHash: string;
  inventoryHash: string;
  protectedSetHash: string;
  producerMessageId: string;
  selectionId: string;
  selectionRevision: number;
  artifactSelectionHashes: string[];
  manifestHash: string;
  publicationReceiptHash: string;
  finalInspectionHash: string;
  verificationResultHash: string;
  processAbsenceHash: string;
  acknowledgementHash: string;
  policyHash: string;
  classification: "committed";
  settledAt: string;
  settlementHash: string;
}

export interface ProposalPhysicalObservation {
  transitionId: string;
  objectId: string;
  bindingHash: string;
  exists: boolean;
  readOnly: boolean | null;
  receiptHash: string | null;
}

export interface ProposalRecoveryRecord {
  format: "pi-workflow-proposal-recovery";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  transitionId: string | null;
  semanticStatus: ProposalTransitionStatus | null;
  semanticRevision: number | null;
  stateHash: string | null;
  physicalInventoryHash: string;
  objectIds: string[];
  classification: ProposalRecoveryClassification;
  failureClass: ProposalFailureClass | null;
  resumeStatus: ProposalTransitionStatus | null;
  classifiedAt: string;
  recoveryHash: string;
}

export interface ProposalStatusTransitionRecord {
  format: "pi-workflow-proposal-status-transition";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  transitionId: string;
  from: ProposalTransitionStatus | null;
  to: ProposalTransitionStatus;
  causeId: string;
  semanticRevision: number;
  transitionedAt: string;
  transitionHash: string;
}

export interface ProposalCommandPayloads {
  "record-message": { message: AnyProposalMessageRecord };
  "record-object": { receipt: ProposalPhysicalObjectReceipt };
  "record-inventory": {
    inventory: ProposalObservedInventory;
    protectedSet: ProposalProtectedSet;
  };
  "record-selection": { selection: ProposalSelectionRevision };
  "record-publication": {
    manifest: ProposalPublicationManifest;
    receipt: ProposalPublicationReceipt;
  };
  "record-final-inspection": { inspection: ProposalFinalInspection };
  "record-verification": { verification: ProposalVerificationResult };
  "record-process-absence": { evidence: ProposalProcessAbsenceEvidence };
  "mark-physical-ready": Record<string, never>;
  "record-acknowledgement": {
    acknowledgement: ProposalReceiverAcknowledgement;
  };
  settle: { settledAt: string };
  reject: { failure: ProposalFailureRecord };
}

export type ProposalCommandKind = keyof ProposalCommandPayloads;

export type ProposalTransitionCommand<
  K extends ProposalCommandKind = ProposalCommandKind,
> = {
  format: "pi-workflow-proposal-command";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  commandId: string;
  transitionId: string;
  expectedRevision: number;
  policyHash: string;
  kind: K;
  payload: ProposalCommandPayloads[K];
  issuedAt: string;
  commandHash: string;
};

export type AnyProposalTransitionCommand = {
  [K in ProposalCommandKind]: ProposalTransitionCommand<K>;
}[ProposalCommandKind];

export interface ProposalCommandAttempt {
  format: "pi-workflow-proposal-command-attempt";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  attemptId: string;
  command: AnyProposalTransitionCommand;
  attemptedAt: string;
  attemptHash: string;
}

export interface ProposalCommandAttemptResult {
  format: "pi-workflow-proposal-command-attempt-result";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  attemptId: string;
  commandId: string;
  commandHash: string;
  observedRevision: number;
  resultRevision: number;
  outcome: "applied" | "duplicate" | "rejected";
  failureClass: ProposalFailureClass | null;
  status: ProposalTransitionStatus;
  recordedAt: string;
  resultHash: string;
}

export interface ProposalCommittedCommand {
  commandId: string;
  commandHash: string;
  resultRevision: number;
}

export interface ProposalSelectionObjectBindings {
  selectionId: string;
  revision: number;
  candidateObject: ProposalPhysicalObjectBinding;
  finalObject: ProposalPhysicalObjectBinding;
}

export interface ProposalTransitionState {
  format: "pi-workflow-proposal-state-machine";
  formatVersion: typeof PROPOSAL_HANDOFF_FORMAT_VERSION;
  reservation: ProposalTransitionReservation;
  status: ProposalTransitionStatus;
  revision: number;
  transitions: ProposalStatusTransitionRecord[];
  objectReceipts: ProposalPhysicalObjectReceipt[];
  inventory: ProposalObservedInventory | null;
  protectedSet: ProposalProtectedSet | null;
  messages: AnyProposalMessageRecord[];
  selections: ProposalSelectionRevision[];
  selectionObjects: ProposalSelectionObjectBindings[];
  publicationManifests: ProposalPublicationManifest[];
  publicationReceipts: ProposalPublicationReceipt[];
  finalInspections: ProposalFinalInspection[];
  verifications: ProposalVerificationResult[];
  processAbsenceEvidence: ProposalProcessAbsenceEvidence[];
  acknowledgements: ProposalReceiverAcknowledgement[];
  failures: ProposalFailureRecord[];
  settlement: ProposalSettlementRecord | null;
  committedCommands: ProposalCommittedCommand[];
  attempts: ProposalCommandAttemptResult[];
  stateHash: string;
}
