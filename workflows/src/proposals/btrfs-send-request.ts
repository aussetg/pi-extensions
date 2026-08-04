import {
  ZERO_BTRFS_UUID,
  btrfsPhysicalAuthorityHash,
  type BtrfsPhysicalAuthority,
} from "../workspaces/btrfs-native.js";
import { stableHash } from "../utils/hashes.js";
import {
  PROPOSAL_INVENTORY_POLICY,
  PROPOSAL_INVENTORY_POLICY_HASH,
} from "./inventory-policy.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const TRANSITION_ID = /^transition_[a-f0-9]{32}$/u;
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const UUID =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const UNSIGNED = /^(?:0|[1-9][0-9]*)$/u;

export const BTRFS_NO_DATA_SEND_LIMITS = Object.freeze({
  minimumStreamBytes: 64 * 1024,
  maximumStreamBytes: PROPOSAL_INVENTORY_POLICY.send.maximumBytes,
  defaultStreamBytes: PROPOSAL_INVENTORY_POLICY.send.maximumBytes,
  minimumDeadlineMilliseconds: 100,
  maximumDeadlineMilliseconds: 300_000,
  defaultDeadlineMilliseconds:
    PROPOSAL_INVENTORY_POLICY.send.deadlineMilliseconds,
  pipeCapacityBytes:
    PROPOSAL_INVENTORY_POLICY.send.pipeCapacityBytes,
  protocolVersion: 1,
  flags: 9,
});

export interface BtrfsNoDataSendRequest {
  format: "pi-workflow-proposal-send-request";
  formatVersion: 1;
  transitionId: string;
  sourceObjectName: string;
  targetObjectName: string;
  sourceAuthority: BtrfsPhysicalAuthority;
  sourceAuthorityHash: string;
  targetAuthority: BtrfsPhysicalAuthority;
  targetAuthorityHash: string;
  projectRelative: string;
  lineageHash: string;
  policyHash: string;
  protocolVersion: 1;
  flags: 9;
  maximumStreamBytes: number;
  deadlineMilliseconds: number;
  pipeCapacityBytes: number;
  requestHash: string;
}

/**
 * Parser-facing composition of successful broker and collector evidence.
 * The privileged broker does not infer stream length from a pipe; the
 * capability-empty collector supplies the durable byte count and hash.
 */
export interface BtrfsNoDataSendBrokerResponse {
  ok: true;
  operation: "send-no-data";
  flags: 9;
  protocolVersion: 1;
  bytes: string;
  sourceRootId: string;
  targetRootId: string;
}

