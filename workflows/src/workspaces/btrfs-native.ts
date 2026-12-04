import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { JsonObject } from "../types.js";
import { sha256, stableHash } from "../utils/hashes.js";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const UNSIGNED = /^(?:0|[1-9][0-9]*)$/u;
const SHA256 = /^sha256:[a-f0-9]{64}$/u;
const OBJECT_NAME = /^obj_[a-f0-9]{32}$/u;
const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_TREE_LINE_BYTES = 1024 * 1024;
const MAX_EXCLUSION_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const MAX_STATE_FILE_BYTES = 512 * 1024 * 1024;
const MAX_STATE_XATTRS = 64;
const MAX_STATE_XATTR_BYTES = 256 * 1024;
const MAX_STATE_SYMLINK_BYTES = 4_096;
const MAX_BOOTSTRAP_ENTRIES = 100_000;
const MAX_BOOTSTRAP_AGGREGATE_BYTES = 4_294_967_296;
const MAX_BOOTSTRAP_GIT_POINTER_BYTES = 8 * 1024;

export const ZERO_BTRFS_UUID = "00000000-0000-0000-0000-000000000000";
export const WORKFLOW_BTRFS_STORE_NAME = ".pi-workflow-store";

export interface BtrfsSubvolumeInspection {
  format: "pi-workflow-btrfs-inspection";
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

/** Strip one-shot syscall evidence before persisting stable inspection. */
export function btrfsSnapshotInspection(
  result: BtrfsSnapshotResult,
): BtrfsSubvolumeInspection {
  const { snapshotIoctlErrno: _snapshotIoctlErrno, ...inspection } = result;
  assertInspection(inspection);
  return inspection;
}

export interface BtrfsWorkflowStoreResult {
  root: string;
  created: boolean;
  inspection: BtrfsSubvolumeInspection;
}

export interface BtrfsBootstrapSourceIdentity extends JsonObject {
  inode: string;
  subvolumeId: string;
  mountId: string;
  deviceMajor: string;
  deviceMinor: string;
  mode: number;
  uid: string;
  gid: string;
}

export type BtrfsBootstrapGitState =
  | { kind: "absent" }
  | { kind: "directory"; identity: BtrfsBootstrapSourceIdentity }
  | {
      kind: "file";
      identity: BtrfsBootstrapSourceIdentity;
      bytesBase64: string;
      bytes: number;
      sha256: string;
    };

export interface BtrfsBootstrapConstruction extends JsonObject {
  format: "pi-workflow-btrfs-bootstrap-construction";
  entries: string;
  directories: string;
  files: string;
  symlinks: string;
  bytes: string;
  /** Source entries skipped because the caller excluded their exact path. */
  excluded: string;
  manifestHash: string;
}

export interface BtrfsBootstrapResult extends BtrfsSubvolumeInspection {
  createIoctlErrno: 0;
  sourceRoot: BtrfsBootstrapSourceIdentity;
  rootGit: BtrfsBootstrapGitState;
  construction: BtrfsBootstrapConstruction;
}

export interface BtrfsPhysicalAuthority {
  format: "pi-workflow-btrfs-physical-authority";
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

export interface BtrfsPathXattr extends JsonObject {
  nameBase64: string;
  valueBase64: string;
}

interface BtrfsPresentPathState extends JsonObject {
  format: "pi-workflow-btrfs-path-state";
  mode: number;
  uid: string;
  gid: string;
  linkCount: string;
  statxAttributes: string;
  statxAttributeMask: string;
  xattrVisibility: "caller";
  xattrs: BtrfsPathXattr[];
}

interface BtrfsPathStateWithFileProperties extends BtrfsPresentPathState {
  inodeFlags: string;
  fsxFlags: string;
  projectId: string;
  extentSizeHint: string;
  cowExtentSizeHint: string;
}

export interface BtrfsAbsentPathState extends JsonObject {
  format: "pi-workflow-btrfs-path-state";
  kind: "absent";
}

export interface BtrfsFilePathState extends BtrfsPathStateWithFileProperties {
  kind: "file";
  bytes: string;
  sha256: string;
  sparse: boolean;
}

export interface BtrfsDirectoryPathState
extends BtrfsPathStateWithFileProperties {
  kind: "directory";
}

export interface BtrfsSymlinkPathState extends BtrfsPresentPathState {
  kind: "symlink";
  targetBase64: string;
}

export interface BtrfsUnsupportedPathState extends BtrfsPresentPathState {
  kind: "unsupported";
  fileType:
    | "fifo"
    | "socket"
    | "block-device"
    | "character-device"
    | "subvolume"
    | "other";
  rdevMajor: string;
  rdevMinor: string;
}

export type BtrfsImmutablePathState =
  | BtrfsAbsentPathState
  | BtrfsFilePathState
  | BtrfsDirectoryPathState
  | BtrfsSymlinkPathState
  | BtrfsUnsupportedPathState;

/** Every present path of one immutable tree, minus exact exclusions. */
export interface BtrfsImmutableTree {
  root: BtrfsDirectoryPathState;
  states: Record<string, Exclude<BtrfsImmutablePathState, BtrfsAbsentPathState>>;
  bytes: string;
  excluded: string;
}

export type BtrfsImmutablePathIdentity =
  | {
      format: "pi-workflow-btrfs-path-identity";
      kind: "absent";
    }
  | {
      format: "pi-workflow-btrfs-path-identity";
      kind: "file" | "directory" | "symlink" | "unsupported";
      inode: string;
      subvolumeId: string;
      mountId: string;
      deviceMajor: string;
      deviceMinor: string;
    };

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
  runId?: string;
  quotaFilesystemUuids?: readonly string[];
}

/** Narrow fd-only wrapper around the reviewed Btrfs UAPI helper. */
export class BtrfsNativeHelper {
  readonly helperPath: string;
  readonly runId?: string;
  readonly quotaFilesystemUuids?: ReadonlySet<string>;

