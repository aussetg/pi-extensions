import { deepFreezeJson } from "../definition/canonical-json.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  PROPOSAL_PHYSICAL_POLICY_HASH,
} from "./settlement-contract.js";
import { PROPOSAL_SELECTION_POLICY_HASH } from "./selection-policy.js";
import { PROPOSAL_PROJECTION_POLICY_HASH } from "./projection-policy.js";
import {
  PROPOSAL_SETTLEMENT_LIMITS,
  PROPOSAL_SETTLEMENT_POLICY_HASH,
} from "./settlement-policy.js";
import { PROPOSAL_VERIFICATION_POLICY_HASH } from "./verification-policy.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const PROJECT_ID = /^project_[a-f0-9]{32}$/u;
const TRANSITION_ID = /^transition_[a-f0-9]{32}$/u;
const WORKFLOW_SETTLEMENT_ID = /^workflow_settlement_[a-f0-9]{32}$/u;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/u;

export interface WorkflowProposalPhysicalAccounting {
  objectId: string;
  createdAt: string;
  logicalBytes: string;
  sizeComplete: boolean;
  measuredAt: string;
  accountingHash: string;
}

export interface WorkflowProposalStorageObservation {
  capacityBytes: string;
  availableBytes: string;
  requiredSettlementReserveBytes: string;
  exhausted: boolean;
  observedAt: string;
  observationHash: string;
}

export interface WorkflowProposalAcceptedObjectObservation {
  projectId: string;
  objectId: string;
  exists: boolean;
  readOnly: boolean | null;
  receiptHash: string | null;
  authorityHash: string | null;
}

export interface WorkflowProposalAcceptedObjectRecovery {
  projectId: string;
  objectId: string;
  lineageHash: string;
  classification: "accepted" | "unresolved";
  observationHash: string;
  classifiedAt: string;
  recoveryHash: string;
}

export interface WorkflowProposalSettlementPolicyHashes {
  physical: string;
  selection: string;
  projection: string;
  verification: string;
  settlement: string;
}

export interface WorkflowProposalWorkflowSettlementRecord {
  format: "pi-workflow-successful-proposal-settlement";
  formatVersion: 2;
  workflowSettlementId: string;
  transitionId: string;
  projectId: string;
  priorStateHash: string;
  acceptedStateHash: string;
  priorAcceptedLineageHash: string;
  proposalSettlementHash: string;
  acceptedObjectId: string;
  acceptedObjectReceiptHash: string;
  inventoryHash: string;
  protectedSetHash: string;
  inventoryArtifactDigest: string;
  protectedArtifactDigest: string;
  selectionId: string;
  selectionHash: string;
  manifestHash: string;
  publicationReceiptHash: string;
  finalInspectionHash: string;
  verificationResultHash: string;
  verificationProfileHash: string;
  processAbsenceHash: string;
  policyHashes: WorkflowProposalSettlementPolicyHashes;
  outcome: "success";
  settledAt: string;
  settlementHash: string;
}

export function createWorkflowProposalPhysicalAccounting(input: {
  objectId: string;
  createdAt: string;
  logicalBytes: string;
  sizeComplete: boolean;
  measuredAt: string;
}): WorkflowProposalPhysicalAccounting {
  const body = {
    objectId: input.objectId,
    createdAt: exactTime(input.createdAt, "physical object creation time"),
    logicalBytes: decimal(input.logicalBytes, "physical object logical bytes"),
    sizeComplete: input.sizeComplete,
    measuredAt: exactTime(input.measuredAt, "physical accounting time"),
  };
  if (!OBJECT_ID.test(body.objectId)) {
    throw new TypeError("Invalid accounted proposal object id");
  }
  if (typeof body.sizeComplete !== "boolean") {
    throw new TypeError("Invalid physical accounting completeness");
  }
  if (body.createdAt > body.measuredAt) {
    throw new TypeError("Physical accounting predates object creation");
  }
  return deepFreezeJson({
    ...body,
    accountingHash: stableHash({
      format: "pi-workflow-proposal-physical-accounting",
      value: body,
    }),
  } as unknown as JsonValue) as unknown as WorkflowProposalPhysicalAccounting;
}

