import { stableHash } from "../utils/hashes.js";
import {
  validateBtrfsNoDataSendRequest,
  type BtrfsNoDataSendRequest,
} from "./btrfs-send-request.js";
import { PROPOSAL_INVENTORY_POLICY_HASH } from "./inventory-policy.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/u;
const POSITIVE = /^[1-9][0-9]*$/u;

export interface ProposalCollectorReadyEvidence {
  event: "ready";
  format: "pi-workflow-proposal-collector-ready";
  formatVersion: 1;
  transitionId: string;
  sourceObjectId: string;
  proposalObjectId: string;
  policyHash: string;
  namespacePid: string;
  uid: "2000";
  gid: "2000";
  groups: ["2000"];
  capabilities: "all-five-empty";
  noNewPrivileges: true;
  pipeDevice: string;
  pipeInode: string;
  pipeCapacity: number;
  outputDevice: string;
  outputInode: string;
  maximumStreamBytes: number;
  productionAdmission: false;
}

export interface ProposalNativeCollectionReceipt {
  format: "pi-workflow-proposal-native-collection";
  formatVersion: 1;
  transitionId: string;
  sourceObjectId: string;
  proposalObjectId: string;
  policyHash: string;
  collectorMechanism: "direct-systemd-dedicated-uid";
  unit: string;
  runnerPid: string;
  brokerPid: string;
  pipeDevice: string;
  pipeInode: string;
  pipeCapacity: number;
  outputDevice: string;
  outputInode: string;
  streamBytes: string;
  streamSha256: string;
  broker: {
    ok: true;
    operation: "send-no-data-pipe";
    errno: 0;
    flags: 9;
    protocolVersion: 1;
    durationNanoseconds: string;
    maximumStreamBytes: string;
    pipeCapacity: string;
    pipeDevice: string;
    pipeInode: string;
    sourceRootId: string;
    targetRootId: string;
  };
  collectorComplete: true;
  outputSynchronized: true;
  productionAdmission: false;
}

export interface ProposalCollectionProcessAbsence {
  format: "pi-workflow-proposal-collection-process-absence";
  transitionId: string;
  unit: string;
  runnerPid: string;
  brokerPid: string;
  collectorHostPid: string;
  runnerAbsent: true;
  brokerAbsent: true;
  collectorAbsent: true;
  unitCollected: true;
  checkedAt: string;
  evidenceHash: string;
}

export interface ProposalCollectorReceipt {
  format: "pi-workflow-proposal-collector-receipt";
  formatVersion: 1;
  transitionId: string;
  sourceObjectId: string;
  proposalObjectId: string;
  requestHash: string;
  policyHash: string;
  collectorMechanism: "direct-systemd-dedicated-uid";
  ready: ProposalCollectorReadyEvidence;
  readyHash: string;
  nativeReceipt: ProposalNativeCollectionReceipt;
  nativeReceiptHash: string;
  boundaryEvidenceHash: string;
  credentialEvidenceHash: string;
  populationEvidenceHash: string;
  processAbsence: ProposalCollectionProcessAbsence;
  processAbsenceHash: string;
  streamBytes: string;
  streamSha256: string;
  collectedAt: string;
  productionAdmission: false;
  receiptHash: string;
}

export function proposalCollectorUnitName(transitionId: string): string {
  if (!/^transition_[a-f0-9]{32}$/u.test(transitionId)) {
    throw new TypeError("Invalid proposal collector transition id");
  }
  return `pi-workflow-collector-${transitionId.slice("transition_".length)}.service`;
}

