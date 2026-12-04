import {
  canonicalJsonObject,
  deepFreezeJson,
  type CanonicalJsonLimits,
} from "../definition/canonical-json.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { PROPOSAL_FAILURE_CLASSES, PROPOSAL_SETTLEMENT_FORMAT_VERSION, PROPOSAL_OBJECT_ROLES, PROPOSAL_PROCESS_ROLES, PROPOSAL_PROTECTION_REASONS, PROPOSAL_RECOVERY_CLASSIFICATIONS, PROPOSAL_SETTLEMENT_CLASSIFICATIONS, PROPOSAL_SETTLEMENT_STATUSES, type ProposalPathState, type ProposalSettlementStatus } from "./settlement-types.js";

/**
 * Executable physical settlement contract. Constructors canonicalize records;
 * normalizers fail closed on extra fields, changed hashes, or broken bindings.
 * This module performs no filesystem or database I/O.
 */
export * from "./settlement-types.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;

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

const PROPOSAL_STATUS_TRANSITIONS: Readonly<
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

const PROPOSAL_RECORD_HASH_DOMAINS = Object.freeze([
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

const PROPOSAL_STATE_RECORD_HASH_DOMAINS = Object.freeze([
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

const PROPOSAL_PHYSICAL_POLICY_FIELDS = Object.freeze([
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

const PROPOSAL_PHYSICAL_POLICY = deepFreezeJson({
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
    source: "complete-held-immutable-Q-and-P-tree-comparison",
    ignoredPaths: "admitted-git-ignored-never-compared-selected-or-applied",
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

function assertProposalPath(value: unknown, label = "proposal path"): asserts value is string {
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

function normalizeProposalPathState(input: unknown): ProposalPathState {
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
