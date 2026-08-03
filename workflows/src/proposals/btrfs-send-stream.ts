import crypto from "node:crypto";
import fs from "node:fs";
import { stableHash, sha256 } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  BTRFS_NO_DATA_SEND_LIMITS,
  parseBtrfsNoDataSendBrokerResponse,
  validateBtrfsNoDataSendRequest,
  type BtrfsNoDataSendBrokerResponse,
  type BtrfsNoDataSendRequest,
} from "./btrfs-send-request.js";

const STREAM_MAGIC = Buffer.from("btrfs-stream\0", "ascii");
const STREAM_HEADER_BYTES = 17;
const COMMAND_HEADER_BYTES = 10;
const TLV_HEADER_BYTES = 4;
const SUPPORTED_PROTOCOL_VERSION = 1;
const HASH = /^sha256:[a-f0-9]{64}$/u;
const OBJECT_NAME = /^obj_[a-f0-9]{32}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const UNSIGNED = /^(?:0|[1-9][0-9]*)$/u;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

const COMMAND = Object.freeze({
  subvol: 1,
  snapshot: 2,
  mkfile: 3,
  mkdir: 4,
  mknod: 5,
  mkfifo: 6,
  mksock: 7,
  symlink: 8,
  rename: 9,
  link: 10,
  unlink: 11,
  rmdir: 12,
  setXattr: 13,
  removeXattr: 14,
  write: 15,
  clone: 16,
  truncate: 17,
  chmod: 18,
  chown: 19,
  utimes: 20,
  end: 21,
  updateExtent: 22,
});

const ATTRIBUTE = Object.freeze({
  uuid: 1,
  ctransid: 2,
  ino: 3,
  size: 4,
  mode: 5,
  uid: 6,
  gid: 7,
  rdev: 8,
  ctime: 9,
  mtime: 10,
  atime: 11,
  otime: 12,
  xattrName: 13,
  xattrData: 14,
  path: 15,
  pathTo: 16,
  pathLink: 17,
  fileOffset: 18,
  data: 19,
  cloneUuid: 20,
  cloneCtransid: 21,
  clonePath: 22,
  cloneOffset: 23,
  cloneLength: 24,
});

const ATTRIBUTE_NAMES: Readonly<Record<number, string>> = Object.freeze({
  [ATTRIBUTE.uuid]: "uuid",
  [ATTRIBUTE.ctransid]: "ctransid",
  [ATTRIBUTE.ino]: "ino",
  [ATTRIBUTE.size]: "size",
  [ATTRIBUTE.mode]: "mode",
  [ATTRIBUTE.uid]: "uid",
  [ATTRIBUTE.gid]: "gid",
  [ATTRIBUTE.rdev]: "rdev",
  [ATTRIBUTE.ctime]: "ctime",
  [ATTRIBUTE.mtime]: "mtime",
  [ATTRIBUTE.atime]: "atime",
  [ATTRIBUTE.otime]: "otime",
  [ATTRIBUTE.xattrName]: "xattr-name",
  [ATTRIBUTE.xattrData]: "xattr-data",
  [ATTRIBUTE.path]: "path",
  [ATTRIBUTE.pathTo]: "path-to",
  [ATTRIBUTE.pathLink]: "path-link",
  [ATTRIBUTE.fileOffset]: "file-offset",
  [ATTRIBUTE.data]: "data",
  [ATTRIBUTE.cloneUuid]: "clone-uuid",
  [ATTRIBUTE.cloneCtransid]: "clone-ctransid",
  [ATTRIBUTE.clonePath]: "clone-path",
  [ATTRIBUTE.cloneOffset]: "clone-offset",
  [ATTRIBUTE.cloneLength]: "clone-length",
});

const U64_ATTRIBUTES: readonly number[] = Object.freeze([
  ATTRIBUTE.ctransid,
  ATTRIBUTE.ino,
  ATTRIBUTE.size,
  ATTRIBUTE.mode,
  ATTRIBUTE.uid,
  ATTRIBUTE.gid,
  ATTRIBUTE.rdev,
  ATTRIBUTE.fileOffset,
  ATTRIBUTE.cloneCtransid,
  ATTRIBUTE.cloneOffset,
  ATTRIBUTE.cloneLength,
]);

const TIMESPEC_ATTRIBUTES: readonly number[] = Object.freeze([
  ATTRIBUTE.ctime,
  ATTRIBUTE.mtime,
  ATTRIBUTE.atime,
  ATTRIBUTE.otime,
]);

type PathKind = "semantic" | "storage-name" | "symlink-target";

interface PathAttribute {
  kind: PathKind;
  role: string;
  allowStreamRoot?: boolean;
}

interface CommandSchema {
  name: string;
  attributes: readonly number[];
  paths: Readonly<Record<number, PathAttribute>>;
}

const NO_PATHS: Readonly<Record<number, PathAttribute>> = Object.freeze({});

