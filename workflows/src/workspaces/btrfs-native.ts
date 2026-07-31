import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stableHash } from "../utils/hashes.js";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const UNSIGNED = /^(?:0|[1-9][0-9]*)$/u;
const OBJECT_NAME = /^obj_[a-f0-9]{32}$/u;
const MAX_OUTPUT_BYTES = 32 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;

export const ZERO_BTRFS_UUID = "00000000-0000-0000-0000-000000000000";

export interface BtrfsSubvolumeInspection {
  format: "pi-workflow-btrfs-inspection-v1";
  filesystemUuid: string;
  metadataUuid: string;
  subvolumeUuid: string;
  parentUuid: string;
  receivedUuid: string;
  readOnly: boolean;
  subvolumeId: string;
  generation: string;
  changeTransaction: string;
  creationTransaction: string;
  rootItemFlags: string;
}

export interface BtrfsSnapshotResult extends BtrfsSubvolumeInspection {
  snapshotIoctlErrno: number;
}

export interface BtrfsPhysicalAuthorityV1 {
  format: "pi-workflow-btrfs-physical-authority-v1";
  filesystemUuid: string;
  metadataUuid: string;
  subvolumeUuid: string;
  parentUuid: string;
  receivedUuid: string;
  readOnly: boolean;
}

export interface BtrfsChildSubvolumeState {
  hasChildren: boolean;
  visibleCount: number;
  firstSubvolumeId?: string;
  firstDirectoryId?: string;
}

export type BtrfsDescriptorRenameMode = "exchange" | "noreplace";

export class BtrfsNativeHelperError extends Error {
  readonly operation: string;
  readonly errno?: number;

  constructor(operation: string, message: string, errno?: number) {
    super(message);
    this.name = "BtrfsNativeHelperError";
    this.operation = operation;
    this.errno = errno;
  }
}

export interface BtrfsNativeHelperOptions {
  helperPath?: string;
}

/** Narrow fd-only wrapper around the reviewed Btrfs UAPI helper. */
export class BtrfsNativeHelper {
  readonly helperPath: string;

  constructor(options: BtrfsNativeHelperOptions = {}) {
    this.helperPath = path.resolve(options.helperPath ?? defaultHelperPath());
  }

  async inspect(
    subvolumePath: string,
    signal?: AbortSignal,
  ): Promise<BtrfsSubvolumeInspection> {
    const source = await openRealDirectory(subvolumePath, "subvolume");
    try {
      return parseInspection(
        await this.run(["inspect"], [source.fd], signal),
        "inspect",
        false,
      );
    } finally {
      await source.close();
    }
  }

  async snapshot(options: {
    sourcePath: string;
    parentPath: string;
    name: string;
    readOnly: boolean;
    expectedSource: BtrfsSubvolumeInspection;
    signal?: AbortSignal;
  }): Promise<BtrfsSnapshotResult> {
    if (!OBJECT_NAME.test(options.name)) {
      throw new TypeError("Btrfs object name is invalid");
    }
    assertInspection(options.expectedSource);
    if (options.expectedSource.receivedUuid !== ZERO_BTRFS_UUID) {
      throw new BtrfsNativeHelperError(
        "snapshot",
        "Received Btrfs subvolumes are not admitted",
      );
    }
    const [source, parent] = await Promise.all([
      openRealDirectory(options.sourcePath, "snapshot source"),
      openRealDirectory(options.parentPath, "snapshot parent"),
    ]);
    try {
      const value = await this.run([
        "snapshot",
        options.name,
        options.expectedSource.filesystemUuid,
        options.expectedSource.metadataUuid,
        options.expectedSource.subvolumeUuid,
        options.expectedSource.readOnly ? "1" : "0",
        options.readOnly ? "1" : "0",
      ], [source.fd, parent.fd], options.signal);
      const inspected = parseInspection(value, "snapshot", true);
      if (
        inspected.filesystemUuid !== options.expectedSource.filesystemUuid
        || inspected.metadataUuid !== options.expectedSource.metadataUuid
        || inspected.parentUuid !== options.expectedSource.subvolumeUuid
        || inspected.receivedUuid !== ZERO_BTRFS_UUID
        || inspected.readOnly !== options.readOnly
        || inspected.subvolumeUuid === options.expectedSource.subvolumeUuid
      ) {
        throw new BtrfsNativeHelperError(
          "snapshot",
          "Btrfs snapshot effect differs from its expected authority",
        );
      }
      return inspected;
    } finally {
      await Promise.all([source.close(), parent.close()]);
    }
  }