  constructor(options: BtrfsNativeHelperOptions = {}) {
    this.helperPath = path.resolve(options.helperPath ?? defaultHelperPath());
    if (
      options.runId !== undefined
      && !/^flow_[a-f0-9]{32}$/u.test(options.runId)
    ) {
      throw new TypeError("Btrfs helper run ID is invalid");
    }
    this.runId = options.runId;
    if (
      options.quotaFilesystemUuids !== undefined
      && options.runId === undefined
    ) {
      throw new TypeError(
        "Btrfs helper quota filesystems require a run ID",
      );
    }
    if (options.quotaFilesystemUuids !== undefined) {
      const filesystems = new Set(options.quotaFilesystemUuids);
      if (
        filesystems.size !== options.quotaFilesystemUuids.length
        || [...filesystems].some(filesystem => !UUID.test(filesystem))
      ) {
        throw new TypeError(
          "Btrfs helper quota filesystems are invalid",
        );
      }
      this.quotaFilesystemUuids = filesystems;
    }
  }

  async inspect(
    subvolumePath: string | fs.promises.FileHandle,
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

  async inspectPathIdentity(
    directoryPath: string | fs.promises.FileHandle,
    signal?: AbortSignal,
  ): Promise<BtrfsBootstrapSourceIdentity> {
    const source = await openRealDirectory(directoryPath, "identity path");
    try {
      const value = record(
        await this.run(["path-identity"], [source.fd], signal),
        "path identity result",
      );
      exactKeys(
        value,
        ["identity", "ok", "operation"],
        "path identity result",
      );
      if (value.ok !== true || value.operation !== "path-identity") {
        throw new BtrfsNativeHelperError(
          "path-identity",
          "Native Btrfs path identity result is invalid",
        );
      }
      return parseBootstrapSourceIdentity(value.identity);
    } finally {
      await source.close();
    }
  }

  async snapshot(options: {
    sourcePath: string | fs.promises.FileHandle;
    parentPath: string | fs.promises.FileHandle;
    name: string;
    readOnly: boolean;
    expectedSource: BtrfsSubvolumeInspection;
    runId?: string;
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
    const source = await openRealDirectory(options.sourcePath, "snapshot source");
    let parent: Awaited<ReturnType<typeof openRealDirectory>> | undefined;
    try {
      parent = await openRealDirectory(options.parentPath, "snapshot parent");
      const inheritedRunId = this.runId
        && (
          this.quotaFilesystemUuids === undefined
          || this.quotaFilesystemUuids.has(
            options.expectedSource.filesystemUuid,
          )
        )
        ? this.runId
        : undefined;
      const runId = options.runId ?? inheritedRunId;
      const value = await this.run([
        "snapshot",
        options.name,
        options.expectedSource.filesystemUuid,
        options.expectedSource.metadataUuid,
        options.expectedSource.subvolumeUuid,
        options.expectedSource.readOnly ? "1" : "0",
        options.readOnly ? "1" : "0",
        ...(runId ? [runId] : []),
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
      await Promise.all([source.close(), parent?.close()]);
    }
  }

  async bootstrap(options: {
    sourcePath: string | fs.promises.FileHandle;
    parentPath: string | fs.promises.FileHandle;
    name: string;
    /** Root-only clean import into private storage, with creation-time quota. */
    storageRunId?: string;
    /** Storage-UID clean import without qgroup inheritance on quota-disabled filesystems. */
    storageQuota?: boolean;
    /** Exact semantic paths left out of a storage import. */
    exclude?: readonly string[];
    signal?: AbortSignal;
  }): Promise<BtrfsBootstrapResult> {
    if (!OBJECT_NAME.test(options.name)) {
      throw new TypeError("Btrfs bootstrap object name is invalid");
    }
    if (options.storageRunId !== undefined
      && (process.geteuid?.() !== 0 || !/^flow_[a-f0-9]{32}$/u.test(options.storageRunId))) {
      throw new Error("Private bootstrap requires root and a run ID");
    }
    if (options.exclude?.length && options.storageRunId === undefined) {
      throw new TypeError("Btrfs bootstrap exclusions require a storage import");
    }
    const exclude = btrfsExclusions(options.exclude ?? []);
    const source = await openRealDirectory(options.sourcePath, "bootstrap source");
    let parent: Awaited<ReturnType<typeof openRealDirectory>> | undefined;
    try {
      parent = await openRealDirectory(options.parentPath, "bootstrap parent");
      return parseBootstrap(await this.run(
        options.storageRunId
          ? ["bootstrap-storage", options.name, options.storageRunId, String(exclude.length),
              ...(options.storageQuota === false ? ["unlimited"] : [])]
          : ["bootstrap", options.name],
        [source.fd, parent.fd],
        options.signal,
        exclusionInput(exclude),
      ));
    } finally {
      await Promise.all([source.close(), parent?.close()]);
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
    subvolumePath: string | fs.promises.FileHandle,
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

  async inspectImmutablePath(options: {
    rootPath: string | fs.promises.FileHandle;
    expectedRoot: BtrfsPhysicalAuthority;
    semanticPath: string;
    signal?: AbortSignal;
  }): Promise<BtrfsImmutablePathState> {
    assertImmutableAuthority(options.expectedRoot);
    const root = await openRealDirectory(options.rootPath, "immutable state root");
    try {
      return parsePathStateResponse(
        await this.run([
          "state",
          ...physicalAuthorityArguments(options.expectedRoot),
          immutableStateSemanticPath(options.semanticPath),
        ], [root.fd], options.signal),
        "state",
      );
    } finally {
      await root.close();
    }
  }

  async inspectImmutableRoot(options: {
    rootPath: string | fs.promises.FileHandle;
    expectedRoot: BtrfsPhysicalAuthority;
    signal?: AbortSignal;
  }): Promise<BtrfsDirectoryPathState> {
    assertImmutableAuthority(options.expectedRoot);
    const root = await openRealDirectory(options.rootPath, "immutable state root");
    try {
      const state = parsePathStateResponse(
        await this.run([
          "root-state",
          ...physicalAuthorityArguments(options.expectedRoot),
        ], [root.fd], options.signal),
        "root-state",
      );
      if (state.kind !== "directory") {
        throw new BtrfsNativeHelperError(
          "root-state",
          "Native Btrfs root state is not a directory",
        );
      }
      return state;
    } finally {
      await root.close();
    }
  }

  /** One helper process walks the whole held tree; each entry equals the
   * `state` answer for its path. Excluded paths are neither read nor listed. */
  async inspectImmutableTree(options: {
    rootPath: string | fs.promises.FileHandle;
    expectedRoot: BtrfsPhysicalAuthority;
    exclude: readonly string[];
    signal?: AbortSignal;
  }): Promise<BtrfsImmutableTree> {
    assertImmutableAuthority(options.expectedRoot);
    const exclude = btrfsExclusions(options.exclude);
    const root = await openRealDirectory(options.rootPath, "immutable tree root");
    try {
      const states: BtrfsImmutableTree["states"] = Object.create(null);
      let entries = 0;
      const summary = await this.stream([
        "tree",
        ...physicalAuthorityArguments(options.expectedRoot),
        String(exclude.length),
      ], [root.fd], exclusionInput(exclude) ?? Buffer.alloc(0), value => {
        const entry = record(value, "tree entry");
        exactKeys(entry, ["path", "state"], "tree entry");
        const name = immutableStateSemanticPath(entry.path as string);
        const state = parseImmutablePathState(entry.state, "tree");
        if (state.kind === "absent" || Object.hasOwn(states, name) || ++entries > MAX_BOOTSTRAP_ENTRIES) {
          throw new BtrfsNativeHelperError("tree", `Native Btrfs tree entry ${name} is invalid or repeated`);
        }
        states[name] = state;
      }, options.signal);
      exactKeys(summary, ["bytes", "entries", "excluded", "ok", "operation", "root"], "tree result");
      const rootState = parseImmutablePathState(summary.root, "tree");
      if (
        summary.operation !== "tree"
        || unsigned(summary.entries, "tree entry count") !== String(entries)
        || BigInt(unsigned(summary.bytes, "tree byte count")) > BigInt(MAX_BOOTSTRAP_AGGREGATE_BYTES)
        || BigInt(unsigned(summary.excluded, "tree exclusion count")) > BigInt(exclude.length)
        || rootState.kind !== "directory"
      ) {
        throw new BtrfsNativeHelperError("tree", "Native Btrfs tree summary is invalid");
      }
      return { root: rootState, states, bytes: summary.bytes as string, excluded: summary.excluded as string };
    } finally {
      await root.close();
    }
  }

  async inspectHostPath(options: {
    rootPath: string | fs.promises.FileHandle;
    semanticPath: string;
    signal?: AbortSignal;
  }): Promise<BtrfsImmutablePathState> {
    const root = await openRealDirectory(options.rootPath, "host state root");
    try {
      return parsePathStateResponse(
        await this.run([
          "host-state",
          immutableStateSemanticPath(options.semanticPath),
        ], [root.fd], options.signal),
        "host-state",
      );
    } finally {
      await root.close();
    }
  }

  async renameWithinHost(options: {
    rootPath: string | fs.promises.FileHandle;
    parentRelative: string;
    fromName: string;
    toName: string;
    mode: BtrfsDescriptorRenameMode;
    signal?: AbortSignal;
  }): Promise<void> {
    const parentRelative = descriptorRelativeDirectory(
      options.parentRelative,
    );
    const fromName = descriptorLeafName(options.fromName);
    const toName = descriptorLeafName(options.toName);
    if (fromName === toName) {
      throw new TypeError("Descriptor-relative rename names must differ");
    }
    const root = await openRealDirectory(options.rootPath, "host rename root");
    try {
      const value = record(await this.run([
        "host-rename",
        options.mode,
        parentRelative,
        fromName,
        toName,
      ], [root.fd], options.signal), "host rename result");
      exactKeys(value, ["mode", "ok", "operation"], "host rename result");
      if (
        value.ok !== true
        || value.operation !== "host-rename"
        || value.mode !== options.mode
      ) {
        throw new BtrfsNativeHelperError(
          "host-rename",
          "Native Btrfs host rename result is invalid",
        );
      }
    } finally {
      await root.close();
    }
  }

  /** Irreversible retirement seal on the exact borrowed object. No pathname
   * selection, deletion, recursive traversal, or writable reset is admitted. */
  async sealHeld(source: fs.promises.FileHandle, expected: BtrfsSubvolumeInspection): Promise<BtrfsSubvolumeInspection> {
    assertInspection(expected);
    const observed = parseInspection(await this.run(["seal", ...physicalAuthorityArguments(btrfsPhysicalAuthority(expected))],
      [source.fd]), "seal", false);
    if (!observed.readOnly || observed.subvolumeId !== expected.subvolumeId
      || stableHash(btrfsPhysicalAuthority(observed)) !== stableHash({ ...btrfsPhysicalAuthority(expected), readOnly: true })) {
      throw new Error("Private retirement seal changed physical authority");
    }
    return observed;
  }

  /** Line protocol: entry objects, then one final `ok` object. */
  private async stream(
    argv: string[],
    inherited: number[],
    input: Buffer,
    entry: (value: unknown) => void,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    await assertHelper(this.helperPath);
    signal?.throwIfAborted();
    const child = spawn(this.helperPath, argv, {
      cwd: "/",
      stdio: ["pipe", "pipe", "pipe", ...inherited],
      env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
    });
    const releaseAbort = abortNativeHelper(child, signal);
    // A refusal before reading stdin is reported on stdout, not as EPIPE.
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let final: Record<string, unknown> | undefined;
    let failure: unknown;
    child.stdout!.on("data", (chunk: Buffer) => {
      if (failure !== undefined) return;
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      try {
        for (let newline = pending.indexOf(10); newline >= 0; newline = pending.indexOf(10)) {
          const line = pending.subarray(0, newline);
          pending = pending.subarray(newline + 1);
          if (final) throw new BtrfsNativeHelperError(argv[0]!, "Native Btrfs helper wrote past its final line");
          const value = record(JSON.parse(line.toString("utf8")), "native Btrfs line");
          if (Object.hasOwn(value, "ok")) final = value;
          else entry(value);
        }
        if (pending.length > MAX_TREE_LINE_BYTES) {
          throw new BtrfsNativeHelperError(argv[0]!, "Native Btrfs helper line exceeded its bound");
        }
      } catch (error) {
        failure = error;
        child.kill("SIGKILL");
      }
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk, MAX_ERROR_BYTES);
    });
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, childSignal) => resolve({ code, signal: childSignal }));
    }).finally(releaseAbort);
    signal?.throwIfAborted();
    if (failure !== undefined) throw failure;
    if (!final || pending.length) {
      throw new BtrfsNativeHelperError(
        argv[0]!,
        boundedMessage(stderr.toString("utf8")) || `Native Btrfs helper emitted invalid output (${result.signal ?? result.code ?? "unknown"})`,
      );
    }
    throwNativeFailure(final, argv[0]!);
    if (result.code !== 0) {
      throw new BtrfsNativeHelperError(argv[0]!, `Native Btrfs helper exited ${result.signal ?? result.code ?? "unknown"}`);
    }
    return final;
  }

  private async run(
    argv: string[],
    inherited: number[],
    signal?: AbortSignal,
    input?: Buffer,
  ): Promise<unknown> {
    await assertHelper(this.helperPath);
    signal?.throwIfAborted();
    const child = spawn(this.helperPath, argv, {
      cwd: "/",
      stdio: [input ? "pipe" : "ignore", "pipe", "pipe", ...inherited],
      env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
    });
    const releaseAbort = abortNativeHelper(child, signal);
    if (input) {
      child.stdin!.on("error", () => {});
      child.stdin!.end(input);
    }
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
    }).finally(releaseAbort);
    signal?.throwIfAborted();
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
    throwNativeFailure(response, argv[0] ?? "unknown");
    if (result.code !== 0) {
      throw new BtrfsNativeHelperError(
        argv[0] ?? "unknown",
        boundedMessage(stderr.toString("utf8")) || `Native Btrfs helper exited ${result.signal ?? result.code ?? "unknown"}`,
      );
    }
    return response;
  }
}