export function normalizeWorkflowProposalPhysicalAccounting(
  input: unknown,
): WorkflowProposalPhysicalAccounting {
  const value = plain(input, "proposal physical accounting");
  exactKeys(value, [
    "objectId",
    "createdAt",
    "logicalBytes",
    "sizeComplete",
    "measuredAt",
    "accountingHash",
  ], "proposal physical accounting");
  const expected = createWorkflowProposalPhysicalAccounting({
    objectId: requiredString(value.objectId, "accounted proposal object id"),
    createdAt: requiredString(value.createdAt, "physical creation time"),
    logicalBytes: requiredString(value.logicalBytes, "physical logical bytes"),
    sizeComplete: requiredBoolean(
      value.sizeComplete,
      "physical accounting completeness",
    ),
    measuredAt: requiredString(value.measuredAt, "physical accounting time"),
  });
  if (stableJson(expected) !== stableJson(value)) {
    throw new TypeError("Proposal physical accounting changed identity");
  }
  return expected;
}

export function createWorkflowProposalStorageObservation(input: {
  capacityBytes: string;
  availableBytes: string;
  observedAt: string;
}): WorkflowProposalStorageObservation {
  const capacityBytes = decimal(input.capacityBytes, "storage capacity");
  const availableBytes = decimal(input.availableBytes, "available storage");
  if (BigInt(availableBytes) > BigInt(capacityBytes)) {
    throw new TypeError("Available proposal storage exceeds capacity");
  }
  const requiredSettlementReserveBytes = String(
    PROPOSAL_SETTLEMENT_LIMITS.minimumFreeBytesForSettlement,
  );
  const body = {
    capacityBytes,
    availableBytes,
    requiredSettlementReserveBytes,
    exhausted:
      BigInt(availableBytes) < BigInt(requiredSettlementReserveBytes),
    observedAt: exactTime(input.observedAt, "storage observation time"),
  };
  return deepFreezeJson({
    ...body,
    observationHash: stableHash({
      format: "pi-workflow-proposal-storage-observation",
      value: body,
    }),
  } as unknown as JsonValue) as unknown as WorkflowProposalStorageObservation;
}

export function normalizeWorkflowProposalStorageObservation(
  input: unknown,
): WorkflowProposalStorageObservation {
  const value = plain(input, "proposal storage observation");
  exactKeys(value, [
    "capacityBytes",
    "availableBytes",
    "requiredSettlementReserveBytes",
    "exhausted",
    "observedAt",
    "observationHash",
  ], "proposal storage observation");
  const expected = createWorkflowProposalStorageObservation({
    capacityBytes: requiredString(value.capacityBytes, "storage capacity"),
    availableBytes: requiredString(value.availableBytes, "available storage"),
    observedAt: requiredString(value.observedAt, "storage observation time"),
  });
  if (stableJson(expected) !== stableJson(value)) {
    throw new TypeError("Proposal storage observation changed identity");
  }
  return expected;
}

export function normalizeWorkflowProposalAcceptedObjectObservation(
  input: unknown,
): WorkflowProposalAcceptedObjectObservation {
  const value = plain(input, "accepted object observation");
  exactKeys(value, [
    "projectId",
    "objectId",
    "exists",
    "readOnly",
    "receiptHash",
    "authorityHash",
  ], "accepted object observation");
  if (
    typeof value.projectId !== "string"
    || !PROJECT_ID.test(value.projectId)
    || typeof value.objectId !== "string"
    || !OBJECT_ID.test(value.objectId)
    || typeof value.exists !== "boolean"
  ) {
    throw new TypeError("Accepted object observation has invalid identity");
  }
  if (value.exists) {
    if (
      typeof value.readOnly !== "boolean"
      || typeof value.receiptHash !== "string"
      || !HASH.test(value.receiptHash)
      || typeof value.authorityHash !== "string"
      || !HASH.test(value.authorityHash)
    ) {
      throw new TypeError("Existing accepted object lacks exact evidence");
    }
  } else if (
    value.readOnly !== null
    || value.receiptHash !== null
    || value.authorityHash !== null
  ) {
    throw new TypeError("Absent accepted object retains physical evidence");
  }
  return deepFreezeJson(
    structuredClone(value) as unknown as JsonValue,
  ) as unknown as WorkflowProposalAcceptedObjectObservation;
}