const COMMAND_SCHEMAS: Readonly<Record<number, CommandSchema>> = Object.freeze({
  [COMMAND.subvol]: schema("subvol", [
    ATTRIBUTE.path,
    ATTRIBUTE.uuid,
    ATTRIBUTE.ctransid,
  ], {
    [ATTRIBUTE.path]: { kind: "storage-name", role: "storage-name" },
  }),
  [COMMAND.snapshot]: schema("snapshot", [
    ATTRIBUTE.path,
    ATTRIBUTE.uuid,
    ATTRIBUTE.ctransid,
    ATTRIBUTE.cloneUuid,
    ATTRIBUTE.cloneCtransid,
  ], {
    [ATTRIBUTE.path]: { kind: "storage-name", role: "storage-name" },
  }),
  [COMMAND.mkfile]: pathSchema("mkfile", [
    ATTRIBUTE.path,
    ATTRIBUTE.ino,
  ]),
  [COMMAND.mkdir]: pathSchema("mkdir", [
    ATTRIBUTE.path,
    ATTRIBUTE.ino,
  ]),
  [COMMAND.mknod]: pathSchema("mknod", [
    ATTRIBUTE.path,
    ATTRIBUTE.ino,
    ATTRIBUTE.mode,
    ATTRIBUTE.rdev,
  ]),
  [COMMAND.mkfifo]: pathSchema("mkfifo", [
    ATTRIBUTE.path,
    ATTRIBUTE.ino,
    ATTRIBUTE.rdev,
    ATTRIBUTE.mode,
  ]),
  [COMMAND.mksock]: pathSchema("mksock", [
    ATTRIBUTE.path,
    ATTRIBUTE.ino,
    ATTRIBUTE.rdev,
    ATTRIBUTE.mode,
  ]),
  [COMMAND.symlink]: schema("symlink", [
    ATTRIBUTE.path,
    ATTRIBUTE.ino,
    ATTRIBUTE.pathLink,
  ], {
    [ATTRIBUTE.path]: { kind: "semantic", role: "path" },
    [ATTRIBUTE.pathLink]: {
      kind: "symlink-target",
      role: "symlink-target",
    },
  }),
  [COMMAND.rename]: schema("rename", [
    ATTRIBUTE.path,
    ATTRIBUTE.pathTo,
  ], {
    [ATTRIBUTE.path]: { kind: "semantic", role: "path" },
    [ATTRIBUTE.pathTo]: { kind: "semantic", role: "path-to" },
  }),
  [COMMAND.link]: schema("link", [
    ATTRIBUTE.path,
    ATTRIBUTE.pathLink,
  ], {
    [ATTRIBUTE.path]: { kind: "semantic", role: "path" },
    [ATTRIBUTE.pathLink]: { kind: "semantic", role: "path-link" },
  }),
  [COMMAND.unlink]: pathSchema("unlink", [ATTRIBUTE.path]),
  [COMMAND.rmdir]: pathSchema("rmdir", [ATTRIBUTE.path]),
  [COMMAND.setXattr]: rootPathSchema("set-xattr", [
    ATTRIBUTE.path,
    ATTRIBUTE.xattrName,
    ATTRIBUTE.xattrData,
  ]),
  [COMMAND.removeXattr]: rootPathSchema("remove-xattr", [
    ATTRIBUTE.path,
    ATTRIBUTE.xattrName,
  ]),
  [COMMAND.write]: pathSchema("write", [
    ATTRIBUTE.path,
    ATTRIBUTE.fileOffset,
    ATTRIBUTE.data,
  ]),
  [COMMAND.clone]: schema("clone", [
    ATTRIBUTE.path,
    ATTRIBUTE.fileOffset,
    ATTRIBUTE.cloneLength,
    ATTRIBUTE.cloneUuid,
    ATTRIBUTE.cloneCtransid,
    ATTRIBUTE.clonePath,
    ATTRIBUTE.cloneOffset,
  ], {
    [ATTRIBUTE.path]: { kind: "semantic", role: "path" },
    [ATTRIBUTE.clonePath]: { kind: "semantic", role: "clone-path" },
  }),
  [COMMAND.truncate]: pathSchema("truncate", [
    ATTRIBUTE.path,
    ATTRIBUTE.size,
  ]),
  [COMMAND.chmod]: rootPathSchema("chmod", [
    ATTRIBUTE.path,
    ATTRIBUTE.mode,
  ]),
  [COMMAND.chown]: rootPathSchema("chown", [
    ATTRIBUTE.path,
    ATTRIBUTE.uid,
    ATTRIBUTE.gid,
  ]),
  [COMMAND.utimes]: rootPathSchema("utimes", [
    ATTRIBUTE.path,
    ATTRIBUTE.atime,
    ATTRIBUTE.mtime,
    ATTRIBUTE.ctime,
  ]),
  [COMMAND.end]: schema("end", [], NO_PATHS),
  [COMMAND.updateExtent]: pathSchema("update-extent", [
    ATTRIBUTE.path,
    ATTRIBUTE.fileOffset,
    ATTRIBUTE.size,
  ]),
});

export const BTRFS_SEND_STREAM_PARSER_LIMITS = Object.freeze({
  maximumStreamBytes: BTRFS_NO_DATA_SEND_LIMITS.defaultStreamBytes,
  maximumCommandBytes: 64 * 1024,
  maximumCommands: 100_000,
  maximumAttributes: 1_000_000,
  maximumAttributesPerCommand: 24,
  maximumAggregateAttributeBytes: 128 * 1024 * 1024,
  maximumPathBytes: 4_096,
  maximumPathComponentBytes: 255,
  maximumAggregatePathBytes: 64 * 1024 * 1024,
  maximumUniqueSemanticPaths: 100_000,
  maximumRetainedCommandEvidenceBytes: 64 * 1024 * 1024,
  maximumXattrNameBytes: 255,
  maximumSymlinkTargetBytes: 4_096,
});

export interface BtrfsSendStreamParserLimits {
  maximumStreamBytes: number;
  maximumCommandBytes: number;
  maximumCommands: number;
  maximumAttributes: number;
  maximumAttributesPerCommand: number;
  maximumAggregateAttributeBytes: number;
  maximumPathBytes: number;
  maximumPathComponentBytes: number;
  maximumAggregatePathBytes: number;
  maximumUniqueSemanticPaths: number;
  maximumRetainedCommandEvidenceBytes: number;
  maximumXattrNameBytes: number;
  maximumSymlinkTargetBytes: number;
}

export type BtrfsSendStreamErrorCode =
  | "attribute"
  | "checksum"
  | "command"
  | "header"
  | "input-changed"
  | "path"
  | "payload"
  | "resource"
  | "root"
  | "sequence"
  | "truncated"
  | "version";

export class BtrfsSendStreamError extends Error {
  readonly code: BtrfsSendStreamErrorCode;
  readonly streamOffset: number;
  readonly commandIndex?: number;

  constructor(
    code: BtrfsSendStreamErrorCode,
    message: string,
    streamOffset: number,
    commandIndex?: number,
  ) {
    super(message);
    this.name = "BtrfsSendStreamError";
    this.code = code;
    this.streamOffset = streamOffset;
    this.commandIndex = commandIndex;
  }
}

export interface BtrfsSendAttributeEvidence {
  id: number;
  name: string;
  encoding:
    | "bytes-sha256"
    | "storage-name"
    | "stream-root"
    | "strict-utf8"
    | "symlink-target"
    | "timespec"
    | "u64"
    | "uuid"
    | "xattr-name-hex";
  value:
    | string
    | { bytes: number; sha256: string }
    | { nanoseconds: number; seconds: string }
    | { bytes: number; hex: string };
}

export type BtrfsSendCommandPathEvidence =
  | { kind: "semantic"; role: string; path: string }
  | { kind: "stream-root"; role: string };

export interface BtrfsSendSymlinkTargetEvidence {
  linkPath: string;
  target: string;
  resolvedTarget: string | null;
}

export interface BtrfsSendCommandEvidence {
  index: number;
  streamOffset: number;
  encodedBytes: number;
  id: number;
  name: string;
  attributes: BtrfsSendAttributeEvidence[];
  paths: BtrfsSendCommandPathEvidence[];
  symlinkTarget?: BtrfsSendSymlinkTargetEvidence;
}