export function createBtrfsNoDataSendRequest(input: {
  transitionId: string;
  sourceObjectId: string;
  proposalObjectId: string;
  sourceAuthority: BtrfsPhysicalAuthority;
  proposalAuthority: BtrfsPhysicalAuthority;
  sourceReceiptHash: string;
  proposalReceiptHash: string;
  projectRelative?: string;
  maximumStreamBytes?: number;
  deadlineMilliseconds?: number;
}): BtrfsNoDataSendRequest {
  if (!TRANSITION_ID.test(input.transitionId)) {
    throw new TypeError("Invalid proposal send transition id");
  }
  if (
    !OBJECT_ID.test(input.sourceObjectId)
    || !OBJECT_ID.test(input.proposalObjectId)
    || input.sourceObjectId === input.proposalObjectId
  ) {
    throw new TypeError("Invalid proposal send object identity");
  }
  const sourceAuthority = immutableAuthority(
    input.sourceAuthority,
    "source",
  );
  const targetAuthority = immutableAuthority(
    input.proposalAuthority,
    "proposal",
  );
  if (
    sourceAuthority.filesystemUuid !== targetAuthority.filesystemUuid
    || sourceAuthority.metadataUuid !== targetAuthority.metadataUuid
  ) {
    throw new TypeError("Proposal send objects are on different filesystems");
  }
  hash(input.sourceReceiptHash, "source receipt");
  hash(input.proposalReceiptHash, "proposal receipt");
  const maximumStreamBytes = boundedInteger(
    input.maximumStreamBytes
      ?? BTRFS_NO_DATA_SEND_LIMITS.defaultStreamBytes,
    BTRFS_NO_DATA_SEND_LIMITS.minimumStreamBytes,
    BTRFS_NO_DATA_SEND_LIMITS.maximumStreamBytes,
    "proposal send stream limit",
  );
  const deadlineMilliseconds = boundedInteger(
    input.deadlineMilliseconds
      ?? BTRFS_NO_DATA_SEND_LIMITS.defaultDeadlineMilliseconds,
    BTRFS_NO_DATA_SEND_LIMITS.minimumDeadlineMilliseconds,
    BTRFS_NO_DATA_SEND_LIMITS.maximumDeadlineMilliseconds,
    "proposal send deadline",
  );
  const sourceAuthorityHash = btrfsPhysicalAuthorityHash(sourceAuthority);
  const targetAuthorityHash = btrfsPhysicalAuthorityHash(targetAuthority);
  const projectRelative = safeRelative(
    input.projectRelative ?? ".",
    "project prefix",
  );
  const lineageHash = stableHash({
    format: "pi-workflow-proposal-send-lineage",
    transitionId: input.transitionId,
    sourceObjectId: input.sourceObjectId,
    sourceReceiptHash: input.sourceReceiptHash,
    sourceAuthorityHash,
    proposalObjectId: input.proposalObjectId,
    proposalReceiptHash: input.proposalReceiptHash,
    proposalAuthorityHash: targetAuthorityHash,
    projectRelative,
    policyHash: PROPOSAL_INVENTORY_POLICY_HASH,
  });
  const body: Omit<BtrfsNoDataSendRequest, "requestHash"> = {
    format: "pi-workflow-proposal-send-request",
    formatVersion: 1,
    transitionId: input.transitionId,
    sourceObjectName: input.sourceObjectId,
    targetObjectName: input.proposalObjectId,
    sourceAuthority,
    sourceAuthorityHash,
    targetAuthority,
    targetAuthorityHash,
    projectRelative,
    lineageHash,
    policyHash: PROPOSAL_INVENTORY_POLICY_HASH,
    protocolVersion: 1,
    flags: 9,
    maximumStreamBytes,
    deadlineMilliseconds,
    pipeCapacityBytes: BTRFS_NO_DATA_SEND_LIMITS.pipeCapacityBytes,
  };
  return validateBtrfsNoDataSendRequest({
    ...body,
    requestHash: stableHash(body),
  });
}

export function validateBtrfsNoDataSendRequest(
  input: unknown,
): BtrfsNoDataSendRequest {
  const value = record(input, "proposal send request");
  exactKeys(value, [
    "deadlineMilliseconds",
    "flags",
    "format",
    "formatVersion",
    "lineageHash",
    "maximumStreamBytes",
    "pipeCapacityBytes",
    "policyHash",
    "projectRelative",
    "protocolVersion",
    "requestHash",
    "sourceAuthority",
    "sourceAuthorityHash",
    "sourceObjectName",
    "targetAuthority",
    "targetAuthorityHash",
    "targetObjectName",
    "transitionId",
  ], "proposal send request");
  const request = value as unknown as BtrfsNoDataSendRequest;
  if (
    request.format !== "pi-workflow-proposal-send-request"
    || request.formatVersion !== 1
    || !TRANSITION_ID.test(request.transitionId)
    || !OBJECT_ID.test(request.sourceObjectName)
    || !OBJECT_ID.test(request.targetObjectName)
    || request.sourceObjectName === request.targetObjectName
    || request.policyHash !== PROPOSAL_INVENTORY_POLICY_HASH
    || request.protocolVersion !== 1
    || request.flags !== 9
    || request.pipeCapacityBytes
      !== BTRFS_NO_DATA_SEND_LIMITS.pipeCapacityBytes
    || !HASH.test(request.lineageHash)
    || !HASH.test(request.requestHash)
    || safeRelative(request.projectRelative, "project prefix")
      !== request.projectRelative
  ) {
    throw new TypeError("Proposal send request is invalid");
  }
  const source = immutableAuthority(request.sourceAuthority, "source");
  const target = immutableAuthority(request.targetAuthority, "proposal");
  if (
    request.sourceAuthorityHash !== btrfsPhysicalAuthorityHash(source)
    || request.targetAuthorityHash !== btrfsPhysicalAuthorityHash(target)
    || source.filesystemUuid !== target.filesystemUuid
    || source.metadataUuid !== target.metadataUuid
  ) {
    throw new TypeError("Proposal send request authority changed");
  }
  boundedInteger(
    request.maximumStreamBytes,
    BTRFS_NO_DATA_SEND_LIMITS.minimumStreamBytes,
    BTRFS_NO_DATA_SEND_LIMITS.maximumStreamBytes,
    "proposal send stream limit",
  );
  boundedInteger(
    request.deadlineMilliseconds,
    BTRFS_NO_DATA_SEND_LIMITS.minimumDeadlineMilliseconds,
    BTRFS_NO_DATA_SEND_LIMITS.maximumDeadlineMilliseconds,
    "proposal send deadline",
  );
  const { requestHash, ...body } = request;
  if (requestHash !== stableHash(body)) {
    throw new TypeError("Proposal send request hash changed");
  }
  return structuredClone(request);
}