  async sync(filesystemPath: string, signal?: AbortSignal): Promise<void> {
    const source = await openRealDirectory(filesystemPath, "sync root");
    try {
      const value = record(await this.run(["sync"], [source.fd], signal), "sync result");
      exactKeys(value, ["ok", "operation"], "sync result");
      if (value.ok !== true || value.operation !== "sync") {
        throw new BtrfsNativeHelperError("sync", "Native Btrfs sync returned invalid evidence");
      }
    } finally {
      await source.close();
    }
  }

  async children(
    subvolumePath: string,
    signal?: AbortSignal,
  ): Promise<BtrfsChildSubvolumeState> {
    const source = await openRealDirectory(subvolumePath, "subvolume");
    try {
      const value = record(await this.run(["children"], [source.fd], signal), "children result");
      const expected = value.hasChildren
        ? ["firstDirectoryId", "firstSubvolumeId", "hasChildren", "ok", "operation", "visibleCount"]
        : ["hasChildren", "ok", "operation", "visibleCount"];
      exactKeys(value, expected, "children result");
      if (
        value.ok !== true
        || value.operation !== "children"
        || typeof value.hasChildren !== "boolean"
        || !Number.isSafeInteger(value.visibleCount)
        || (value.visibleCount as number) < 0
        || (value.hasChildren !== ((value.visibleCount as number) > 0))
      ) {
        throw new BtrfsNativeHelperError(
          "children",
          "Native Btrfs child-subvolume evidence is invalid",
        );
      }
      if (value.hasChildren) {
        const firstSubvolumeId = unsigned(value.firstSubvolumeId, "first subvolume id");
        const firstDirectoryId = unsigned(value.firstDirectoryId, "first directory id");
        return {
          hasChildren: true,
          visibleCount: value.visibleCount as number,
          firstSubvolumeId,
          firstDirectoryId,
        };
      }
      return { hasChildren: false, visibleCount: 0 };
    } finally {
      await source.close();
    }
  }

  async renameWithinSubvolume(options: {
    rootPath: string;
    expectedRoot: BtrfsPhysicalAuthorityV1;
    parentRelative: string;
    fromName: string;
    toName: string;
    mode: BtrfsDescriptorRenameMode;
    signal?: AbortSignal;
  }): Promise<void> {
    assertPhysicalAuthority(options.expectedRoot);
    if (options.expectedRoot.receivedUuid !== ZERO_BTRFS_UUID) {
      throw new BtrfsNativeHelperError(
        "rename",
        "Received Btrfs subvolumes are not admitted",
      );
    }
    const parentRelative = descriptorRelativeDirectory(
      options.parentRelative,
    );
    const fromName = descriptorLeafName(options.fromName);
    const toName = descriptorLeafName(options.toName);
    if (fromName === toName) {
      throw new TypeError("Descriptor-relative rename names must differ");
    }
    const root = await openRealDirectory(options.rootPath, "rename root");
    try {
      const value = record(await this.run([
        "rename",
        options.mode,
        options.expectedRoot.filesystemUuid,
        options.expectedRoot.metadataUuid,
        options.expectedRoot.subvolumeUuid,
        options.expectedRoot.parentUuid,
        options.expectedRoot.receivedUuid,
        options.expectedRoot.readOnly ? "1" : "0",
        parentRelative,
        fromName,
        toName,
      ], [root.fd], options.signal), "rename result");
      exactKeys(value, ["mode", "ok", "operation"], "rename result");
      if (
        value.ok !== true
        || value.operation !== "rename"
        || value.mode !== options.mode
      ) {
        throw new BtrfsNativeHelperError(
          "rename",
          "Native descriptor-relative rename returned invalid evidence",
        );
      }
    } finally {
      await root.close();
    }
  }

  private async run(
    argv: string[],
    inherited: number[],
    signal?: AbortSignal,
  ): Promise<unknown> {
    await assertHelper(this.helperPath);
    signal?.throwIfAborted();
    const child = spawn(this.helperPath, argv, {
      cwd: "/",
      stdio: ["ignore", "pipe", "pipe", ...inherited],
      env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
      ...(signal ? { signal } : {}),
    });
    let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let overflow = false;
    child.stdout!.on("data", (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk, MAX_OUTPUT_BYTES);
      if (stdout.length >= MAX_OUTPUT_BYTES) {
        overflow = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk, MAX_ERROR_BYTES);
    });
    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, childSignal) => resolve({ code, signal: childSignal }));
    });
    if (overflow) {
      throw new BtrfsNativeHelperError(argv[0] ?? "unknown", "Native Btrfs helper output exceeded its bound");
    }
    const lines = stdout.toString("utf8").trimEnd().split("\n");
    if (lines.length !== 1 || !lines[0]) {
      throw new BtrfsNativeHelperError(
        argv[0] ?? "unknown",
        boundedMessage(stderr.toString("utf8")) || `Native Btrfs helper emitted invalid output (${result.signal ?? result.code ?? "unknown"})`,
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(lines[0]);
    } catch {
      throw new BtrfsNativeHelperError(argv[0] ?? "unknown", "Native Btrfs helper emitted invalid JSON");
    }
    const response = record(value, "native Btrfs response");
    if (response.ok === false) {
      exactKeys(response, ["errno", "ok", "operation"], "native Btrfs error");
      const operation = typeof response.operation === "string" ? response.operation : argv[0] ?? "unknown";
      const errno = Number.isSafeInteger(response.errno) && (response.errno as number) > 0
        ? response.errno as number
        : undefined;
      throw new BtrfsNativeHelperError(
        operation,
        `Native Btrfs ${operation} failed${errno ? ` with errno ${errno}` : ""}`,
        errno,
      );
    }
    if (result.code !== 0) {
      throw new BtrfsNativeHelperError(
        argv[0] ?? "unknown",
        boundedMessage(stderr.toString("utf8")) || `Native Btrfs helper exited ${result.signal ?? result.code ?? "unknown"}`,
      );
    }
    return response;
  }
}

