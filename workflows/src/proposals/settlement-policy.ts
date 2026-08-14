import { deepFreezeJson } from "../definition/canonical-json.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import {
  PROPOSAL_PHYSICAL_LIMITS,
  PROPOSAL_PHYSICAL_POLICY_HASH,
} from "./settlement-contract.js";
import { PROPOSAL_SELECTION_POLICY_HASH } from "./selection-policy.js";
import { PROPOSAL_PROJECTION_POLICY_HASH } from "./projection-policy.js";
import { PROPOSAL_VERIFICATION_POLICY_HASH } from "./verification-policy.js";
import { WORKFLOW_STORAGE_POLICY } from "../workspaces/storage-policy.js";

export const PROPOSAL_SETTLEMENT_LIMITS = deepFreezeJson({
  maximumObjectsPerStore: 4_096,
  maximumAccountingEntriesPerObject:
    PROPOSAL_PHYSICAL_LIMITS.path.maximumCuratedPaths,
  maximumAccountingLogicalBytesPerObject:
    PROPOSAL_PHYSICAL_LIMITS.retention.maximumRetainedBytesPerProject,
  minimumFreeBytesForSettlement:
    WORKFLOW_STORAGE_POLICY.filesystem.emergencyReserveBytes,
  maximumRetentionRows: 1_024,
} as unknown as JsonValue) as unknown as {
  readonly maximumObjectsPerStore: 4_096;
  readonly maximumAccountingEntriesPerObject: number;
  readonly maximumAccountingLogicalBytesPerObject: number;
  readonly minimumFreeBytesForSettlement: number;
  readonly maximumRetentionRows: 1_024;
};

/**
 * Settlement has one final semantic commit and one startup reconciliation
 * path. Snapshot retirement is a separate post-run effect with a durable
 * root-owned intent and completion receipt.
 */
export const PROPOSAL_SETTLEMENT_POLICY = deepFreezeJson({
  format: "pi-workflow-proposal-settlement-policy",
  formatVersion: 1,
  policyHashes: {
    physical: PROPOSAL_PHYSICAL_POLICY_HASH,
    selection: PROPOSAL_SELECTION_POLICY_HASH,
    projection: PROPOSAL_PROJECTION_POLICY_HASH,
    verification: PROPOSAL_VERIFICATION_POLICY_HASH,
  },
  commit: {
    sqliteJournal: "wal",
    sqliteSynchronous: "full",
    transaction: "immediate",
    acceptedLineage: "same-transaction",
    exactFinalObject: "same-transaction",
    inventoryAndProtectedArtifacts: "exact-content-addressed-references",
    fixedSelection: "exact-selection-and-publication-receipts",
    projectionInspectionAndVerification: "exact-current-hashes",
    processAbsence: "complete-current-selection",
    workflowOutcome: "success-in-same-transaction",
    directReducerSettlement: false,
  },
  recovery: {
    source: "sqlite-snapshot-plus-exact-managed-object-scan",
    everySettlement: true,
    everyManagedObject: true,
    repeatedObservation: "content-addressed-idempotent",
    identityMismatch: "unresolved-never-accepted",
    sourceStall: "wait-or-remain-unresolved",
    automaticPopulatedSubvolumeDeletion: false,
    terminalCleanup:
      "completed-run-plus-root-intent-retries-exact-absent-or-matching-objects",
  },
  retention: {
    accounting: "bounded-logical-tree-bytes",
    incompleteAccounting: "visible-and-blocks-new-mutations",
    age: "classified-time-minus-physical-creation-time",
    cleanup: "automatic-separate-verified-effect-after-terminal-run",
    terminalEvidence:
      "canonical-state-hashes-selected-path-state-and-physical-receipts",
    maximumTerminalEvidenceBytes:
      PROPOSAL_PHYSICAL_LIMITS.stream.maximumRetainedEvidenceBytes,
    onLimit: PROPOSAL_PHYSICAL_LIMITS.retention.onLimit,
  },
  storage: {
    observation: "statfs-managed-object-store",
    settlementReserveBytes:
      PROPOSAL_SETTLEMENT_LIMITS.minimumFreeBytesForSettlement,
    exhaustion: "rollback-or-reject-without-semantic-advance",
  },
  limits: PROPOSAL_SETTLEMENT_LIMITS,
  productionAdmission: false,
} as unknown as JsonValue);

export const PROPOSAL_SETTLEMENT_POLICY_HASH = stableHash(
  PROPOSAL_SETTLEMENT_POLICY,
);
