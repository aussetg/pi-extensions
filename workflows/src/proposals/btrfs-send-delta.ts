import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  validateBtrfsImmutablePathState,
  type BtrfsImmutablePathState,
} from "../workspaces/btrfs-native.js";
import type {
  BtrfsNoDataSendParserReceipt,
  BtrfsNoDataSendStreamEvidence,
} from "./btrfs-send-stream.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const MAX_CANDIDATE_PATHS = 100_000;
const MAX_DELTA_PATHS = 10_000;
const MAX_SERIALIZED_DELTA_BYTES = 64 * 1024 * 1024;
const MAX_HASHED_REGULAR_FILE_BYTES = 4n * 1024n * 1024n * 1024n;
const MAX_INSPECTED_XATTR_BYTES = 16n * 1024n * 1024n;

export type BtrfsDeltaSide = "source" | "target";

export type BtrfsComparablePathState = BtrfsImmutablePathState;

export interface BtrfsNormalizedDeltaEntry {
  path: string;
  operation: "create" | "delete" | "replace";
  before: BtrfsComparablePathState;
  beforeHash: string;
  after: BtrfsComparablePathState;
  afterHash: string;
}

export interface BtrfsNormalizedDelta {
  format: "pi-workflow-btrfs-normalized-delta";
  parserReceiptHash: string;
  sourceAuthorityHash: string;
  targetAuthorityHash: string;
  stateReader: {
    format: "pi-workflow-btrfs-native-state-reader";
    helperSha256: string;
  };
  candidatePathCount: number;
  discardedPathCount: number;
  streamRootReferenceCount: number;
  inspectedPathStateCount: number;
  hashedRegularFileBytes: string;
  inspectedXattrBytes: string;
  comparisonHash: string;
  entries: BtrfsNormalizedDeltaEntry[];
  serializedBytes: number;
  deltaHash: string;
}

export interface NormalizeBtrfsSendDeltaOptions {
  evidence: BtrfsNoDataSendStreamEvidence;
  parserReceipt: BtrfsNoDataSendParserReceipt;
  stateReader: {
    format: "pi-workflow-btrfs-native-state-reader";
    helperSha256: string;
  };
  readState: (
    side: BtrfsDeltaSide,
    semanticPath: string,
  ) => Promise<BtrfsComparablePathState>;
  signal?: AbortSignal;
}

/**
 * Compacts the stream's conservative path set against exact immutable source
 * and target states. It does not interpret Btrfs temporary-name patterns.
 *
 * The state reader defines semantic equality. In particular, its canonical
 * state must omit timestamps and physical extent layout.
 */
