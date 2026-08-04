import fs from "node:fs";
import path from "node:path";
import {
  assertExactWorkflowRunId,
} from "./privileged-launch-contract.js";
import type {
  WorkflowProposalRunContext,
} from "../proposals/run-context.js";
import {
  inspectWorkflowBtrfsAncestor,
  type WorkflowBtrfsAncestor,
} from "../workspaces/btrfs-ancestor.js";
import {
  BtrfsNativeHelper,
  btrfsPhysicalAuthority,
  type BtrfsPhysicalAuthority,
  type BtrfsSubvolumeInspection,
  type BtrfsWorkflowStoreResult,
} from "../workspaces/btrfs-native.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  workflowHostProjectId,
} from "../persistence/run-database.js";
import type {
  WorkflowProjectBindingRecord,
} from "../persistence/run-database-types.js";

const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const HASH = /^sha256:[a-f0-9]{64}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const SOURCE_RECEIPT_SUFFIX = ".source-snapshot.json";

export interface WorkflowPrivilegedProjectStore {
  ancestor: WorkflowBtrfsAncestor;
  store: BtrfsWorkflowStoreResult;
}

export interface WorkflowPrivilegedSourceSnapshot {
  format: "pi-workflow-privileged-source-snapshot";
  formatVersion: 1;
  runId: string;
  proposalContextHash: string;
  objectId: string;
  objectRoot: string;
  projectRoot: string;
  projectCwd: string;
  projectRelative: string;
  cwdRelative: string;
  ancestorRoot: string;
  ancestorAuthority: BtrfsPhysicalAuthority;
  storeRoot: string;
  storeAuthority: BtrfsPhysicalAuthority;
  snapshot: BtrfsSubvolumeInspection;
  snapshotIoctlErrno: number;
  createdAt: string;
  receiptHash: string;
}

/**
 * Fixed root-side filesystem operations. Callers provide semantic run
 * authority, never a destination path or Btrfs operation argument.
 */
export class WorkflowPrivilegedPhysicalBroker {
  private readonly helper: BtrfsNativeHelper;
  private readonly stores = new Map<string, BtrfsWorkflowStoreResult>();

  constructor(releaseRoot: string) {
    this.helper = new BtrfsNativeHelper({
      helperPath: path.join(
        path.resolve(releaseRoot),
        "native",
        "workflow-btrfs-helper",
      ),
    });
  }

  async ensureProjectStore(
    context: WorkflowProposalRunContext,
    binding?: WorkflowProjectBindingRecord,
    signal?: AbortSignal,
  ): Promise<WorkflowPrivilegedProjectStore> {
    signal?.throwIfAborted();
    const ancestor = await inspectWorkflowBtrfsAncestor({
      projectRoot: context.hostProjectRoot,
      projectCwd: context.hostProjectCwd,
      helper: this.helper,
      ...(signal ? { signal } : {}),
    });
    const ancestorAuthority = btrfsPhysicalAuthority(
      ancestor.inspection,
    );
    const cwdRelative = path.posix.join(
      ancestor.projectRelative === "." ? "" : ancestor.projectRelative,
      ancestor.cwdRelative === "." ? "" : ancestor.cwdRelative,
    ) || ".";
    if (
      binding
      && (
        binding.bootstrapFormat !== "pi-workflow-ancestor-source"
        || binding.canonicalRoot !== ancestor.root
        || binding.cwdRelative !== cwdRelative
        || stableJson(binding.liveAuthority)
          !== stableJson(ancestorAuthority)
        || binding.projectId !== workflowHostProjectId({
          canonicalRoot: ancestor.root,
          liveAuthority: ancestorAuthority,
        })
        || binding.storageFilesystemUuid
          !== ancestor.inspection.filesystemUuid
        || binding.storageMetadataUuid
          !== ancestor.inspection.metadataUuid
      )
    ) {
      throw new Error("Privileged ancestor differs from run authority");
    }
    const key = [
      ancestor.inspection.filesystemUuid,
      ancestor.inspection.metadataUuid,
      ancestor.mountRoot,
    ].join("\u0000");
    let store = this.stores.get(key);
    if (!store) {
      store = await this.helper.ensureWorkflowStore({
        mountRoot: ancestor.mountRoot,
        expectedFilesystemUuid: ancestor.inspection.filesystemUuid,
        expectedMetadataUuid: ancestor.inspection.metadataUuid,
        ...(signal ? { signal } : {}),
      });
      this.stores.set(key, store);
    }
    if (store.root !== ancestor.storeRoot) {
      throw new Error("Privileged Btrfs store changed derived location");
    }
    return { ancestor, store };
  }