export interface BtrfsSendRootEvidence {
  targetStorageName: string;
  targetUuid: string;
  targetCreationTransaction: string;
  sourceUuid: string;
  sourceCreationTransaction: string;
}

export interface BtrfsSendStreamResourceTotals {
  streamBytes: number;
  commandCount: number;
  attributeCount: number;
  aggregateAttributeBytes: number;
  aggregatePathBytes: number;
  maximumCommandBytesObserved: number;
  streamRootReferenceCount: number;
  uniqueSemanticPathCount: number;
  symlinkTargetCount: number;
  retainedCommandEvidenceBytes: number;
}

export interface BtrfsNoDataSendStreamEvidence {
  format: "pi-workflow-btrfs-send-stream-evidence";
  parser: "pi-workflow-btrfs-send-parser";
  limits: BtrfsSendStreamParserLimits;
  rawStream: {
    bytes: number;
    sha256: string;
  };
  root: BtrfsSendRootEvidence;
  commands: BtrfsSendCommandEvidence[];
  semanticPaths: string[];
  symlinkTargets: BtrfsSendSymlinkTargetEvidence[];
  resourceTotals: BtrfsSendStreamResourceTotals;
}

export interface BtrfsNoDataSendParserReceipt {
  format: "pi-workflow-btrfs-send-parser-receipt";
  parser: "pi-workflow-btrfs-send-parser";
  requestHash: string;
  lineageHash: string;
  sourceObjectName: string;
  sourceAuthorityHash: string;
  targetObjectName: string;
  targetAuthorityHash: string;
  protocolVersion: 1;
  forcedFlags: 9;
  brokerSourceRootId: string;
  brokerTargetRootId: string;
  rawStreamBytes: number;
  rawStreamSha256: string;
  commandCount: number;
  attributeCount: number;
  semanticPathCount: number;
  streamRootReferenceCount: number;
  aggregatePathBytes: number;
  parserLimitsHash: string;
  evidenceHash: string;
  receiptHash: string;
}

export interface BtrfsNoDataSendParserResult {
  evidence: BtrfsNoDataSendStreamEvidence;
  receipt: BtrfsNoDataSendParserReceipt;
}

export interface ParseBtrfsNoDataSendStreamOptions {
  request: BtrfsNoDataSendRequest;
  brokerResponse: BtrfsNoDataSendBrokerResponse;
  limits?: Partial<BtrfsSendStreamParserLimits>;
  signal?: AbortSignal;
}

interface RawSource {
  readonly length: number;
  read(position: number, length: number): Promise<Buffer>;
}

interface ParsedAttribute {
  evidence: BtrfsSendAttributeEvidence;
  text?: string;
  streamRoot?: boolean;
}

interface ParserCounters {
  attributeCount: number;
  aggregateAttributeBytes: number;
  aggregatePathBytes: number;
  maximumCommandBytesObserved: number;
  retainedCommandEvidenceBytes: number;
  streamRootReferenceCount: number;
}

interface ParsedCommand {
  evidence: BtrfsSendCommandEvidence;
  values: Map<number, ParsedAttribute>;
}

class SequentialReader {
  readonly length: number;
  offset = 0;
  private readonly source: RawSource;
  private readonly hash = crypto.createHash("sha256");
  private readonly signal?: AbortSignal;
  private digested = false;

  constructor(source: RawSource, signal?: AbortSignal) {
    this.source = source;
    this.length = source.length;
    this.signal = signal;
  }

  get remaining(): number {
    return this.length - this.offset;
  }

  async readExact(
    length: number,
    label: string,
    commandIndex?: number,
  ): Promise<Buffer> {
    this.signal?.throwIfAborted();
    if (
      !Number.isSafeInteger(length)
      || length < 0
      || length > this.remaining
    ) {
      throw streamError(
        "truncated",
        `Btrfs send stream is truncated in ${label}`,
        this.offset,
        commandIndex,
      );
    }
    const bytes = await this.source.read(this.offset, length);
    if (bytes.length !== length) {
      throw streamError(
        "truncated",
        `Btrfs send stream is truncated in ${label}`,
        this.offset,
        commandIndex,
      );
    }
    this.hash.update(bytes);
    this.offset += length;
    return bytes;
  }

  digest(): string {
    if (this.digested || this.offset !== this.length) {
      throw new Error("Btrfs send stream hash is not complete");
    }
    this.digested = true;
    return `sha256:${this.hash.digest("hex")}`;
  }
}

export async function parseBtrfsNoDataSendBuffer(
  input: Uint8Array,
  options: ParseBtrfsNoDataSendStreamOptions,
): Promise<BtrfsNoDataSendParserResult> {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  return parseSource({
    length: bytes.length,
    async read(position, length) {
      return bytes.subarray(position, position + length);
    },
  }, options);
}

export async function parseBtrfsNoDataSendFile(
  handle: fs.promises.FileHandle,
  options: ParseBtrfsNoDataSendStreamOptions,
): Promise<BtrfsNoDataSendParserResult> {
  const before = await handle.stat({ bigint: true });
  const uid = process.getuid?.();
  if (
    !before.isFile()
    || before.nlink !== 1n
    || (before.mode & 0o077n) !== 0n
    || uid === undefined
    || before.uid !== BigInt(uid)
    || before.size < 1n
    || before.size > BigInt(BTRFS_NO_DATA_SEND_LIMITS.maximumStreamBytes)
  ) {
    throw streamError(
      "input-changed",
      "Unsafe Btrfs send stream input descriptor",
      0,
    );
  }
  const length = Number(before.size);
  const result = await parseSource({
    length,
    async read(position, requested) {
      const target = Buffer.allocUnsafe(requested);
      let consumed = 0;
      while (consumed < requested) {
        options.signal?.throwIfAborted();
        const read = await handle.read(
          target,
          consumed,
          requested - consumed,
          position + consumed,
        );
        if (read.bytesRead === 0) break;
        consumed += read.bytesRead;
      }
      return consumed === requested
        ? target
        : target.subarray(0, consumed);
    },
  }, options);
  const after = await handle.stat({ bigint: true });
  if (!sameFileEvidence(before, after)) {
    throw streamError(
      "input-changed",
      "Btrfs send stream input changed while parsing",
      length,
    );
  }
  return result;
}