export function btrfsPhysicalAuthority(
  inspection: BtrfsSubvolumeInspection,
): BtrfsPhysicalAuthorityV1 {
  assertInspection(inspection);
  if (inspection.receivedUuid !== ZERO_BTRFS_UUID) {
    throw new TypeError("Received Btrfs subvolume authority is not admitted");
  }
  return {
    format: "pi-workflow-btrfs-physical-authority-v1",
    filesystemUuid: inspection.filesystemUuid,
    metadataUuid: inspection.metadataUuid,
    subvolumeUuid: inspection.subvolumeUuid,
    parentUuid: inspection.parentUuid,
    receivedUuid: inspection.receivedUuid,
    readOnly: inspection.readOnly,
  };
}

export function btrfsPhysicalAuthorityHash(
  authority: BtrfsPhysicalAuthorityV1,
): string {
  assertPhysicalAuthority(authority);
  return stableHash(authority);
}

function parseInspection(
  input: unknown,
  operation: "inspect" | "snapshot",
  snapshot: false,
): BtrfsSubvolumeInspection;
function parseInspection(
  input: unknown,
  operation: "inspect" | "snapshot",
  snapshot: true,
): BtrfsSnapshotResult;
function parseInspection(
  input: unknown,
  operation: "inspect" | "snapshot",
  snapshot: boolean,
): BtrfsSubvolumeInspection | BtrfsSnapshotResult {
  const value = record(input, `${operation} result`);
  const keys = [
    "changeTransaction",
    "creationTransaction",
    "filesystemUuid",
    "format",
    "generation",
    "metadataUuid",
    "ok",
    "operation",
    "parentUuid",
    "readOnly",
    "receivedUuid",
    "rootItemFlags",
    ...(snapshot ? ["snapshotIoctlErrno"] : []),
    "subvolumeId",
    "subvolumeUuid",
  ];
  exactKeys(value, keys, `${operation} result`);
  if (value.ok !== true || value.operation !== operation) {
    throw new BtrfsNativeHelperError(operation, `Native Btrfs ${operation} result is invalid`);
  }
  const result: BtrfsSubvolumeInspection = {
    format: value.format as BtrfsSubvolumeInspection["format"],
    filesystemUuid: uuid(value.filesystemUuid, "filesystem UUID"),
    metadataUuid: uuid(value.metadataUuid, "metadata UUID"),
    subvolumeUuid: uuid(value.subvolumeUuid, "subvolume UUID"),
    parentUuid: uuid(value.parentUuid, "parent UUID"),
    receivedUuid: uuid(value.receivedUuid, "received UUID"),
    readOnly: value.readOnly as boolean,
    subvolumeId: unsigned(value.subvolumeId, "subvolume id"),
    generation: unsigned(value.generation, "generation"),
    changeTransaction: unsigned(value.changeTransaction, "change transaction"),
    creationTransaction: unsigned(value.creationTransaction, "creation transaction"),
    rootItemFlags: unsigned(value.rootItemFlags, "root item flags"),
  };
  assertInspection(result);
  if (!snapshot) return result;
  if (!Number.isSafeInteger(value.snapshotIoctlErrno)
    || (value.snapshotIoctlErrno as number) < 0
    || (value.snapshotIoctlErrno as number) > 4_096) {
    throw new BtrfsNativeHelperError(operation, "Native Btrfs snapshot errno evidence is invalid");
  }
  return { ...result, snapshotIoctlErrno: value.snapshotIoctlErrno as number };
}