  async snapshotRunSource(input: {
    runId: string;
    context: WorkflowProposalRunContext;
    bindingRoot: string;
    projectStore: WorkflowPrivilegedProjectStore;
    now?: () => Date;
    signal?: AbortSignal;
    onStage?: (
      stage:
        | "source-parent"
        | "source-q"
        | "source-paths"
        | "source-receipt",
    ) => void;
  }): Promise<WorkflowPrivilegedSourceSnapshot> {
    assertExactWorkflowRunId(input.runId);
    input.signal?.throwIfAborted();
    const receiptPath = path.join(
      path.resolve(input.bindingRoot),
      `${input.runId}${SOURCE_RECEIPT_SUFFIX}`,
    );
    const prepared = input.projectStore;
    const existing = await readOptionalSourceSnapshot(receiptPath);
    if (existing) {
      await this.validateSourceSnapshot(existing, input, prepared);
      input.onStage?.("source-receipt");
      return existing;
    }

    const runsRoot = path.join(prepared.store.root, "runs");
    const storageRoot = path.join(runsRoot, input.runId);
    const objectParent = path.join(storageRoot, "trees");
    await ensureRootDirectory(runsRoot);
    await ensureRootDirectory(storageRoot);
    await ensureRootDirectory(objectParent);
    input.onStage?.("source-parent");
    const objectId = sourceObjectId(input.runId);
    const snapshotResult = await this.helper.snapshot({
      sourcePath: prepared.ancestor.root,
      parentPath: objectParent,
      name: objectId,
      readOnly: true,
      expectedSource: prepared.ancestor.inspection,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const {
      snapshotIoctlErrno,
      ...snapshot
    } = snapshotResult;
    input.onStage?.("source-q");
    const objectRoot = path.join(objectParent, objectId);
    const projectRoot = semanticRoot(
      objectRoot,
      prepared.ancestor.projectRelative,
    );
    const projectCwd = semanticRoot(
      projectRoot,
      prepared.ancestor.cwdRelative,
    );
    await Promise.all([
      assertExactDirectory(projectRoot, "snapshotted project root"),
      assertExactDirectory(projectCwd, "snapshotted project cwd"),
    ]);
    input.onStage?.("source-paths");
    const body = {
      format: "pi-workflow-privileged-source-snapshot" as const,
      formatVersion: 1 as const,
      runId: input.runId,
      proposalContextHash: input.context.contextHash,
      objectId,
      objectRoot,
      projectRoot,
      projectCwd,
      projectRelative: prepared.ancestor.projectRelative,
      cwdRelative: prepared.ancestor.cwdRelative,
      ancestorRoot: prepared.ancestor.root,
      ancestorAuthority: btrfsPhysicalAuthority(
        prepared.ancestor.inspection,
      ),
      storeRoot: prepared.store.root,
      storeAuthority: btrfsPhysicalAuthority(
        prepared.store.inspection,
      ),
      snapshot,
      snapshotIoctlErrno,
      createdAt: (input.now?.() ?? new Date()).toISOString(),
    };
    const receipt = normalizeWorkflowPrivilegedSourceSnapshot({
      ...body,
      receiptHash: stableHash(body),
    });
    await writeCanonicalNew(receiptPath, receipt);
    input.onStage?.("source-receipt");
    return receipt;
  }

  private async validateSourceSnapshot(
    receipt: WorkflowPrivilegedSourceSnapshot,
    input: {
      runId: string;
      context: WorkflowProposalRunContext;
      bindingRoot: string;
      projectStore: WorkflowPrivilegedProjectStore;
      signal?: AbortSignal;
      onStage?: (
        stage:
          | "source-parent"
          | "source-q"
          | "source-paths"
          | "source-receipt",
      ) => void;
    },
    prepared: WorkflowPrivilegedProjectStore,
  ): Promise<void> {
    const objectParent = path.join(
      prepared.store.root,
      "runs",
      input.runId,
      "trees",
    );
    if (
      receipt.runId !== input.runId
      || receipt.proposalContextHash !== input.context.contextHash
      || receipt.objectId !== sourceObjectId(input.runId)
      || receipt.objectRoot !== path.join(objectParent, receipt.objectId)
      || receipt.projectRelative !== prepared.ancestor.projectRelative
      || receipt.cwdRelative !== prepared.ancestor.cwdRelative
      || receipt.projectRoot !== semanticRoot(
        receipt.objectRoot,
        receipt.projectRelative,
      )
      || receipt.projectCwd !== semanticRoot(
        receipt.projectRoot,
        receipt.cwdRelative,
      )
      || receipt.ancestorRoot !== prepared.ancestor.root
      || stableJson(receipt.ancestorAuthority) !== stableJson(
        btrfsPhysicalAuthority(prepared.ancestor.inspection),
      )
      || receipt.storeRoot !== prepared.store.root
      || stableJson(receipt.storeAuthority) !== stableJson(
        btrfsPhysicalAuthority(prepared.store.inspection),
      )
    ) {
      throw new Error("Privileged source snapshot changed run binding");
    }
    const inspected = await this.helper.inspect(
      receipt.objectRoot,
      input.signal,
    );
    if (
      !inspected.readOnly
      || stableJson(inspected) !== stableJson(receipt.snapshot)
    ) {
      throw new Error("Privileged source snapshot changed physical authority");
    }
    await Promise.all([
      assertExactDirectory(receipt.projectRoot, "snapshotted project root"),
      assertExactDirectory(receipt.projectCwd, "snapshotted project cwd"),
    ]);
  }
}

export function normalizeWorkflowPrivilegedSourceSnapshot(
  input: unknown,
): WorkflowPrivilegedSourceSnapshot {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Privileged source snapshot is invalid");
  }
  const value = input as Record<string, unknown>;
  const keys = [
    "ancestorAuthority",
    "ancestorRoot",
    "createdAt",
    "cwdRelative",
    "format",
    "formatVersion",
    "objectId",
    "objectRoot",
    "projectCwd",
    "projectRelative",
    "projectRoot",
    "proposalContextHash",
    "receiptHash",
    "runId",
    "snapshot",
    "snapshotIoctlErrno",
    "storeAuthority",
    "storeRoot",
  ];
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-privileged-source-snapshot"
    || value.formatVersion !== 1
    || typeof value.runId !== "string"
    || typeof value.proposalContextHash !== "string"
    || !HASH.test(value.proposalContextHash)
    || typeof value.objectId !== "string"
    || !OBJECT_ID.test(value.objectId)
    || typeof value.snapshotIoctlErrno !== "number"
    || !Number.isSafeInteger(value.snapshotIoctlErrno)
    || value.snapshotIoctlErrno < 0
    || typeof value.receiptHash !== "string"
    || !HASH.test(value.receiptHash)
  ) {
    throw new TypeError("Privileged source snapshot changed shape");
  }
  assertExactWorkflowRunId(value.runId);
  const body = {
    format: value.format,
    formatVersion: value.formatVersion,
    runId: value.runId,
    proposalContextHash: value.proposalContextHash,
    objectId: value.objectId,
    objectRoot: exactAbsolute(value.objectRoot, "object root"),
    projectRoot: exactAbsolute(value.projectRoot, "project root"),
    projectCwd: exactAbsolute(value.projectCwd, "project cwd"),
    projectRelative: exactRelative(value.projectRelative, "project prefix"),
    cwdRelative: exactRelative(value.cwdRelative, "cwd prefix"),
    ancestorRoot: exactAbsolute(value.ancestorRoot, "ancestor root"),
    ancestorAuthority: physicalAuthority(
      value.ancestorAuthority,
      "ancestor authority",
    ),
    storeRoot: exactAbsolute(value.storeRoot, "store root"),
    storeAuthority: physicalAuthority(
      value.storeAuthority,
      "store authority",
    ),
    snapshot: inspection(value.snapshot),
    snapshotIoctlErrno: value.snapshotIoctlErrno,
    createdAt: exactTime(value.createdAt),
  };
  if (stableHash(body) !== value.receiptHash) {
    throw new TypeError("Privileged source snapshot hash changed");
  }
  return structuredClone({
    ...body,
    receiptHash: value.receiptHash,
  }) as WorkflowPrivilegedSourceSnapshot;
}

