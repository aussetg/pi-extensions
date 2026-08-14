import crypto from "node:crypto";
import {
  canonicalJsonObject,
  deepFreezeJson,
  scalarLength,
  type CanonicalJsonLimits,
} from "../definition/canonical-json.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  PROPOSAL_FAILURE_CLASSES,
  PROPOSAL_SETTLEMENT_FORMAT_VERSION,
  PROPOSAL_OBJECT_ROLES,
  PROPOSAL_PROCESS_ROLES,
  PROPOSAL_PROTECTION_REASONS,
  PROPOSAL_RECOVERY_CLASSIFICATIONS,
  PROPOSAL_SETTLEMENT_CLASSIFICATIONS,
  PROPOSAL_SETTLEMENT_STATUSES,
  type AnyProposalSettlementCommand,
  type ProposalSettlementCommandAttempt,
  type ProposalSettlementCommandKind,
  type ProposalSettlementCommandPayloads,
  type ProposalFailureClass,
  type ProposalFailureRecord,
  type ProposalFinalInspection,
  type ProposalObservedChange,
  type ProposalObservedInventory,
  type ProposalPathState,
  type ProposalPhysicalAuthority,
  type ProposalPhysicalObjectBinding,
  type ProposalPhysicalObjectReceipt,
  type ProposalProcessAbsenceEntry,
  type ProposalProcessAbsenceEvidence,
  type ProposalProtectedChange,
  type ProposalProtectedSet,
  type ProposalPublicationEntryReceipt,
  type ProposalPublicationManifest,
  type ProposalPublicationManifestEntry,
  type ProposalPublicationReceipt,
  type ProposalRecoveryRecord,
  type ProposalSelection,
  type ProposalSettlementRecord,
  type ProposalSourceCheckpointReference,
  type ProposalStatusTransitionRecord,
  type ProposalSettlementCommand,
  type ProposalSettlementReservation,
  type ProposalSettlementStatus,
  type ProposalVerificationCheck,
  type ProposalVerificationResult,
} from "./settlement-types.js";

/**
 * Executable physical settlement contract. Constructors canonicalize records;
 * normalizers fail closed on extra fields, changed hashes, or broken bindings.
 * This module performs no filesystem or database I/O.
 */
export * from "./settlement-types.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const TRANSITION_ID = /^transition_[a-f0-9]{32}$/u;
const RUN_ID = /^flow_[a-f0-9]{32}$/u;
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const PROJECT_ID = /^project_[a-f0-9]{32}$/u;
const SELECTION_ID = /^selection_[a-f0-9]{32}$/u;
const COMMAND_ID = /^command_[a-f0-9]{32}$/u;
const ATTEMPT_ID = /^attempt_[a-f0-9]{32}$/u;
const FAILURE_ID = /^failure_[a-f0-9]{32}$/u;
const INSPECTION_ID = /^inspection_[a-f0-9]{32}$/u;
const VERIFICATION_ID = /^verification_[a-f0-9]{32}$/u;
const SETTLEMENT_ID = /^settlement_[a-f0-9]{32}$/u;
const PUBLICATION_ATTEMPT_ID = /^publication_[a-f0-9]{32}$/u;
const CHANGE_ID = /^change_[a-f0-9]{32}$/u;
const PROTECTION_ID = /^protection_[a-f0-9]{32}$/u;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/+~-]{0,255}$/u;
const UUID =
  /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000)$/u;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/u;

const PROPOSAL_PHYSICAL_LIMIT_VALUES = {
  path: {
    maximumBytes: 4_096,
    maximumComponentBytes: 255,
    maximumInventoryEntries: 10_000,
    maximumCuratedPaths: 100_000,
    maximumAggregateBytes: 64 * 1024 * 1024,
    maximumDependenciesPerChange: 256,
  },
  stream: {
    maximumBytes: 256 * 1024 * 1024,
    maximumCommandBytes: 64 * 1024,
    maximumCommands: 100_000,
    maximumAttributes: 1_000_000,
    maximumAttributesPerCommand: 24,
    maximumAggregateAttributeBytes: 128 * 1024 * 1024,
    maximumRetainedEvidenceBytes: 64 * 1024 * 1024,
    protocolVersion: 1,
    noFileData: true,
  },
  file: {
    maximumBytes: 512 * 1024 * 1024,
    maximumAggregateInspectedBytes: 4_294_967_296,
    maximumSymlinkTargetBytes: 4_096,
    maximumPublicationEntries: 10_000,
  },
  text: {
    maximumBytes: 128 * 1024,
    maximumTextScalars: 65_536,
  },
  retention: {
    automaticDeletion: true,
    onLimit: "block-new-mutations",
    maximumProposalsPerProject: 32,
    maximumRejectedFinalsPerProject: 64,
    maximumOrphansPerProject: 128,
    maximumRetainedBytesPerProject: 68_719_476_736,
    maximumAgeDays: 30,
  },
} as const;

export const PROPOSAL_PHYSICAL_LIMITS = deepFreezeJson(
  PROPOSAL_PHYSICAL_LIMIT_VALUES as unknown as JsonValue,
) as unknown as typeof PROPOSAL_PHYSICAL_LIMIT_VALUES;

export const PROPOSAL_STATUS_TRANSITIONS: Readonly<
  Record<ProposalSettlementStatus, readonly ProposalSettlementStatus[]>
> = Object.freeze({
  preparing: Object.freeze<ProposalSettlementStatus[]>([
    "proposal-ready", "rejected",
  ]),
  "proposal-ready": Object.freeze<ProposalSettlementStatus[]>([
    "projecting", "rejected",
  ]),
  projecting: Object.freeze<ProposalSettlementStatus[]>([
    "physical-ready", "rejected",
  ]),
  "physical-ready": Object.freeze<ProposalSettlementStatus[]>([
    "accepted", "rejected",
  ]),
  accepted: Object.freeze<ProposalSettlementStatus[]>([]),
  rejected: Object.freeze<ProposalSettlementStatus[]>([]),
});

export const PROPOSAL_RECORD_HASH_DOMAINS = Object.freeze([
  "command",
  "command-attempt",
  "failure",
  "final-inspection",
  "object-binding",
  "object-receipt",
  "observed-change",
  "observed-inventory",
  "path-state",
  "physical-authority",
  "process-absence",
  "process-absence-entry",
  "protected-change",
  "protected-set",
  "publication-entry-receipt",
  "publication-manifest",
  "publication-manifest-entry",
  "publication-receipt",
  "recovery",
  "selection",
  "settlement",
  "status-transition",
  "transition-reservation",
  "verification-check",
  "verification-result",
] as const);

export const PROPOSAL_STATE_RECORD_HASH_DOMAINS = Object.freeze([
  "command-attempt-result",
  "physical-recovery-inventory",
  "transition-state",
] as const);

const CANONICAL_FORMAT_FIELDS = deepFreezeJson({
  enums: {
    pathStateKinds: [
      "absent", "directory", "file", "symlink", "unsupported",
    ],
    unsupportedObjectTypes: [
      "fifo", "socket", "block-device", "character-device", "subvolume",
      "unknown",
    ],
    observedOperations: ["create", "delete", "replace"],
    evidenceOutcomes: ["passed", "failed", "error"],
    verificationSources: ["immutable-f", "fresh-f-derivative"],
    commandAttemptOutcomes: ["applied", "duplicate", "rejected"],
  },
  sourceCheckpoint: [
    "role", "objectId", "receiptHash", "authorityHash",
    "acceptedLineageHash", "readOnly",
  ],
  transition: [
    "format", "formatVersion", "transitionId", "projectId", "source",
    "runId", "policyHash", "writableObject", "proposalObject", "reservedAt",
    "reservationHash",
  ],
  objectBinding: [
    "format", "formatVersion", "transitionId", "objectId", "storageName",
    "role", "selectionId", "sourceObjectId", "expectedReadOnly",
    "policyHash", "bindingHash",
  ],
  objectReceipt: [
    "format", "formatVersion", "transitionId", "objectId", "role",
    "bindingHash", "authority", "authorityHash", "readOnly",
    "inspectionHash", "createdAt", "receiptHash",
  ],
  physicalAuthority: [
    "filesystemUuid", "metadataUuid", "subvolumeUuid", "parentUuid",
    "receivedUuid", "subvolumeId", "generation",
  ],
  pathState: {
    absent: ["kind", "stateHash"],
    directory: ["kind", "mode", "metadataHash", "stateHash"],
    file: [
      "kind", "mode", "bytes", "contentHash", "metadataHash", "linkCount",
      "sparse", "stateHash",
    ],
    symlink: [
      "kind", "mode", "targetBytes", "targetHash", "metadataHash",
      "linkCount", "stateHash",
    ],
    unsupported: [
      "kind", "objectType", "mode", "metadataHash", "stateHash",
    ],
  },
  observedChange: [
    "changeId", "path", "operation", "before", "after", "dependencyPaths",
    "changeHash",
  ],
  observedInventory: [
    "format", "formatVersion", "transitionId", "sourceObjectId",
    "proposalObjectId", "collectorReceiptHash", "parserReceiptHash",
    "comparisonReceiptHash", "complete", "entries", "createdAt",
    "inventoryHash",
  ],
  protectedSet: [
    "format", "formatVersion", "transitionId", "inventoryHash", "entries",
    "createdAt", "protectedSetHash",
  ],
  protectedChange: [
    "protectionId", "changeId", "path", "reasons", "protectionHash",
  ],
  selection: [
    "format", "formatVersion", "transitionId", "proposalObjectId",
    "inventoryHash", "protectedSetHash", "createdAt", "selectionId",
    "selectionHash",
  ],
  publicationManifest: [
    "format", "formatVersion", "transitionId", "selectionId",
    "sourceObjectId", "proposalObjectId", "curatedBindingHash",
    "finalBindingHash", "policyHash", "entries", "createdAt", "manifestHash",
  ],
  publicationManifestEntry: [
    "path", "changeId", "operation", "beforeStateHash", "proposalStateHash",
    "entryHash",
  ],
  publicationReceipt: [
    "format", "formatVersion", "publicationAttemptId", "transitionId",
    "selectionId", "manifestHash", "publisherExecutableHash",
    "curatedAuthorityHash", "entries", "synchronized", "publisherAbsent",
    "processEvidenceHash", "completedAt", "receiptHash",
  ],
  publicationEntryReceipt: [
    "path", "changeId", "beforeStateHash", "sourceStateHash",
    "resultStateHash", "bytesCopied", "mode", "entryReceiptHash",
  ],
  finalInspection: [
    "format", "formatVersion", "inspectionId", "transitionId", "selectionId",
    "finalObjectId", "finalObjectReceiptHash", "manifestHash",
    "publicationReceiptHash", "policyHash", "inspectorExecutableHash",
    "outcome", "selectedStatesMatch", "unselectedProposalStateAbsent",
    "globalTopologySupported", "evidenceArtifactHash", "inspectedAt",
    "inspectionHash",
  ],
  verification: [
    "format", "formatVersion", "verificationId", "transitionId",
    "selectionId", "finalObjectId", "finalObjectReceiptHash", "policyHash",
    "profileHash", "cleanSource", "verificationWritesDiscarded", "outcome",
    "checks", "startedAt", "completedAt", "resultHash",
  ],
  verificationCheck: [
    "checkId", "name", "outcome", "exitCode", "evidenceArtifactHash",
    "checkHash",
  ],
  processAbsence: [
    "format", "formatVersion", "transitionId", "selectionId",
    "finalObjectId", "entries", "complete", "evidenceArtifactHash",
    "checkedAt", "processAbsenceHash",
  ],
  processAbsenceEntry: [
    "role", "units", "residentPids", "absent", "entryHash",
  ],
  failure: [
    "format", "formatVersion", "failureId", "transitionId", "attemptId",
    "failureClass", "retryable", "summary", "details", "occurredAt",
    "failureHash",
  ],
  settlement: [
    "format", "formatVersion", "settlementId", "transitionId", "projectId",
    "priorAcceptedObjectId", "acceptedObjectId", "acceptedObjectReceiptHash",
    "inventoryHash", "protectedSetHash", "selectionId", "manifestHash",
    "publicationReceiptHash", "finalInspectionHash",
    "verificationResultHash", "processAbsenceHash", "policyHash",
    "classification", "settledAt", "settlementHash",
  ],
  recovery: [
    "format", "formatVersion", "transitionId", "semanticStatus",
    "semanticRevision", "stateHash", "physicalInventoryHash", "objectIds",
    "classification", "failureClass", "resumeStatus", "classifiedAt",
    "recoveryHash",
  ],
  statusTransition: [
    "format", "formatVersion", "transitionId", "from", "to", "causeId",
    "semanticRevision", "transitionedAt", "transitionHash",
  ],
  command: [
    "format", "formatVersion", "commandId", "transitionId",
    "expectedRevision", "policyHash", "kind", "payload", "issuedAt",
    "commandHash",
  ],
  commandAttempt: [
    "format", "formatVersion", "attemptId", "command", "attemptedAt",
    "attemptHash",
  ],
  commandAttemptResult: [
    "format", "formatVersion", "attemptId", "commandId", "commandHash",
    "observedRevision", "resultRevision", "outcome", "failureClass", "status",
    "recordedAt", "resultHash",
  ],
  stateMachine: [
    "format", "formatVersion", "reservation", "status", "revision",
    "transitions", "objectReceipts", "inventory", "protectedSet", "selection",
    "selectionObjects", "publicationManifests",
    "publicationReceipts", "finalInspections", "verifications",
    "processAbsenceEvidence", "failures", "settlement", "committedCommands",
    "attempts", "stateHash",
  ],
} as unknown as JsonValue);

