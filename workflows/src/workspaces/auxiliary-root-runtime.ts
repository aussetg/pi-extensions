import fs from "node:fs";
import path from "node:path";
import {
  normalizeProposalPhysicalObjectBinding,
  normalizeProposalPhysicalObjectReceipt,
} from "../proposals/settlement-contract.js";
import type {
  ProposalPhysicalObjectBinding,
  ProposalPhysicalObjectReceipt,
} from "../proposals/settlement-types.js";
import type {
  WorkflowPrivilegedAuxiliarySourceSnapshot,
} from "../runtime/privileged-physical-broker.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  WorkflowProposalBtrfsObjectStore,
  proposalPhysicalAuthority,
  proposalPhysicalAuthorityHash,
  type WorkflowProposalBtrfsObject,
  type WorkflowProposalBtrfsSourceObject,
} from "./btrfs-object-store.js";
import {
  BtrfsNativeHelper,
  type BtrfsSubvolumeInspection,
} from "./btrfs-native.js";

export interface WorkflowAuxiliaryProposalRoot {
  semanticPath: string;
  hostRoot: string;
  storageRoot: string;
  projectRelative: string;
  source: WorkflowProposalBtrfsSourceObject & {
    path: string;
    inspection: BtrfsSubvolumeInspection;
  };
  objects: WorkflowProposalBtrfsObjectStore;
}

export interface WorkflowAuxiliaryObjectRecord {
  format: "pi-workflow-auxiliary-object";
  formatVersion: 1;
  semanticPath: string;
  binding: ProposalPhysicalObjectBinding;
  receipt: ProposalPhysicalObjectReceipt;
  inspection: BtrfsSubvolumeInspection;
  snapshotIoctlErrno: number;
  recordHash: string;
}

/**
 * Mirrors every Q→W→P→C→F edge into each declared auxiliary store. Object
 * names stay identical across stores, while each store retains independent
 * Btrfs authority and receipts.
 */