export function validateBtrfsNoDataSendParserReceipt(
  input: unknown,
  options: {
    request: BtrfsNoDataSendRequest;
    brokerResponse: BtrfsNoDataSendBrokerResponse;
    evidence?: BtrfsNoDataSendStreamEvidence;
  },
): BtrfsNoDataSendParserReceipt {
  const request = validateBtrfsNoDataSendRequest(options.request);
  const broker = parseBtrfsNoDataSendBrokerResponse(options.brokerResponse);
  const value = record(input, "parser receipt");
  exactKeys(value, [
    "aggregatePathBytes",
    "attributeCount",
    "brokerSourceRootId",
    "brokerTargetRootId",
    "commandCount",
    "evidenceHash",
    "forcedFlags",
    "format",
    "lineageHash",
    "parserLimitsHash",
    "parser",
    "protocolVersion",
    "rawStreamBytes",
    "rawStreamSha256",
    "receiptHash",
    "requestHash",
    "semanticPathCount",
    "streamRootReferenceCount",
    "sourceAuthorityHash",
    "sourceObjectName",
    "targetAuthorityHash",
    "targetObjectName",
  ], "parser receipt");
  const receipt = value as unknown as BtrfsNoDataSendParserReceipt;
  if (
    receipt.format !== "pi-workflow-btrfs-send-parser-receipt"
    || receipt.parser !== "pi-workflow-btrfs-send-parser"
    || receipt.requestHash !== request.requestHash
    || receipt.lineageHash !== request.lineageHash
    || receipt.sourceObjectName !== request.sourceObjectName
    || receipt.sourceAuthorityHash !== request.sourceAuthorityHash
    || receipt.targetObjectName !== request.targetObjectName
    || receipt.targetAuthorityHash !== request.targetAuthorityHash
    || receipt.protocolVersion !== 1
    || receipt.forcedFlags !== 9
    || receipt.brokerSourceRootId !== broker.sourceRootId
    || receipt.brokerTargetRootId !== broker.targetRootId
    || receipt.rawStreamBytes !== Number(broker.bytes)
    || !HASH.test(receipt.rawStreamSha256)
    || !boundedReceiptCount(receipt.commandCount, 2, 100_000)
    || !boundedReceiptCount(receipt.attributeCount, 5, 1_000_000)
    || !boundedReceiptCount(receipt.semanticPathCount, 0, 100_000)
    || !boundedReceiptCount(
      receipt.streamRootReferenceCount,
      0,
      receipt.attributeCount,
    )
    || !boundedReceiptCount(
      receipt.aggregatePathBytes,
      request.targetObjectName.length,
      64 * 1024 * 1024,
    )
    || !HASH.test(receipt.parserLimitsHash)
    || !HASH.test(receipt.evidenceHash)
    || !HASH.test(receipt.receiptHash)
  ) {
    throw new Error("Btrfs send parser receipt is invalid");
  }
  if (options.evidence) {
    validateEvidenceForReceipt(options.evidence, receipt);
  }
  const { receiptHash, ...body } = receipt;
  if (receiptHash !== safeStableHash(body)) {
    throw new Error("Btrfs send parser receipt hash changed");
  }
  return receipt;
}