export const PROPOSAL_PHYSICAL_POLICY_FIELDS = Object.freeze([
  "format",
  "formatVersion",
  "hashing",
  "identities",
  "statuses",
  "statusTransitions",
  "objectRoles",
  "canonicalFormats",
  "failureClasses",
  "settlementClassifications",
  "recoveryClassifications",
  "processRoles",
  "protectionReasons",
  "pathPolicy",
  "inventoryPolicy",
  "selectionPolicy",
  "publicationPolicy",
  "verificationPolicy",
  "settlementPolicy",
  "limits",
  "productionAdmission",
] as const);

export const PROPOSAL_PHYSICAL_POLICY = deepFreezeJson({
  format: "pi-workflow-proposal-physical-policy",
  formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
  hashing: {
    algorithm: "sha256",
    serialization: "stable-json-sorted-object-keys",
    domainSeparatedRecordHashes: true,
    domains: {
      recordEnvelope: "pi-workflow-proposal-record-hash",
      records: [...PROPOSAL_RECORD_HASH_DOMAINS],
      stateEnvelope: "pi-workflow-proposal-state-record-hash",
      stateRecords: [...PROPOSAL_STATE_RECORD_HASH_DOMAINS],
      objectIdentity: "pi-workflow-proposal-object-identity",
    },
    policyHashFields: [...PROPOSAL_PHYSICAL_POLICY_FIELDS],
  },
  identities: {
    transition: "random-128-bit-reservation",
    writableAndProposal:
      "sha256(transition,role,policy)-derived-128-bit-object-id",
    curatedAndFinal:
      "sha256(transition,selection-id,role,policy)-derived-128-bit-object-id",
    failedRetry: "fresh-attempt-id-required",
    duplicateDelivery: "same-command-id-and-command-hash-is-idempotent",
  },
  statuses: [...PROPOSAL_SETTLEMENT_STATUSES],
  statusTransitions: PROPOSAL_STATUS_TRANSITIONS,
  objectRoles: {
    roles: [...PROPOSAL_OBJECT_ROLES],
    writable: ["W", "C"],
    immutable: ["Q", "P", "F"],
    workerWritable: ["W"],
    acceptedAuthority: ["Q", "settled-F"],
  },
  canonicalFormats: CANONICAL_FORMAT_FIELDS,
  failureClasses: [...PROPOSAL_FAILURE_CLASSES],
  settlementClassifications: [...PROPOSAL_SETTLEMENT_CLASSIFICATIONS],
  recoveryClassifications: [...PROPOSAL_RECOVERY_CLASSIFICATIONS],
  processRoles: [...PROPOSAL_PROCESS_ROLES],
  protectionReasons: [...PROPOSAL_PROTECTION_REASONS],
  pathPolicy: {
    encoding: "strict-unicode-string-serialized-as-utf8",
    form: "relative-canonical-posix",
    ordering: "utf8-bytewise",
    dotGit: "observed-and-protected-not-silently-removed",
    workflowInternal: "inventory-incomplete",
  },
  inventoryPolicy: {
    source: "one-protocol-1-no-data-Q-to-P-send",
    partialInventory: "never-materialized-as-O",
    protectedChanges: "represented-in-O-and-H",
  },
  selectionPolicy: {
    authority: "fixed-host-policy",
    selected: "every-non-protected-inventory-entry",
    protected: "retain-source",
    authoredDecisions: false,
    proposalArtifactPublication: false,
  },
  publicationPolicy: {
    source: "Q-plus-exact-selection-from-P",
    freshDestinationInodes: true,
    unselectedTraversal: false,
    unselectedStateInFinal: false,
  },
  verificationPolicy: {
    source: ["immutable-F", "fresh-F-derivative"],
    proposalExposed: false,
    writesDiscarded: true,
  },
  settlementPolicy: {
    sqliteAtomic: true,
    finalInspectionRequired: true,
    cleanVerificationRequired: true,
    completeProcessAbsenceRequired: true,
    exactImmutableFinalRequired: true,
  },
  limits: PROPOSAL_PHYSICAL_LIMITS,
  productionAdmission: false,
} as unknown as JsonValue);

export const PROPOSAL_PHYSICAL_POLICY_HASH =
  stableHash(PROPOSAL_PHYSICAL_POLICY);

const RECORD_LIMITS: CanonicalJsonLimits = Object.freeze({
  maxBytes: 72 * 1024 * 1024,
  maxDepth: 16,
  maxNodes: 1_000_000,
  maxStringScalars: PROPOSAL_PHYSICAL_LIMITS.text.maximumTextScalars,
});

const TEXT_RECORD_LIMITS: CanonicalJsonLimits = Object.freeze({
  maxBytes: PROPOSAL_PHYSICAL_LIMITS.text.maximumBytes,
  maxDepth: 10,
  maxNodes: 50_000,
  maxStringScalars: PROPOSAL_PHYSICAL_LIMITS.text.maximumTextScalars,
});

export function newProposalSettlementId(): string {
  return `transition_${crypto.randomBytes(16).toString("hex")}`;
}

export function newProposalSettlementCommandId(): string {
  return `command_${crypto.randomBytes(16).toString("hex")}`;
}

export function newProposalAttemptId(): string {
  return `attempt_${crypto.randomBytes(16).toString("hex")}`;
}

export function canTransitionProposalStatus(
  from: ProposalSettlementStatus,
  to: ProposalSettlementStatus,
): boolean {
  if (!isSettlementStatus(from) || !isSettlementStatus(to)) return false;
  return from === to || PROPOSAL_STATUS_TRANSITIONS[from].includes(to);
}

export function assertProposalStatusTransition(
  from: ProposalSettlementStatus,
  to: ProposalSettlementStatus,
): void {
  if (!canTransitionProposalStatus(from, to)) {
    throw new TypeError(`Invalid proposal transition ${from} → ${to}`);
  }
}

export function assertProposalPath(value: unknown, label = "proposal path"): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`Invalid ${label}`);
  }
  const bytes = Buffer.from(value, "utf8");
  if (
    bytes.length > PROPOSAL_PHYSICAL_LIMITS.path.maximumBytes
    || !Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)
    || value.startsWith("/")
    || value.endsWith("/")
    || value.includes("\\")
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  const components = value.split("/");
  if (components.some(component =>
    component.length === 0
    || component === "."
    || component === ".."
    || Buffer.byteLength(component, "utf8")
      > PROPOSAL_PHYSICAL_LIMITS.path.maximumComponentBytes
  )) {
    throw new TypeError(`Invalid ${label}`);
  }
}

export function isWorkflowInternalProposalPath(value: string): boolean {
  assertProposalPath(value);
  return value.split("/").some(component =>
    component.startsWith(".pi-workflow-"));
}

export function isGitAuthorityProposalPath(value: string): boolean {
  assertProposalPath(value);
  return value.split("/").includes(".git");
}

export function deriveProposalObjectBinding(input: {
  transitionId: string;
  role: Exclude<ProposalPhysicalObjectBinding["role"], "Q">;
  selectionId: string | null;
  sourceObjectId: string;
  policyHash?: string;
}): ProposalPhysicalObjectBinding {
  assertPattern(input.transitionId, TRANSITION_ID, "proposal transition id");
  if (!["W", "P", "C", "F"].includes(input.role)) {
    throw new TypeError("Invalid proposal object role");
  }
  assertPattern(input.sourceObjectId, OBJECT_ID, "proposal source object id");
  const policyHash = input.policyHash ?? PROPOSAL_PHYSICAL_POLICY_HASH;
  assertHash(policyHash, "proposal policy hash");
  const executionRole = input.role === "W" || input.role === "P";
  if (executionRole !== (input.selectionId === null)) {
    throw new TypeError("Proposal object role and selection binding differ");
  }
  if (!executionRole) {
    assertPattern(input.selectionId, SELECTION_ID, "proposal selection id");
  }
  const identity = stableHash({
    format: "pi-workflow-proposal-object-identity",
    transitionId: input.transitionId,
    role: input.role,
    selectionId: input.selectionId,
    policyHash,
  });
  const objectId = `obj_${identity.slice(7, 39)}`;
  const body = {
    format: "pi-workflow-proposal-object-binding" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    transitionId: input.transitionId,
    objectId,
    storageName: objectId,
    role: input.role,
    selectionId: input.selectionId,
    sourceObjectId: input.sourceObjectId,
    expectedReadOnly: input.role === "P" || input.role === "F",
    policyHash,
  };
  return normalizeProposalPhysicalObjectBinding({
    ...body,
    bindingHash: recordHash("object-binding", body),
  });
}