export async function normalizeBtrfsSendDelta(
  options: NormalizeBtrfsSendDeltaOptions,
): Promise<BtrfsNormalizedDelta> {
  validateParserBinding(options.evidence, options.parserReceipt);
  const stateReader = validateStateReader(options.stateReader);
  const paths = options.evidence.semanticPaths;
  if (
    paths.length > MAX_CANDIDATE_PATHS
    || paths.length !== options.parserReceipt.semanticPathCount
  ) {
    throw new TypeError("Btrfs send candidate path count is invalid");
  }
  assertCanonicalPaths(paths);

  const entries: BtrfsNormalizedDeltaEntry[] = [];
  let serializedEntryBytes = 0;
  let hashedRegularFileBytes = 0n;
  let inspectedXattrBytes = 0n;
  let comparisonHash = stableHash({
    format: "pi-workflow-btrfs-state-comparison",
    parserReceiptHash: options.parserReceipt.receiptHash,
    stateReader,
  });
  for (const semanticPath of paths) {
    options.signal?.throwIfAborted();
    const before = validateComparableState(
      await options.readState("source", semanticPath),
      "source",
    );
    const after = validateComparableState(
      await options.readState("target", semanticPath),
      "target",
    );
    const beforeJson = stableJson(before);
    const afterJson = stableJson(after);
    const beforeHash = stableHash(before);
    const afterHash = stableHash(after);
    hashedRegularFileBytes += regularFileBytes(before)
      + regularFileBytes(after);
    inspectedXattrBytes += pathXattrBytes(before) + pathXattrBytes(after);
    if (hashedRegularFileBytes > MAX_HASHED_REGULAR_FILE_BYTES) {
      throw new TypeError(
        "Btrfs state comparison exceeds its regular-file byte limit",
      );
    }
    if (inspectedXattrBytes > MAX_INSPECTED_XATTR_BYTES) {
      throw new TypeError(
        "Btrfs state comparison exceeds its xattr byte limit",
      );
    }
    comparisonHash = stableHash({
      format: "pi-workflow-btrfs-state-comparison-link",
      previous: comparisonHash,
      path: semanticPath,
      beforeHash,
      afterHash,
    });
    if (beforeHash === afterHash && beforeJson === afterJson) continue;
    if (entries.length >= MAX_DELTA_PATHS) {
      throw new TypeError("Btrfs normalized delta exceeds its path limit");
    }
    const operation = deltaOperation(before, after);
    const entry: BtrfsNormalizedDeltaEntry = {
      path: semanticPath,
      operation,
      before,
      beforeHash,
      after,
      afterHash,
    };
    serializedEntryBytes += Buffer.byteLength(stableJson(entry), "utf8");
    if (serializedEntryBytes > MAX_SERIALIZED_DELTA_BYTES) {
      throw new TypeError("Btrfs normalized delta exceeds its byte limit");
    }
    entries.push(entry);
  }

  const body: Omit<BtrfsNormalizedDelta, "deltaHash" | "serializedBytes"> = {
    format: "pi-workflow-btrfs-normalized-delta",
    parserReceiptHash: options.parserReceipt.receiptHash,
    sourceAuthorityHash: options.parserReceipt.sourceAuthorityHash,
    targetAuthorityHash: options.parserReceipt.targetAuthorityHash,
    stateReader,
    candidatePathCount: paths.length,
    discardedPathCount: paths.length - entries.length,
    streamRootReferenceCount:
      options.parserReceipt.streamRootReferenceCount,
    inspectedPathStateCount: paths.length * 2,
    hashedRegularFileBytes: String(hashedRegularFileBytes),
    inspectedXattrBytes: String(inspectedXattrBytes),
    comparisonHash,
    entries,
  };
  const serializedBytes = Buffer.byteLength(stableJson(body), "utf8");
  if (serializedBytes > MAX_SERIALIZED_DELTA_BYTES) {
    throw new TypeError("Btrfs normalized delta exceeds its byte limit");
  }
  const result: BtrfsNormalizedDelta = {
    ...body,
    serializedBytes,
    deltaHash: stableHash({ ...body, serializedBytes }),
  };
  validateBtrfsNormalizedDelta(result, {
    evidence: options.evidence,
    parserReceipt: options.parserReceipt,
  });
  return result;
}

/**
 * Converts physical ancestor-relative changed paths to project-relative
 * semantic paths. Btrfs send may mention temporary names outside the prefix;
 * those are admitted only when exact state comparison discarded them.
 */
export function confineBtrfsNormalizedDelta(
  input: BtrfsNormalizedDelta,
  binding: {
    evidence: BtrfsNoDataSendStreamEvidence;
    parserReceipt: BtrfsNoDataSendParserReceipt;
    projectRelative: string;
  },
): BtrfsNormalizedDelta {
  const delta = validateBtrfsNormalizedDelta(input, binding);
  const prefix = exactProjectRelative(binding.projectRelative);
  if (prefix === ".") return delta;
  const entries = delta.entries.map(entry => {
    if (entry.path === prefix) {
      throw new TypeError(
        "Btrfs proposal changed the project root itself",
      );
    }
    const start = `${prefix}/`;
    if (!entry.path.startsWith(start)) {
      throw new TypeError(
        `Btrfs proposal changed path outside project prefix: ${entry.path}`,
      );
    }
    return {
      ...entry,
      path: entry.path.slice(start.length),
    };
  });
  const {
    deltaHash: _deltaHash,
    serializedBytes: _serializedBytes,
    ...priorBody
  } = delta;
  const body = { ...priorBody, entries };
  const serializedBytes = Buffer.byteLength(stableJson(body), "utf8");
  const result = {
    ...body,
    serializedBytes,
    deltaHash: stableHash({ ...body, serializedBytes }),
  };
  return validateBtrfsNormalizedDelta(result, binding);
}