async function parseSource(
  source: RawSource,
  options: ParseBtrfsNoDataSendStreamOptions,
): Promise<BtrfsNoDataSendParserResult> {
  const request = validateBtrfsNoDataSendRequest(options.request);
  const broker = parseBtrfsNoDataSendBrokerResponse(options.brokerResponse);
  const limits = parserLimits(options.limits, request.maximumStreamBytes);
  const expectedStreamBytes = Number(broker.bytes);
  if (
    broker.protocolVersion !== request.protocolVersion
    || broker.flags !== request.flags
    || expectedStreamBytes !== source.length
  ) {
    throw streamError(
      "root",
      "Btrfs send stream differs from its broker receipt",
      0,
    );
  }
  if (source.length > limits.maximumStreamBytes) {
    throw streamError(
      "resource",
      "Btrfs send stream exceeds its byte limit",
      0,
    );
  }

  const reader = new SequentialReader(source, options.signal);
  const header = await reader.readExact(
    STREAM_HEADER_BYTES,
    "stream header",
  );
  if (!header.subarray(0, STREAM_MAGIC.length).equals(STREAM_MAGIC)) {
    throw streamError(
      "header",
      "Btrfs send stream header is invalid",
      0,
    );
  }
  const protocolVersion = header.readUInt32LE(STREAM_MAGIC.length);
  if (protocolVersion !== SUPPORTED_PROTOCOL_VERSION) {
    throw streamError(
      "version",
      "Btrfs send stream protocol version is unsupported",
      0,
    );
  }

  const counters: ParserCounters = {
    attributeCount: 0,
    aggregateAttributeBytes: 0,
    aggregatePathBytes: 0,
    maximumCommandBytesObserved: 0,
    retainedCommandEvidenceBytes: 0,
    streamRootReferenceCount: 0,
  };
  const commands: BtrfsSendCommandEvidence[] = [];
  const semanticPaths = new Set<string>();
  const symlinkTargets: BtrfsSendSymlinkTargetEvidence[] = [];
  let root: BtrfsSendRootEvidence | undefined;

  while (true) {
    options.signal?.throwIfAborted();
    const commandIndex = commands.length;
    if (commandIndex >= limits.maximumCommands) {
      throw streamError(
        "resource",
        "Btrfs send stream exceeds its command-count limit",
        reader.offset,
        commandIndex,
      );
    }
    if (reader.remaining === 0) {
      throw streamError(
        "sequence",
        "Btrfs send stream has no END command",
        reader.offset,
        commandIndex,
      );
    }
    const commandOffset = reader.offset;
    const commandHeader = await reader.readExact(
      COMMAND_HEADER_BYTES,
      "command header",
      commandIndex,
    );
    const bodyBytes = commandHeader.readUInt32LE(0);
    const commandBytes = COMMAND_HEADER_BYTES + bodyBytes;
    if (
      commandBytes > limits.maximumCommandBytes
      || commandBytes > reader.remaining + COMMAND_HEADER_BYTES
    ) {
      const code = commandBytes > limits.maximumCommandBytes
        ? "resource"
        : "truncated";
      throw streamError(
        code,
        code === "resource"
          ? "Btrfs send command exceeds its byte limit"
          : "Btrfs send stream is truncated in command body",
        commandOffset,
        commandIndex,
      );
    }
    counters.maximumCommandBytesObserved = Math.max(
      counters.maximumCommandBytesObserved,
      commandBytes,
    );
    const commandId = commandHeader.readUInt16LE(4);
    const declaredCrc = commandHeader.readUInt32LE(6);
    const body = await reader.readExact(
      bodyBytes,
      "command body",
      commandIndex,
    );
    const crcHeader = Buffer.from(commandHeader);
    crcHeader.writeUInt32LE(0, 6);
    const computedCrc = crc32c(body, crc32c(crcHeader));
    if (declaredCrc !== computedCrc) {
      throw streamError(
        "checksum",
        "Btrfs send command CRC32C does not match",
        commandOffset,
        commandIndex,
      );
    }
    const commandSchema = COMMAND_SCHEMAS[commandId];
    if (!commandSchema) {
      throw streamError(
        "command",
        "Btrfs send command is unknown or unsupported",
        commandOffset,
        commandIndex,
      );
    }
    if (
      (commandIndex === 0 && commandId !== COMMAND.snapshot)
      || (commandIndex > 0
        && (commandId === COMMAND.snapshot || commandId === COMMAND.subvol))
    ) {
      throw streamError(
        "sequence",
        "Btrfs send stream root command sequence is invalid",
        commandOffset,
        commandIndex,
      );
    }

    const parsed = parseCommand({
      body,
      commandId,
      commandSchema,
      commandIndex,
      commandOffset,
      commandBytes,
      counters,
      limits,
      semanticPaths,
    });
    if (commandId === COMMAND.write) {
      throw streamError(
        "payload",
        "Btrfs no-data send stream contains a WRITE command",
        commandOffset,
        commandIndex,
      );
    }
    if (commandId === COMMAND.snapshot) {
      root = validateRootCommand(parsed, request, commandOffset);
    }
    if (commandId === COMMAND.clone) {
      const cloneUuid = requiredText(
        parsed.values,
        ATTRIBUTE.cloneUuid,
        commandOffset,
        commandIndex,
      );
      if (cloneUuid !== request.targetAuthority.subvolumeUuid) {
        throw streamError(
          "root",
          "Btrfs send clone source is outside the authorized target",
          commandOffset,
          commandIndex,
        );
      }
    }
    if (parsed.evidence.symlinkTarget) {
      symlinkTargets.push(parsed.evidence.symlinkTarget);
    }
    const retainedBytes = Buffer.byteLength(
      stableJson(parsed.evidence),
      "utf8",
    );
    counters.retainedCommandEvidenceBytes += retainedBytes;
    if (
      counters.retainedCommandEvidenceBytes
      > limits.maximumRetainedCommandEvidenceBytes
    ) {
      throw streamError(
        "resource",
        "Btrfs send stream exceeds its retained-evidence limit",
        commandOffset,
        commandIndex,
      );
    }
    commands.push(parsed.evidence);

    if (commandId === COMMAND.end) {
      if (reader.remaining !== 0) {
        throw streamError(
          "sequence",
          "Btrfs send stream has trailing data after END",
          reader.offset,
          commandIndex,
        );
      }
      break;
    }
  }

  if (!root) {
    throw streamError(
      "sequence",
      "Btrfs send stream has no root declaration",
      0,
    );
  }
  const rawStreamSha256 = reader.digest();
  const sortedPaths = [...semanticPaths].sort(utf8Bytewise);
  const resourceTotals: BtrfsSendStreamResourceTotals = {
    streamBytes: source.length,
    commandCount: commands.length,
    attributeCount: counters.attributeCount,
    aggregateAttributeBytes: counters.aggregateAttributeBytes,
    aggregatePathBytes: counters.aggregatePathBytes,
    maximumCommandBytesObserved: counters.maximumCommandBytesObserved,
    streamRootReferenceCount: counters.streamRootReferenceCount,
    uniqueSemanticPathCount: sortedPaths.length,
    symlinkTargetCount: symlinkTargets.length,
    retainedCommandEvidenceBytes: counters.retainedCommandEvidenceBytes,
  };
  const evidence: BtrfsNoDataSendStreamEvidence = {
    format: "pi-workflow-btrfs-send-stream-evidence",
    parser: "pi-workflow-btrfs-send-parser",
    limits,
    rawStream: {
      bytes: source.length,
      sha256: rawStreamSha256,
    },
    root,
    commands,
    semanticPaths: sortedPaths,
    symlinkTargets,
    resourceTotals,
  };
  const receiptBody: Omit<
    BtrfsNoDataSendParserReceipt,
    "receiptHash"
  > = {
    format: "pi-workflow-btrfs-send-parser-receipt",
    parser: "pi-workflow-btrfs-send-parser",
    requestHash: request.requestHash,
    lineageHash: request.lineageHash,
    sourceObjectName: request.sourceObjectName,
    sourceAuthorityHash: request.sourceAuthorityHash,
    targetObjectName: request.targetObjectName,
    targetAuthorityHash: request.targetAuthorityHash,
    protocolVersion: 1,
    forcedFlags: 9,
    brokerSourceRootId: broker.sourceRootId,
    brokerTargetRootId: broker.targetRootId,
    rawStreamBytes: source.length,
    rawStreamSha256,
    commandCount: resourceTotals.commandCount,
    attributeCount: resourceTotals.attributeCount,
    semanticPathCount: resourceTotals.uniqueSemanticPathCount,
    streamRootReferenceCount: resourceTotals.streamRootReferenceCount,
    aggregatePathBytes: resourceTotals.aggregatePathBytes,
    parserLimitsHash: stableHash({
      format: "pi-workflow-btrfs-send-parser-limits",
      limits,
    }),
    evidenceHash: stableHash(evidence),
  };
  const receipt: BtrfsNoDataSendParserReceipt = {
    ...receiptBody,
    receiptHash: stableHash(receiptBody),
  };
  validateBtrfsNoDataSendParserReceipt(receipt, {
    request,
    brokerResponse: broker,
    evidence,
  });
  return { evidence, receipt };
}