export function normalizeProposalPhysicalObjectBinding(
  input: unknown,
): ProposalPhysicalObjectBinding {
  const value = canonicalRecord(input, "proposal object binding");
  exactKeys(value, [
    "format", "formatVersion", "transitionId", "objectId", "storageName",
    "role", "selectionId", "sourceObjectId", "expectedReadOnly",
    "policyHash", "bindingHash",
  ], "proposal object binding");
  if (
    value.format !== "pi-workflow-proposal-object-binding"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal object binding uses another format");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertPattern(value.objectId, OBJECT_ID, "proposal object id");
  if (value.storageName !== value.objectId) {
    throw new TypeError("Proposal object storage name changed identity");
  }
  if (!["W", "P", "C", "F"].includes(String(value.role))) {
    throw new TypeError("Invalid proposal object role");
  }
  const role = value.role as ProposalPhysicalObjectBinding["role"];
  assertPattern(value.sourceObjectId, OBJECT_ID, "proposal source object id");
  assertBoolean(value.expectedReadOnly, "proposal expected read-only state");
  assertHash(value.policyHash, "proposal policy hash");
  const executionRole = role === "W" || role === "P";
  if (executionRole) {
    if (value.selectionId !== null) {
      throw new TypeError("Execution object cannot bind a selection");
    }
  } else {
    assertPattern(value.selectionId, SELECTION_ID, "proposal selection id");
  }
  if (value.expectedReadOnly !== (role === "P" || role === "F")) {
    throw new TypeError("Proposal object mutability differs from its role");
  }
  assertRecordHash(value, "bindingHash", "object-binding");
  const expected = deriveObjectIdFromBinding(value as unknown as ProposalPhysicalObjectBinding);
  if (value.objectId !== expected) {
    throw new TypeError("Proposal object id is not deterministic");
  }
  return deepFreezeJson(value) as unknown as ProposalPhysicalObjectBinding;
}

export function createProposalSettlementReservation(input: {
  transitionId?: string;
  projectId: string;
  source: ProposalSourceCheckpointReference;
  runId: string;
  reservedAt: string;
  policyHash?: string;
}): ProposalSettlementReservation {
  const transitionId = input.transitionId ?? newProposalSettlementId();
  const policyHash = input.policyHash ?? PROPOSAL_PHYSICAL_POLICY_HASH;
  const writableObject = deriveProposalObjectBinding({
    transitionId,
    role: "W",
    selectionId: null,
    sourceObjectId: input.source.objectId,
    policyHash,
  });
  const proposalObject = deriveProposalObjectBinding({
    transitionId,
    role: "P",
    selectionId: null,
    sourceObjectId: writableObject.objectId,
    policyHash,
  });
  const body = {
    format: "pi-workflow-proposal-settlement-reservation" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    transitionId,
    projectId: input.projectId,
    source: structuredClone(input.source),
    runId: input.runId,
    policyHash,
    writableObject,
    proposalObject,
    reservedAt: input.reservedAt,
  };
  return normalizeProposalSettlementReservation({
    ...body,
    reservationHash: recordHash("transition-reservation", body),
  });
}

export function normalizeProposalSettlementReservation(
  input: unknown,
): ProposalSettlementReservation {
  const value = canonicalRecord(input, "proposal transition reservation");
  exactKeys(value, [
    "format", "formatVersion", "transitionId", "projectId", "source",
    "runId", "policyHash", "writableObject", "proposalObject", "reservedAt",
    "reservationHash",
  ], "proposal transition reservation");
  if (
    value.format !== "pi-workflow-proposal-settlement-reservation"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal transition uses another format");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertPattern(value.projectId, PROJECT_ID, "proposal project id");
  const source = normalizeSourceCheckpoint(value.source);
  assertPattern(value.runId, RUN_ID, "workflow run id");
  assertHash(value.policyHash, "proposal policy hash");
  const writable = normalizeProposalPhysicalObjectBinding(value.writableObject);
  const proposal = normalizeProposalPhysicalObjectBinding(value.proposalObject);
  if (
    writable.transitionId !== value.transitionId
    || writable.role !== "W"
    || writable.sourceObjectId !== source.objectId
    || writable.policyHash !== value.policyHash
    || proposal.transitionId !== value.transitionId
    || proposal.role !== "P"
    || proposal.sourceObjectId !== writable.objectId
    || proposal.policyHash !== value.policyHash
  ) {
    throw new TypeError("Proposal transition object reservation is inconsistent");
  }
  assertIsoDate(value.reservedAt, "proposal reservation time");
  assertRecordHash(value, "reservationHash", "transition-reservation");
  return deepFreezeJson(value) as unknown as ProposalSettlementReservation;
}

export function createProposalPhysicalObjectReceipt(input: {
  binding: ProposalPhysicalObjectBinding;
  authority: ProposalPhysicalAuthority;
  readOnly: boolean;
  inspectionHash: string;
  createdAt: string;
}): ProposalPhysicalObjectReceipt {
  const binding = normalizeProposalPhysicalObjectBinding(input.binding);
  const authority = normalizePhysicalAuthority(input.authority);
  const authorityHash = recordHash(
    "physical-authority",
    physicalAuthorityIdentity(authority),
  );
  const body = {
    format: "pi-workflow-proposal-object-receipt" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    transitionId: binding.transitionId,
    objectId: binding.objectId,
    role: binding.role,
    bindingHash: binding.bindingHash,
    authority,
    authorityHash,
    readOnly: input.readOnly,
    inspectionHash: input.inspectionHash,
    createdAt: input.createdAt,
  };
  return normalizeProposalPhysicalObjectReceipt({
    ...body,
    receiptHash: recordHash("object-receipt", body),
  }, binding);
}

export function normalizeProposalPhysicalObjectReceipt(
  input: unknown,
  binding?: ProposalPhysicalObjectBinding,
): ProposalPhysicalObjectReceipt {
  const value = canonicalRecord(input, "proposal object receipt");
  exactKeys(value, [
    "format", "formatVersion", "transitionId", "objectId", "role",
    "bindingHash", "authority", "authorityHash", "readOnly",
    "inspectionHash", "createdAt", "receiptHash",
  ], "proposal object receipt");
  if (
    value.format !== "pi-workflow-proposal-object-receipt"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal object receipt uses another format");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertPattern(value.objectId, OBJECT_ID, "proposal object id");
  if (!["W", "P", "C", "F"].includes(String(value.role))) {
    throw new TypeError("Invalid proposal receipt role");
  }
  assertHash(value.bindingHash, "proposal object binding hash");
  const authority = normalizePhysicalAuthority(value.authority);
  if (
    value.authorityHash !== recordHash(
      "physical-authority",
      physicalAuthorityIdentity(authority),
    )
  ) {
    throw new TypeError("Proposal physical authority hash changed");
  }
  assertBoolean(value.readOnly, "proposal object read-only state");
  assertHash(value.inspectionHash, "proposal object inspection hash");
  assertIsoDate(value.createdAt, "proposal object receipt time");
  assertRecordHash(value, "receiptHash", "object-receipt");
  if (binding) {
    const normalized = normalizeProposalPhysicalObjectBinding(binding);
    if (
      value.transitionId !== normalized.transitionId
      || value.objectId !== normalized.objectId
      || value.role !== normalized.role
      || value.bindingHash !== normalized.bindingHash
      || value.readOnly !== normalized.expectedReadOnly
    ) {
      throw new TypeError("Proposal object receipt does not match its binding");
    }
  }
  return deepFreezeJson(value) as unknown as ProposalPhysicalObjectReceipt;
}

export function createProposalPathState(
  input:
    | { kind: "absent" }
    | { kind: "directory"; mode: number; metadataHash: string }
    | {
        kind: "file";
        mode: number;
        bytes: number;
        contentHash: string;
        metadataHash: string;
        linkCount: number;
        sparse: boolean;
      }
    | {
        kind: "symlink";
        mode: number;
        targetBytes: number;
        targetHash: string;
        metadataHash: string;
        linkCount: number;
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
      },
): ProposalPathState {
  const body = canonicalJsonObject(input, RECORD_LIMITS);
  return normalizeProposalPathState({
    ...body,
    stateHash: recordHash("path-state", body),
  });
}

export function normalizeProposalPathState(input: unknown): ProposalPathState {
  const value = canonicalRecord(input, "proposal path state");
  if (value.kind === "absent") {
    exactKeys(value, ["kind", "stateHash"], "absent proposal path state");
  } else if (value.kind === "directory") {
    exactKeys(value, [
      "kind", "mode", "metadataHash", "stateHash",
    ], "directory proposal path state");
    assertMode(value.mode, "directory mode");
    assertHash(value.metadataHash, "directory metadata hash");
  } else if (value.kind === "file") {
    exactKeys(value, [
      "kind", "mode", "bytes", "contentHash", "metadataHash", "linkCount",
      "sparse", "stateHash",
    ], "file proposal path state");
    assertMode(value.mode, "file mode");
    assertNonNegativeInteger(value.bytes, "file byte count");
    if (value.bytes > PROPOSAL_PHYSICAL_LIMITS.file.maximumBytes) {
      throw new TypeError("Proposal file exceeds its byte limit");
    }
    assertHash(value.contentHash, "file content hash");
    assertHash(value.metadataHash, "file metadata hash");
    assertPositiveInteger(value.linkCount, "file link count");
    assertBoolean(value.sparse, "file sparse state");
  } else if (value.kind === "symlink") {
    exactKeys(value, [
      "kind", "mode", "targetBytes", "targetHash", "metadataHash",
      "linkCount", "stateHash",
    ], "symlink proposal path state");
    assertMode(value.mode, "symlink mode");
    assertPositiveInteger(value.targetBytes, "symlink target byte count");
    if (value.targetBytes > PROPOSAL_PHYSICAL_LIMITS.file.maximumSymlinkTargetBytes) {
      throw new TypeError("Proposal symlink target exceeds its byte limit");
    }
    assertHash(value.targetHash, "symlink target hash");
    assertHash(value.metadataHash, "symlink metadata hash");
    assertPositiveInteger(value.linkCount, "symlink link count");
  } else if (value.kind === "unsupported") {
    exactKeys(value, [
      "kind", "objectType", "mode", "metadataHash", "stateHash",
    ], "unsupported proposal path state");
    if (![
      "fifo", "socket", "block-device", "character-device", "subvolume",
      "unknown",
    ].includes(String(value.objectType))) {
      throw new TypeError("Invalid unsupported proposal object type");
    }
    assertMode(value.mode, "unsupported object mode");
    assertHash(value.metadataHash, "unsupported object metadata hash");
  } else {
    throw new TypeError("Invalid proposal path state kind");
  }
  assertRecordHash(value, "stateHash", "path-state");
  return deepFreezeJson(value) as unknown as ProposalPathState;
}

export function createProposalObservedInventory(input: {
  transitionId: string;
  sourceObjectId: string;
  proposalObjectId: string;
  collectorReceiptHash: string;
  parserReceiptHash: string;
  comparisonReceiptHash: string;
  entries: Array<{
    path: string;
    before: ProposalPathState;
    after: ProposalPathState;
    dependencyPaths?: string[];
  }>;
  createdAt: string;
}): ProposalObservedInventory {
  const entries = input.entries.map(entry =>
    createObservedChange(input.transitionId, entry));
  entries.sort((left, right) => compareUtf8(left.path, right.path));
  const body = {
    format: "pi-workflow-proposal-observed-inventory" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    transitionId: input.transitionId,
    sourceObjectId: input.sourceObjectId,
    proposalObjectId: input.proposalObjectId,
    collectorReceiptHash: input.collectorReceiptHash,
    parserReceiptHash: input.parserReceiptHash,
    comparisonReceiptHash: input.comparisonReceiptHash,
    complete: true as const,
    entries,
    createdAt: input.createdAt,
  };
  return normalizeProposalObservedInventory({
    ...body,
    inventoryHash: recordHash("observed-inventory", body),
  });
}

export function normalizeProposalObservedInventory(
  input: unknown,
): ProposalObservedInventory {
  const value = canonicalRecord(input, "proposal observed inventory");
  exactKeys(value, [
    "format", "formatVersion", "transitionId", "sourceObjectId",
    "proposalObjectId", "collectorReceiptHash", "parserReceiptHash",
    "comparisonReceiptHash", "complete", "entries", "createdAt",
    "inventoryHash",
  ], "proposal observed inventory");
  if (
    value.format !== "pi-workflow-proposal-observed-inventory"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
    || value.complete !== true
  ) {
    throw new TypeError("Proposal observed inventory uses another format");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertPattern(value.sourceObjectId, OBJECT_ID, "inventory source object id");
  assertPattern(value.proposalObjectId, OBJECT_ID, "inventory proposal object id");
  assertHash(value.collectorReceiptHash, "collector receipt hash");
  assertHash(value.parserReceiptHash, "parser receipt hash");
  assertHash(value.comparisonReceiptHash, "comparison receipt hash");
  if (
    !Array.isArray(value.entries)
    || value.entries.length > PROPOSAL_PHYSICAL_LIMITS.path.maximumInventoryEntries
  ) {
    throw new TypeError("Proposal observed inventory exceeds its path limit");
  }
  let previous: string | undefined;
  let aggregatePathBytes = 0;
  for (const entry of value.entries) {
    const normalized = normalizeObservedChange(
      entry,
      value.transitionId as string,
    );
    if (previous !== undefined && compareUtf8(previous, normalized.path) >= 0) {
      throw new TypeError("Proposal observed inventory order is not canonical");
    }
    previous = normalized.path;
    aggregatePathBytes += Buffer.byteLength(normalized.path, "utf8");
    aggregatePathBytes += normalized.dependencyPaths.reduce(
      (total, dependency) => total + Buffer.byteLength(dependency, "utf8"),
      0,
    );
  }
  if (aggregatePathBytes > PROPOSAL_PHYSICAL_LIMITS.path.maximumAggregateBytes) {
    throw new TypeError("Proposal observed inventory exceeds aggregate path bytes");
  }
  assertIsoDate(value.createdAt, "proposal inventory creation time");
  assertRecordHash(value, "inventoryHash", "observed-inventory");
  return deepFreezeJson(value) as unknown as ProposalObservedInventory;
}

export function createProposalProtectedSet(input: {
  inventory: ProposalObservedInventory;
  entries: Array<{ changeId: string; reasons: ProposalProtectedChange["reasons"] }>;
  createdAt: string;
}): ProposalProtectedSet {
  const inventory = normalizeProposalObservedInventory(input.inventory);
  const changes = new Map(inventory.entries.map(entry => [entry.changeId, entry]));
  const entries = input.entries.map(entry => {
    const change = changes.get(entry.changeId);
    if (!change) throw new TypeError(`Unknown protected change ${entry.changeId}`);
    const reasons = sortedUnique(
      entry.reasons,
      "proposal protection reasons",
      value => {
        if (
          typeof value !== "string"
          || !PROPOSAL_PROTECTION_REASONS.includes(
            value as ProposalProtectedChange["reasons"][number],
          )
        ) {
          throw new TypeError("Invalid proposal protection reason");
        }
        return value as ProposalProtectedChange["reasons"][number];
      },
    );
    if (reasons.length === 0) {
      throw new TypeError("Protected proposal change requires a reason");
    }
    const core = {
      changeId: change.changeId,
      path: change.path,
      reasons,
    };
    const protectionHash = recordHash("protected-change", core);
    return {
      protectionId: `protection_${protectionHash.slice(7, 39)}`,
      ...core,
      protectionHash,
    };
  }).sort((left, right) => compareUtf8(left.path, right.path));
  const body = {
    format: "pi-workflow-proposal-protected-set" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    transitionId: inventory.transitionId,
    inventoryHash: inventory.inventoryHash,
    entries,
    createdAt: input.createdAt,
  };
  return normalizeProposalProtectedSet({
    ...body,
    protectedSetHash: recordHash("protected-set", body),
  }, inventory);
}

export function normalizeProposalProtectedSet(
  input: unknown,
  inventory?: ProposalObservedInventory,
): ProposalProtectedSet {
  const value = canonicalRecord(input, "proposal protected set");
  exactKeys(value, [
    "format", "formatVersion", "transitionId", "inventoryHash", "entries",
    "createdAt", "protectedSetHash",
  ], "proposal protected set");
  if (
    value.format !== "pi-workflow-proposal-protected-set"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal protected set uses another format");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertHash(value.inventoryHash, "proposal inventory hash");
  if (!Array.isArray(value.entries)) {
    throw new TypeError("Proposal protected entries must be an array");
  }
  const bound = inventory
    ? normalizeProposalObservedInventory(inventory)
    : undefined;
  if (
    bound
    && (
      value.transitionId !== bound.transitionId
      || value.inventoryHash !== bound.inventoryHash
    )
  ) {
    throw new TypeError("Proposal protected set does not bind its inventory");
  }
  const changes = new Map(bound?.entries.map(entry => [entry.changeId, entry]));
  let previous: string | undefined;
  for (const entry of value.entries) {
    const normalized = normalizeProtectedChange(entry);
    if (previous !== undefined && compareUtf8(previous, normalized.path) >= 0) {
      throw new TypeError("Proposal protected set order is not canonical");
    }
    previous = normalized.path;
    const change = changes.get(normalized.changeId);
    if (bound && (!change || change.path !== normalized.path)) {
      throw new TypeError("Proposal protected change is absent from O");
    }
  }
  assertIsoDate(value.createdAt, "proposal protected set creation time");
  assertRecordHash(value, "protectedSetHash", "protected-set");
  return deepFreezeJson(value) as unknown as ProposalProtectedSet;
}

export function createProposalSelection(input: {
  inventory: ProposalObservedInventory;
  protectedSet: ProposalProtectedSet;
  createdAt: string;
}): ProposalSelection {
  const inventory = normalizeProposalObservedInventory(input.inventory);
  const protectedSet = normalizeProposalProtectedSet(
    input.protectedSet,
    inventory,
  );
  const core = {
    format: "pi-workflow-proposal-selection" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    transitionId: inventory.transitionId,
    proposalObjectId: inventory.proposalObjectId,
    inventoryHash: inventory.inventoryHash,
    protectedSetHash: protectedSet.protectedSetHash,
    createdAt: input.createdAt,
  };
  const selectionHash = recordHash("selection", core);
  return normalizeProposalSelection({
    ...core,
    selectionId: `selection_${selectionHash.slice(7, 39)}`,
    selectionHash,
  }, { inventory, protectedSet });
}

export function normalizeProposalSelection(
  input: unknown,
  binding?: {
    inventory: ProposalObservedInventory;
    protectedSet: ProposalProtectedSet;
  },
): ProposalSelection {
  const value = canonicalRecord(input, "proposal selection");
  exactKeys(value, [
    "format", "formatVersion", "transitionId", "proposalObjectId",
    "inventoryHash", "protectedSetHash", "createdAt", "selectionId",
    "selectionHash",
  ], "proposal selection");
  if (
    value.format !== "pi-workflow-proposal-selection"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal selection uses another format");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertPattern(value.proposalObjectId, OBJECT_ID, "proposal object id");
  assertHash(value.inventoryHash, "proposal selection inventory hash");
  assertHash(value.protectedSetHash, "proposal selection protected-set hash");
  assertIsoDate(value.createdAt, "proposal selection creation time");
  assertPattern(value.selectionId, SELECTION_ID, "proposal selection id");
  assertRecordHash(value, "selectionHash", "selection", ["selectionId"]);
  if (value.selectionId !== `selection_${String(value.selectionHash).slice(7, 39)}`) {
    throw new TypeError("Proposal selection id is not content-addressed");
  }

  if (binding) {
    const inventory = normalizeProposalObservedInventory(binding.inventory);
    const protectedSet = normalizeProposalProtectedSet(
      binding.protectedSet,
      inventory,
    );
    if (
      value.transitionId !== inventory.transitionId
      || value.proposalObjectId !== inventory.proposalObjectId
      || value.inventoryHash !== inventory.inventoryHash
      || value.protectedSetHash !== protectedSet.protectedSetHash
    ) {
      throw new TypeError("Proposal selection does not bind current O and H");
    }
  }
  return deepFreezeJson(value) as unknown as ProposalSelection;
}

export function createProposalPublicationManifest(input: {
  selection: ProposalSelection;
  inventory: ProposalObservedInventory;
  protectedSet: ProposalProtectedSet;
  curatedObject: ProposalPhysicalObjectBinding;
  finalObject: ProposalPhysicalObjectBinding;
  sourceObjectId: string;
  policyHash?: string;
  createdAt: string;
}): ProposalPublicationManifest {
  const inventory = normalizeProposalObservedInventory(input.inventory);
  const protectedSet = normalizeProposalProtectedSet(
    input.protectedSet,
    inventory,
  );
  const selection = normalizeProposalSelection(input.selection, {
    inventory,
    protectedSet,
  });
  const curated = normalizeProposalPhysicalObjectBinding(
    input.curatedObject,
  );
  const final = normalizeProposalPhysicalObjectBinding(input.finalObject);
  const protectedIds = new Set(
    protectedSet.entries.map(entry => entry.changeId),
  );
  const entries = inventory.entries
    .filter(change => !protectedIds.has(change.changeId))
    .map(change => {
    const core = {
      path: change.path,
      changeId: change.changeId,
      operation: change.operation,
      beforeStateHash: change.before.stateHash,
      proposalStateHash: change.after.stateHash,
    };
    return {
      ...core,
      entryHash: recordHash("publication-manifest-entry", core),
    };
  }).sort((left, right) => compareUtf8(left.path, right.path));
  const body = {
    format: "pi-workflow-proposal-publication-manifest" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    transitionId: selection.transitionId,
    selectionId: selection.selectionId,
    sourceObjectId: input.sourceObjectId,
    proposalObjectId: selection.proposalObjectId,
    curatedBindingHash: curated.bindingHash,
    finalBindingHash: final.bindingHash,
    policyHash: input.policyHash ?? PROPOSAL_PHYSICAL_POLICY_HASH,
    entries,
    createdAt: input.createdAt,
  };
  return normalizeProposalPublicationManifest({
    ...body,
    manifestHash: recordHash("publication-manifest", body),
  }, {
    selection,
    inventory,
    protectedSet,
    curatedObject: curated,
    finalObject: final,
  });
}

export function normalizeProposalPublicationManifest(
  input: unknown,
  binding?: {
    selection: ProposalSelection;
    inventory: ProposalObservedInventory;
    protectedSet: ProposalProtectedSet;
    curatedObject: ProposalPhysicalObjectBinding;
    finalObject: ProposalPhysicalObjectBinding;
  },
): ProposalPublicationManifest {
  const value = canonicalRecord(input, "proposal publication manifest");
  exactKeys(value, [
    "format", "formatVersion", "transitionId", "selectionId",
    "sourceObjectId", "proposalObjectId", "curatedBindingHash",
    "finalBindingHash", "policyHash", "entries", "createdAt", "manifestHash",
  ], "proposal publication manifest");
  if (
    value.format !== "pi-workflow-proposal-publication-manifest"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal publication manifest uses another format");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertPattern(value.selectionId, SELECTION_ID, "proposal selection id");
  assertPattern(value.sourceObjectId, OBJECT_ID, "publication source object id");
  assertPattern(value.proposalObjectId, OBJECT_ID, "publication proposal object id");
  assertHash(value.curatedBindingHash, "curated binding hash");
  assertHash(value.finalBindingHash, "final binding hash");
  assertHash(value.policyHash, "publication policy hash");
  if (
    !Array.isArray(value.entries)
    || value.entries.length
      > PROPOSAL_PHYSICAL_LIMITS.file.maximumPublicationEntries
  ) {
    throw new TypeError("Proposal publication manifest exceeds its entry limit");
  }
  const entries = value.entries.map(normalizePublicationManifestEntry);
  assertCanonicalPathOrder(entries, "publication manifest entries");
  assertIsoDate(value.createdAt, "publication manifest creation time");
  assertRecordHash(value, "manifestHash", "publication-manifest");

  if (binding) {
    const inventory = normalizeProposalObservedInventory(binding.inventory);
    const protectedSet = normalizeProposalProtectedSet(
      binding.protectedSet,
      inventory,
    );
    const selection = normalizeProposalSelection(binding.selection, {
      inventory,
      protectedSet,
    });
    const curated = normalizeProposalPhysicalObjectBinding(
      binding.curatedObject,
    );
    const final = normalizeProposalPhysicalObjectBinding(binding.finalObject);
    if (
      value.transitionId !== selection.transitionId
      || value.selectionId !== selection.selectionId
      || value.sourceObjectId !== curated.sourceObjectId
      || value.proposalObjectId !== selection.proposalObjectId
      || value.curatedBindingHash !== curated.bindingHash
      || value.finalBindingHash !== final.bindingHash
      || curated.selectionId !== selection.selectionId
      || final.selectionId !== selection.selectionId
      || curated.role !== "C"
      || final.role !== "F"
      || final.sourceObjectId !== curated.objectId
    ) {
      throw new TypeError("Proposal publication manifest binding changed");
    }
    const protectedIds = new Set(
      protectedSet.entries.map(entry => entry.changeId),
    );
    const expectedEntries = inventory.entries
      .filter(change => !protectedIds.has(change.changeId))
      .map(change => {
        const core = {
          path: change.path,
          changeId: change.changeId,
          operation: change.operation,
          beforeStateHash: change.before.stateHash,
          proposalStateHash: change.after.stateHash,
        };
        return {
          ...core,
          entryHash: recordHash("publication-manifest-entry", core),
        };
      })
      .sort((left, right) => compareUtf8(left.path, right.path));
    if (stableJson(expectedEntries) !== stableJson(entries)) {
      throw new TypeError("Proposal publication manifest is not exact S");
    }
  }
  return deepFreezeJson(value) as unknown as ProposalPublicationManifest;
}

export function createProposalPublicationReceipt(input: {
  publicationAttemptId: string;
  manifest: ProposalPublicationManifest;
  publisherExecutableHash: string;
  curatedAuthorityHash: string;
  entries: Array<Omit<ProposalPublicationEntryReceipt, "entryReceiptHash">>;
  processEvidenceHash: string;
  completedAt: string;
}): ProposalPublicationReceipt {
  const manifest = normalizeProposalPublicationManifest(input.manifest);
  const entries = input.entries.map(entry => {
    const core = canonicalJsonObject(
      entry,
      RECORD_LIMITS,
    ) as unknown as Omit<
      ProposalPublicationEntryReceipt,
      "entryReceiptHash"
    >;
    return {
      ...core,
      entryReceiptHash: recordHash("publication-entry-receipt", core),
    };
  }).sort((left, right) => compareUtf8(
    String(left.path),
    String(right.path),
  )) as unknown as ProposalPublicationEntryReceipt[];
  const body = {
    format: "pi-workflow-proposal-publication-receipt" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    publicationAttemptId: input.publicationAttemptId,
    transitionId: manifest.transitionId,
    selectionId: manifest.selectionId,
    manifestHash: manifest.manifestHash,
    publisherExecutableHash: input.publisherExecutableHash,
    curatedAuthorityHash: input.curatedAuthorityHash,
    entries,
    synchronized: true as const,
    publisherAbsent: true as const,
    processEvidenceHash: input.processEvidenceHash,
    completedAt: input.completedAt,
  };
  return normalizeProposalPublicationReceipt({
    ...body,
    receiptHash: recordHash("publication-receipt", body),
  }, manifest);
}

export function normalizeProposalPublicationReceipt(
  input: unknown,
  manifest?: ProposalPublicationManifest,
): ProposalPublicationReceipt {
  const value = canonicalRecord(input, "proposal publication receipt");
  exactKeys(value, [
    "format", "formatVersion", "publicationAttemptId", "transitionId",
    "selectionId", "manifestHash", "publisherExecutableHash",
    "curatedAuthorityHash", "entries", "synchronized", "publisherAbsent",
    "processEvidenceHash", "completedAt", "receiptHash",
  ], "proposal publication receipt");
  if (
    value.format !== "pi-workflow-proposal-publication-receipt"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
    || value.synchronized !== true
    || value.publisherAbsent !== true
  ) {
    throw new TypeError("Proposal publication receipt is not a complete success");
  }
  assertPattern(
    value.publicationAttemptId,
    PUBLICATION_ATTEMPT_ID,
    "publication attempt id",
  );
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertPattern(value.selectionId, SELECTION_ID, "proposal selection id");
  assertHash(value.manifestHash, "publication manifest hash");
  assertHash(value.publisherExecutableHash, "publisher executable hash");
  assertHash(value.curatedAuthorityHash, "curated authority hash");
  if (!Array.isArray(value.entries)) {
    throw new TypeError("Publication receipt entries must be an array");
  }
  const entries = value.entries.map(normalizePublicationEntryReceipt);
  assertCanonicalPathOrder(entries, "publication receipt entries");
  assertHash(value.processEvidenceHash, "publisher process evidence hash");
  assertIsoDate(value.completedAt, "publication completion time");
  assertRecordHash(value, "receiptHash", "publication-receipt");
  if (manifest) {
    const bound = normalizeProposalPublicationManifest(manifest);
    if (
      value.transitionId !== bound.transitionId
      || value.selectionId !== bound.selectionId
      || value.manifestHash !== bound.manifestHash
      || entries.length !== bound.entries.length
    ) {
      throw new TypeError("Publication receipt does not bind its manifest");
    }
    for (let index = 0; index < entries.length; index++) {
      const receipt = entries[index]!;
      const expected = bound.entries[index]!;
      if (
        receipt.path !== expected.path
        || receipt.changeId !== expected.changeId
        || receipt.beforeStateHash !== expected.beforeStateHash
        || receipt.sourceStateHash !== expected.proposalStateHash
        || receipt.resultStateHash !== expected.proposalStateHash
      ) {
        throw new TypeError("Publication receipt entry differs from its manifest");
      }
    }
  }
  return deepFreezeJson(value) as unknown as ProposalPublicationReceipt;
}

export function createProposalFinalInspection(
  input: Omit<ProposalFinalInspection, "format" | "formatVersion" |
    "inspectionId" | "inspectionHash">,
): ProposalFinalInspection {
  const core = {
    format: "pi-workflow-proposal-final-inspection" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    ...structuredClone(input),
  };
  const inspectionHash = recordHash("final-inspection", core);
  return normalizeProposalFinalInspection({
    ...core,
    inspectionId: `inspection_${inspectionHash.slice(7, 39)}`,
    inspectionHash,
  });
}

export function normalizeProposalFinalInspection(
  input: unknown,
): ProposalFinalInspection {
  const value = canonicalRecord(input, "proposal final inspection");
  exactKeys(value, [
    "format", "formatVersion", "inspectionId", "transitionId", "selectionId",
    "finalObjectId", "finalObjectReceiptHash", "manifestHash",
    "publicationReceiptHash", "policyHash", "inspectorExecutableHash",
    "outcome", "selectedStatesMatch", "unselectedProposalStateAbsent",
    "globalTopologySupported", "evidenceArtifactHash", "inspectedAt",
    "inspectionHash",
  ], "proposal final inspection");
  if (
    value.format !== "pi-workflow-proposal-final-inspection"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal final inspection uses another format");
  }
  assertPattern(value.inspectionId, INSPECTION_ID, "final inspection id");
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertPattern(value.selectionId, SELECTION_ID, "proposal selection id");
  assertPattern(value.finalObjectId, OBJECT_ID, "final object id");
  for (const [field, label] of [
    ["finalObjectReceiptHash", "final object receipt hash"],
    ["manifestHash", "publication manifest hash"],
    ["publicationReceiptHash", "publication receipt hash"],
    ["policyHash", "final inspection policy hash"],
    ["inspectorExecutableHash", "inspector executable hash"],
    ["evidenceArtifactHash", "final inspection evidence artifact hash"],
  ] as const) {
    assertHash(value[field], label);
  }
  if (value.outcome !== "passed" && value.outcome !== "failed") {
    throw new TypeError("Invalid proposal final inspection outcome");
  }
  for (const field of [
    "selectedStatesMatch",
    "unselectedProposalStateAbsent",
    "globalTopologySupported",
  ] as const) {
    assertBoolean(value[field], `final inspection ${field}`);
  }
  const passes = value.selectedStatesMatch === true
    && value.unselectedProposalStateAbsent === true
    && value.globalTopologySupported === true;
  if ((value.outcome === "passed") !== passes) {
    throw new TypeError("Proposal final inspection outcome is inconsistent");
  }
  assertIsoDate(value.inspectedAt, "final inspection time");
  assertRecordHash(
    value,
    "inspectionHash",
    "final-inspection",
    ["inspectionId"],
  );
  if (
    value.inspectionId
      !== `inspection_${String(value.inspectionHash).slice(7, 39)}`
  ) {
    throw new TypeError("Final inspection id is not content-addressed");
  }
  return deepFreezeJson(value) as unknown as ProposalFinalInspection;
}

export function createProposalVerificationResult(
  input: Omit<ProposalVerificationResult, "format" | "formatVersion" |
    "verificationId" | "resultHash" | "checks"> & {
      checks: Array<Omit<ProposalVerificationCheck, "checkId" | "checkHash">>;
    },
): ProposalVerificationResult {
  const checks = input.checks.map(check => {
    const core = canonicalJsonObject(check, RECORD_LIMITS);
    const checkHash = recordHash("verification-check", core);
    return {
      ...core,
      checkId: `verification_${checkHash.slice(7, 39)}`,
      checkHash,
    };
  }).sort((left, right) => compareUtf8(
    String(left.checkId),
    String(right.checkId),
  )) as unknown as ProposalVerificationCheck[];
  const core = {
    format: "pi-workflow-proposal-verification" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    ...structuredClone(input),
    checks,
  };
  const resultHash = recordHash("verification-result", core);
  return normalizeProposalVerificationResult({
    ...core,
    verificationId: `verification_${resultHash.slice(7, 39)}`,
    resultHash,
  });
}

export function normalizeProposalVerificationResult(
  input: unknown,
): ProposalVerificationResult {
  const value = canonicalRecord(input, "proposal verification result");
  exactKeys(value, [
    "format", "formatVersion", "verificationId", "transitionId",
    "selectionId", "finalObjectId", "finalObjectReceiptHash", "policyHash",
    "profileHash", "cleanSource", "verificationWritesDiscarded", "outcome",
    "checks", "startedAt", "completedAt", "resultHash",
  ], "proposal verification result");
  if (
    value.format !== "pi-workflow-proposal-verification"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal verification uses another format");
  }
  assertPattern(value.verificationId, VERIFICATION_ID, "verification id");
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertPattern(value.selectionId, SELECTION_ID, "proposal selection id");
  assertPattern(value.finalObjectId, OBJECT_ID, "verification final object id");
  assertHash(value.finalObjectReceiptHash, "verification final receipt hash");
  assertHash(value.policyHash, "verification policy hash");
  assertHash(value.profileHash, "verification profile hash");
  if (
    value.cleanSource !== "immutable-f"
    && value.cleanSource !== "fresh-f-derivative"
  ) {
    throw new TypeError("Verification did not use clean F");
  }
  if (value.verificationWritesDiscarded !== true) {
    throw new TypeError("Verification writes were not discarded");
  }
  if (!["passed", "failed", "error"].includes(String(value.outcome))) {
    throw new TypeError("Invalid proposal verification outcome");
  }
  if (!Array.isArray(value.checks) || value.checks.length === 0) {
    throw new TypeError("Proposal verification requires at least one check");
  }
  const checks = value.checks.map(normalizeVerificationCheck);
  let previous: string | undefined;
  for (const check of checks) {
    if (previous !== undefined && compareUtf8(previous, check.checkId) >= 0) {
      throw new TypeError("Proposal verification check order is not canonical");
    }
    previous = check.checkId;
  }
  const aggregate = checks.some(check => check.outcome === "error")
    ? "error"
    : checks.some(check => check.outcome === "failed")
      ? "failed"
      : "passed";
  if (value.outcome !== aggregate) {
    throw new TypeError("Proposal verification aggregate outcome changed");
  }
  assertChronology(value.startedAt, value.completedAt, "proposal verification");
  assertRecordHash(value, "resultHash", "verification-result", ["verificationId"]);
  if (
    value.verificationId
      !== `verification_${String(value.resultHash).slice(7, 39)}`
  ) {
    throw new TypeError("Proposal verification id is not content-addressed");
  }
  return deepFreezeJson(value) as unknown as ProposalVerificationResult;
}

export function createProposalProcessAbsenceEvidence(input: {
  transitionId: string;
  selectionId: string;
  finalObjectId: string;
  entries: Array<Omit<ProposalProcessAbsenceEntry, "entryHash">>;
  evidenceArtifactHash: string;
  checkedAt: string;
}): ProposalProcessAbsenceEvidence {
  const roleOrder = new Map(
    PROPOSAL_PROCESS_ROLES.map((role, index) => [role, index]),
  );
  const entries = input.entries.map(entry => {
    const core = canonicalJsonObject(
      entry,
      RECORD_LIMITS,
    ) as unknown as Omit<ProposalProcessAbsenceEntry, "entryHash">;
    return {
      ...core,
      entryHash: recordHash("process-absence-entry", core),
    };
  }).sort((left, right) =>
    (roleOrder.get(left.role as ProposalProcessAbsenceEntry["role"]) ?? 999)
    - (roleOrder.get(right.role as ProposalProcessAbsenceEntry["role"]) ?? 999)
  ) as unknown as ProposalProcessAbsenceEntry[];
  const complete = entries.length === PROPOSAL_PROCESS_ROLES.length
    && entries.every(entry =>
      entry.absent && entry.residentPids.length === 0);
  const body = {
    format: "pi-workflow-proposal-process-absence" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    transitionId: input.transitionId,
    selectionId: input.selectionId,
    finalObjectId: input.finalObjectId,
    entries,
    complete,
    evidenceArtifactHash: input.evidenceArtifactHash,
    checkedAt: input.checkedAt,
  };
  return normalizeProposalProcessAbsenceEvidence({
    ...body,
    processAbsenceHash: recordHash("process-absence", body),
  });
}

export function normalizeProposalProcessAbsenceEvidence(
  input: unknown,
): ProposalProcessAbsenceEvidence {
  const value = canonicalRecord(input, "proposal process-absence evidence");
  exactKeys(value, [
    "format", "formatVersion", "transitionId", "selectionId",
    "finalObjectId", "entries", "complete", "evidenceArtifactHash",
    "checkedAt", "processAbsenceHash",
  ], "proposal process-absence evidence");
  if (
    value.format !== "pi-workflow-proposal-process-absence"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal process-absence evidence uses another format");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertPattern(value.selectionId, SELECTION_ID, "proposal selection id");
  assertPattern(value.finalObjectId, OBJECT_ID, "final object id");
  if (!Array.isArray(value.entries)) {
    throw new TypeError("Process-absence entries must be an array");
  }
  const entries = value.entries.map(normalizeProcessAbsenceEntry);
  if (
    entries.length !== PROPOSAL_PROCESS_ROLES.length
    || entries.some((entry, index) => entry.role !== PROPOSAL_PROCESS_ROLES[index])
  ) {
    throw new TypeError("Process-absence evidence does not cover every role");
  }
  assertBoolean(value.complete, "process-absence completeness");
  const complete = entries.every(entry =>
    entry.absent && entry.residentPids.length === 0);
  if (value.complete !== complete) {
    throw new TypeError("Process-absence completeness is inconsistent");
  }
  assertHash(value.evidenceArtifactHash, "process-absence artifact hash");
  assertIsoDate(value.checkedAt, "process-absence check time");
  assertRecordHash(value, "processAbsenceHash", "process-absence");
  return deepFreezeJson(value) as unknown as ProposalProcessAbsenceEvidence;
}

export function createProposalFailure(input: {
  transitionId: string;
  attemptId: string;
  failureClass: ProposalFailureClass;
  retryable: boolean;
  summary: string;
  details?: JsonObject;
  occurredAt: string;
}): ProposalFailureRecord {
  const core = {
    format: "pi-workflow-proposal-failure" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    transitionId: input.transitionId,
    attemptId: input.attemptId,
    failureClass: input.failureClass,
    retryable: input.retryable,
    summary: input.summary,
    details: structuredClone(input.details ?? {}),
    occurredAt: input.occurredAt,
  };
  const failureHash = recordHash("failure", core);
  return normalizeProposalFailure({
    ...core,
    failureId: `failure_${failureHash.slice(7, 39)}`,
    failureHash,
  });
}

export function normalizeProposalFailure(input: unknown): ProposalFailureRecord {
  const value = canonicalRecord(input, "proposal failure", TEXT_RECORD_LIMITS);
  exactKeys(value, [
    "format", "formatVersion", "failureId", "transitionId", "attemptId",
    "failureClass", "retryable", "summary", "details", "occurredAt",
    "failureHash",
  ], "proposal failure");
  if (
    value.format !== "pi-workflow-proposal-failure"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal failure uses another format");
  }
  assertPattern(value.failureId, FAILURE_ID, "proposal failure id");
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertPattern(value.attemptId, ATTEMPT_ID, "proposal failure attempt id");
  if (!PROPOSAL_FAILURE_CLASSES.includes(
    value.failureClass as ProposalFailureClass,
  )) {
    throw new TypeError("Invalid proposal failure class");
  }
  assertBoolean(value.retryable, "proposal failure retryability");
  assertText(value.summary, "proposal failure summary");
  canonicalRecord(value.details, "proposal failure details", TEXT_RECORD_LIMITS);
  assertIsoDate(value.occurredAt, "proposal failure time");
  assertRecordHash(value, "failureHash", "failure", ["failureId"]);
  if (value.failureId !== `failure_${String(value.failureHash).slice(7, 39)}`) {
    throw new TypeError("Proposal failure id is not content-addressed");
  }
  return deepFreezeJson(value) as unknown as ProposalFailureRecord;
}

export function createProposalSettlement(
  input: Omit<ProposalSettlementRecord, "format" | "formatVersion" |
    "settlementId" | "classification" | "settlementHash">,
): ProposalSettlementRecord {
  const body = {
    format: "pi-workflow-proposal-settlement" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    ...structuredClone(input),
    classification: "committed" as const,
  };
  const settlementHash = recordHash("settlement", body);
  return normalizeProposalSettlement({
    ...body,
    settlementId: `settlement_${settlementHash.slice(7, 39)}`,
    settlementHash,
  });
}

export function normalizeProposalSettlement(
  input: unknown,
): ProposalSettlementRecord {
  const value = canonicalRecord(input, "proposal settlement");
  exactKeys(value, [
    "format", "formatVersion", "settlementId", "transitionId", "projectId",
    "priorAcceptedObjectId", "acceptedObjectId", "acceptedObjectReceiptHash",
    "inventoryHash", "protectedSetHash", "selectionId", "manifestHash",
    "publicationReceiptHash", "finalInspectionHash",
    "verificationResultHash", "processAbsenceHash", "policyHash",
    "classification", "settledAt", "settlementHash",
  ], "proposal settlement");
  if (
    value.format !== "pi-workflow-proposal-settlement"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
    || value.classification !== "committed"
  ) {
    throw new TypeError("Proposal settlement uses another committed format");
  }
  assertPattern(value.settlementId, SETTLEMENT_ID, "proposal settlement id");
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertPattern(value.projectId, PROJECT_ID, "proposal project id");
  assertPattern(value.priorAcceptedObjectId, OBJECT_ID, "prior accepted object id");
  assertPattern(value.acceptedObjectId, OBJECT_ID, "accepted object id");
  assertPattern(value.selectionId, SELECTION_ID, "settled selection id");
  for (const [field, label] of [
    ["acceptedObjectReceiptHash", "accepted object receipt hash"],
    ["inventoryHash", "settled inventory hash"],
    ["protectedSetHash", "settled protected-set hash"],
    ["manifestHash", "settled manifest hash"],
    ["publicationReceiptHash", "settled publication receipt hash"],
    ["finalInspectionHash", "settled final inspection hash"],
    ["verificationResultHash", "settled verification hash"],
    ["processAbsenceHash", "settled process-absence hash"],
    ["policyHash", "settled policy hash"],
  ] as const) {
    assertHash(value[field], label);
  }
  assertIsoDate(value.settledAt, "proposal settlement time");
  assertRecordHash(value, "settlementHash", "settlement", ["settlementId"]);
  if (
    value.settlementId !== `settlement_${String(value.settlementHash).slice(7, 39)}`
  ) {
    throw new TypeError("Proposal settlement id is not content-addressed");
  }
  return deepFreezeJson(value) as unknown as ProposalSettlementRecord;
}

export function createProposalRecoveryRecord(
  input: Omit<ProposalRecoveryRecord, "format" | "formatVersion" |
    "recoveryHash">,
): ProposalRecoveryRecord {
  const body = {
    format: "pi-workflow-proposal-recovery" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    ...structuredClone(input),
  };
  return normalizeProposalRecoveryRecord({
    ...body,
    recoveryHash: recordHash("recovery", body),
  });
}

export function normalizeProposalRecoveryRecord(
  input: unknown,
): ProposalRecoveryRecord {
  const value = canonicalRecord(input, "proposal recovery record");
  exactKeys(value, [
    "format", "formatVersion", "transitionId", "semanticStatus",
    "semanticRevision", "stateHash", "physicalInventoryHash", "objectIds",
    "classification", "failureClass", "resumeStatus", "classifiedAt",
    "recoveryHash",
  ], "proposal recovery record");
  if (
    value.format !== "pi-workflow-proposal-recovery"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal recovery record uses another format");
  }
  if (value.transitionId !== null) {
    assertPattern(value.transitionId, TRANSITION_ID, "recovery transition id");
  }
  if (value.semanticStatus !== null && !isSettlementStatus(value.semanticStatus)) {
    throw new TypeError("Invalid recovery semantic status");
  }
  if (value.semanticRevision !== null) {
    assertNonNegativeInteger(value.semanticRevision, "recovery semantic revision");
  }
  if ((value.semanticStatus === null) !== (value.semanticRevision === null)) {
    throw new TypeError("Recovery semantic status and revision differ");
  }
  if (value.stateHash !== null) assertHash(value.stateHash, "recovery state hash");
  assertHash(value.physicalInventoryHash, "recovery physical inventory hash");
  const objectIds = sortedIds(value.objectIds, OBJECT_ID, "recovery object ids");
  if (stableJson(objectIds) !== stableJson(value.objectIds)) {
    throw new TypeError("Recovery object ids are not canonical");
  }
  if (!PROPOSAL_RECOVERY_CLASSIFICATIONS.includes(
    value.classification as ProposalRecoveryRecord["classification"],
  )) {
    throw new TypeError("Invalid proposal recovery classification");
  }
  if (
    value.failureClass !== null
    && !PROPOSAL_FAILURE_CLASSES.includes(
      value.failureClass as ProposalFailureClass,
    )
  ) {
    throw new TypeError("Invalid proposal recovery failure class");
  }
  if (value.resumeStatus !== null && !isSettlementStatus(value.resumeStatus)) {
    throw new TypeError("Invalid proposal recovery resume status");
  }
  const semanticPresent = value.semanticStatus !== null;
  if (
    semanticPresent !== (value.transitionId !== null)
    || semanticPresent !== (value.stateHash !== null)
  ) {
    throw new TypeError("Recovery semantic identity is incomplete");
  }
  const expectedRecovery = {
    absent: {
      semanticStatus: null,
      resumeStatus: null,
      failureClass: null,
    },
    "resume-preparing": {
      semanticStatus: "preparing",
      resumeStatus: "preparing",
      failureClass: null,
    },
    "proposal-unresolved": {
      semanticStatus: "proposal-ready",
      resumeStatus: "proposal-ready",
      failureClass: null,
    },
    "resume-projecting": {
      semanticStatus: "projecting",
      resumeStatus: "projecting",
      failureClass: null,
    },
    "resume-settlement": {
      semanticStatus: "physical-ready",
      resumeStatus: "physical-ready",
      failureClass: null,
    },
    accepted: {
      semanticStatus: "accepted",
      resumeStatus: null,
      failureClass: null,
    },
    "retained-rejected": {
      semanticStatus: "rejected",
      resumeStatus: null,
      failureClass: null,
    },
  } as const;
  if (
    value.classification === "absent"
    || value.classification === "resume-preparing"
    || value.classification === "proposal-unresolved"
    || value.classification === "resume-projecting"
    || value.classification === "resume-settlement"
    || value.classification === "accepted"
    || value.classification === "retained-rejected"
  ) {
    const expected = expectedRecovery[value.classification];
    if (
      value.semanticStatus !== expected.semanticStatus
      || value.resumeStatus !== expected.resumeStatus
      || value.failureClass !== expected.failureClass
      || value.classification === "absent"
        && (value.objectIds as JsonValue[]).length !== 0
    ) {
      throw new TypeError("Recovery classification fields are inconsistent");
    }
  } else {
    const expectedFailure = value.classification === "orphaned-physical-object"
      ? "orphaned-physical-object"
      : "unresolved-physical-work";
    if (
      value.failureClass !== expectedFailure
      || value.resumeStatus !== null
    ) {
      throw new TypeError("Physical recovery failure is inconsistent");
    }
  }
  assertIsoDate(value.classifiedAt, "proposal recovery classification time");
  assertRecordHash(value, "recoveryHash", "recovery");
  return deepFreezeJson(value) as unknown as ProposalRecoveryRecord;
}

export function createProposalStatusTransition(input: {
  transitionId: string;
  from: ProposalSettlementStatus | null;
  to: ProposalSettlementStatus;
  causeId: string;
  semanticRevision: number;
  transitionedAt: string;
}): ProposalStatusTransitionRecord {
  const body = {
    format: "pi-workflow-proposal-settlement-status" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    ...input,
  };
  return normalizeProposalStatusTransition({
    ...body,
    transitionHash: recordHash("status-transition", body),
  });
}

export function normalizeProposalStatusTransition(
  input: unknown,
): ProposalStatusTransitionRecord {
  const value = canonicalRecord(input, "proposal status transition");
  exactKeys(value, [
    "format", "formatVersion", "transitionId", "from", "to", "causeId",
    "semanticRevision", "transitionedAt", "transitionHash",
  ], "proposal status transition");
  if (
    value.format !== "pi-workflow-proposal-settlement-status"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal status transition uses another format");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  if (value.from !== null && !isSettlementStatus(value.from)) {
    throw new TypeError("Invalid source proposal status");
  }
  if (!isSettlementStatus(value.to)) {
    throw new TypeError("Invalid target proposal status");
  }
  if (value.from === null) {
    if (value.to !== "preparing" || value.semanticRevision !== 0) {
      throw new TypeError("Initial proposal status transition is invalid");
    }
  } else {
    assertProposalStatusTransition(value.from, value.to);
    assertPositiveInteger(value.semanticRevision, "proposal semantic revision");
  }
  assertSafeId(value.causeId, "proposal transition cause id");
  assertIsoDate(value.transitionedAt, "proposal status transition time");
  assertRecordHash(value, "transitionHash", "status-transition");
  return deepFreezeJson(value) as unknown as ProposalStatusTransitionRecord;
}

export function createProposalSettlementCommand<K extends ProposalSettlementCommandKind>(
  input: {
    commandId?: string;
    transitionId: string;
    expectedRevision: number;
    policyHash?: string;
    kind: K;
    payload: ProposalSettlementCommandPayloads[K];
    issuedAt: string;
  },
): ProposalSettlementCommand<K> {
  const body = {
    format: "pi-workflow-proposal-settlement-command" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    commandId: input.commandId ?? newProposalSettlementCommandId(),
    transitionId: input.transitionId,
    expectedRevision: input.expectedRevision,
    policyHash: input.policyHash ?? PROPOSAL_PHYSICAL_POLICY_HASH,
    kind: input.kind,
    payload: normalizeCommandPayload(input.kind, input.payload),
    issuedAt: input.issuedAt,
  };
  return normalizeProposalSettlementCommand({
    ...body,
    commandHash: recordHash("command", body),
  }) as ProposalSettlementCommand<K>;
}

export function normalizeProposalSettlementCommand(
  input: unknown,
): AnyProposalSettlementCommand {
  const value = canonicalRecord(input, "proposal command");
  exactKeys(value, [
    "format", "formatVersion", "commandId", "transitionId",
    "expectedRevision", "policyHash", "kind", "payload", "issuedAt",
    "commandHash",
  ], "proposal command");
  if (
    value.format !== "pi-workflow-proposal-settlement-command"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal command uses another format");
  }
  assertPattern(value.commandId, COMMAND_ID, "proposal command id");
  assertPattern(value.transitionId, TRANSITION_ID, "proposal transition id");
  assertNonNegativeInteger(value.expectedRevision, "proposal expected revision");
  assertHash(value.policyHash, "proposal command policy hash");
  if (!isCommandKind(value.kind)) {
    throw new TypeError("Invalid proposal command kind");
  }
  normalizeCommandPayload(value.kind, value.payload);
  assertIsoDate(value.issuedAt, "proposal command issue time");
  assertRecordHash(value, "commandHash", "command");
  return deepFreezeJson(value) as unknown as AnyProposalSettlementCommand;
}

export function createProposalSettlementAttempt(input: {
  attemptId?: string;
  command: ProposalSettlementCommand;
  attemptedAt: string;
}): ProposalSettlementCommandAttempt {
  const body = {
    format: "pi-workflow-proposal-settlement-command-attempt" as const,
    formatVersion: PROPOSAL_SETTLEMENT_FORMAT_VERSION,
    attemptId: input.attemptId ?? newProposalAttemptId(),
    command: normalizeProposalSettlementCommand(input.command),
    attemptedAt: input.attemptedAt,
  };
  return normalizeProposalSettlementAttempt({
    ...body,
    attemptHash: recordHash("command-attempt", body),
  });
}

export function normalizeProposalSettlementAttempt(
  input: unknown,
): ProposalSettlementCommandAttempt {
  const value = canonicalRecord(input, "proposal command attempt");
  exactKeys(value, [
    "format", "formatVersion", "attemptId", "command", "attemptedAt",
    "attemptHash",
  ], "proposal command attempt");
  if (
    value.format !== "pi-workflow-proposal-settlement-command-attempt"
    || value.formatVersion !== PROPOSAL_SETTLEMENT_FORMAT_VERSION
  ) {
    throw new TypeError("Proposal command attempt uses another format");
  }
  assertPattern(value.attemptId, ATTEMPT_ID, "proposal command attempt id");
  normalizeProposalSettlementCommand(value.command);
  assertIsoDate(value.attemptedAt, "proposal command attempt time");
  assertRecordHash(value, "attemptHash", "command-attempt");
  return deepFreezeJson(value) as unknown as ProposalSettlementCommandAttempt;
}

function normalizeSourceCheckpoint(
  input: unknown,
): ProposalSourceCheckpointReference {
  const value = canonicalRecord(input, "proposal source checkpoint");
  exactKeys(value, [
    "role", "objectId", "receiptHash", "authorityHash",
    "acceptedLineageHash", "readOnly",
  ], "proposal source checkpoint");
  if (value.role !== "Q" || value.readOnly !== true) {
    throw new TypeError("Proposal source checkpoint is not immutable Q");
  }
  assertPattern(value.objectId, OBJECT_ID, "source checkpoint object id");
  assertHash(value.receiptHash, "source checkpoint receipt hash");
  assertHash(value.authorityHash, "source checkpoint authority hash");
  assertHash(value.acceptedLineageHash, "source accepted lineage hash");
  return deepFreezeJson(value) as unknown as ProposalSourceCheckpointReference;
}

function normalizePhysicalAuthority(input: unknown): ProposalPhysicalAuthority {
  const value = canonicalRecord(input, "proposal physical authority");
  exactKeys(value, [
    "filesystemUuid", "metadataUuid", "subvolumeUuid", "parentUuid",
    "receivedUuid", "subvolumeId", "generation",
  ], "proposal physical authority");
  for (const field of [
    "filesystemUuid",
    "metadataUuid",
    "subvolumeUuid",
    "parentUuid",
    "receivedUuid",
  ] as const) {
    assertPattern(value[field], UUID, `physical authority ${field}`);
  }
  assertDecimal(value.subvolumeId, "physical authority subvolume id");
  assertDecimal(value.generation, "physical authority generation");
  return deepFreezeJson(value) as unknown as ProposalPhysicalAuthority;
}

function physicalAuthorityIdentity(
  authority: ProposalPhysicalAuthority,
): Omit<ProposalPhysicalAuthority, "generation"> {
  const { generation: _generation, ...identity } = authority;
  return identity;
}

function deriveObjectIdFromBinding(
  value: ProposalPhysicalObjectBinding,
): string {
  const identity = stableHash({
    format: "pi-workflow-proposal-object-identity",
    transitionId: value.transitionId,
    role: value.role,
    selectionId: value.selectionId,
    policyHash: value.policyHash,
  });
  return `obj_${identity.slice(7, 39)}`;
}

function createObservedChange(
  transitionId: string,
  input: {
    path: string;
    before: ProposalPathState;
    after: ProposalPathState;
    dependencyPaths?: string[];
  },
): ProposalObservedChange {
  assertPattern(transitionId, TRANSITION_ID, "proposal transition id");
  assertProposalPath(input.path, "observed proposal path");
  if (isWorkflowInternalProposalPath(input.path)) {
    throw new TypeError(
      "Workflow-internal proposal path prevents a complete inventory",
    );
  }
  const before = normalizeProposalPathState(input.before);
  const after = normalizeProposalPathState(input.after);
  if (
    before.kind === "absent"
    && after.kind === "absent"
  ) {
    throw new TypeError("Observed proposal change cannot be absent on both sides");
  }
  if (
    before.stateHash === after.stateHash
    && stableJson(before) === stableJson(after)
  ) {
    throw new TypeError("Observed proposal change is semantically unchanged");
  }
  const dependencyPaths = sortedProposalPaths(
    input.dependencyPaths ?? [],
    "observed change dependency paths",
  );
  if (
    dependencyPaths.length
      > PROPOSAL_PHYSICAL_LIMITS.path.maximumDependenciesPerChange
  ) {
    throw new TypeError("Observed change exceeds its dependency path limit");
  }
  const operation = before.kind === "absent"
    ? "create"
    : after.kind === "absent"
      ? "delete"
      : "replace";
  const core = {
    transitionId,
    path: input.path,
    operation,
    before,
    after,
    dependencyPaths,
  };
  const changeHash = recordHash("observed-change", core);
  return {
    changeId: `change_${changeHash.slice(7, 39)}`,
    path: input.path,
    operation,
    before,
    after,
    dependencyPaths,
    changeHash,
  };
}

function normalizeObservedChange(
  input: unknown,
  transitionId: string,
): ProposalObservedChange {
  const value = canonicalRecord(input, "proposal observed change");
  exactKeys(value, [
    "changeId", "path", "operation", "before", "after", "dependencyPaths",
    "changeHash",
  ], "proposal observed change");
  assertPattern(value.changeId, CHANGE_ID, "observed change id");
  assertProposalPath(value.path, "observed proposal path");
  if (isWorkflowInternalProposalPath(value.path)) {
    throw new TypeError(
      "Workflow-internal proposal path prevents a complete inventory",
    );
  }
  const before = normalizeProposalPathState(value.before);
  const after = normalizeProposalPathState(value.after);
  const expectedOperation = before.kind === "absent"
    ? "create"
    : after.kind === "absent"
      ? "delete"
      : "replace";
  if (
    before.kind === "absent" && after.kind === "absent"
    || before.stateHash === after.stateHash
      && stableJson(before) === stableJson(after)
    || value.operation !== expectedOperation
  ) {
    throw new TypeError("Proposal observed change operation is invalid");
  }
  const dependencies = sortedProposalPaths(
    value.dependencyPaths,
    "observed change dependency paths",
  );
  if (
    dependencies.length
      > PROPOSAL_PHYSICAL_LIMITS.path.maximumDependenciesPerChange
    || stableJson(dependencies) !== stableJson(value.dependencyPaths)
  ) {
    throw new TypeError("Observed change dependencies are not canonical");
  }
  const core = {
    transitionId,
    path: value.path,
    operation: value.operation,
    before,
    after,
    dependencyPaths: dependencies,
  };
  const expectedHash = recordHash("observed-change", core);
  if (
    value.changeHash !== expectedHash
    || value.changeId !== `change_${expectedHash.slice(7, 39)}`
  ) {
    throw new TypeError("Proposal observed change hash changed");
  }
  return deepFreezeJson(value) as unknown as ProposalObservedChange;
}

function normalizeProtectedChange(input: unknown): ProposalProtectedChange {
  const value = canonicalRecord(input, "proposal protected change");
  exactKeys(value, [
    "protectionId", "changeId", "path", "reasons", "protectionHash",
  ], "proposal protected change");
  assertPattern(value.protectionId, PROTECTION_ID, "proposal protection id");
  assertPattern(value.changeId, CHANGE_ID, "protected change id");
  assertProposalPath(value.path, "protected proposal path");
  const reasons = sortedUnique(
    value.reasons,
    "proposal protection reasons",
    reason => {
      if (
        typeof reason !== "string"
        || !PROPOSAL_PROTECTION_REASONS.includes(
          reason as ProposalProtectedChange["reasons"][number],
        )
      ) {
        throw new TypeError("Invalid proposal protection reason");
      }
      return reason as ProposalProtectedChange["reasons"][number];
    },
  );
  if (
    reasons.length === 0
    || stableJson(reasons) !== stableJson(value.reasons)
  ) {
    throw new TypeError("Proposal protection reasons are not canonical");
  }
  const core = {
    changeId: value.changeId,
    path: value.path,
    reasons,
  };
  const expectedHash = recordHash("protected-change", core);
  if (
    value.protectionHash !== expectedHash
    || value.protectionId !== `protection_${expectedHash.slice(7, 39)}`
  ) {
    throw new TypeError("Proposal protected change hash changed");
  }
  return deepFreezeJson(value) as unknown as ProposalProtectedChange;
}

function normalizePublicationManifestEntry(
  input: unknown,
): ProposalPublicationManifestEntry {
  const value = canonicalRecord(input, "publication manifest entry");
  exactKeys(value, [
    "path", "changeId", "operation", "beforeStateHash", "proposalStateHash",
    "entryHash",
  ], "publication manifest entry");
  assertProposalPath(value.path, "publication manifest path");
  assertPattern(value.changeId, CHANGE_ID, "publication manifest change id");
  if (!["create", "delete", "replace"].includes(String(value.operation))) {
    throw new TypeError("Invalid publication manifest operation");
  }
  assertHash(value.beforeStateHash, "publication before-state hash");
  assertHash(value.proposalStateHash, "publication proposal-state hash");
  assertRecordHash(value, "entryHash", "publication-manifest-entry");
  return deepFreezeJson(value) as unknown as ProposalPublicationManifestEntry;
}

function normalizePublicationEntryReceipt(
  input: unknown,
): ProposalPublicationEntryReceipt {
  const value = canonicalRecord(input, "publication entry receipt");
  exactKeys(value, [
    "path", "changeId", "beforeStateHash", "sourceStateHash",
    "resultStateHash", "bytesCopied", "mode", "entryReceiptHash",
  ], "publication entry receipt");
  assertProposalPath(value.path, "publication receipt path");
  assertPattern(value.changeId, CHANGE_ID, "publication receipt change id");
  assertHash(value.beforeStateHash, "publication receipt before-state hash");
  assertHash(value.sourceStateHash, "publication receipt source-state hash");
  assertHash(value.resultStateHash, "publication receipt result-state hash");
  assertNonNegativeInteger(value.bytesCopied, "publication copied byte count");
  if (value.bytesCopied > PROPOSAL_PHYSICAL_LIMITS.file.maximumBytes) {
    throw new TypeError("Publication copied byte count exceeds the file limit");
  }
  if (value.mode !== null) assertMode(value.mode, "publication result mode");
  assertRecordHash(value, "entryReceiptHash", "publication-entry-receipt");
  return deepFreezeJson(value) as unknown as ProposalPublicationEntryReceipt;
}

function normalizeVerificationCheck(input: unknown): ProposalVerificationCheck {
  const value = canonicalRecord(input, "proposal verification check");
  exactKeys(value, [
    "checkId", "name", "outcome", "exitCode", "evidenceArtifactHash",
    "checkHash",
  ], "proposal verification check");
  assertPattern(value.checkId, VERIFICATION_ID, "verification check id");
  assertText(value.name, "verification check name");
  if (!["passed", "failed", "error"].includes(String(value.outcome))) {
    throw new TypeError("Invalid verification check outcome");
  }
  if (value.exitCode !== null) {
    assertNonNegativeInteger(value.exitCode, "verification check exit code");
    if (value.exitCode > 255) {
      throw new TypeError("Verification check exit code exceeds 255");
    }
  }
  assertHash(value.evidenceArtifactHash, "verification check artifact hash");
  assertRecordHash(
    value,
    "checkHash",
    "verification-check",
    ["checkId"],
  );
  if (value.checkId !== `verification_${String(value.checkHash).slice(7, 39)}`) {
    throw new TypeError("Verification check id is not content-addressed");
  }
  return deepFreezeJson(value) as unknown as ProposalVerificationCheck;
}

function normalizeProcessAbsenceEntry(
  input: unknown,
): ProposalProcessAbsenceEntry {
  const value = canonicalRecord(input, "process-absence entry");
  exactKeys(value, [
    "role", "units", "residentPids", "absent", "entryHash",
  ], "process-absence entry");
  if (!PROPOSAL_PROCESS_ROLES.includes(
    value.role as ProposalProcessAbsenceEntry["role"],
  )) {
    throw new TypeError("Invalid process-absence role");
  }
  const units = sortedUnique(value.units, "process-absence units", unit => {
    assertSafeId(unit, "process-absence unit");
    return unit;
  });
  if (stableJson(units) !== stableJson(value.units)) {
    throw new TypeError("Process-absence units are not canonical");
  }
  if (!Array.isArray(value.residentPids)) {
    throw new TypeError("Process-absence resident PIDs must be an array");
  }
  const residentPids = value.residentPids.map(pid => {
    assertPositiveInteger(pid, "process-absence resident PID");
    return pid;
  }).sort((left, right) => left - right);
  if (
    new Set(residentPids).size !== residentPids.length
    || stableJson(residentPids) !== stableJson(value.residentPids)
  ) {
    throw new TypeError("Process-absence resident PIDs are not canonical");
  }
  assertBoolean(value.absent, "process role absence");
  if (value.absent !== (residentPids.length === 0)) {
    throw new TypeError("Process role absence differs from resident PIDs");
  }
  assertRecordHash(value, "entryHash", "process-absence-entry");
  return deepFreezeJson(value) as unknown as ProposalProcessAbsenceEntry;
}

function normalizeCommandPayload<K extends ProposalSettlementCommandKind>(
  kind: K,
  input: unknown,
): ProposalSettlementCommandPayloads[K] {
  const value = canonicalRecord(input, `proposal ${kind} payload`);
  if (kind === "record-object") {
    exactKeys(value, ["receipt"], "record-object payload");
    return deepFreezeJson({
      receipt: normalizeProposalPhysicalObjectReceipt(value.receipt),
    } as unknown as JsonValue) as unknown as ProposalSettlementCommandPayloads[K];
  }
  if (kind === "record-inventory") {
    exactKeys(value, [
      "inventory", "protectedSet",
    ], "record-inventory payload");
    const inventory = normalizeProposalObservedInventory(value.inventory);
    return deepFreezeJson({
      inventory,
      protectedSet: normalizeProposalProtectedSet(value.protectedSet, inventory),
    } as unknown as JsonValue) as unknown as ProposalSettlementCommandPayloads[K];
  }
  if (kind === "record-publication") {
    exactKeys(value, [
      "manifest", "receipt",
    ], "record-publication payload");
    const manifest = normalizeProposalPublicationManifest(value.manifest);
    return deepFreezeJson({
      manifest,
      receipt: normalizeProposalPublicationReceipt(value.receipt, manifest),
    } as unknown as JsonValue) as unknown as ProposalSettlementCommandPayloads[K];
  }
  if (kind === "record-final-inspection") {
    exactKeys(value, ["inspection"], "record-final-inspection payload");
    return deepFreezeJson({
      inspection: normalizeProposalFinalInspection(value.inspection),
    } as unknown as JsonValue) as unknown as ProposalSettlementCommandPayloads[K];
  }
  if (kind === "record-verification") {
    exactKeys(value, ["verification"], "record-verification payload");
    return deepFreezeJson({
      verification: normalizeProposalVerificationResult(value.verification),
    } as unknown as JsonValue) as unknown as ProposalSettlementCommandPayloads[K];
  }
  if (kind === "record-process-absence") {
    exactKeys(value, ["evidence"], "record-process-absence payload");
    return deepFreezeJson({
      evidence: normalizeProposalProcessAbsenceEvidence(value.evidence),
    } as unknown as JsonValue) as unknown as ProposalSettlementCommandPayloads[K];
  }
  if (kind === "mark-physical-ready") {
    exactKeys(value, [], "mark-physical-ready payload");
    return deepFreezeJson({}) as ProposalSettlementCommandPayloads[K];
  }
  if (kind === "settle") {
    exactKeys(value, ["settledAt"], "settle payload");
    assertIsoDate(value.settledAt, "proposal settlement time");
    return deepFreezeJson({
      settledAt: value.settledAt,
    } as unknown as JsonValue) as unknown as ProposalSettlementCommandPayloads[K];
  }
  exactKeys(value, ["failure"], "reject payload");
  return deepFreezeJson({
    failure: normalizeProposalFailure(value.failure),
  } as unknown as JsonValue) as unknown as ProposalSettlementCommandPayloads[K];
}

function isCommandKind(value: unknown): value is ProposalSettlementCommandKind {
  return typeof value === "string" && [
    "record-object",
    "record-inventory",
    "record-publication",
    "record-final-inspection",
    "record-verification",
    "record-process-absence",
    "mark-physical-ready",
    "settle",
    "reject",
  ].includes(value);
}

function recordHash(domain: string, value: unknown): string {
  if (!PROPOSAL_RECORD_HASH_DOMAINS.includes(
    domain as (typeof PROPOSAL_RECORD_HASH_DOMAINS)[number],
  )) {
    throw new TypeError(`Unregistered proposal record-hash domain ${domain}`);
  }
  return stableHash({
    format: "pi-workflow-proposal-record-hash",
    domain,
    value,
  });
}

function assertRecordHash(
  value: JsonObject,
  hashField: string,
  domain: string,
  excludedFields: readonly string[] = [],
): void {
  const expectedValue: Record<string, JsonValue> = {};
  const excluded = new Set([hashField, ...excludedFields]);
  for (const [key, entry] of Object.entries(value)) {
    if (!excluded.has(key)) expectedValue[key] = entry;
  }
  const actual = value[hashField];
  assertHash(actual, `${domain} hash`);
  if (actual !== recordHash(domain, expectedValue)) {
    throw new TypeError(`Proposal ${domain} hash changed`);
  }
}

function canonicalRecord(
  input: unknown,
  label: string,
  limits: CanonicalJsonLimits = RECORD_LIMITS,
): JsonObject {
  try {
    return canonicalJsonObject(input, limits);
  } catch (error) {
    throw new TypeError(
      `${label} is not canonical JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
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
  assertPattern(value, HASH, label);
}

function assertSafeId(value: unknown, label: string): asserts value is string {
  assertPattern(value, SAFE_ID, label);
}

function assertIsoDate(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string") throw new TypeError(`Invalid ${label}`);
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertChronology(
  startedAt: unknown,
  completedAt: unknown,
  label: string,
): void {
  assertIsoDate(startedAt, `${label} start time`);
  assertIsoDate(completedAt, `${label} completion time`);
  if (startedAt > completedAt) {
    throw new TypeError(`${label} completion precedes its start`);
  }
}

function assertText(
  value: unknown,
  label: string,
  allowEmpty = false,
): asserts value is string {
  if (
    typeof value !== "string"
    || (!allowEmpty && value.length === 0)
    || scalarLength(value)
      > PROPOSAL_PHYSICAL_LIMITS.text.maximumTextScalars
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertBoolean(
  value: unknown,
  label: string,
): asserts value is boolean {
  if (typeof value !== "boolean") throw new TypeError(`Invalid ${label}`);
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

function assertMode(value: unknown, label: string): asserts value is number {
  if (
    !Number.isSafeInteger(value)
    || (value as number) < 0
    || (value as number) > 0o7777
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertDecimal(value: unknown, label: string): asserts value is string {
  assertPattern(value, DECIMAL, label);
  if (BigInt(value) > 0xffff_ffff_ffff_ffffn) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function sortedProposalPaths(input: unknown, label: string): string[] {
  if (!Array.isArray(input)) throw new TypeError(`${label} must be an array`);
  const result = input.map(value => {
    assertProposalPath(value, label);
    return value;
  }).sort(compareUtf8);
  if (new Set(result).size !== result.length) {
    throw new TypeError(`${label} contain duplicates`);
  }
  return result;
}

function sortedIds(
  input: unknown,
  pattern: RegExp,
  label: string,
): string[] {
  if (!Array.isArray(input)) throw new TypeError(`${label} must be an array`);
  const result = input.map(value => {
    assertPattern(value, pattern, label);
    return value;
  }).sort(compareUtf8);
  if (new Set(result).size !== result.length) {
    throw new TypeError(`${label} contain duplicates`);
  }
  return result;
}

function sortedUnique<T extends string>(
  input: unknown,
  label: string,
  normalize: (value: unknown) => T,
): T[] {
  if (!Array.isArray(input)) throw new TypeError(`${label} must be an array`);
  const result = input.map(normalize).sort(compareUtf8);
  if (new Set(result).size !== result.length) {
    throw new TypeError(`${label} contain duplicates`);
  }
  return result;
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function assertCanonicalPathOrder(
  entries: ReadonlyArray<{ path: string }>,
  label: string,
): void {
  for (let index = 1; index < entries.length; index++) {
    if (compareUtf8(entries[index - 1]!.path, entries[index]!.path) >= 0) {
      throw new TypeError(`Proposal ${label} order is not canonical`);
    }
  }
}

function isSettlementStatus(
  value: unknown,
): value is ProposalSettlementStatus {
  return typeof value === "string"
    && PROPOSAL_SETTLEMENT_STATUSES.includes(
      value as ProposalSettlementStatus,
    );
}
