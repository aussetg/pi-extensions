import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type {
  BtrfsCheckpointLabExperiment,
  BtrfsCheckpointLabMarker,
} from "./btrfs-checkpoint-lab.js";
import { stableHash } from "../utils/hashes.js";
import {
  ZERO_BTRFS_UUID,
  btrfsPhysicalAuthorityHash,
  type BtrfsPhysicalAuthorityV1,
} from "../workspaces/btrfs-native.js";

const REQUEST_HASH = /^sha256:[a-f0-9]{64}$/u;
const OBJECT_NAME = /^obj_[a-f0-9]{32}$/u;
const EXPERIMENT_ID = /^exp_[a-f0-9]{32}$/u;
const LAB_ID = /^lab_[a-f0-9]{32}$/u;
const UNSIGNED = /^(?:0|[1-9][0-9]*)$/u;
const MAX_STDOUT_BYTES = 16 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;

export const BTRFS_NO_DATA_SEND_LIMITS = Object.freeze({
  minimumStreamBytes: 64 * 1024,
  maximumStreamBytes: 1024 * 1024 * 1024,
  defaultStreamBytes: 256 * 1024 * 1024,
  minimumDeadlineMilliseconds: 100,
  maximumDeadlineMilliseconds: 300_000,
  defaultDeadlineMilliseconds: 120_000,
  protocolVersion: 1,
  flags: 9,
});

export const BTRFS_DELETE_BROKER_LIMITS = Object.freeze({
  minimumDeadlineMilliseconds: 100,
  maximumDeadlineMilliseconds: 300_000,
  defaultDeadlineMilliseconds: 120_000,
});

export interface BtrfsNoDataSendRequestV1 {
  format: "pi-workflow-btrfs-send-request-v1";
  operation: "send-no-data";
  labId: string;
  labBindingHash: string;
  labRoot: string;
  experimentId: string;
  sourceObjectName: string;
  targetObjectName: string;
  sourceAuthority: BtrfsPhysicalAuthorityV1;
  sourceAuthorityHash: string;
  targetAuthority: BtrfsPhysicalAuthorityV1;
  targetAuthorityHash: string;
  lineageHash: string;
  protocolVersion: 1;
  flags: 9;
  maximumStreamBytes: number;
  deadlineMilliseconds: number;
  requestHash: string;
}

export interface BtrfsDeleteSubvolumeRequestV1 {
  format: "pi-workflow-btrfs-delete-request-v1";
  operation: "delete-subvolume";
  labId: string;
  labBindingHash: string;
  labRoot: string;
  experimentId: string;
  objectRole: "q0" | "w0" | "f1";
  objectName: string;
  authority: BtrfsPhysicalAuthorityV1;
  authorityHash: string;
  deadlineMilliseconds: number;
  requestHash: string;
}

export interface BtrfsNoDataSendBrokerResponse {
  ok: true;
  operation: "send-no-data";
  flags: 9;
  protocolVersion: 1;
  bytes: string;
  sourceRootId: string;
  targetRootId: string;
}

export interface BtrfsDeleteSubvolumeBrokerResponse {
  ok: true;
  operation: "delete-subvolume";
  name: string;
  subvolumeId: string;
  synced: true;
}

export interface ReviewedBrokerBinary {
  path: string;
  sha256: string;
}

export interface BtrfsPrivilegedBrokerClientOptions {
  send: ReviewedBrokerBinary;
  deletion: ReviewedBrokerBinary;
}

export class BtrfsPrivilegedBrokerError extends Error {
  readonly operation: string;
  readonly errno?: number;

  constructor(operation: string, message: string, errno?: number) {
    super(message);
    this.name = "BtrfsPrivilegedBrokerError";
    this.operation = operation;
    this.errno = errno;
  }
}

/**
 * Root-side descriptor wrapper. It contains no sudo, capability, service, or
 * installation mechanism. Reviewed deployment must run this wrapper in the
 * separately authorized process that already owns the inherited descriptors.
 */
