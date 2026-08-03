import { deepFreezeJson } from "../definition/canonical-json.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { PROPOSAL_HANDOFF_POLICY_HASH } from "./handoff-contract.js";
import { PROPOSAL_SETTLEMENT_POLICY_HASH } from "./settlement-policy.js";

const APPLICATION_ID = /^live_apply_[a-f0-9]{32}$/u;
const PROJECT_ID = /^project_[a-f0-9]{32}$/u;
const TRANSITION_ID = /^transition_[a-f0-9]{32}$/u;
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const SELECTION_ID = /^selection_[a-f0-9]{32}$/u;
const HASH = /^sha256:[a-f0-9]{64}$/u;

export const PROPOSAL_LIVE_APPLY_LIMITS = deepFreezeJson({
  maximumPaths: 10_000,
  maximumConflictPaths: 10_000,
  maximumPathBytes: 4_096,
  maximumAggregatePathBytes: 16 * 1024 * 1024,
  maximumFileBytes: 512 * 1024 * 1024,
  lockTimeoutMilliseconds: 30_000,
} as unknown as JsonValue) as unknown as {
  readonly maximumPaths: 10_000;
  readonly maximumConflictPaths: 10_000;
  readonly maximumPathBytes: 4_096;
  readonly maximumAggregatePathBytes: number;
  readonly maximumFileBytes: number;
  readonly lockTimeoutMilliseconds: 30_000;
};

/**
 * Accepted lineage and host publication remain separate authorities.
 * A conflict is terminal for automatic publication and pauses the next
 * mutation epoch until exact reconciliation.
 */
export const PROPOSAL_LIVE_APPLY_POLICY = deepFreezeJson({
  format: "pi-workflow-proposal-live-apply-policy",
  formatVersion: 1,
  policyHashes: {
    handoff: PROPOSAL_HANDOFF_POLICY_HASH,
    settlement: PROPOSAL_SETTLEMENT_POLICY_HASH,
  },
  lane: {
    mutationEpochsPerProject: 1,
    readOnlyWorkConcurrent: true,
    acceptedButUnappliedBlocksMutation: true,
  },
  source: {
    acceptedTransitionRequired: true,
    currentAcceptedLineageRequired: true,
    exactImmutableFinalRequired: true,
    selectedManifestOnly: true,
  },
  publication: {
    preflightAllSelectedPaths: true,
    acceptedPreimage: "exact-Q-path-state",
    alreadyAppliedPostimage: "exact-F-path-state",
    thirdState: "preserve-and-conflict",
    replacement: "descriptor-relative-renameat2-exchange",
    creation: "descriptor-relative-renameat2-noreplace",
    deletion: "descriptor-relative-renameat2-noreplace-retirement",
    replay: "before-or-after-only",
    liveApplyChangesAcceptedLineage: false,
  },
  recovery: {
    acceptedWithoutApplication: "accepted-but-unapplied",
    interruptedApplication: "retry-exact-before-or-after-paths",
    conflict: "durable-human-reconciliation-required",
  },
  benchmarkTargets: {
    conflictPreservationRate: 1,
    unaccountedSelectedPaths: 0,
    duplicateSettlementCount: 0,
    initialReceiverPromptBytesMaximum: 64 * 1024,
    receiverSemanticCallsMaximum: 2_048,
    inventoryStreamBytesMaximum: 256 * 1024 * 1024,
    userVisibleMutationHandoffs: 1,
  },
  limits: PROPOSAL_LIVE_APPLY_LIMITS,
  productionAdmission: false,
} as unknown as JsonValue);

export const PROPOSAL_LIVE_APPLY_POLICY_HASH = stableHash(
  PROPOSAL_LIVE_APPLY_POLICY,
);

export type ProposalLiveApplyStatus =
  | "pending"
  | "applied"
  | "conflicted";

export interface ProposalLiveApplyConflict {
  path: string;
  beforeStateHash: string;
  observedStateHash: string;
  finalStateHash: string;
  conflictHash: string;
}

export interface WorkflowProposalLiveApplicationRecord {
  format: "pi-workflow-proposal-live-application";
  formatVersion: 1;
  applicationId: string;
  projectId: string;
  transitionId: string;
  acceptedLineageHash: string;
  sourceObjectId: string;
  finalObjectId: string;
  finalObjectReceiptHash: string;
  selectionId: string;
  manifestHash: string;
  changedPaths: string[];
  status: ProposalLiveApplyStatus;
  revision: number;
  appliedPaths: string[];
  conflicts: ProposalLiveApplyConflict[];
  receiptHash: string | null;
  createdAt: string;
  updatedAt: string;
  recordHash: string;
}