export function createWorkflowProposalAcceptedObjectRecovery(input: {
  projectId: string;
  objectId: string;
  lineageHash: string;
  observation: WorkflowProposalAcceptedObjectObservation;
  classification: "accepted" | "unresolved";
  classifiedAt: string;
}): WorkflowProposalAcceptedObjectRecovery {
  const observation = normalizeWorkflowProposalAcceptedObjectObservation(
    input.observation,
  );
  if (
    observation.projectId !== input.projectId
    || !HASH.test(input.lineageHash)
    || !["accepted", "unresolved"].includes(input.classification)
  ) {
    throw new TypeError("Accepted recovery changed lineage identity");
  }
  const observationHash = stableHash({
    format: "pi-workflow-accepted-object-observation",
    value: observation,
  });
  const body = {
    projectId: input.projectId,
    objectId: input.objectId,
    lineageHash: input.lineageHash,
    classification: input.classification,
    observationHash,
    classifiedAt: exactTime(
      input.classifiedAt,
      "accepted object recovery time",
    ),
  };
  const recoveryHash = stableHash({
    format: "pi-workflow-accepted-object-recovery",
    value: body,
  });
  return deepFreezeJson({
    ...body,
    recoveryHash,
  } as unknown as JsonValue) as unknown as WorkflowProposalAcceptedObjectRecovery;
}

export function normalizeWorkflowProposalAcceptedObjectRecovery(
  input: unknown,
): WorkflowProposalAcceptedObjectRecovery {
  const value = plain(input, "accepted object recovery");
  exactKeys(value, [
    "projectId",
    "objectId",
    "lineageHash",
    "classification",
    "observationHash",
    "classifiedAt",
    "recoveryHash",
  ], "accepted object recovery");
  if (
    typeof value.projectId !== "string"
    || !PROJECT_ID.test(value.projectId)
    || typeof value.objectId !== "string"
    || !OBJECT_ID.test(value.objectId)
    || typeof value.lineageHash !== "string"
    || !HASH.test(value.lineageHash)
    || !["accepted", "unresolved"].includes(String(value.classification))
    || typeof value.observationHash !== "string"
    || !HASH.test(value.observationHash)
    || typeof value.recoveryHash !== "string"
    || !HASH.test(value.recoveryHash)
    || typeof value.classifiedAt !== "string"
  ) {
    throw new TypeError("Accepted object recovery is invalid");
  }
  exactTime(value.classifiedAt, "accepted object recovery time");
  const { recoveryHash: _hash, ...body } = value;
  if (value.recoveryHash !== stableHash({
    format: "pi-workflow-accepted-object-recovery",
    value: body,
  })) {
    throw new TypeError("Accepted object recovery hash changed");
  }
  return deepFreezeJson(
    structuredClone(value) as unknown as JsonValue,
  ) as unknown as WorkflowProposalAcceptedObjectRecovery;
}

export function createWorkflowProposalWorkflowSettlement(input: Omit<
  WorkflowProposalWorkflowSettlementRecord,
  | "format"
  | "formatVersion"
  | "workflowSettlementId"
  | "policyHashes"
  | "outcome"
  | "settlementHash"
>): WorkflowProposalWorkflowSettlementRecord {
  const body = {
    format: "pi-workflow-successful-proposal-settlement" as const,
    formatVersion: 2 as const,
    ...structuredClone(input),
    policyHashes: currentSettlementPolicyHashes(),
    outcome: "success" as const,
  };
  const settlementHash = stableHash({
    format: "pi-workflow-successful-proposal-settlement-hash",
    value: body,
  });
  return normalizeWorkflowProposalWorkflowSettlement({
    ...body,
    workflowSettlementId:
      `workflow_settlement_${settlementHash.slice(7, 39)}`,
    settlementHash,
  });
}