export class BtrfsPrivilegedBrokerClient {
  private readonly sendBinary: ReviewedBrokerBinary;
  private readonly deleteBinary: ReviewedBrokerBinary;

  constructor(options: BtrfsPrivilegedBrokerClientOptions) {
    this.sendBinary = reviewedBinary(options.send);
    this.deleteBinary = reviewedBinary(options.deletion);
  }

  async sendNoData(options: {
    request: BtrfsNoDataSendRequestV1;
    source: fs.promises.FileHandle;
    target: fs.promises.FileHandle;
    output: fs.promises.FileHandle;
    signal?: AbortSignal;
  }): Promise<BtrfsNoDataSendBrokerResponse & {
    requestHash: string;
    brokerSha256: string;
  }> {
    const request = validateBtrfsNoDataSendRequest(options.request);
    const [source, target, output] = await Promise.all([
      options.source.stat(),
      options.target.stat(),
      options.output.stat(),
    ]);
    if (
      !source.isDirectory()
      || !target.isDirectory()
      || !output.isFile()
      || output.isSymbolicLink()
      || output.nlink !== 1
      || (output.mode & 0o077) !== 0
      || output.size !== 0
    ) {
      throw new Error("Unsafe Btrfs no-data-send descriptors");
    }
    const response = parseBtrfsNoDataSendBrokerResponse(
      await runReviewedBroker({
        binary: this.sendBinary,
        argv: btrfsNoDataSendBrokerArgv(request, {
          device: output.dev,
          inode: output.ino,
        }),
        inherited: [options.source.fd, options.target.fd, options.output.fd],
        deadlineMilliseconds: request.deadlineMilliseconds,
        signal: options.signal,
      }),
    );
    const finalOutput = await options.output.stat();
    if (
      finalOutput.dev !== output.dev
      || finalOutput.ino !== output.ino
      || finalOutput.size !== Number(response.bytes)
      || finalOutput.size > request.maximumStreamBytes
    ) {
      throw new Error("Btrfs no-data-send output differs from its receipt");
    }
    return {
      ...response,
      requestHash: request.requestHash,
      brokerSha256: this.sendBinary.sha256,
    };
  }

  async deleteSubvolume(options: {
    request: BtrfsDeleteSubvolumeRequestV1;
    parent: fs.promises.FileHandle;
    signal?: AbortSignal;
  }): Promise<BtrfsDeleteSubvolumeBrokerResponse & {
    requestHash: string;
    brokerSha256: string;
  }> {
    const request = validateBtrfsDeleteSubvolumeRequest(options.request);
    const parent = await options.parent.stat();
    if (!parent.isDirectory()) {
      throw new Error("Unsafe Btrfs deletion parent descriptor");
    }
    const response = parseBtrfsDeleteSubvolumeBrokerResponse(
      await runReviewedBroker({
        binary: this.deleteBinary,
        argv: btrfsDeleteSubvolumeBrokerArgv(request, {
          device: parent.dev,
          inode: parent.ino,
        }),
        inherited: [options.parent.fd],
        deadlineMilliseconds: request.deadlineMilliseconds,
        signal: options.signal,
      }),
    );
    if (response.name !== request.objectName) {
      throw new Error("Btrfs deletion receipt changed object name");
    }
    return {
      ...response,
      requestHash: request.requestHash,
      brokerSha256: this.deleteBinary.sha256,
    };
  }
}