/** An abort requests termination; it does not establish exit. Keep inherited
 * descriptions and caller custody until close, even if kernel I/O ignores signals. */
function abortNativeHelper(child: ChildProcess, signal?: AbortSignal): () => void {
  let kill: ReturnType<typeof setTimeout> | undefined;
  const abort = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    kill = setTimeout(() => child.kill("SIGKILL"), 1_000);
    kill.unref?.();
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  return () => {
    signal?.removeEventListener("abort", abort);
    if (kill) clearTimeout(kill);
  };
}

export function btrfsPhysicalAuthority(
  inspection: BtrfsSubvolumeInspection,
): BtrfsPhysicalAuthority {
  assertInspection(inspection);
  if (inspection.receivedUuid !== ZERO_BTRFS_UUID) {
    throw new TypeError("Received Btrfs subvolume authority is not admitted");
  }
  return {
    format: "pi-workflow-btrfs-physical-authority",
    filesystemUuid: inspection.filesystemUuid,
    metadataUuid: inspection.metadataUuid,
    subvolumeUuid: inspection.subvolumeUuid,
    parentUuid: inspection.parentUuid,
    receivedUuid: inspection.receivedUuid,
    readOnly: inspection.readOnly,
  };
}

export function btrfsPhysicalAuthorityHash(
  authority: BtrfsPhysicalAuthority,
): string {
  assertPhysicalAuthority(authority);
  return stableHash(authority);
}