export function parseProposalCollectorReadyEvidence(
  input: unknown,
  request: BtrfsNoDataSendRequest,
): ProposalCollectorReadyEvidence {
  const value = object(input, "collector readiness");
  exactKeys(value, [
    "capabilities",
    "event",
    "format",
    "formatVersion",
    "gid",
    "groups",
    "maximumStreamBytes",
    "namespacePid",
    "noNewPrivileges",
    "outputDevice",
    "outputInode",
    "pipeCapacity",
    "pipeDevice",
    "pipeInode",
    "policyHash",
    "productionAdmission",
    "proposalObjectId",
    "sourceObjectId",
    "transitionId",
    "uid",
  ], "collector readiness");
  const bound = validateBtrfsNoDataSendRequest(request);
  if (
    value.event !== "ready"
    || value.format !== "pi-workflow-proposal-collector-ready"
    || value.formatVersion !== 1
    || value.transitionId !== bound.transitionId
    || value.sourceObjectId !== bound.sourceObjectName
    || value.proposalObjectId !== bound.targetObjectName
    || value.policyHash !== PROPOSAL_INVENTORY_POLICY_HASH
    || value.uid !== "2000"
    || value.gid !== "2000"
    || !Array.isArray(value.groups)
    || value.groups.length !== 1
    || value.groups[0] !== "2000"
    || value.capabilities !== "all-five-empty"
    || value.noNewPrivileges !== true
    || !positive(value.namespacePid)
    || !decimal(value.pipeDevice)
    || !positive(value.pipeInode)
    || value.pipeCapacity !== bound.pipeCapacityBytes
    || !decimal(value.outputDevice)
    || !positive(value.outputInode)
    || value.maximumStreamBytes !== bound.maximumStreamBytes
    || value.productionAdmission !== false
  ) {
    throw new TypeError("Proposal collector readiness is invalid");
  }
  return structuredClone(value) as unknown as ProposalCollectorReadyEvidence;
}

export function parseProposalNativeCollectionReceipt(
  input: unknown,
  request: BtrfsNoDataSendRequest,
  expected?: {
    outputDevice: string;
    outputInode: string;
    ready?: ProposalCollectorReadyEvidence;
  },
): ProposalNativeCollectionReceipt {
  const value = object(input, "native collection receipt");
  exactKeys(value, [
    "broker",
    "brokerPid",
    "collectorComplete",
    "collectorMechanism",
    "format",
    "formatVersion",
    "outputDevice",
    "outputInode",
    "outputSynchronized",
    "pipeCapacity",
    "pipeDevice",
    "pipeInode",
    "policyHash",
    "productionAdmission",
    "proposalObjectId",
    "runnerPid",
    "sourceObjectId",
    "streamBytes",
    "streamSha256",
    "transitionId",
    "unit",
  ], "native collection receipt");
  const bound = validateBtrfsNoDataSendRequest(request);
  const broker = object(value.broker, "native send broker receipt");
  exactKeys(broker, [
    "durationNanoseconds",
    "errno",
    "flags",
    "maximumStreamBytes",
    "ok",
    "operation",
    "pipeCapacity",
    "pipeDevice",
    "pipeInode",
    "protocolVersion",
    "sourceRootId",
    "targetRootId",
  ], "native send broker receipt");
  if (
    value.format !== "pi-workflow-proposal-native-collection"
    || value.formatVersion !== 1
    || value.transitionId !== bound.transitionId
    || value.sourceObjectId !== bound.sourceObjectName
    || value.proposalObjectId !== bound.targetObjectName
    || value.policyHash !== PROPOSAL_INVENTORY_POLICY_HASH
    || value.collectorMechanism !== "direct-systemd-dedicated-uid"
    || value.unit !== proposalCollectorUnitName(bound.transitionId)
    || !positive(value.runnerPid)
    || !positive(value.brokerPid)
    || !decimal(value.pipeDevice)
    || !positive(value.pipeInode)
    || value.pipeCapacity !== bound.pipeCapacityBytes
    || !decimal(value.outputDevice)
    || !positive(value.outputInode)
    || !decimal(value.streamBytes)
    || BigInt(value.streamBytes as string) < 17n
    || BigInt(value.streamBytes as string)
      > BigInt(bound.maximumStreamBytes)
    || !hash(value.streamSha256)
    || value.collectorComplete !== true
    || value.outputSynchronized !== true
    || value.productionAdmission !== false
    || broker.ok !== true
    || broker.operation !== "send-no-data-pipe"
    || broker.errno !== 0
    || broker.flags !== 9
    || broker.protocolVersion !== 1
    || !decimal(broker.durationNanoseconds)
    || broker.maximumStreamBytes !== String(bound.maximumStreamBytes)
    || broker.pipeCapacity !== String(bound.pipeCapacityBytes)
    || broker.pipeDevice !== value.pipeDevice
    || broker.pipeInode !== value.pipeInode
    || !positive(broker.sourceRootId)
    || !positive(broker.targetRootId)
    || broker.sourceRootId === broker.targetRootId
  ) {
    throw new TypeError("Proposal native collection receipt is invalid");
  }
  if (
    expected
    && (
      value.outputDevice !== expected.outputDevice
      || value.outputInode !== expected.outputInode
      || (
        expected.ready
        && (
          value.pipeDevice !== expected.ready.pipeDevice
          || value.pipeInode !== expected.ready.pipeInode
          || value.outputDevice !== expected.ready.outputDevice
          || value.outputInode !== expected.ready.outputInode
        )
      )
    )
  ) {
    throw new TypeError("Proposal collection descriptor identity changed");
  }
  return structuredClone(value) as unknown as ProposalNativeCollectionReceipt;
}