export function createBtrfsNoDataSendRequest(options: {
  marker: BtrfsCheckpointLabMarker;
  experiment: BtrfsCheckpointLabExperiment;
  maximumStreamBytes?: number;
  deadlineMilliseconds?: number;
}): BtrfsNoDataSendRequestV1 {
  assertLabBinding(options.marker, options.experiment);
  if (
    options.experiment.state !== "sealed"
    || options.experiment.productionAdmission !== false
    || options.experiment.fixture.productionAdmission !== false
    || options.experiment.fixture.state !== "exited"
  ) {
    throw new Error("Btrfs send request requires sealed test evidence");
  }
  const q0 = labObject(options.experiment, "q0");
  const w0 = labObject(options.experiment, "w0");
  const f1 = labObject(options.experiment, "f1");
  const q0Authority = receiptedAuthority(q0, "Q0");
  const w0Authority = receiptedAuthority(w0, "W0");
  const f1Authority = receiptedAuthority(f1, "F1");
  if (
    !q0Authority.readOnly
    || w0Authority.readOnly
    || !f1Authority.readOnly
    || q0Authority.parentUuid
      !== options.marker.anchorAuthority.subvolumeUuid
    || w0Authority.parentUuid !== q0Authority.subvolumeUuid
    || f1Authority.parentUuid !== w0Authority.subvolumeUuid
    || !sameFilesystem(q0Authority, options.marker.anchorAuthority)
    || !sameFilesystem(w0Authority, q0Authority)
    || !sameFilesystem(f1Authority, q0Authority)
  ) {
    throw new Error("Btrfs send request lineage is invalid");
  }
  const maximumStreamBytes = boundedInteger(
    options.maximumStreamBytes
      ?? BTRFS_NO_DATA_SEND_LIMITS.defaultStreamBytes,
    BTRFS_NO_DATA_SEND_LIMITS.minimumStreamBytes,
    BTRFS_NO_DATA_SEND_LIMITS.maximumStreamBytes,
    "Btrfs send stream limit",
  );
  const deadlineMilliseconds = boundedInteger(
    options.deadlineMilliseconds
      ?? BTRFS_NO_DATA_SEND_LIMITS.defaultDeadlineMilliseconds,
    BTRFS_NO_DATA_SEND_LIMITS.minimumDeadlineMilliseconds,
    BTRFS_NO_DATA_SEND_LIMITS.maximumDeadlineMilliseconds,
    "Btrfs send deadline",
  );
  const body: Omit<BtrfsNoDataSendRequestV1, "requestHash"> = {
    format: "pi-workflow-btrfs-send-request-v1",
    operation: "send-no-data",
    labId: options.marker.labId,
    labBindingHash: options.marker.bindingHash,
    labRoot: options.marker.root,
    experimentId: options.experiment.experimentId,
    sourceObjectName: q0.name,
    targetObjectName: f1.name,
    sourceAuthority: q0Authority,
    sourceAuthorityHash: q0.authorityHash!,
    targetAuthority: f1Authority,
    targetAuthorityHash: f1.authorityHash!,
    lineageHash: stableHash({
      format: "pi-workflow-btrfs-send-lineage-v1",
      anchorAuthorityHash: options.marker.anchorAuthorityHash,
      q0AuthorityHash: q0.authorityHash,
      w0AuthorityHash: w0.authorityHash,
      f1AuthorityHash: f1.authorityHash,
    }),
    protocolVersion: 1,
    flags: 9,
    maximumStreamBytes,
    deadlineMilliseconds,
  };
  return withRequestHash(body);
}

export function createBtrfsDeleteSubvolumeRequest(options: {
  marker: BtrfsCheckpointLabMarker;
  experiment: BtrfsCheckpointLabExperiment;
  role: "q0" | "w0" | "f1";
  deadlineMilliseconds?: number;
}): BtrfsDeleteSubvolumeRequestV1 {
  assertLabBinding(options.marker, options.experiment);
  if (!["cleanup-required", "quarantined"].includes(
    options.experiment.state,
  )) {
    throw new Error("Btrfs deletion request requires abandoned evidence");
  }
  const object = labObject(options.experiment, options.role);
  const authority = receiptedAuthority(object, options.role.toUpperCase());
  if (!["receipted", "removal-intent"].includes(object.state)) {
    throw new Error("Btrfs deletion request object is not retained");
  }
  const order = ["f1", "w0", "q0"] as const;
  const position = order.indexOf(options.role);
  for (const earlier of order.slice(0, position)) {
    if (labObject(options.experiment, earlier).state !== "removed") {
      throw new Error(`Btrfs deletion requires ${earlier} to be removed first`);
    }
  }
  const deadlineMilliseconds = boundedInteger(
    options.deadlineMilliseconds
      ?? BTRFS_DELETE_BROKER_LIMITS.defaultDeadlineMilliseconds,
    BTRFS_DELETE_BROKER_LIMITS.minimumDeadlineMilliseconds,
    BTRFS_DELETE_BROKER_LIMITS.maximumDeadlineMilliseconds,
    "Btrfs deletion deadline",
  );
  const body: Omit<BtrfsDeleteSubvolumeRequestV1, "requestHash"> = {
    format: "pi-workflow-btrfs-delete-request-v1",
    operation: "delete-subvolume",
    labId: options.marker.labId,
    labBindingHash: options.marker.bindingHash,
    labRoot: options.marker.root,
    experimentId: options.experiment.experimentId,
    objectRole: options.role,
    objectName: object.name,
    authority,
    authorityHash: object.authorityHash!,
    deadlineMilliseconds,
  };
  return withRequestHash(body);
}