export class WorkflowCompositeProposalObjectStore
extends WorkflowProposalBtrfsObjectStore {
  private readonly auxiliaryObjects = new Map<
    string,
    Map<string, WorkflowProposalBtrfsObject>
  >();

  constructor(
    root: string,
    helper: BtrfsNativeHelper,
    readonly auxiliaryRoots: WorkflowAuxiliaryProposalRoot[],
  ) {
    super(root, helper);
  }

  override async createSnapshot(input: {
    binding: ProposalPhysicalObjectBinding;
    source: WorkflowProposalBtrfsSourceObject;
    createdAt: string;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalBtrfsObject> {
    const binding = normalizeProposalPhysicalObjectBinding(input.binding);
    await Promise.all(this.auxiliaryRoots.map(root =>
      this.ensureAuxiliaryObject(
        root,
        binding,
        input.createdAt,
        input.signal,
      )));
    return await super.createSnapshot(input);
  }

  override async validateObject(
    input: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
    },
    signal?: AbortSignal,
  ): Promise<BtrfsSubvolumeInspection> {
    const binding = normalizeProposalPhysicalObjectBinding(input.binding);
    const receipt = normalizeProposalPhysicalObjectReceipt(
      input.receipt,
      binding,
    );
    const inspection = await super.validateObject(
      { binding, receipt },
      signal,
    );
    await Promise.all(this.auxiliaryRoots.map(root =>
      this.ensureAuxiliaryObject(root, binding, receipt.createdAt, signal)));
    return inspection;
  }

  auxiliaryObject(
    root: WorkflowAuxiliaryProposalRoot,
    objectId: string,
  ): WorkflowProposalBtrfsObject | undefined {
    return this.auxiliaryObjects.get(root.semanticPath)?.get(objectId);
  }

  async requireAuxiliaryObject(
    root: WorkflowAuxiliaryProposalRoot,
    binding: ProposalPhysicalObjectBinding,
    createdAt: string,
    signal?: AbortSignal,
  ): Promise<WorkflowProposalBtrfsObject> {
    return await this.ensureAuxiliaryObject(
      root,
      normalizeProposalPhysicalObjectBinding(binding),
      createdAt,
      signal,
    );
  }

  adoptWorkspaceGeneration(input: {
    binding: ProposalPhysicalObjectBinding;
    roots: Array<{
      semanticPath: string;
      inspection: BtrfsSubvolumeInspection;
    }>;
  }): void {
    const binding = normalizeProposalPhysicalObjectBinding(input.binding);
    if (binding.role !== "W" || binding.expectedReadOnly) {
      throw new TypeError("Auxiliary generation is not mutable W");
    }
    for (const root of this.auxiliaryRoots) {
      const generationRoot = input.roots.find(entry =>
        entry.semanticPath === root.semanticPath);
      if (!generationRoot || generationRoot.inspection.readOnly) {
        throw new Error(
          `Auxiliary root ${root.semanticPath} lost replacement W`,
        );
      }
      const authority = proposalPhysicalAuthority(
        generationRoot.inspection,
      );
      const prior = this.auxiliaryObjects
        .get(root.semanticPath)
        ?.get(binding.objectId);
      if (!prior) {
        throw new Error(
          `Auxiliary root ${root.semanticPath} lacks original W binding`,
        );
      }
      const replacement: WorkflowProposalBtrfsObject = {
        ...prior,
        authority,
        authorityHash: proposalPhysicalAuthorityHash(authority),
        receiptHash: stableHash({
          format: "pi-workflow-auxiliary-replacement-workspace",
          semanticPath: root.semanticPath,
          bindingHash: binding.bindingHash,
          authority,
        }),
        readOnly: false,
        inspection: structuredClone(generationRoot.inspection),
        path: root.objects.objectPath(binding.objectId),
      };
      this.remember(root, replacement);
    }
  }

  private async ensureAuxiliaryObject(
    root: WorkflowAuxiliaryProposalRoot,
    binding: ProposalPhysicalObjectBinding,
    createdAt: string,
    signal?: AbortSignal,
  ): Promise<WorkflowProposalBtrfsObject> {
    const cached = this.auxiliaryObjects
      .get(root.semanticPath)
      ?.get(binding.objectId);
    if (cached) {
      await root.objects.validateObject({
        binding: cached.binding,
        receipt: cached.receipt,
      }, signal);
      return cached;
    }
    const receiptPath = path.join(
      root.storageRoot,
      "receipts",
      `${binding.objectId}.json`,
    );
    const existing = await readWorkflowAuxiliaryObjectRecord(receiptPath);
    if (existing) {
      if (
        existing.semanticPath !== root.semanticPath
        || stableJson(existing.binding) !== stableJson(binding)
      ) {
        throw new Error(
          `Auxiliary object ${root.semanticPath}:${binding.objectId} changed binding`,
        );
      }
      const inspection = await root.objects.validateObject({
        binding,
        receipt: existing.receipt,
      }, signal);
      if (stableJson(inspection) !== stableJson(existing.inspection)) {
        throw new Error(
          `Auxiliary object ${root.semanticPath}:${binding.objectId} changed inspection`,
        );
      }
      const restored = objectFromRecord(root, existing);
      this.remember(root, restored);
      return restored;
    }
    const source = binding.sourceObjectId === root.source.objectId
      ? root.source
      : this.auxiliaryObjects
        .get(root.semanticPath)
        ?.get(binding.sourceObjectId);
    if (!source) {
      throw new Error(
        `Auxiliary object ${root.semanticPath}:${binding.objectId} lost its source`,
      );
    }
    const created = await root.objects.createSnapshot({
      binding,
      source,
      createdAt,
      ...(signal ? { signal } : {}),
    });
    const body = {
      format: "pi-workflow-auxiliary-object" as const,
      formatVersion: 1 as const,
      semanticPath: root.semanticPath,
      binding: created.binding,
      receipt: created.receipt,
      inspection: created.inspection,
      snapshotIoctlErrno: created.snapshotIoctlErrno,
    };
    const record = {
      ...body,
      recordHash: stableHash(body),
    };
    await writeCanonicalNew(receiptPath, record);
    this.remember(root, created);
    return created;
  }

  private remember(
    root: WorkflowAuxiliaryProposalRoot,
    object: WorkflowProposalBtrfsObject,
  ): void {
    const values = this.auxiliaryObjects.get(root.semanticPath)
      ?? new Map<string, WorkflowProposalBtrfsObject>();
    values.set(object.objectId, object);
    this.auxiliaryObjects.set(root.semanticPath, values);
  }
}

export async function openWorkflowAuxiliaryProposalRoots(input: {
  hostProjectRoot: string;
  roots: WorkflowPrivilegedAuxiliarySourceSnapshot[];
  helper: BtrfsNativeHelper;
  signal?: AbortSignal;
}): Promise<WorkflowAuxiliaryProposalRoot[]> {
  return await Promise.all(input.roots.map(async source => {
    const hostRoot = path.join(
      input.hostProjectRoot,
      ...source.semanticPath.split("/"),
    );
    const [hostStatus, canonicalHost, inspection] = await Promise.all([
      fs.promises.lstat(hostRoot),
      fs.promises.realpath(hostRoot),
      input.helper.inspect(source.objectRoot, input.signal),
    ]);
    if (
      !hostStatus.isDirectory()
      || hostStatus.isSymbolicLink()
      || canonicalHost !== hostRoot
      || !inspection.readOnly
      || stableJson(inspection) !== stableJson(source.snapshot)
      || source.projectRoot !== semanticRoot(
        source.objectRoot,
        source.projectRelative,
      )
    ) {
      throw new Error(
        `Auxiliary root ${source.semanticPath} changed source authority`,
      );
    }
    await exactRootDirectory(source.storageRoot, 0o711);
    const treesDir = path.join(source.storageRoot, "trees");
    await exactRootDirectory(treesDir, 0o755);
    const authority = proposalPhysicalAuthority(inspection);
    return {
      semanticPath: source.semanticPath,
      hostRoot,
      storageRoot: source.storageRoot,
      projectRelative: source.projectRelative,
      source: {
        objectId: source.objectId,
        role: "Q" as const,
        authority,
        authorityHash: proposalPhysicalAuthorityHash(authority),
        receiptHash: source.rootHash,
        readOnly: true as const,
        path: source.objectRoot,
        inspection,
      },
      objects: new WorkflowProposalBtrfsObjectStore(
        source.storageRoot,
        input.helper,
      ),
    };
  }));
}

function objectFromRecord(
  root: WorkflowAuxiliaryProposalRoot,
  record: WorkflowAuxiliaryObjectRecord,
): WorkflowProposalBtrfsObject {
  return {
    objectId: record.binding.objectId,
    role: record.binding.role,
    authority: record.receipt.authority,
    authorityHash: record.receipt.authorityHash,
    receiptHash: record.receipt.receiptHash,
    readOnly: record.receipt.readOnly,
    binding: record.binding,
    receipt: record.receipt,
    inspection: record.inspection,
    snapshotIoctlErrno: record.snapshotIoctlErrno,
    path: root.objects.objectPath(record.binding.objectId),
  };
}

export async function readWorkflowAuxiliaryObjectRecord(
  target: string,
): Promise<WorkflowAuxiliaryObjectRecord | undefined> {
  let source: string;
  try {
    const status = await fs.promises.lstat(target);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.nlink !== 1
      || status.uid !== 1_000
      || status.gid !== 1_000
      || (status.mode & 0o7777) !== 0o600
      || status.size < 2
      || status.size > 256 * 1024
    ) {
      throw new Error("Auxiliary object receipt is unsafe");
    }
    source = await fs.promises.readFile(target, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const value = JSON.parse(source) as WorkflowAuxiliaryObjectRecord;
  const keys = [
    "binding",
    "format",
    "formatVersion",
    "inspection",
    "receipt",
    "recordHash",
    "semanticPath",
    "snapshotIoctlErrno",
  ];
  if (
    !value
    || typeof value !== "object"
    || Array.isArray(value)
    || Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-auxiliary-object"
    || value.formatVersion !== 1
    || typeof value.semanticPath !== "string"
    || !Number.isSafeInteger(value.snapshotIoctlErrno)
    || value.snapshotIoctlErrno < 0
  ) {
    throw new Error("Auxiliary object receipt changed shape");
  }
  const binding = normalizeProposalPhysicalObjectBinding(value.binding);
  const receipt = normalizeProposalPhysicalObjectReceipt(
    value.receipt,
    binding,
  );
  const body = {
    format: value.format,
    formatVersion: value.formatVersion,
    semanticPath: value.semanticPath,
    binding,
    receipt,
    inspection: value.inspection,
    snapshotIoctlErrno: value.snapshotIoctlErrno,
  };
  if (
    value.recordHash !== stableHash(body)
    || source !== `${stableJson(value)}\n`
  ) {
    throw new Error("Auxiliary object receipt changed hash");
  }
  return value;
}

async function writeCanonicalNew(
  target: string,
  value: WorkflowAuxiliaryObjectRecord,
): Promise<void> {
  await fs.promises.mkdir(path.dirname(target), {
    recursive: true,
    mode: 0o700,
  });
  const status = await fs.promises.lstat(path.dirname(target));
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || status.uid !== 1_000
    || status.gid !== 1_000
    || (status.mode & 0o7777) !== 0o700
  ) {
    throw new Error("Auxiliary object receipt directory is unsafe");
  }
  const handle = await fs.promises.open(target, "wx", 0o600);
  try {
    await handle.writeFile(`${stableJson(value)}\n`);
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

async function exactRootDirectory(
  target: string,
  mode: number,
): Promise<void> {
  const [status, real] = await Promise.all([
    fs.promises.lstat(target),
    fs.promises.realpath(target),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== target
    || status.uid !== 0
    || status.gid !== 0
    || (status.mode & 0o7777) !== mode
  ) {
    throw new Error(`Unsafe auxiliary storage directory ${target}`);
  }
}

function semanticRoot(root: string, relative: string): string {
  return relative === "."
    ? root
    : path.join(root, ...relative.split("/"));
}
