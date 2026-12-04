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

export const PROPOSAL_SETTLEMENT_CLASSIFICATIONS = Object.freeze([
  "not-started",
  "ready",
  "committed",
  "rolled-back",
  "failed",
] as const);

export const PROPOSAL_PROCESS_ROLES = Object.freeze([
  "publisher",
  "inspector",
  "launcher",
  "temporary-privilege",
] as const);

type ProposalProcessRole = (typeof PROPOSAL_PROCESS_ROLES)[number];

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

export interface ProposalPublicationManifestEntry {
  path: string;
  changeId: string;
  operation: "create" | "delete" | "replace";
  beforeStateHash: string;
  proposalStateHash: string;
  entryHash: string;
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
