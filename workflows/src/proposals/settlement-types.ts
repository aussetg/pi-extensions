import type { JsonObject } from "../types.js";

/** Durable JSON shapes for the host-settled proposal lifecycle. */
export const PROPOSAL_SETTLEMENT_FORMAT_VERSION = 3 as const;

export const PROPOSAL_SETTLEMENT_STATUSES = Object.freeze([
  "preparing",
  "proposal-ready",
  "projecting",
  "physical-ready",
  "accepted",
  "rejected",
] as const);

export type ProposalSettlementStatus =
  (typeof PROPOSAL_SETTLEMENT_STATUSES)[number];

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
  "unsupported-selected-state",
  "publisher-failure",
  "final-policy-failure",
  "read-only-discard",
  "verification-failure",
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
  "resume-projecting",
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

export const PROPOSAL_PROCESS_ROLES = Object.freeze([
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
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  transitionId: string;
  objectId: string;
  storageName: string;
  role: Exclude<ProposalObjectRole, "Q">;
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
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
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

export interface ProposalSettlementReservation {
  format: "pi-workflow-proposal-settlement-reservation";
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  transitionId: string;
  projectId: string;
  source: ProposalSourceCheckpointReference;
  runId: string;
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
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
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
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  transitionId: string;
  inventoryHash: string;
  entries: ProposalProtectedChange[];
  createdAt: string;
  protectedSetHash: string;
}

export interface ProposalSelection {
  format: "pi-workflow-proposal-selection";
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  transitionId: string;
  proposalObjectId: string;
  inventoryHash: string;
  protectedSetHash: string;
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
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  transitionId: string;
  selectionId: string;
  sourceObjectId: string;
  proposalObjectId: string;
  curatedBindingHash: string;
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
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  publicationAttemptId: string;
  transitionId: string;
  selectionId: string;
  manifestHash: string;
  publisherExecutableHash: string;
  curatedAuthorityHash: string;
  entries: ProposalPublicationEntryReceipt[];
  synchronized: true;
  publisherAbsent: true;
  processEvidenceHash: string;
  completedAt: string;
  receiptHash: string;
}

export interface ProposalFinalInspection {
  format: "pi-workflow-proposal-final-inspection";
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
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
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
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
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  transitionId: string;
  selectionId: string;
  finalObjectId: string;
  entries: ProposalProcessAbsenceEntry[];
  complete: boolean;
  evidenceArtifactHash: string;
  checkedAt: string;
  processAbsenceHash: string;
}

export interface ProposalFailureRecord {
  format: "pi-workflow-proposal-failure";
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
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
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  settlementId: string;
  transitionId: string;
  projectId: string;
  priorAcceptedObjectId: string;
  acceptedObjectId: string;
  acceptedObjectReceiptHash: string;
  inventoryHash: string;
  protectedSetHash: string;
  selectionId: string;
  manifestHash: string;
  publicationReceiptHash: string;
  finalInspectionHash: string;
  verificationResultHash: string;
  processAbsenceHash: string;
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
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  transitionId: string | null;
  semanticStatus: ProposalSettlementStatus | null;
  semanticRevision: number | null;
  stateHash: string | null;
  physicalInventoryHash: string;
  objectIds: string[];
  classification: ProposalRecoveryClassification;
  failureClass: ProposalFailureClass | null;
  resumeStatus: ProposalSettlementStatus | null;
  classifiedAt: string;
  recoveryHash: string;
}

export interface ProposalStatusTransitionRecord {
  format: "pi-workflow-proposal-settlement-status";
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  transitionId: string;
  from: ProposalSettlementStatus | null;
  to: ProposalSettlementStatus;
  causeId: string;
  semanticRevision: number;
  transitionedAt: string;
  transitionHash: string;
}

export interface ProposalSettlementCommandPayloads {
  "record-object": { receipt: ProposalPhysicalObjectReceipt };
  "record-inventory": {
    inventory: ProposalObservedInventory;
    protectedSet: ProposalProtectedSet;
  };
  "record-publication": {
    manifest: ProposalPublicationManifest;
    receipt: ProposalPublicationReceipt;
  };
  "record-final-inspection": { inspection: ProposalFinalInspection };
  "record-verification": { verification: ProposalVerificationResult };
  "record-process-absence": { evidence: ProposalProcessAbsenceEvidence };
  "mark-physical-ready": Record<string, never>;
  settle: { settledAt: string };
  reject: { failure: ProposalFailureRecord };
}

export type ProposalSettlementCommandKind = keyof ProposalSettlementCommandPayloads;

export type ProposalSettlementCommand<
  K extends ProposalSettlementCommandKind = ProposalSettlementCommandKind,
> = {
  format: "pi-workflow-proposal-settlement-command";
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  commandId: string;
  transitionId: string;
  expectedRevision: number;
  policyHash: string;
  kind: K;
  payload: ProposalSettlementCommandPayloads[K];
  issuedAt: string;
  commandHash: string;
};

export type AnyProposalSettlementCommand = {
  [K in ProposalSettlementCommandKind]: ProposalSettlementCommand<K>;
}[ProposalSettlementCommandKind];

export interface ProposalSettlementCommandAttempt {
  format: "pi-workflow-proposal-settlement-command-attempt";
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  attemptId: string;
  command: AnyProposalSettlementCommand;
  attemptedAt: string;
  attemptHash: string;
}

export interface ProposalSettlementCommandResult {
  format: "pi-workflow-proposal-settlement-command-result";
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  attemptId: string;
  commandId: string;
  commandHash: string;
  observedRevision: number;
  resultRevision: number;
  outcome: "applied" | "duplicate" | "rejected";
  failureClass: ProposalFailureClass | null;
  status: ProposalSettlementStatus;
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
  curatedObject: ProposalPhysicalObjectBinding;
  finalObject: ProposalPhysicalObjectBinding;
}

export interface ProposalSettlementState {
  format: "pi-workflow-proposal-settlement-state";
  formatVersion: typeof PROPOSAL_SETTLEMENT_FORMAT_VERSION;
  reservation: ProposalSettlementReservation;
  status: ProposalSettlementStatus;
  revision: number;
  transitions: ProposalStatusTransitionRecord[];
  objectReceipts: ProposalPhysicalObjectReceipt[];
  inventory: ProposalObservedInventory | null;
  protectedSet: ProposalProtectedSet | null;
  selection: ProposalSelection | null;
  selectionObjects: ProposalSelectionObjectBindings | null;
  publicationManifests: ProposalPublicationManifest[];
  publicationReceipts: ProposalPublicationReceipt[];
  finalInspections: ProposalFinalInspection[];
  verifications: ProposalVerificationResult[];
  processAbsenceEvidence: ProposalProcessAbsenceEvidence[];
  failures: ProposalFailureRecord[];
  settlement: ProposalSettlementRecord | null;
  committedCommands: ProposalCommittedCommand[];
  attempts: ProposalSettlementCommandResult[];
  stateHash: string;
}