export function validateBtrfsImmutablePathState(
  input: unknown,
): BtrfsImmutablePathState {
  return parseImmutablePathState(input, "state");
}

function parseInspection(
  input: unknown,
  operation: "inspect" | "snapshot" | "bootstrap" | "seal",
  snapshot: false,
): BtrfsSubvolumeInspection;
function parseInspection(
  input: unknown,
  operation: "inspect" | "snapshot" | "bootstrap" | "seal",
  snapshot: true,
): BtrfsSnapshotResult;
function parseInspection(
  input: unknown,
  operation: "inspect" | "snapshot" | "bootstrap" | "seal",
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

function parseBootstrap(input: unknown): BtrfsBootstrapResult {
  const value = record(input, "bootstrap result");
  const inspectionKeys = [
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
    "subvolumeId",
    "subvolumeUuid",
  ];
  exactKeys(value, [
    ...inspectionKeys,
    "construction",
    "createIoctlErrno",
    "rootGit",
    "sourceRoot",
  ], "bootstrap result");
  const inspectionInput = Object.fromEntries(
    inspectionKeys.map(key => [key, value[key]]),
  );
  const inspection = parseInspection(
    inspectionInput,
    "bootstrap",
    false,
  );
  if (
    value.createIoctlErrno !== 0
    || !inspection.readOnly
    || inspection.parentUuid !== ZERO_BTRFS_UUID
    || inspection.receivedUuid !== ZERO_BTRFS_UUID
  ) {
    throw new BtrfsNativeHelperError(
      "bootstrap",
      "Native Btrfs bootstrap authority is invalid",
    );
  }
  const sourceRoot = parseBootstrapSourceIdentity(value.sourceRoot);
  const rootGit = parseBootstrapGit(value.rootGit);
  const construction = parseBootstrapConstruction(value.construction);
  return {
    ...inspection,
    createIoctlErrno: 0,
    sourceRoot,
    rootGit,
    construction,
  };
}

function parseBootstrapSourceIdentity(
  input: unknown,
): BtrfsBootstrapSourceIdentity {
  const value = record(input, "bootstrap source identity");
  exactKeys(value, [
    "deviceMajor",
    "deviceMinor",
    "gid",
    "inode",
    "mode",
    "mountId",
    "subvolumeId",
    "uid",
  ], "bootstrap source identity");
  if (
    BigInt(unsigned(value.inode, "bootstrap inode")) === 0n
    || BigInt(unsigned(value.mountId, "bootstrap mount id")) === 0n
    || !Number.isSafeInteger(value.mode)
    || (value.mode as number) < 0
    || (value.mode as number) > 0o7777
  ) {
    throw new BtrfsNativeHelperError(
      "bootstrap",
      "Native Btrfs bootstrap source identity is invalid",
    );
  }
  unsigned(value.subvolumeId, "bootstrap subvolume id");
  unsigned32(value.deviceMajor, "bootstrap device major");
  unsigned32(value.deviceMinor, "bootstrap device minor");
  unsigned(value.uid, "bootstrap source owner");
  unsigned(value.gid, "bootstrap source group");
  return structuredClone(value) as unknown as BtrfsBootstrapSourceIdentity;
}

function parseBootstrapGit(input: unknown): BtrfsBootstrapGitState {
  const value = record(input, "bootstrap Git state");
  if (!["absent", "directory", "file"].includes(String(value.kind))) {
    throw new BtrfsNativeHelperError(
      "bootstrap",
      "Native Btrfs bootstrap Git state is invalid",
    );
  }
  if (value.kind === "absent") {
    exactKeys(value, ["kind"], "absent bootstrap Git state");
    return { kind: "absent" };
  }
  if (value.kind === "directory") {
    exactKeys(value, ["identity", "kind"], "directory bootstrap Git state");
    return {
      kind: "directory",
      identity: parseBootstrapSourceIdentity(value.identity),
    };
  }
  exactKeys(value, [
    "bytes",
    "bytesBase64",
    "identity",
    "kind",
    "sha256",
  ], "file bootstrap Git state");
  const bytes = canonicalBase64(
    value.bytesBase64,
    "bootstrap Git pointer",
    "bootstrap",
  );
  if (
    !Number.isSafeInteger(value.bytes)
    || value.bytes !== bytes.length
    || bytes.length < 1
    || bytes.length > MAX_BOOTSTRAP_GIT_POINTER_BYTES
    || typeof value.sha256 !== "string"
    || !SHA256.test(value.sha256)
    || value.sha256 !== sha256(bytes)
  ) {
    throw new BtrfsNativeHelperError(
      "bootstrap",
      "Native Btrfs bootstrap Git pointer is invalid",
    );
  }
  return {
    kind: "file",
    identity: parseBootstrapSourceIdentity(value.identity),
    bytesBase64: value.bytesBase64 as string,
    bytes: value.bytes as number,
    sha256: value.sha256,
  };
}

function parseBootstrapConstruction(
  input: unknown,
): BtrfsBootstrapConstruction {
  const value = record(input, "bootstrap construction");
  exactKeys(value, [
    "bytes",
    "directories",
    "entries",
    "excluded",
    "files",
    "format",
    "manifestHash",
    "symlinks",
  ], "bootstrap construction");
  unsigned(value.excluded, "bootstrap exclusion count");
  if (
    value.format !== "pi-workflow-btrfs-bootstrap-construction"
    || typeof value.manifestHash !== "string"
    || !SHA256.test(value.manifestHash)
  ) {
    throw new BtrfsNativeHelperError(
      "bootstrap",
      "Native Btrfs bootstrap construction is invalid",
    );
  }
  const entries = BigInt(unsigned(value.entries, "bootstrap entry count"));
  const directories = BigInt(unsigned(
    value.directories,
    "bootstrap directory count",
  ));
  const files = BigInt(unsigned(value.files, "bootstrap file count"));
  const symlinks = BigInt(unsigned(
    value.symlinks,
    "bootstrap symbolic-link count",
  ));
  const bytes = BigInt(unsigned(value.bytes, "bootstrap byte count"));
  if (
    entries < 1n
    || directories < 1n
    || entries !== directories + files + symlinks
    || entries > BigInt(MAX_BOOTSTRAP_ENTRIES)
    || bytes > BigInt(MAX_BOOTSTRAP_AGGREGATE_BYTES)
  ) {
    throw new BtrfsNativeHelperError(
      "bootstrap",
      "Native Btrfs bootstrap construction exceeds its bounds",
    );
  }
  return structuredClone(value) as unknown as BtrfsBootstrapConstruction;
}

function parsePathStateResponse(
  input: unknown,
  operation: "state" | "root-state" | "host-state" | "tree",
): BtrfsImmutablePathState {
  const response = record(input, `${operation} result`);
  exactKeys(response, ["ok", "operation", "state"], `${operation} result`);
  if (response.ok !== true || response.operation !== operation) {
    throw new BtrfsNativeHelperError(
      operation,
      `Native Btrfs ${operation} result is invalid`,
    );
  }
  return parseImmutablePathState(response.state, operation);
}

function parseImmutablePathState(
  input: unknown,
  operation: "state" | "root-state" | "host-state" | "tree",
): BtrfsImmutablePathState {
  const value = record(input, `${operation} path state`);
  if (
    value.format !== "pi-workflow-btrfs-path-state"
    || !["absent", "file", "directory", "symlink", "unsupported"].includes(
      String(value.kind),
    )
  ) {
    throw new BtrfsNativeHelperError(
      operation,
      "Native Btrfs path state is invalid",
    );
  }
  if (value.kind === "absent") {
    exactKeys(value, ["format", "kind"], `${operation} absent state`);
    return {
      format: "pi-workflow-btrfs-path-state",
      kind: "absent",
    };
  }

  const commonKeys = [
    "format",
    "gid",
    "kind",
    "linkCount",
    "mode",
    "statxAttributeMask",
    "statxAttributes",
    "uid",
    "xattrVisibility",
    "xattrs",
  ];
  const filePropertyKeys = [
    "cowExtentSizeHint",
    "extentSizeHint",
    "fsxFlags",
    "inodeFlags",
    "projectId",
  ];
  const kindKeys = value.kind === "file"
    ? ["bytes", "sha256", "sparse"]
    : value.kind === "symlink"
    ? ["targetBase64"]
    : value.kind === "unsupported"
    ? ["fileType", "rdevMajor", "rdevMinor"]
    : [];
  exactKeys(
    value,
    [
      ...commonKeys,
      ...(
        value.kind === "symlink" || value.kind === "unsupported"
          ? []
          : filePropertyKeys
      ),
      ...kindKeys,
    ],
    `${operation} ${String(value.kind)} state`,
  );
  if (
    !Number.isSafeInteger(value.mode)
    || (value.mode as number) < 0
    || (value.mode as number) > 0o7777
    || value.xattrVisibility !== "caller"
  ) {
    throw new BtrfsNativeHelperError(
      operation,
      "Native Btrfs path metadata is invalid",
    );
  }
  unsigned(value.uid, "path owner");
  unsigned(value.gid, "path group");
  if (BigInt(unsigned(value.linkCount, "path link count")) === 0n) {
    throw new BtrfsNativeHelperError(
      operation,
      "Native Btrfs path link count is invalid",
    );
  }
  unsigned(value.statxAttributes, "statx attributes");
  unsigned(value.statxAttributeMask, "statx attribute mask");
  if (value.kind !== "symlink" && value.kind !== "unsupported") {
    unsigned(value.inodeFlags, "inode flags");
    unsigned32(value.fsxFlags, "fsx flags");
    unsigned32(value.projectId, "project id");
    unsigned32(value.extentSizeHint, "extent size hint");
    unsigned32(value.cowExtentSizeHint, "copy-on-write extent size hint");
  }
  parsePathXattrs(value.xattrs, operation);

  if (value.kind === "file") {
    const bytes = unsigned(value.bytes, "file byte length");
    if (
      BigInt(bytes) > BigInt(MAX_STATE_FILE_BYTES)
      || typeof value.sha256 !== "string"
      || !SHA256.test(value.sha256)
      || typeof value.sparse !== "boolean"
    ) {
      throw new BtrfsNativeHelperError(
        operation,
        "Native Btrfs file state is invalid",
      );
    }
  } else if (value.kind === "symlink") {
    const target = canonicalBase64(
      value.targetBase64,
      "symbolic-link target",
      operation,
    );
    if (target.length > MAX_STATE_SYMLINK_BYTES) {
      throw new BtrfsNativeHelperError(
        operation,
        "Native Btrfs symbolic-link target exceeds its bound",
      );
    }
  } else if (value.kind === "unsupported") {
    if (
      ![
        "fifo",
        "socket",
        "block-device",
        "character-device",
        "subvolume",
        "other",
      ].includes(String(value.fileType))
    ) {
      throw new BtrfsNativeHelperError(
        operation,
        "Native Btrfs unsupported file type is invalid",
      );
    }
    unsigned32(value.rdevMajor, "special device major");
    unsigned32(value.rdevMinor, "special device minor");
  }
  return structuredClone(value) as unknown as BtrfsImmutablePathState;
}

function parsePathXattrs(
  input: unknown,
  operation: "state" | "root-state" | "host-state" | "tree",
): BtrfsPathXattr[] {
  if (!Array.isArray(input) || input.length > MAX_STATE_XATTRS) {
    throw new BtrfsNativeHelperError(
      operation,
      "Native Btrfs xattr set is invalid",
    );
  }
  let previous: Buffer | undefined;
  let aggregateBytes = 0;
  const result: BtrfsPathXattr[] = [];
  for (const entry of input) {
    const value = record(entry, "path xattr");
    exactKeys(value, ["nameBase64", "valueBase64"], "path xattr");
    const name = canonicalBase64(value.nameBase64, "xattr name", operation);
    const data = canonicalBase64(value.valueBase64, "xattr value", operation);
    if (
      name.length < 1
      || name.length > 255
      || name.includes(0)
      || (previous !== undefined && Buffer.compare(previous, name) >= 0)
    ) {
      throw new BtrfsNativeHelperError(
        operation,
        "Native Btrfs xattr order is invalid",
      );
    }
    aggregateBytes += name.length + data.length;
    if (aggregateBytes > MAX_STATE_XATTR_BYTES) {
      throw new BtrfsNativeHelperError(
        operation,
        "Native Btrfs xattrs exceed their byte bound",
      );
    }
    previous = name;
    result.push({
      nameBase64: value.nameBase64 as string,
      valueBase64: value.valueBase64 as string,
    });
  }
  return result;
}

function canonicalBase64(
  input: unknown,
  label: string,
  operation: "state" | "root-state" | "host-state" | "tree" | "bootstrap",
): Buffer {
  if (typeof input !== "string" || input.length % 4 !== 0) {
    throw new BtrfsNativeHelperError(
      operation,
      `Native Btrfs ${label} is invalid`,
    );
  }
  const decoded = Buffer.from(input, "base64");
  if (decoded.toString("base64") !== input) {
    throw new BtrfsNativeHelperError(
      operation,
      `Native Btrfs ${label} is not canonical base64`,
    );
  }
  return decoded;
}

function assertInspection(value: BtrfsSubvolumeInspection): void {
  if (
    value.format !== "pi-workflow-btrfs-inspection"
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

function assertPhysicalAuthority(value: BtrfsPhysicalAuthority): void {
  if (
    value.format !== "pi-workflow-btrfs-physical-authority"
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

function assertImmutableAuthority(value: BtrfsPhysicalAuthority): void {
  assertPhysicalAuthority(value);
  if (!value.readOnly) {
    throw new TypeError("Btrfs immutable-state authority must be read-only");
  }
}

function physicalAuthorityArguments(
  authority: BtrfsPhysicalAuthority,
): string[] {
  return [
    authority.filesystemUuid,
    authority.metadataUuid,
    authority.subvolumeUuid,
    authority.parentUuid,
    authority.receivedUuid,
    authority.readOnly ? "1" : "0",
  ];
}

/** Borrowed handles stay owned by the caller until the native operation settles. */
async function openRealDirectory(
  input: string | fs.promises.FileHandle, label: string,
): Promise<Pick<fs.promises.FileHandle, "fd" | "close">> {
  if (typeof input !== "string") {
    if (!(await input.stat()).isDirectory()) throw new Error(`Unsafe Btrfs ${label} descriptor`);
    return { fd: input.fd, close: async () => {} };
  }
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
    || fs.existsSync(path.join(moduleRoot, "release.json"))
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

function unsigned32(value: unknown, label: string): string {
  const parsed = unsigned(value, label);
  if (BigInt(parsed) > 0xffff_ffffn) {
    throw new BtrfsNativeHelperError(
      "protocol",
      `Native Btrfs ${label} is invalid`,
    );
  }
  return parsed;
}

function throwNativeFailure(response: Record<string, unknown>, fallback: string): void {
  if (response.ok === true) return;
  if (response.ok !== false) {
    throw new BtrfsNativeHelperError(fallback, "Native Btrfs response lacks its outcome");
  }
  exactKeys(response, ["errno", "ok", "operation"], "native Btrfs error");
  const operation = typeof response.operation === "string" ? response.operation : fallback;
  const errno = Number.isSafeInteger(response.errno) && (response.errno as number) > 0
    ? response.errno as number
    : undefined;
  throw new BtrfsNativeHelperError(
    operation,
    `Native Btrfs ${operation} failed${errno ? ` with errno ${errno}` : ""}`,
    errno,
  );
}

/** Exact semantic paths, strictly bytewise-sorted as the helper requires. */
export function btrfsExclusions(paths: readonly string[]): readonly string[] {
  if (!Array.isArray(paths) || paths.length > MAX_BOOTSTRAP_ENTRIES) {
    throw new TypeError("Btrfs exclusions exceed their bound");
  }
  let bytes = 0;
  paths.forEach((value, index) => {
    immutableStateSemanticPath(value);
    bytes += Buffer.byteLength(value) + 1;
    if (index && Buffer.compare(Buffer.from(paths[index - 1]!), Buffer.from(value)) >= 0) {
      throw new TypeError("Btrfs exclusions are not strictly sorted");
    }
  });
  if (bytes > MAX_EXCLUSION_BYTES) throw new TypeError("Btrfs exclusions exceed their bound");
  return paths;
}

function exclusionInput(paths: readonly string[]): Buffer | undefined {
  return paths.length ? Buffer.from(paths.map(value => `${value}\0`).join(""), "utf8") : undefined;
}

function boundedMessage(value: string): string {
  return Array.from(value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim())
    .slice(0, 1_024)
    .join("");
}

function immutableStateSemanticPath(value: string): string {
  if (
    typeof value !== "string"
    || !value
    || value.startsWith("/")
    || value.endsWith("/")
    || value.includes("\\")
    || /[\u0000-\u001f\u007f]/u.test(value)
    || Buffer.from(value, "utf8").toString("utf8") !== value
    || Buffer.byteLength(value, "utf8") > 4_096
  ) {
    throw new TypeError("Btrfs immutable-state semantic path is invalid");
  }
  const components = value.split("/");
  if (components.some(component =>
    !component
    || component === "."
    || component === ".."
    || component.startsWith(".pi-workflow-")
    || Buffer.byteLength(component, "utf8") > 255
  )) {
    throw new TypeError("Btrfs immutable-state semantic path is invalid");
  }
  return value;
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