export function validateBtrfsNoDataSendRequest(
  input: BtrfsNoDataSendRequestV1,
): BtrfsNoDataSendRequestV1 {
  const value = input as unknown as Record<string, unknown>;
  exactKeys(value, [
    "deadlineMilliseconds",
    "experimentId",
    "flags",
    "format",
    "labBindingHash",
    "labId",
    "labRoot",
    "lineageHash",
    "maximumStreamBytes",
    "operation",
    "protocolVersion",
    "requestHash",
    "sourceAuthority",
    "sourceAuthorityHash",
    "sourceObjectName",
    "targetAuthority",
    "targetAuthorityHash",
    "targetObjectName",
  ], "send request");
  if (
    input.format !== "pi-workflow-btrfs-send-request-v1"
    || input.operation !== "send-no-data"
    || !LAB_ID.test(input.labId)
    || !REQUEST_HASH.test(input.labBindingHash)
    || !path.isAbsolute(input.labRoot)
    || !EXPERIMENT_ID.test(input.experimentId)
    || !OBJECT_NAME.test(input.sourceObjectName)
    || !OBJECT_NAME.test(input.targetObjectName)
    || input.sourceObjectName === input.targetObjectName
    || input.sourceAuthorityHash
      !== btrfsPhysicalAuthorityHash(input.sourceAuthority)
    || input.targetAuthorityHash
      !== btrfsPhysicalAuthorityHash(input.targetAuthority)
    || !input.sourceAuthority.readOnly
    || !input.targetAuthority.readOnly
    || input.sourceAuthority.receivedUuid !== ZERO_BTRFS_UUID
    || input.targetAuthority.receivedUuid !== ZERO_BTRFS_UUID
    || input.sourceAuthority.filesystemUuid
      !== input.targetAuthority.filesystemUuid
    || input.sourceAuthority.metadataUuid
      !== input.targetAuthority.metadataUuid
    || !REQUEST_HASH.test(input.lineageHash)
    || input.protocolVersion !== 1
    || input.flags !== 9
  ) {
    throw new Error("Btrfs no-data-send request is invalid");
  }
  boundedInteger(
    input.maximumStreamBytes,
    BTRFS_NO_DATA_SEND_LIMITS.minimumStreamBytes,
    BTRFS_NO_DATA_SEND_LIMITS.maximumStreamBytes,
    "Btrfs send stream limit",
  );
  boundedInteger(
    input.deadlineMilliseconds,
    BTRFS_NO_DATA_SEND_LIMITS.minimumDeadlineMilliseconds,
    BTRFS_NO_DATA_SEND_LIMITS.maximumDeadlineMilliseconds,
    "Btrfs send deadline",
  );
  assertRequestHash(input);
  return input;
}