export function createProposalCollectorReceipt(input: {
  request: BtrfsNoDataSendRequest;
  ready: ProposalCollectorReadyEvidence;
  nativeReceipt: ProposalNativeCollectionReceipt;
  boundaryEvidenceHash: string;
  credentialEvidenceHash: string;
  populationEvidenceHash: string;
  processAbsence: Omit<ProposalCollectionProcessAbsence, "evidenceHash">;
  collectedAt: string;
}): ProposalCollectorReceipt {
  const request = validateBtrfsNoDataSendRequest(input.request);
  const ready = parseProposalCollectorReadyEvidence(input.ready, request);
  const nativeReceipt = parseProposalNativeCollectionReceipt(
    input.nativeReceipt,
    request,
    { outputDevice: ready.outputDevice, outputInode: ready.outputInode, ready },
  );
  requiredHash(input.credentialEvidenceHash, "credential evidence");
  requiredHash(input.populationEvidenceHash, "population evidence");
  requiredHash(input.boundaryEvidenceHash, "boundary evidence");
  const processAbsence = normalizeProcessAbsence({
    ...input.processAbsence,
    evidenceHash: stableHash(input.processAbsence),
  }, request, nativeReceipt);
  const body = {
    format: "pi-workflow-proposal-collector-receipt" as const,
    formatVersion: 1 as const,
    transitionId: request.transitionId,
    sourceObjectId: request.sourceObjectName,
    proposalObjectId: request.targetObjectName,
    requestHash: request.requestHash,
    policyHash: PROPOSAL_INVENTORY_POLICY_HASH,
    collectorMechanism: "direct-systemd-dedicated-uid" as const,
    ready,
    readyHash: stableHash(ready),
    nativeReceipt,
    nativeReceiptHash: stableHash(nativeReceipt),
    boundaryEvidenceHash: input.boundaryEvidenceHash,
    credentialEvidenceHash: input.credentialEvidenceHash,
    populationEvidenceHash: input.populationEvidenceHash,
    processAbsence,
    processAbsenceHash: processAbsence.evidenceHash,
    streamBytes: nativeReceipt.streamBytes,
    streamSha256: nativeReceipt.streamSha256,
    collectedAt: isoTime(input.collectedAt, "collection time"),
    productionAdmission: false as const,
  };
  return normalizeProposalCollectorReceipt({
    ...body,
    receiptHash: stableHash(body),
  }, request);
}