export function createProposalLiveApplication(input: {
  projectId: string;
  transitionId: string;
  acceptedLineageHash: string;
  sourceObjectId: string;
  finalObjectId: string;
  finalObjectReceiptHash: string;
  selectionId: string;
  manifestHash: string;
  changedPaths: string[];
  createdAt: string;
}): WorkflowProposalLiveApplicationRecord {
  const identity = applicationIdentity(input);
  const body = {
    format: "pi-workflow-proposal-live-application" as const,
    formatVersion: 1 as const,
    applicationId: `live_apply_${stableHash({
      format: "pi-workflow-proposal-live-application-identity",
      value: identity,
    }).slice(7, 39)}`,
    ...identity,
    status: "pending" as const,
    revision: 0,
    appliedPaths: [],
    conflicts: [],
    receiptHash: null,
    createdAt: exactTime(input.createdAt, "live-application creation time"),
    updatedAt: exactTime(input.createdAt, "live-application update time"),
  };
  return normalizeProposalLiveApplication({
    ...body,
    recordHash: applicationRecordHash(body),
  });
}

export function advanceProposalLiveApplication(input: {
  current: WorkflowProposalLiveApplicationRecord;
  status: Exclude<ProposalLiveApplyStatus, "pending">;
  appliedPaths: string[];
  conflicts?: Array<Omit<ProposalLiveApplyConflict, "conflictHash">>;
  receiptHash: string;
  updatedAt: string;
}): WorkflowProposalLiveApplicationRecord {
  const current = normalizeProposalLiveApplication(input.current);
  if (current.status === "applied") {
    if (
      input.status !== "applied"
      || input.receiptHash !== current.receiptHash
      || stableJson(canonicalPaths(input.appliedPaths))
        !== stableJson(current.appliedPaths)
    ) {
      throw new TypeError("Applied live publication cannot change outcome");
    }
    return current;
  }
  const conflicts = (input.conflicts ?? []).map(createConflict)
    .sort((left, right) => compareUtf8(left.path, right.path));
  if (
    (input.status === "applied" && conflicts.length !== 0)
    || (input.status === "conflicted" && conflicts.length === 0)
  ) {
    throw new TypeError("Live-application status and conflicts differ");
  }
  exactHash(input.receiptHash, "live-application receipt hash");
  const updatedAt = exactTime(input.updatedAt, "live-application update time");
  if (updatedAt < current.updatedAt) {
    throw new TypeError("Live-application update moved backwards");
  }
  const {
    status: _status,
    revision: _revision,
    appliedPaths: _appliedPaths,
    conflicts: _conflicts,
    receiptHash: _receiptHash,
    updatedAt: _updatedAt,
    recordHash: _recordHash,
    ...identity
  } = current;
  const body = {
    ...identity,
    status: input.status,
    revision: current.revision + 1,
    appliedPaths: canonicalPaths(input.appliedPaths),
    conflicts,
    receiptHash: input.receiptHash,
    updatedAt,
  };
  return normalizeProposalLiveApplication({
    ...body,
    recordHash: applicationRecordHash(body),
  });
}

export function resumeProposalLiveApplication(input: {
  current: WorkflowProposalLiveApplicationRecord;
  updatedAt: string;
}): WorkflowProposalLiveApplicationRecord {
  const current = normalizeProposalLiveApplication(input.current);
  if (current.status === "pending" || current.status === "applied") {
    return current;
  }
  const {
    status: _status,
    revision: _revision,
    appliedPaths: _appliedPaths,
    conflicts: _conflicts,
    receiptHash: _receiptHash,
    updatedAt: _updatedAt,
    recordHash: _recordHash,
    ...identity
  } = current;
  const updatedAt = exactTime(input.updatedAt, "live-application resume time");
  if (updatedAt < current.updatedAt) {
    throw new TypeError("Live-application resume moved backwards");
  }
  const body = {
    ...identity,
    status: "pending" as const,
    revision: current.revision + 1,
    appliedPaths: [],
    conflicts: [],
    receiptHash: null,
    updatedAt,
  };
  return normalizeProposalLiveApplication({
    ...body,
    recordHash: applicationRecordHash(body),
  });
}