export function normalizeWorkflowProposalWorkflowSettlement(
  input: unknown,
): WorkflowProposalWorkflowSettlementRecord {
  const value = plain(input, "successful proposal settlement");
  exactKeys(value, [
    "format",
    "formatVersion",
    "workflowSettlementId",
    "transitionId",
    "projectId",
    "priorStateHash",
    "acceptedStateHash",
    "priorAcceptedLineageHash",
    "proposalSettlementHash",
    "acceptedObjectId",
    "acceptedObjectReceiptHash",
    "inventoryHash",
    "protectedSetHash",
    "inventoryArtifactDigest",
    "protectedArtifactDigest",
    "selectionId",
    "selectionHash",
    "manifestHash",
    "publicationReceiptHash",
    "finalInspectionHash",
    "verificationResultHash",
    "verificationProfileHash",
    "processAbsenceHash",
    "policyHashes",
    "outcome",
    "settledAt",
    "settlementHash",
  ], "successful proposal settlement");
  if (
    value.format !== "pi-workflow-successful-proposal-settlement"
    || value.formatVersion !== 2
    || value.outcome !== "success"
    || typeof value.workflowSettlementId !== "string"
    || !WORKFLOW_SETTLEMENT_ID.test(value.workflowSettlementId)
    || typeof value.transitionId !== "string"
    || !TRANSITION_ID.test(value.transitionId)
    || typeof value.projectId !== "string"
    || !PROJECT_ID.test(value.projectId)
    || typeof value.acceptedObjectId !== "string"
    || !OBJECT_ID.test(value.acceptedObjectId)
  ) {
    throw new TypeError("Successful proposal settlement has invalid identity");
  }
  for (const field of [
    "priorStateHash",
    "acceptedStateHash",
    "priorAcceptedLineageHash",
    "proposalSettlementHash",
    "acceptedObjectReceiptHash",
    "inventoryHash",
    "protectedSetHash",
    "inventoryArtifactDigest",
    "protectedArtifactDigest",
    "selectionHash",
    "manifestHash",
    "publicationReceiptHash",
    "finalInspectionHash",
    "verificationResultHash",
    "verificationProfileHash",
    "processAbsenceHash",
    "settlementHash",
  ] as const) {
    if (typeof value[field] !== "string" || !HASH.test(value[field])) {
      throw new TypeError(`Successful proposal settlement has invalid ${field}`);
    }
  }
  if (typeof value.selectionId !== "string") {
    throw new TypeError("Successful proposal settlement lost semantic identity");
  }
  exactTime(
    requiredString(value.settledAt, "successful settlement time"),
    "successful settlement time",
  );
  if (stableJson(value.policyHashes) !== stableJson(
    currentSettlementPolicyHashes(),
  )) {
    throw new TypeError("Successful proposal settlement uses another policy");
  }
  const { workflowSettlementId: _id, settlementHash: _hash, ...body } = value;
  const expectedHash = stableHash({
    format: "pi-workflow-successful-proposal-settlement-hash",
    value: body,
  });
  if (
    value.settlementHash !== expectedHash
    || value.workflowSettlementId
      !== `workflow_settlement_${expectedHash.slice(7, 39)}`
  ) {
    throw new TypeError("Successful proposal settlement hash changed");
  }
  return deepFreezeJson(
    structuredClone(value) as unknown as JsonValue,
  ) as unknown as WorkflowProposalWorkflowSettlementRecord;
}

function currentSettlementPolicyHashes(): WorkflowProposalSettlementPolicyHashes {
  return {
    physical: PROPOSAL_PHYSICAL_POLICY_HASH,
    selection: PROPOSAL_SELECTION_POLICY_HASH,
    projection: PROPOSAL_PROJECTION_POLICY_HASH,
    verification: PROPOSAL_VERIFICATION_POLICY_HASH,
    settlement: PROPOSAL_SETTLEMENT_POLICY_HASH,
  };
}

function plain(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length
    || actual.some((entry, index) => entry !== wanted[index])
  ) {
    throw new TypeError(`${label} contains unexpected fields`);
  }
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new TypeError(`Invalid ${label}`);
  return value;
}

function requiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new TypeError(`Invalid ${label}`);
  return value;
}

function decimal(value: string, label: string): string {
  if (!DECIMAL.test(value)) throw new TypeError(`Invalid ${label}`);
  return value;
}

function exactTime(value: string, label: string): string {
  const milliseconds = Date.parse(value);
  if (
    !Number.isFinite(milliseconds)
    || new Date(milliseconds).toISOString() !== value
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}