export function validateBtrfsDeleteSubvolumeRequest(
  input: BtrfsDeleteSubvolumeRequestV1,
): BtrfsDeleteSubvolumeRequestV1 {
  const value = input as unknown as Record<string, unknown>;
  exactKeys(value, [
    "authority",
    "authorityHash",
    "deadlineMilliseconds",
    "experimentId",
    "format",
    "labBindingHash",
    "labId",
    "labRoot",
    "objectName",
    "objectRole",
    "operation",
    "requestHash",
  ], "deletion request");
  if (
    input.format !== "pi-workflow-btrfs-delete-request-v1"
    || input.operation !== "delete-subvolume"
    || !LAB_ID.test(input.labId)
    || !REQUEST_HASH.test(input.labBindingHash)
    || !path.isAbsolute(input.labRoot)
    || !EXPERIMENT_ID.test(input.experimentId)
    || !["q0", "w0", "f1"].includes(input.objectRole)
    || !OBJECT_NAME.test(input.objectName)
    || input.authorityHash !== btrfsPhysicalAuthorityHash(input.authority)
    || input.authority.receivedUuid !== ZERO_BTRFS_UUID
  ) {
    throw new Error("Btrfs deletion request is invalid");
  }
  boundedInteger(
    input.deadlineMilliseconds,
    BTRFS_DELETE_BROKER_LIMITS.minimumDeadlineMilliseconds,
    BTRFS_DELETE_BROKER_LIMITS.maximumDeadlineMilliseconds,
    "Btrfs deletion deadline",
  );
  assertRequestHash(input);
  return input;
}

export function btrfsNoDataSendBrokerArgv(
  requestValue: BtrfsNoDataSendRequestV1,
  output: { device: number; inode: number },
): string[] {
  const request = validateBtrfsNoDataSendRequest(requestValue);
  const device = unsignedInteger(output.device, "send output device");
  const inode = unsignedInteger(output.inode, "send output inode");
  return [
    "send-no-data",
    request.sourceAuthority.filesystemUuid,
    request.sourceAuthority.metadataUuid,
    request.sourceAuthority.subvolumeUuid,
    request.sourceAuthority.parentUuid,
    request.targetAuthority.subvolumeUuid,
    request.targetAuthority.parentUuid,
    String(request.maximumStreamBytes),
    String(request.deadlineMilliseconds),
    String(device),
    String(inode),
  ];
}

export function btrfsDeleteSubvolumeBrokerArgv(
  requestValue: BtrfsDeleteSubvolumeRequestV1,
  parent: { device: number; inode: number },
): string[] {
  const request = validateBtrfsDeleteSubvolumeRequest(requestValue);
  const device = unsignedInteger(parent.device, "deletion parent device");
  const inode = unsignedInteger(parent.inode, "deletion parent inode");
  return [
    "delete-subvolume",
    request.objectName,
    request.authority.filesystemUuid,
    request.authority.metadataUuid,
    request.authority.subvolumeUuid,
    request.authority.parentUuid,
    request.authority.readOnly ? "1" : "0",
    String(device),
    String(inode),
    String(request.deadlineMilliseconds),
  ];
}

export function parseBtrfsNoDataSendBrokerResponse(
  input: unknown,
): BtrfsNoDataSendBrokerResponse {
  const value = record(input, "send broker response");
  exactKeys(value, [
    "bytes",
    "flags",
    "ok",
    "operation",
    "protocolVersion",
    "sourceRootId",
    "targetRootId",
  ], "send broker response");
  if (
    value.ok !== true
    || value.operation !== "send-no-data"
    || value.flags !== 9
    || value.protocolVersion !== 1
    || !isUnsigned(value.bytes)
    || BigInt(value.bytes as string) < 1n
    || BigInt(value.bytes as string)
      > BigInt(BTRFS_NO_DATA_SEND_LIMITS.maximumStreamBytes)
    || !isUnsigned(value.sourceRootId)
    || !isUnsigned(value.targetRootId)
    || value.sourceRootId === value.targetRootId
  ) {
    throw new Error("Btrfs no-data-send broker response is invalid");
  }
  return value as unknown as BtrfsNoDataSendBrokerResponse;
}