function sourceObjectId(runId: string): string {
  return `obj_${stableHash({
    format: "pi-workflow-ancestor-source-object",
    runId,
  }).slice(7, 39)}`;
}

async function ensureRootDirectory(directory: string): Promise<void> {
  let created = true;
  await fs.promises.mkdir(directory, { mode: 0o700 }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    created = false;
  });
  const status = await fs.promises.lstat(directory);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || status.uid !== 0
    || status.gid !== 0
    || (status.mode & 0o7777) !== 0o700
  ) {
    throw new Error(`Unsafe privileged store directory ${directory}`);
  }
  if (created) {
    const handle = await fs.promises.open(path.dirname(directory), "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}

async function assertExactDirectory(
  directory: string,
  label: string,
): Promise<void> {
  const [status, real] = await Promise.all([
    fs.promises.lstat(directory),
    fs.promises.realpath(directory),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== directory
  ) {
    throw new Error(`Unsafe ${label}`);
  }
}

function semanticRoot(root: string, relative: string): string {
  return relative === "."
    ? root
    : path.join(root, ...relative.split("/"));
}

async function readOptionalSourceSnapshot(
  target: string,
): Promise<WorkflowPrivilegedSourceSnapshot | undefined> {
  let status: fs.Stats;
  try {
    status = await fs.promises.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || status.uid !== 0
    || status.gid !== 0
    || (status.mode & 0o027) !== 0
    || status.size < 2
    || status.size > 256 * 1024
  ) {
    throw new Error("Privileged source snapshot receipt is unsafe");
  }
  const source = await fs.promises.readFile(target, "utf8");
  const receipt = normalizeWorkflowPrivilegedSourceSnapshot(
    JSON.parse(source),
  );
  if (`${stableJson(receipt)}\n` !== source) {
    throw new Error("Privileged source snapshot receipt is not canonical");
  }
  return receipt;
}

export async function readWorkflowPrivilegedSourceSnapshot(
  bindingRoot: string,
  runId: string,
): Promise<WorkflowPrivilegedSourceSnapshot> {
  assertExactWorkflowRunId(runId);
  const root = path.resolve(bindingRoot);
  if (root !== bindingRoot) {
    throw new TypeError("Privileged source binding root is not canonical");
  }
  const receipt = await readOptionalSourceSnapshot(path.join(
    root,
    `${runId}${SOURCE_RECEIPT_SUFFIX}`,
  ));
  if (!receipt) {
    throw new Error(`Privileged source snapshot ${runId} is unavailable`);
  }
  return receipt;
}

export function workflowPrivilegedSourceStorageRoot(
  receipt: WorkflowPrivilegedSourceSnapshot,
): string {
  return path.join(receipt.storeRoot, "runs", receipt.runId);
}

async function writeCanonicalNew(
  target: string,
  value: unknown,
): Promise<void> {
  const handle = await fs.promises.open(target, "wx", 0o600);
  try {
    await handle.writeFile(`${stableJson(value)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  const parent = await fs.promises.open(path.dirname(target), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

function physicalAuthority(
  input: unknown,
  label: string,
): BtrfsPhysicalAuthority {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError(`Privileged source snapshot ${label} is invalid`);
  }
  const value = input as Record<string, unknown>;
  const authority = {
    format: value.format,
    filesystemUuid: value.filesystemUuid,
    metadataUuid: value.metadataUuid,
    subvolumeUuid: value.subvolumeUuid,
    parentUuid: value.parentUuid,
    receivedUuid: value.receivedUuid,
    readOnly: value.readOnly,
  };
  if (
    Object.keys(value).sort().join(",")
      !== Object.keys(authority).sort().join(",")
    || authority.format !== "pi-workflow-btrfs-physical-authority"
    || ![
      authority.filesystemUuid,
      authority.metadataUuid,
      authority.subvolumeUuid,
      authority.parentUuid,
      authority.receivedUuid,
    ].every(item =>
      typeof item === "string"
      && UUID.test(item))
    || typeof authority.readOnly !== "boolean"
  ) {
    throw new TypeError(
      `Privileged source snapshot ${label} changed authority`,
    );
  }
  return authority as BtrfsPhysicalAuthority;
}

function inspection(input: unknown): BtrfsSubvolumeInspection {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Privileged source snapshot inspection is invalid");
  }
  const value = input as Record<string, unknown>;
  const expected = [
    "changeTransaction",
    "creationTransaction",
    "filesystemUuid",
    "format",
    "generation",
    "metadataUuid",
    "parentUuid",
    "readOnly",
    "receivedUuid",
    "rootItemFlags",
    "subvolumeId",
    "subvolumeUuid",
  ];
  if (
    Object.keys(value).sort().join(",") !== expected.sort().join(",")
    || value.format !== "pi-workflow-btrfs-inspection"
    || value.readOnly !== true
    || ![
      value.filesystemUuid,
      value.metadataUuid,
      value.subvolumeUuid,
      value.parentUuid,
      value.receivedUuid,
    ].every(item =>
      typeof item === "string"
      && UUID.test(item))
    || ![
      value.subvolumeId,
      value.generation,
      value.changeTransaction,
      value.creationTransaction,
      value.rootItemFlags,
    ].every(item =>
      typeof item === "string" && /^(?:0|[1-9][0-9]*)$/u.test(item))
  ) {
    throw new TypeError("Privileged source snapshot inspection changed");
  }
  return structuredClone(value) as unknown as BtrfsSubvolumeInspection;
}

function exactAbsolute(input: unknown, label: string): string {
  if (
    typeof input !== "string"
    || !path.isAbsolute(input)
    || path.resolve(input) !== input
  ) {
    throw new TypeError(`Privileged source snapshot ${label} is invalid`);
  }
  return input;
}

function exactRelative(input: unknown, label: string): string {
  if (
    typeof input !== "string"
    || (
      input !== "."
      && (
        !input
        || path.isAbsolute(input)
        || input.split("/").some(part => part === "" || part === "." || part === "..")
      )
    )
  ) {
    throw new TypeError(`Privileged source snapshot ${label} is invalid`);
  }
  return input;
}

function exactTime(input: unknown): string {
  if (
    typeof input !== "string"
    || !Number.isFinite(Date.parse(input))
    || new Date(input).toISOString() !== input
  ) {
    throw new TypeError("Privileged source snapshot time is invalid");
  }
  return input;
}