export function validateBtrfsNormalizedDelta(
  input: unknown,
  binding: {
    evidence: BtrfsNoDataSendStreamEvidence;
    parserReceipt: BtrfsNoDataSendParserReceipt;
  },
): BtrfsNormalizedDelta {
  validateParserBinding(binding.evidence, binding.parserReceipt);
  const value = record(input, "normalized delta");
  exactKeys(value, [
    "candidatePathCount",
    "comparisonHash",
    "deltaHash",
    "discardedPathCount",
    "entries",
    "format",
    "hashedRegularFileBytes",
    "inspectedPathStateCount",
    "inspectedXattrBytes",
    "parserReceiptHash",
    "serializedBytes",
    "sourceAuthorityHash",
    "stateReader",
    "streamRootReferenceCount",
    "targetAuthorityHash",
  ], "normalized delta");
  const delta = value as unknown as BtrfsNormalizedDelta;
  validateStateReader(delta.stateReader);
  if (
    delta.format !== "pi-workflow-btrfs-normalized-delta"
    || delta.parserReceiptHash !== binding.parserReceipt.receiptHash
    || delta.sourceAuthorityHash
      !== binding.parserReceipt.sourceAuthorityHash
    || delta.targetAuthorityHash
      !== binding.parserReceipt.targetAuthorityHash
    || delta.candidatePathCount !== binding.evidence.semanticPaths.length
    || delta.inspectedPathStateCount !== delta.candidatePathCount * 2
    || delta.streamRootReferenceCount
      !== binding.parserReceipt.streamRootReferenceCount
    || !Number.isSafeInteger(delta.discardedPathCount)
    || delta.discardedPathCount < 0
    || !Number.isSafeInteger(delta.serializedBytes)
    || delta.serializedBytes < 1
    || delta.serializedBytes > MAX_SERIALIZED_DELTA_BYTES
    || !HASH.test(delta.deltaHash)
    || !HASH.test(delta.comparisonHash)
    || !boundedUnsigned(
      delta.hashedRegularFileBytes,
      MAX_HASHED_REGULAR_FILE_BYTES,
    )
    || !boundedUnsigned(
      delta.inspectedXattrBytes,
      MAX_INSPECTED_XATTR_BYTES,
    )
    || !Array.isArray(delta.entries)
    || delta.entries.length > MAX_DELTA_PATHS
    || delta.candidatePathCount
      !== delta.entries.length + delta.discardedPathCount
  ) {
    throw new TypeError("Btrfs normalized delta is invalid");
  }
  let previous: string | undefined;
  let minimumRegularFileBytes = 0n;
  let minimumXattrBytes = 0n;
  for (const entry of delta.entries) {
    const current = validateDeltaEntry(entry);
    if (
      previous !== undefined
      && utf8Bytewise(previous, current.path) >= 0
    ) {
      throw new TypeError("Btrfs normalized delta order is invalid");
    }
    previous = current.path;
    minimumRegularFileBytes += regularFileBytes(current.before)
      + regularFileBytes(current.after);
    minimumXattrBytes += pathXattrBytes(current.before)
      + pathXattrBytes(current.after);
  }
  if (
    BigInt(delta.hashedRegularFileBytes) < minimumRegularFileBytes
    || BigInt(delta.inspectedXattrBytes) < minimumXattrBytes
  ) {
    throw new TypeError("Btrfs normalized delta comparison totals are invalid");
  }
  const { deltaHash, serializedBytes, ...body } = delta;
  if (
    serializedBytes !== Buffer.byteLength(stableJson(body), "utf8")
    || deltaHash !== stableHash({ ...body, serializedBytes })
  ) {
    throw new TypeError("Btrfs normalized delta hash changed");
  }
  return delta;
}

function validateParserBinding(
  evidence: BtrfsNoDataSendStreamEvidence,
  receipt: BtrfsNoDataSendParserReceipt,
): void {
  if (
    evidence.format !== "pi-workflow-btrfs-send-stream-evidence"
    || receipt.format !== "pi-workflow-btrfs-send-parser-receipt"
    || receipt.evidenceHash !== stableHash(evidence)
    || receipt.rawStreamBytes !== evidence.rawStream.bytes
    || receipt.rawStreamSha256 !== evidence.rawStream.sha256
    || receipt.commandCount !== evidence.resourceTotals.commandCount
    || receipt.attributeCount !== evidence.resourceTotals.attributeCount
    || receipt.semanticPathCount
      !== evidence.resourceTotals.uniqueSemanticPathCount
    || receipt.streamRootReferenceCount
      !== evidence.resourceTotals.streamRootReferenceCount
    || !HASH.test(receipt.receiptHash)
  ) {
    throw new TypeError("Btrfs parser evidence binding is invalid");
  }
  const { receiptHash, ...receiptBody } = receipt;
  if (receiptHash !== stableHash(receiptBody)) {
    throw new TypeError("Btrfs parser receipt hash changed");
  }
}