export function parseBtrfsDeleteSubvolumeBrokerResponse(
  input: unknown,
): BtrfsDeleteSubvolumeBrokerResponse {
  const value = record(input, "deletion broker response");
  exactKeys(value, [
    "name",
    "ok",
    "operation",
    "subvolumeId",
    "synced",
  ], "deletion broker response");
  if (
    value.ok !== true
    || value.operation !== "delete-subvolume"
    || typeof value.name !== "string"
    || !OBJECT_NAME.test(value.name)
    || !isUnsigned(value.subvolumeId)
    || value.synced !== true
  ) {
    throw new Error("Btrfs deletion broker response is invalid");
  }
  return value as unknown as BtrfsDeleteSubvolumeBrokerResponse;
}

function assertLabBinding(
  marker: BtrfsCheckpointLabMarker,
  experiment: BtrfsCheckpointLabExperiment,
): void {
  if (
    marker.format !== "pi-workflow-btrfs-lab-v2"
    || experiment.format !== "pi-workflow-btrfs-lab-experiment-v2"
    || marker.labId !== experiment.labId
    || marker.bindingHash !== experiment.labBindingHash
    || marker.root !== path.resolve(marker.root)
  ) {
    throw new Error("Btrfs privileged request changed laboratory binding");
  }
}

function labObject(
  experiment: BtrfsCheckpointLabExperiment,
  role: "q0" | "w0" | "f1",
): BtrfsCheckpointLabExperiment["objects"][number] {
  const object = experiment.objects.find(candidate => candidate.role === role);
  if (!object) throw new Error(`Btrfs laboratory lost ${role}`);
  return object;
}

function receiptedAuthority(
  object: BtrfsCheckpointLabExperiment["objects"][number],
  label: string,
): BtrfsPhysicalAuthorityV1 {
  if (
    !["receipted", "removal-intent"].includes(object.state)
    || !object.authority
    || object.authorityHash !== btrfsPhysicalAuthorityHash(object.authority)
    || object.authority.receivedUuid !== ZERO_BTRFS_UUID
  ) {
    throw new Error(`Btrfs ${label} authority is not receipted`);
  }
  return object.authority;
}

function sameFilesystem(
  left: BtrfsPhysicalAuthorityV1,
  right: BtrfsPhysicalAuthorityV1,
): boolean {
  return left.filesystemUuid === right.filesystemUuid
    && left.metadataUuid === right.metadataUuid;
}

function withRequestHash<T extends Record<string, unknown>>(
  body: T,
): T & { requestHash: string } {
  return { ...body, requestHash: stableHash(body) };
}

function assertRequestHash(
  value: BtrfsNoDataSendRequestV1 | BtrfsDeleteSubvolumeRequestV1,
): void {
  if (!REQUEST_HASH.test(value.requestHash)) {
    throw new Error("Btrfs privileged request hash is invalid");
  }
  const { requestHash, ...body } = value;
  if (requestHash !== stableHash(body)) {
    throw new Error("Btrfs privileged request hash changed");
  }
}

function reviewedBinary(input: ReviewedBrokerBinary): ReviewedBrokerBinary {
  const binary = {
    path: path.resolve(input.path),
    sha256: input.sha256,
  };
  if (!REQUEST_HASH.test(binary.sha256)) {
    throw new TypeError("Reviewed Btrfs broker hash is invalid");
  }
  return binary;
}

async function assertReviewedBinary(
  binary: ReviewedBrokerBinary,
): Promise<void> {
  const parentPath = path.dirname(binary.path);
  const [status, real, parentStatus, parentReal] = await Promise.all([
    fs.promises.lstat(binary.path),
    fs.promises.realpath(binary.path),
    fs.promises.lstat(parentPath),
    fs.promises.realpath(parentPath),
  ]);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || real !== binary.path
    || status.uid !== 0
    || status.gid !== 0
    || (status.mode & 0o7777) !== 0o755
    || status.size < 1
    || status.size > 1024 * 1024
    || !parentStatus.isDirectory()
    || parentStatus.isSymbolicLink()
    || parentReal !== parentPath
    || parentStatus.uid !== 0
    || parentStatus.gid !== 0
    || (parentStatus.mode & 0o022) !== 0
  ) {
    throw new Error("Reviewed Btrfs broker binary changed");
  }
  const bytes = await fs.promises.readFile(binary.path);
  if (`sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`
    !== binary.sha256) {
    throw new Error("Reviewed Btrfs broker binary changed");
  }
}