export function normalizeProposalLiveApplication(
  input: unknown,
): WorkflowProposalLiveApplicationRecord {
  const value = record(input, "proposal live application");
  exactKeys(value, [
    "format",
    "formatVersion",
    "applicationId",
    "projectId",
    "transitionId",
    "acceptedLineageHash",
    "sourceObjectId",
    "finalObjectId",
    "finalObjectReceiptHash",
    "selectionId",
    "manifestHash",
    "changedPaths",
    "status",
    "revision",
    "appliedPaths",
    "conflicts",
    "receiptHash",
    "createdAt",
    "updatedAt",
    "recordHash",
  ], "proposal live application");
  if (
    value.format !== "pi-workflow-proposal-live-application"
    || value.formatVersion !== 1
    || typeof value.applicationId !== "string"
    || !APPLICATION_ID.test(value.applicationId)
    || typeof value.projectId !== "string"
    || !PROJECT_ID.test(value.projectId)
    || typeof value.transitionId !== "string"
    || !TRANSITION_ID.test(value.transitionId)
    || typeof value.sourceObjectId !== "string"
    || !OBJECT_ID.test(value.sourceObjectId)
    || typeof value.finalObjectId !== "string"
    || !OBJECT_ID.test(value.finalObjectId)
    || typeof value.selectionId !== "string"
    || !SELECTION_ID.test(value.selectionId)
  ) {
    throw new TypeError("Proposal live application has invalid identity");
  }
  for (const [hash, label] of [
    [value.acceptedLineageHash, "accepted lineage hash"],
    [value.finalObjectReceiptHash, "final object receipt hash"],
    [value.manifestHash, "publication manifest hash"],
    [value.recordHash, "live-application record hash"],
  ] as const) {
    exactHash(hash, label);
  }
  if (
    !["pending", "applied", "conflicted"].includes(String(value.status))
    || !Number.isSafeInteger(value.revision)
    || (value.revision as number) < 0
  ) {
    throw new TypeError("Proposal live application has invalid state");
  }
  const changedPaths = canonicalPaths(value.changedPaths);
  const appliedPaths = canonicalPaths(value.appliedPaths);
  if (
    stableJson(changedPaths) !== stableJson(value.changedPaths)
    || stableJson(appliedPaths) !== stableJson(value.appliedPaths)
    || appliedPaths.some(path => !changedPaths.includes(path))
  ) {
    throw new TypeError("Proposal live-application paths are not canonical");
  }
  if (
    !Array.isArray(value.conflicts)
    || value.conflicts.length > PROPOSAL_LIVE_APPLY_LIMITS.maximumConflictPaths
  ) {
    throw new TypeError("Proposal live-application conflicts exceed limits");
  }
  const conflicts = value.conflicts.map(normalizeConflict);
  if (
    stableJson([...conflicts].sort((left, right) =>
      compareUtf8(left.path, right.path))) !== stableJson(value.conflicts)
    || conflicts.some(conflict => !changedPaths.includes(conflict.path))
  ) {
    throw new TypeError("Proposal live-application conflicts are not canonical");
  }
  if (
    (value.status === "pending"
      && (value.receiptHash !== null
        || appliedPaths.length !== 0
        || conflicts.length !== 0))
    || (value.status === "applied"
      && (typeof value.receiptHash !== "string"
        || appliedPaths.length !== changedPaths.length
        || stableJson(appliedPaths) !== stableJson(changedPaths)
        || conflicts.length !== 0))
    || (value.status === "conflicted"
      && (typeof value.receiptHash !== "string" || conflicts.length === 0))
  ) {
    throw new TypeError("Proposal live-application outcome is incomplete");
  }
  if (typeof value.receiptHash === "string") {
    exactHash(value.receiptHash, "live-application receipt hash");
  }
  const createdAt = exactTime(value.createdAt, "live-application creation time");
  const updatedAt = exactTime(value.updatedAt, "live-application update time");
  if (updatedAt < createdAt) {
    throw new TypeError("Proposal live application predates creation");
  }
  const { recordHash, ...body } = value;
  if (recordHash !== applicationRecordHash(body)) {
    throw new TypeError("Proposal live-application record hash changed");
  }
  const expectedId = `live_apply_${stableHash({
    format: "pi-workflow-proposal-live-application-identity",
    value: applicationIdentity(value as unknown as WorkflowProposalLiveApplicationRecord),
  }).slice(7, 39)}`;
  if (value.applicationId !== expectedId) {
    throw new TypeError("Proposal live-application id changed");
  }
  return deepFreezeJson(
    structuredClone(value) as unknown as JsonValue,
  ) as unknown as WorkflowProposalLiveApplicationRecord;
}