function parseCommand(options: {
  body: Buffer;
  commandId: number;
  commandSchema: CommandSchema;
  commandIndex: number;
  commandOffset: number;
  commandBytes: number;
  counters: ParserCounters;
  limits: BtrfsSendStreamParserLimits;
  semanticPaths: Set<string>;
}): ParsedCommand {
  const {
    body,
    commandId,
    commandSchema,
    commandIndex,
    commandOffset,
    commandBytes,
    counters,
    limits,
    semanticPaths,
  } = options;
  const attributes = new Map<number, Buffer>();
  let position = 0;
  while (position < body.length) {
    if (body.length - position < TLV_HEADER_BYTES) {
      throw streamError(
        "truncated",
        "Btrfs send attribute header is truncated",
        commandOffset + COMMAND_HEADER_BYTES + position,
        commandIndex,
      );
    }
    if (attributes.size >= limits.maximumAttributesPerCommand) {
      throw streamError(
        "resource",
        "Btrfs send command exceeds its attribute-count limit",
        commandOffset,
        commandIndex,
      );
    }
    if (counters.attributeCount >= limits.maximumAttributes) {
      throw streamError(
        "resource",
        "Btrfs send stream exceeds its attribute-count limit",
        commandOffset,
        commandIndex,
      );
    }
    const attributeId = body.readUInt16LE(position);
    const attributeBytes = body.readUInt16LE(position + 2);
    position += TLV_HEADER_BYTES;
    if (!ATTRIBUTE_NAMES[attributeId]) {
      throw streamError(
        "attribute",
        "Btrfs send attribute is unknown or invalid",
        commandOffset + COMMAND_HEADER_BYTES + position - TLV_HEADER_BYTES,
        commandIndex,
      );
    }
    if (attributes.has(attributeId)) {
      throw streamError(
        "attribute",
        "Btrfs send command contains a duplicate attribute",
        commandOffset + COMMAND_HEADER_BYTES + position - TLV_HEADER_BYTES,
        commandIndex,
      );
    }
    if (attributeBytes > body.length - position) {
      throw streamError(
        "truncated",
        "Btrfs send attribute value is truncated",
        commandOffset + COMMAND_HEADER_BYTES + position,
        commandIndex,
      );
    }
    counters.attributeCount += 1;
    counters.aggregateAttributeBytes += attributeBytes;
    if (
      counters.aggregateAttributeBytes
      > limits.maximumAggregateAttributeBytes
    ) {
      throw streamError(
        "resource",
        "Btrfs send stream exceeds its aggregate-attribute byte limit",
        commandOffset,
        commandIndex,
      );
    }
    attributes.set(
      attributeId,
      body.subarray(position, position + attributeBytes),
    );
    position += attributeBytes;
  }

  const expected = [...commandSchema.attributes].sort(numeric);
  const actual = [...attributes.keys()].sort(numeric);
  if (
    expected.length !== actual.length
    || expected.some((attribute, index) => attribute !== actual[index])
  ) {
    throw streamError(
      "attribute",
      "Btrfs send command attributes do not match its schema",
      commandOffset,
      commandIndex,
    );
  }

  const decoded = new Map<number, ParsedAttribute>();
  const evidenceAttributes: BtrfsSendAttributeEvidence[] = [];
  const paths: BtrfsSendCommandPathEvidence[] = [];
  for (const attributeId of actual) {
    const parsed = decodeAttribute({
      attributeId,
      raw: attributes.get(attributeId)!,
      pathAttribute: commandSchema.paths[attributeId],
      commandIndex,
      commandOffset,
      counters,
      limits,
      semanticPaths,
    });
    decoded.set(attributeId, parsed);
    evidenceAttributes.push(parsed.evidence);
    const pathAttribute = commandSchema.paths[attributeId];
    if (pathAttribute?.kind === "semantic") {
      paths.push(parsed.streamRoot
        ? { kind: "stream-root", role: pathAttribute.role }
        : {
          kind: "semantic",
          role: pathAttribute.role,
          path: parsed.text!,
        });
    }
  }

  const evidence: BtrfsSendCommandEvidence = {
    index: commandIndex,
    streamOffset: commandOffset,
    encodedBytes: commandBytes,
    id: commandId,
    name: commandSchema.name,
    attributes: evidenceAttributes,
    paths,
  };
  if (commandId === COMMAND.symlink) {
    const linkPath = requiredText(
      decoded,
      ATTRIBUTE.path,
      commandOffset,
      commandIndex,
    );
    const target = requiredText(
      decoded,
      ATTRIBUTE.pathLink,
      commandOffset,
      commandIndex,
    );
    evidence.symlinkTarget = {
      linkPath,
      target,
      resolvedTarget: resolveSymlinkTarget(
        linkPath,
        target,
        commandOffset,
        commandIndex,
      ),
    };
  }
  return { evidence, values: decoded };
}

function decodeAttribute(options: {
  attributeId: number;
  raw: Buffer;
  pathAttribute?: PathAttribute;
  commandIndex: number;
  commandOffset: number;
  counters: ParserCounters;
  limits: BtrfsSendStreamParserLimits;
  semanticPaths: Set<string>;
}): ParsedAttribute {
  const {
    attributeId,
    raw,
    pathAttribute,
    commandIndex,
    commandOffset,
    counters,
    limits,
    semanticPaths,
  } = options;
  const name = ATTRIBUTE_NAMES[attributeId]!;
  if (pathAttribute) {
    accountPathBytes(
      raw.length,
      counters,
      limits,
      commandOffset,
      commandIndex,
    );
    if (pathAttribute.kind === "storage-name") {
      const text = strictUtf8(raw, commandOffset, commandIndex, "storage name");
      return {
        evidence: {
          id: attributeId,
          name,
          encoding: "storage-name",
          value: text,
        },
        text,
      };
    }
    if (pathAttribute.kind === "symlink-target") {
      const text = validateSymlinkTargetBytes(
        raw,
        limits,
        commandOffset,
        commandIndex,
      );
      return {
        evidence: {
          id: attributeId,
          name,
          encoding: "symlink-target",
          value: text,
        },
        text,
      };
    }
    if (raw.length === 0) {
      if (!pathAttribute.allowStreamRoot) {
        throw pathError(commandOffset, commandIndex);
      }
      counters.streamRootReferenceCount += 1;
      return {
        evidence: {
          id: attributeId,
          name,
          encoding: "stream-root",
          value: "",
        },
        streamRoot: true,
      };
    }
    const text = validateSemanticPath(
      raw,
      limits,
      commandOffset,
      commandIndex,
    );
    if (!semanticPaths.has(text)) {
      if (semanticPaths.size >= limits.maximumUniqueSemanticPaths) {
        throw streamError(
          "resource",
          "Btrfs send stream exceeds its unique-path limit",
          commandOffset,
          commandIndex,
        );
      }
      semanticPaths.add(text);
    }
    return {
      evidence: {
        id: attributeId,
        name,
        encoding: "strict-utf8",
        value: text,
      },
      text,
    };
  }

  if (attributeId === ATTRIBUTE.uuid || attributeId === ATTRIBUTE.cloneUuid) {
    requireLength(raw, 16, commandOffset, commandIndex);
    const value = uuidText(raw);
    return {
      evidence: { id: attributeId, name, encoding: "uuid", value },
      text: value,
    };
  }
  if (U64_ATTRIBUTES.includes(attributeId)) {
    requireLength(raw, 8, commandOffset, commandIndex);
    const value = raw.readBigUInt64LE(0).toString(10);
    return {
      evidence: { id: attributeId, name, encoding: "u64", value },
      text: value,
    };
  }
  if (TIMESPEC_ATTRIBUTES.includes(attributeId)) {
    requireLength(raw, 12, commandOffset, commandIndex);
    const nanoseconds = raw.readUInt32LE(8);
    if (nanoseconds >= 1_000_000_000) {
      throw streamError(
        "attribute",
        "Btrfs send timespec nanoseconds are invalid",
        commandOffset,
        commandIndex,
      );
    }
    return {
      evidence: {
        id: attributeId,
        name,
        encoding: "timespec",
        value: {
          seconds: raw.readBigUInt64LE(0).toString(10),
          nanoseconds,
        },
      },
    };
  }
  if (attributeId === ATTRIBUTE.xattrName) {
    if (
      raw.length < 1
      || raw.length > limits.maximumXattrNameBytes
      || raw.includes(0)
    ) {
      throw streamError(
        "attribute",
        "Btrfs send xattr name is invalid",
        commandOffset,
        commandIndex,
      );
    }
    return {
      evidence: {
        id: attributeId,
        name,
        encoding: "xattr-name-hex",
        value: {
          bytes: raw.length,
          hex: raw.toString("hex"),
        },
      },
    };
  }
  if (attributeId === ATTRIBUTE.xattrData || attributeId === ATTRIBUTE.data) {
    return {
      evidence: {
        id: attributeId,
        name,
        encoding: "bytes-sha256",
        value: {
          bytes: raw.length,
          sha256: sha256(raw),
        },
      },
    };
  }
  throw streamError(
    "attribute",
    "Btrfs send attribute has no supported decoder",
    commandOffset,
    commandIndex,
  );
}