function exactProjectRelative(value: string): string {
  if (
    value !== "."
    && (
      !value
      || value.startsWith("/")
      || value.includes("\\")
      || value.includes("//")
      || value.split("/").some(component =>
        component === "." || component === "..")
    )
  ) {
    throw new TypeError("Btrfs project prefix is invalid");
  }
  return value;
}

function validateStateReader(
  input: unknown,
): BtrfsNormalizedDelta["stateReader"] {
  const value = record(input, "native state reader");
  exactKeys(value, ["format", "helperSha256"], "native state reader");
  if (
    value.format !== "pi-workflow-btrfs-native-state-reader"
    || typeof value.helperSha256 !== "string"
    || !HASH.test(value.helperSha256)
  ) {
    throw new TypeError("Btrfs native state reader is invalid");
  }
  return structuredClone(value) as BtrfsNormalizedDelta["stateReader"];
}

function validateDeltaEntry(input: unknown): BtrfsNormalizedDeltaEntry {
  const value = record(input, "normalized delta entry");
  exactKeys(value, [
    "after",
    "afterHash",
    "before",
    "beforeHash",
    "operation",
    "path",
  ], "normalized delta entry");
  if (
    typeof value.path !== "string"
    || !isSemanticPath(value.path)
    || !["create", "delete", "replace"].includes(String(value.operation))
    || !HASH.test(String(value.beforeHash))
    || !HASH.test(String(value.afterHash))
  ) {
    throw new TypeError("Btrfs normalized delta entry is invalid");
  }
  const before = validateComparableState(value.before, "source");
  const after = validateComparableState(value.after, "target");
  if (
    value.beforeHash !== stableHash(before)
    || value.afterHash !== stableHash(after)
    || value.operation !== deltaOperation(before, after)
    || (
      value.beforeHash === value.afterHash
      && stableJson(before) === stableJson(after)
    )
  ) {
    throw new TypeError("Btrfs normalized delta entry changed state");
  }
  return value as unknown as BtrfsNormalizedDeltaEntry;
}

function validateComparableState(
  input: unknown,
  side: BtrfsDeltaSide,
): BtrfsComparablePathState {
  try {
    return validateBtrfsImmutablePathState(input);
  } catch {
    throw new TypeError(`Btrfs ${side} path state is invalid`);
  }
}

function deltaOperation(
  before: BtrfsComparablePathState,
  after: BtrfsComparablePathState,
): BtrfsNormalizedDeltaEntry["operation"] {
  if (before.kind === "absent" && after.kind !== "absent") return "create";
  if (before.kind !== "absent" && after.kind === "absent") return "delete";
  return "replace";
}

function regularFileBytes(state: BtrfsComparablePathState): bigint {
  return state.kind === "file" ? BigInt(state.bytes) : 0n;
}

function pathXattrBytes(state: BtrfsComparablePathState): bigint {
  if (state.kind === "absent") return 0n;
  return state.xattrs.reduce(
    (total, xattr) => total
      + BigInt(Buffer.from(xattr.nameBase64, "base64").length)
      + BigInt(Buffer.from(xattr.valueBase64, "base64").length),
    0n,
  );
}

function boundedUnsigned(value: unknown, maximum: bigint): boolean {
  return typeof value === "string"
    && /^(?:0|[1-9][0-9]*)$/u.test(value)
    && BigInt(value) <= maximum;
}

function assertCanonicalPaths(paths: readonly string[]): void {
  let previous: string | undefined;
  for (const semanticPath of paths) {
    if (
      !isSemanticPath(semanticPath)
      || (
        previous !== undefined
        && utf8Bytewise(previous, semanticPath) >= 0
      )
    ) {
      throw new TypeError("Btrfs send semantic paths are not canonical");
    }
    previous = semanticPath;
  }
}

function isSemanticPath(value: string): boolean {
  if (
    value.length < 1
    || value.startsWith("/")
    || value.endsWith("/")
    || value.includes("\\")
    || Buffer.byteLength(value, "utf8") > 4_096
  ) {
    return false;
  }
  return value.split("/").every(component => {
    const bytes = Buffer.byteLength(component, "utf8");
    return component !== ""
      && component !== "."
      && component !== ".."
      && !component.startsWith(".pi-workflow-")
      && bytes <= 255;
  });
}

function utf8Bytewise(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function record(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`Btrfs ${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  if (
    actual.length !== sortedExpected.length
    || actual.some((key, index) => key !== sortedExpected[index])
  ) {
    throw new TypeError(`Btrfs ${label} has unexpected fields`);
  }
}