function applicationIdentity(input: {
  projectId: string;
  transitionId: string;
  acceptedLineageHash: string;
  sourceObjectId: string;
  finalObjectId: string;
  finalObjectReceiptHash: string;
  selectionId: string;
  manifestHash: string;
  changedPaths: unknown;
}): {
  projectId: string;
  transitionId: string;
  acceptedLineageHash: string;
  sourceObjectId: string;
  finalObjectId: string;
  finalObjectReceiptHash: string;
  selectionId: string;
  manifestHash: string;
  changedPaths: string[];
} {
  if (
    !PROJECT_ID.test(input.projectId)
    || !TRANSITION_ID.test(input.transitionId)
    || !OBJECT_ID.test(input.sourceObjectId)
    || !OBJECT_ID.test(input.finalObjectId)
    || !SELECTION_ID.test(input.selectionId)
  ) {
    throw new TypeError("Proposal live-application identity is invalid");
  }
  exactHash(input.acceptedLineageHash, "accepted lineage hash");
  exactHash(input.finalObjectReceiptHash, "final object receipt hash");
  exactHash(input.manifestHash, "publication manifest hash");
  return {
    projectId: input.projectId,
    transitionId: input.transitionId,
    acceptedLineageHash: input.acceptedLineageHash,
    sourceObjectId: input.sourceObjectId,
    finalObjectId: input.finalObjectId,
    finalObjectReceiptHash: input.finalObjectReceiptHash,
    selectionId: input.selectionId,
    manifestHash: input.manifestHash,
    changedPaths: canonicalPaths(input.changedPaths),
  };
}

function createConflict(
  input: Omit<ProposalLiveApplyConflict, "conflictHash">,
): ProposalLiveApplyConflict {
  assertPath(input.path);
  exactHash(input.beforeStateHash, "conflict before-state hash");
  exactHash(input.observedStateHash, "conflict observed-state hash");
  exactHash(input.finalStateHash, "conflict final-state hash");
  const body = {
    path: input.path,
    beforeStateHash: input.beforeStateHash,
    observedStateHash: input.observedStateHash,
    finalStateHash: input.finalStateHash,
  };
  return {
    ...body,
    conflictHash: stableHash({
      format: "pi-workflow-proposal-live-apply-conflict",
      value: body,
    }),
  };
}

function normalizeConflict(input: unknown): ProposalLiveApplyConflict {
  const value = record(input, "proposal live-apply conflict");
  exactKeys(value, [
    "path",
    "beforeStateHash",
    "observedStateHash",
    "finalStateHash",
    "conflictHash",
  ], "proposal live-apply conflict");
  const expected = createConflict({
    path: String(value.path),
    beforeStateHash: String(value.beforeStateHash),
    observedStateHash: String(value.observedStateHash),
    finalStateHash: String(value.finalStateHash),
  });
  if (stableJson(expected) !== stableJson(value)) {
    throw new TypeError("Proposal live-apply conflict changed identity");
  }
  return expected;
}

function canonicalPaths(input: unknown): string[] {
  if (
    !Array.isArray(input)
    || input.length > PROPOSAL_LIVE_APPLY_LIMITS.maximumPaths
  ) {
    throw new TypeError("Proposal live-application path list exceeds limits");
  }
  const result = input.map(path => {
    if (typeof path !== "string") {
      throw new TypeError("Proposal live-application path is not text");
    }
    assertPath(path);
    return path;
  }).sort(compareUtf8);
  if (
    new Set(result).size !== result.length
    || result.reduce((bytes, path) =>
      bytes + Buffer.byteLength(path, "utf8"), 0)
      > PROPOSAL_LIVE_APPLY_LIMITS.maximumAggregatePathBytes
  ) {
    throw new TypeError("Proposal live-application paths are invalid");
  }
  return result;
}

function assertPath(value: string): void {
  if (
    !value
    || value.startsWith("/")
    || value.endsWith("/")
    || value.includes("\\")
    || value.includes("\0")
    || Buffer.byteLength(value, "utf8")
      > PROPOSAL_LIVE_APPLY_LIMITS.maximumPathBytes
    || value.split("/").some(component =>
      !component || component === "." || component === "..")
  ) {
    throw new TypeError("Invalid proposal live-application path");
  }
}

function applicationRecordHash(value: unknown): string {
  return stableHash({
    format: "pi-workflow-proposal-live-application-record",
    value,
    policyHash: PROPOSAL_LIVE_APPLY_POLICY_HASH,
  });
}

function exactHash(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !HASH.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function exactTime(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} is not an object`);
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
    || actual.some((key, index) => key !== wanted[index])
  ) {
    throw new TypeError(`${label} contains unexpected fields`);
  }
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}