function validateRootCommand(
  parsed: ParsedCommand,
  request: BtrfsNoDataSendRequest,
  commandOffset: number,
): BtrfsSendRootEvidence {
  const targetStorageName = requiredText(
    parsed.values,
    ATTRIBUTE.path,
    commandOffset,
    0,
  );
  const targetUuid = requiredText(
    parsed.values,
    ATTRIBUTE.uuid,
    commandOffset,
    0,
  );
  const targetCreationTransaction = requiredText(
    parsed.values,
    ATTRIBUTE.ctransid,
    commandOffset,
    0,
  );
  const sourceUuid = requiredText(
    parsed.values,
    ATTRIBUTE.cloneUuid,
    commandOffset,
    0,
  );
  const sourceCreationTransaction = requiredText(
    parsed.values,
    ATTRIBUTE.cloneCtransid,
    commandOffset,
    0,
  );
  if (
    targetStorageName !== request.targetObjectName
    || !OBJECT_NAME.test(targetStorageName)
    || targetUuid !== request.targetAuthority.subvolumeUuid
    || sourceUuid !== request.sourceAuthority.subvolumeUuid
  ) {
    throw streamError(
      "root",
      "Btrfs send stream root declaration changed authority",
      commandOffset,
      0,
    );
  }
  return {
    targetStorageName,
    targetUuid,
    targetCreationTransaction,
    sourceUuid,
    sourceCreationTransaction,
  };
}

function parserLimits(
  overrides: Partial<BtrfsSendStreamParserLimits> | undefined,
  requestMaximum: number,
): BtrfsSendStreamParserLimits {
  const hard = {
    ...BTRFS_SEND_STREAM_PARSER_LIMITS,
    maximumStreamBytes: Math.min(
      BTRFS_NO_DATA_SEND_LIMITS.maximumStreamBytes,
      requestMaximum,
    ),
  };
  const merged = { ...hard, ...overrides };
  for (const key of Object.keys(hard) as Array<keyof typeof hard>) {
    const value = merged[key];
    if (
      !Number.isSafeInteger(value)
      || value < 1
      || value > hard[key]
    ) {
      throw new TypeError(`Btrfs send parser limit ${key} is invalid`);
    }
  }
  return Object.freeze(merged);
}

function validateSemanticPath(
  raw: Buffer,
  limits: BtrfsSendStreamParserLimits,
  commandOffset: number,
  commandIndex: number,
): string {
  if (raw.length < 1 || raw.length > limits.maximumPathBytes) {
    throw pathError(commandOffset, commandIndex);
  }
  const text = strictUtf8(raw, commandOffset, commandIndex, "semantic path");
  if (
    raw[0] === 0x2f
    || raw[raw.length - 1] === 0x2f
    || raw.includes(0)
    || raw.includes(0x5c)
    || hasControlByte(raw)
  ) {
    throw pathError(commandOffset, commandIndex);
  }
  const components = text.split("/");
  if (components.some(component => {
    const bytes = Buffer.byteLength(component, "utf8");
    return component === ""
      || component === "."
      || component === ".."
      || component.startsWith(".pi-workflow-")
      || bytes > limits.maximumPathComponentBytes;
  })) {
    throw pathError(commandOffset, commandIndex);
  }
  return text;
}

function validateSymlinkTargetBytes(
  raw: Buffer,
  limits: BtrfsSendStreamParserLimits,
  commandOffset: number,
  commandIndex: number,
): string {
  if (
    raw.length < 1
    || raw.length > limits.maximumSymlinkTargetBytes
    || raw.includes(0)
  ) {
    throw streamError(
      "path",
      "Btrfs send symlink target is invalid",
      commandOffset,
      commandIndex,
    );
  }
  const target = strictUtf8(
    raw,
    commandOffset,
    commandIndex,
    "symlink target",
  );
  return target;
}

function resolveSymlinkTarget(
  linkPath: string,
  target: string,
  _commandOffset: number,
  _commandIndex: number,
): string | null {
  if (
    target.startsWith("/")
    || target.endsWith("/")
    || target.includes("\\")
    || /[\u0000-\u001f\u007f]/u.test(target)
    || pathNormalize(target) !== target
  ) {
    return null;
  }
  const resolved = linkPath.split("/").slice(0, -1);
  for (const component of target.split("/")) {
    if (component === "..") {
      if (resolved.length === 0) {
        return null;
      }
      resolved.pop();
    } else if (component === "" || component === ".") {
      return null;
    } else {
      resolved.push(component);
    }
  }
  if (
    resolved.some(component =>
      component === ".git" || component.startsWith(".pi-workflow-"))
  ) {
    return null;
  }
  return resolved.length === 0 ? "." : resolved.join("/");
}

function strictUtf8(
  raw: Buffer,
  commandOffset: number,
  commandIndex: number,
  label: string,
): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    if (!Buffer.from(text, "utf8").equals(raw)) throw new Error("noncanonical");
    return text;
  } catch {
    throw streamError(
      "path",
      `Btrfs send ${label} is not strict UTF-8`,
      commandOffset,
      commandIndex,
    );
  }
}