function safeRelative(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || (
      value !== "."
      && (
        !value
        || value.length > 4_096
        || value.includes("\0")
        || value.includes("\\")
        || value.includes("//")
        || value.startsWith("/")
        || value.split("/").some(component =>
          component === "." || component === "..")
      )
    )
  ) {
    throw new TypeError(`Invalid proposal send ${label}`);
  }
  return value;
}

export function parseBtrfsNoDataSendBrokerResponse(
  input: unknown,
): BtrfsNoDataSendBrokerResponse {
  const value = record(input, "parser collection binding");
  exactKeys(value, [
    "bytes",
    "flags",
    "ok",
    "operation",
    "protocolVersion",
    "sourceRootId",
    "targetRootId",
  ], "parser collection binding");
  if (
    value.ok !== true
    || value.operation !== "send-no-data"
    || value.flags !== 9
    || value.protocolVersion !== 1
    || !unsigned(value.bytes, true)
    || BigInt(value.bytes as string)
      > BigInt(BTRFS_NO_DATA_SEND_LIMITS.maximumStreamBytes)
    || !unsigned(value.sourceRootId)
    || !unsigned(value.targetRootId)
    || value.sourceRootId === value.targetRootId
  ) {
    throw new TypeError("Parser collection binding is invalid");
  }
  return structuredClone(value) as unknown as BtrfsNoDataSendBrokerResponse;
}

function immutableAuthority(
  input: BtrfsPhysicalAuthority,
  label: string,
): BtrfsPhysicalAuthority {
  const value = structuredClone(input);
  if (
    Object.keys(value).sort().join(",") !== [
      "filesystemUuid",
      "format",
      "metadataUuid",
      "parentUuid",
      "readOnly",
      "receivedUuid",
      "subvolumeUuid",
    ].sort().join(",")
    || value.format !== "pi-workflow-btrfs-physical-authority"
    || !UUID.test(value.filesystemUuid)
    || !UUID.test(value.metadataUuid)
    || !UUID.test(value.subvolumeUuid)
    || !UUID.test(value.parentUuid)
    || value.receivedUuid !== ZERO_BTRFS_UUID
    || value.readOnly !== true
  ) {
    throw new TypeError(`Proposal send ${label} authority is invalid`);
  }
  return value;
}

function hash(value: string, label: string): void {
  if (!HASH.test(value)) {
    throw new TypeError(`Invalid proposal send ${label} hash`);
  }
}

function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
  label: string,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function unsigned(value: unknown, allowZero = false): value is string {
  return typeof value === "string"
    && UNSIGNED.test(value)
    && (allowZero || value !== "0")
    && BigInt(value) <= 0xffff_ffff_ffff_ffffn;
}

function record(
  input: unknown,
  label: string,
): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError(`Btrfs ${label} is not an object`);
  }
  return input as Record<string, unknown>;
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
    throw new TypeError(`Btrfs ${label} has unexpected fields`);
  }
}