async function runReviewedBroker(options: {
  binary: ReviewedBrokerBinary;
  argv: string[];
  inherited: number[];
  deadlineMilliseconds: number;
  signal?: AbortSignal;
}): Promise<unknown> {
  await assertReviewedBinary(options.binary);
  options.signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(options.deadlineMilliseconds + 5_000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
  const child = spawn(options.binary.path, options.argv, {
    cwd: "/",
    env: {
      HOME: "/nonexistent",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      PATH: "/usr/bin:/bin",
    },
    stdio: ["ignore", "pipe", "pipe", ...options.inherited],
    signal,
  });
  let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let overflow = false;
  child.stdout!.on("data", (chunk: Buffer) => {
    stdout = appendBounded(stdout, chunk, MAX_STDOUT_BYTES);
    if (stdout.length >= MAX_STDOUT_BYTES) {
      overflow = true;
      child.kill("SIGKILL");
    }
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    stderr = appendBounded(stderr, chunk, MAX_STDERR_BYTES);
  });
  const result = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, childSignal) =>
      resolve({ code, signal: childSignal }));
  });
  if (overflow) {
    throw new BtrfsPrivilegedBrokerError(
      options.argv[0] ?? "unknown",
      "Btrfs broker output exceeded its bound",
    );
  }
  const lines = stdout.toString("utf8").trimEnd().split("\n");
  if (lines.length !== 1 || !lines[0]) {
    throw new BtrfsPrivilegedBrokerError(
      options.argv[0] ?? "unknown",
      boundedMessage(stderr.toString("utf8"))
        || `Btrfs broker emitted invalid output (${
          result.signal ?? result.code ?? "unknown"
        })`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(lines[0]);
  } catch {
    throw new BtrfsPrivilegedBrokerError(
      options.argv[0] ?? "unknown",
      "Btrfs broker emitted invalid JSON",
    );
  }
  const response = record(parsed, "broker response");
  if (response.ok === false) {
    exactKeys(
      response,
      ["errno", "ok", "operation"],
      "broker error response",
    );
    const operation = typeof response.operation === "string"
      ? response.operation
      : options.argv[0] ?? "unknown";
    const errno = Number.isSafeInteger(response.errno)
      && (response.errno as number) > 0
      ? response.errno as number
      : undefined;
    throw new BtrfsPrivilegedBrokerError(
      operation,
      `Btrfs ${operation} broker failed${
        errno ? ` with errno ${errno}` : ""
      }`,
      errno,
    );
  }
  if (result.code !== 0) {
    throw new BtrfsPrivilegedBrokerError(
      options.argv[0] ?? "unknown",
      boundedMessage(stderr.toString("utf8"))
        || `Btrfs broker exited ${result.signal ?? result.code ?? "unknown"}`,
    );
  }
  return response;
}

function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
  label: string,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function unsignedInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function isUnsigned(value: unknown): value is string {
  return typeof value === "string"
    && UNSIGNED.test(value)
    && BigInt(value) <= 0xffff_ffff_ffff_ffffn;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`Btrfs ${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: string[],
  label: string,
): void {
  if (Object.keys(value).sort().join(",") !== [...expected].sort().join(",")) {
    throw new TypeError(`Btrfs ${label} has unexpected fields`);
  }
}

function appendBounded(
  current: Buffer<ArrayBufferLike>,
  chunk: Buffer<ArrayBufferLike>,
  maximum: number,
): Buffer<ArrayBufferLike> {
  if (current.length >= maximum) return current;
  return Buffer.concat([
    current,
    chunk.subarray(0, maximum - current.length),
  ]);
}

function boundedMessage(value: string): string {
  return Array.from(value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim())
    .slice(0, 1_024)
    .join("");
}