function accountPathBytes(
  bytes: number,
  counters: ParserCounters,
  limits: BtrfsSendStreamParserLimits,
  commandOffset: number,
  commandIndex: number,
): void {
  counters.aggregatePathBytes += bytes;
  if (counters.aggregatePathBytes > limits.maximumAggregatePathBytes) {
    throw streamError(
      "resource",
      "Btrfs send stream exceeds its aggregate-path byte limit",
      commandOffset,
      commandIndex,
    );
  }
}

function requireLength(
  raw: Buffer,
  expected: number,
  commandOffset: number,
  commandIndex: number,
): void {
  if (raw.length !== expected) {
    throw streamError(
      "attribute",
      "Btrfs send attribute length is invalid",
      commandOffset,
      commandIndex,
    );
  }
}

function requiredText(
  values: Map<number, ParsedAttribute>,
  attribute: number,
  commandOffset: number,
  commandIndex: number,
): string {
  const text = values.get(attribute)?.text;
  if (text === undefined) {
    throw streamError(
      "attribute",
      "Btrfs send decoded attribute is missing",
      commandOffset,
      commandIndex,
    );
  }
  return text;
}

function validateEvidenceForReceipt(
  evidence: BtrfsNoDataSendStreamEvidence,
  receipt: BtrfsNoDataSendParserReceipt,
): void {
  const value = record(evidence, "stream evidence");
  exactKeys(value, [
    "commands",
    "format",
    "limits",
    "parser",
    "rawStream",
    "resourceTotals",
    "root",
    "semanticPaths",
    "symlinkTargets",
  ], "stream evidence");
  evidenceInvariant(
    evidence.format === "pi-workflow-btrfs-send-stream-evidence"
      && evidence.parser === "pi-workflow-btrfs-send-parser",
    "format",
  );
  evidenceInvariant(
    Array.isArray(evidence.commands)
      && evidence.commands.length === receipt.commandCount,
    "command count",
  );
  evidenceInvariant(
    Array.isArray(evidence.semanticPaths)
      && evidence.semanticPaths.length === receipt.semanticPathCount
      && !evidence.semanticPaths.some((item, index) =>
        typeof item !== "string"
        || (index > 0
          && utf8Bytewise(evidence.semanticPaths[index - 1]!, item) >= 0)),
    "semantic paths",
  );
  evidenceInvariant(
    Array.isArray(evidence.symlinkTargets),
    "symlink targets",
  );
  evidenceInvariant(
    evidence.rawStream.bytes === receipt.rawStreamBytes
      && evidence.rawStream.sha256 === receipt.rawStreamSha256,
    "raw stream",
  );
  evidenceInvariant(
    evidence.resourceTotals.commandCount === receipt.commandCount
      && evidence.resourceTotals.attributeCount === receipt.attributeCount
      && evidence.resourceTotals.uniqueSemanticPathCount
        === receipt.semanticPathCount
      && evidence.resourceTotals.streamRootReferenceCount
        === receipt.streamRootReferenceCount
      && evidence.resourceTotals.aggregatePathBytes
        === receipt.aggregatePathBytes,
    "resource totals",
  );
  evidenceInvariant(
    isCanonicalUuid(evidence.root.targetUuid)
      && isCanonicalUuid(evidence.root.sourceUuid),
    "root UUID",
  );
  evidenceInvariant(
    isUnsigned(evidence.root.targetCreationTransaction)
      && isUnsigned(evidence.root.sourceCreationTransaction),
    "root transaction",
  );
  evidenceInvariant(
    receipt.evidenceHash === safeStableHash(evidence),
    "hash",
  );
  evidenceInvariant(
    receipt.parserLimitsHash === safeStableHash({
      format: "pi-workflow-btrfs-send-parser-limits",
      limits: evidence.limits,
    }),
    "limits hash",
  );
}

function evidenceInvariant(valid: boolean, label: string): void {
  if (!valid) {
    throw new Error(`Btrfs send stream evidence is invalid (${label})`);
  }
}

function sameFileEvidence(
  left: fs.BigIntStats,
  right: fs.BigIntStats,
): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.nlink === right.nlink
    && left.uid === right.uid
    && left.gid === right.gid
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function schema(
  name: string,
  attributes: readonly number[],
  paths: Readonly<Record<number, PathAttribute>>,
): CommandSchema {
  return Object.freeze({
    name,
    attributes: Object.freeze([...attributes]),
    paths: Object.freeze({ ...paths }),
  });
}

function pathSchema(
  name: string,
  attributes: readonly number[],
): CommandSchema {
  return schema(name, attributes, {
    [ATTRIBUTE.path]: { kind: "semantic", role: "path" },
  });
}

function rootPathSchema(
  name: string,
  attributes: readonly number[],
): CommandSchema {
  return schema(name, attributes, {
    [ATTRIBUTE.path]: {
      kind: "semantic",
      role: "path",
      allowStreamRoot: true,
    },
  });
}

function uuidText(bytes: Buffer): string {
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

function crc32c(bytes: Buffer, initial = 0): number {
  let crc = initial >>> 0;
  for (const byte of bytes) {
    crc = CRC32C_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return crc >>> 0;
}

const CRC32C_TABLE = Object.freeze(Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = (crc & 1) !== 0
      ? (crc >>> 1) ^ 0x82f6_3b78
      : crc >>> 1;
  }
  return crc >>> 0;
}));

function pathNormalize(value: string): string {
  const parts: string[] = [];
  for (const component of value.split("/")) {
    if (component === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else parts.push(component);
    } else {
      parts.push(component);
    }
  }
  return parts.join("/");
}

function hasControlByte(value: Buffer): boolean {
  return value.some(byte => byte < 0x20 || byte === 0x7f);
}

function utf8Bytewise(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function numeric(left: number, right: number): number {
  return left - right;
}

function pathError(
  commandOffset: number,
  commandIndex: number,
): BtrfsSendStreamError {
  return streamError(
    "path",
    "Btrfs send semantic path is invalid",
    commandOffset,
    commandIndex,
  );
}

function streamError(
  code: BtrfsSendStreamErrorCode,
  message: string,
  streamOffset: number,
  commandIndex?: number,
): BtrfsSendStreamError {
  return new BtrfsSendStreamError(
    code,
    message,
    streamOffset,
    commandIndex,
  );
}

function boundedReceiptCount(
  value: number,
  minimum: number,
  maximum: number,
): boolean {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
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

function safeStableHash(value: unknown): string {
  try {
    return stableHash(value);
  } catch {
    return "";
  }
}

function isCanonicalUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function isUnsigned(value: unknown): value is string {
  return typeof value === "string"
    && UNSIGNED.test(value)
    && BigInt(value) <= MAX_U64;
}