function assertInspection(value: BtrfsSubvolumeInspection): void {
  if (
    value.format !== "pi-workflow-btrfs-inspection-v1"
    || !UUID.test(value.filesystemUuid)
    || !UUID.test(value.metadataUuid)
    || !UUID.test(value.subvolumeUuid)
    || !UUID.test(value.parentUuid)
    || !UUID.test(value.receivedUuid)
    || typeof value.readOnly !== "boolean"
  ) {
    throw new TypeError("Btrfs subvolume inspection is invalid");
  }
  for (const field of [
    value.subvolumeId,
    value.generation,
    value.changeTransaction,
    value.creationTransaction,
    value.rootItemFlags,
  ]) {
    if (!UNSIGNED.test(field) || BigInt(field) > 0xffff_ffff_ffff_ffffn) {
      throw new TypeError("Btrfs subvolume diagnostic is invalid");
    }
  }
}

function assertPhysicalAuthority(value: BtrfsPhysicalAuthorityV1): void {
  if (
    value.format !== "pi-workflow-btrfs-physical-authority-v1"
    || !UUID.test(value.filesystemUuid)
    || !UUID.test(value.metadataUuid)
    || !UUID.test(value.subvolumeUuid)
    || !UUID.test(value.parentUuid)
    || value.receivedUuid !== ZERO_BTRFS_UUID
    || typeof value.readOnly !== "boolean"
    || Object.keys(value).sort().join(",")
      !== "filesystemUuid,format,metadataUuid,parentUuid,readOnly,receivedUuid,subvolumeUuid"
  ) {
    throw new TypeError("Btrfs physical authority is invalid");
  }
}

async function openRealDirectory(input: string, label: string): Promise<fs.promises.FileHandle> {
  const absolute = path.resolve(input);
  const [status, real] = await Promise.all([
    fs.promises.lstat(absolute),
    fs.promises.realpath(absolute),
  ]);
  if (!status.isDirectory() || status.isSymbolicLink() || real !== absolute) {
    throw new Error(`Unsafe Btrfs ${label} path`);
  }
  const handle = await fs.promises.open(
    absolute,
    fs.constants.O_RDONLY
      | fs.constants.O_DIRECTORY
      | fs.constants.O_NOFOLLOW,
  );
  const opened = await handle.stat();
  if (opened.dev !== status.dev || opened.ino !== status.ino) {
    await handle.close();
    throw new Error(`Btrfs ${label} changed while opening`);
  }
  return handle;
}

async function assertHelper(helperPath: string): Promise<void> {
  const [status, real] = await Promise.all([
    fs.promises.lstat(helperPath),
    fs.promises.realpath(helperPath),
  ]);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || real !== helperPath
    || !(status.mode & 0o100)
  ) {
    throw new Error("Native Btrfs helper is unsafe; run npm run build");
  }
}

function defaultHelperPath(): string {
  const moduleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  return path.basename(moduleRoot) === "dist"
    ? path.join(moduleRoot, "native", "workflow-btrfs-helper")
    : path.join(moduleRoot, "dist", "native", "workflow-btrfs-helper");
}

function appendBounded(
  current: Buffer<ArrayBufferLike>,
  chunk: Buffer<ArrayBufferLike>,
  maximum: number,
): Buffer<ArrayBufferLike> {
  if (current.length >= maximum) return current;
  return Buffer.concat([current, chunk.subarray(0, maximum - current.length)]);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new BtrfsNativeHelperError("protocol", `${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, expected: string[], label: string): void {
  if (Object.keys(value).sort().join(",") !== [...expected].sort().join(",")) {
    throw new BtrfsNativeHelperError("protocol", `${label} has unexpected fields`);
  }
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new BtrfsNativeHelperError("protocol", `Native Btrfs ${label} is invalid`);
  }
  return value;
}

function unsigned(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || !UNSIGNED.test(value)
    || BigInt(value) > 0xffff_ffff_ffff_ffffn
  ) {
    throw new BtrfsNativeHelperError("protocol", `Native Btrfs ${label} is invalid`);
  }
  return value;
}

function boundedMessage(value: string): string {
  return Array.from(value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim())
    .slice(0, 1_024)
    .join("");
}

function descriptorRelativeDirectory(value: string): string {
  if (
    typeof value !== "string"
    || !value
    || Buffer.byteLength(value, "utf8") > 4_096
    || value.includes("\0")
    || value.includes("\\")
    || path.posix.isAbsolute(value)
  ) {
    throw new TypeError("Descriptor-relative directory is invalid");
  }
  if (value === ".") return value;
  const parts = value.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) {
    throw new TypeError("Descriptor-relative directory is invalid");
  }
  return value;
}

function descriptorLeafName(value: string): string {
  if (
    typeof value !== "string"
    || !value
    || value === "."
    || value === ".."
    || value.includes("/")
    || value.includes("\0")
    || Buffer.byteLength(value, "utf8") > 255
  ) {
    throw new TypeError("Descriptor-relative leaf name is invalid");
  }
  return value;
}