export function normalizeProposalCollectorReceipt(
  input: unknown,
  request: BtrfsNoDataSendRequest,
): ProposalCollectorReceipt {
  const value = object(input, "collector receipt");
  exactKeys(value, [
    "collectedAt",
    "collectorMechanism",
    "boundaryEvidenceHash",
    "credentialEvidenceHash",
    "format",
    "formatVersion",
    "nativeReceipt",
    "nativeReceiptHash",
    "policyHash",
    "populationEvidenceHash",
    "processAbsence",
    "processAbsenceHash",
    "productionAdmission",
    "proposalObjectId",
    "ready",
    "readyHash",
    "receiptHash",
    "requestHash",
    "sourceObjectId",
    "streamBytes",
    "streamSha256",
    "transitionId",
  ], "collector receipt");
  const bound = validateBtrfsNoDataSendRequest(request);
  const ready = parseProposalCollectorReadyEvidence(value.ready, bound);
  const nativeReceipt = parseProposalNativeCollectionReceipt(
    value.nativeReceipt,
    bound,
    { outputDevice: ready.outputDevice, outputInode: ready.outputInode, ready },
  );
  const absence = normalizeProcessAbsence(
    value.processAbsence,
    bound,
    nativeReceipt,
  );
  if (
    value.format !== "pi-workflow-proposal-collector-receipt"
    || value.formatVersion !== 1
    || value.transitionId !== bound.transitionId
    || value.sourceObjectId !== bound.sourceObjectName
    || value.proposalObjectId !== bound.targetObjectName
    || value.requestHash !== bound.requestHash
    || value.policyHash !== PROPOSAL_INVENTORY_POLICY_HASH
    || value.collectorMechanism !== "direct-systemd-dedicated-uid"
    || value.readyHash !== stableHash(ready)
    || value.nativeReceiptHash !== stableHash(nativeReceipt)
    || !hash(value.boundaryEvidenceHash)
    || !hash(value.credentialEvidenceHash)
    || !hash(value.populationEvidenceHash)
    || value.processAbsenceHash !== absence.evidenceHash
    || value.streamBytes !== nativeReceipt.streamBytes
    || value.streamSha256 !== nativeReceipt.streamSha256
    || value.productionAdmission !== false
    || !hash(value.receiptHash)
  ) {
    throw new TypeError("Proposal collector receipt is invalid");
  }
  isoTime(value.collectedAt, "collection time");
  const { receiptHash, ...body } = value;
  if (receiptHash !== stableHash(body)) {
    throw new TypeError("Proposal collector receipt hash changed");
  }
  return structuredClone(value) as unknown as ProposalCollectorReceipt;
}

function normalizeProcessAbsence(
  input: unknown,
  request: BtrfsNoDataSendRequest,
  nativeReceipt: ProposalNativeCollectionReceipt,
): ProposalCollectionProcessAbsence {
  const value = object(input, "collection process absence");
  exactKeys(value, [
    "brokerAbsent",
    "brokerPid",
    "checkedAt",
    "collectorAbsent",
    "collectorHostPid",
    "evidenceHash",
    "format",
    "runnerAbsent",
    "runnerPid",
    "transitionId",
    "unit",
    "unitCollected",
  ], "collection process absence");
  if (
    value.format !== "pi-workflow-proposal-collection-process-absence"
    || value.transitionId !== request.transitionId
    || value.unit !== proposalCollectorUnitName(request.transitionId)
    || value.runnerPid !== nativeReceipt.runnerPid
    || value.brokerPid !== nativeReceipt.brokerPid
    || !positive(value.collectorHostPid)
    || value.runnerAbsent !== true
    || value.brokerAbsent !== true
    || value.collectorAbsent !== true
    || value.unitCollected !== true
    || !hash(value.evidenceHash)
  ) {
    throw new TypeError("Proposal collection process absence is invalid");
  }
  isoTime(value.checkedAt, "process absence time");
  const { evidenceHash, ...body } = value;
  if (evidenceHash !== stableHash(body)) {
    throw new TypeError("Proposal collection process absence hash changed");
  }
  return structuredClone(value) as unknown as ProposalCollectionProcessAbsence;
}

function decimal(value: unknown): value is string {
  return typeof value === "string"
    && DECIMAL.test(value)
    && BigInt(value) <= 0xffff_ffff_ffff_ffffn;
}

function positive(value: unknown): value is string {
  return typeof value === "string"
    && POSITIVE.test(value)
    && BigInt(value) <= 0xffff_ffff_ffff_ffffn;
}

function hash(value: unknown): value is string {
  return typeof value === "string" && HASH.test(value);
}

function requiredHash(value: string, label: string): void {
  if (!hash(value)) throw new TypeError(`Invalid proposal ${label} hash`);
}

function isoTime(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError(`Invalid proposal ${label}`);
  }
  return value;
}

function object(input: unknown, label: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError(`Proposal ${label} is not an object`);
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
    throw new TypeError(`Proposal ${label} has unexpected fields`);
  }
}
