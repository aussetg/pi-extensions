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
import type {
  WorkflowRunDatabase,
} from "../persistence/run-database.js";
import {
  assertWorkflowStorageReserve,
  WORKFLOW_STORAGE_POLICY,
  WORKFLOW_STORAGE_POLICY_HASH,
} from "../workspaces/storage-policy.js";
import {
  WorkflowPrivilegedPhysicalClient,
  type WorkflowBtrfsQuotaObservation,
} from "./privileged-physical-client.js";

const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const HASH = /^sha256:[a-f0-9]{64}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const UNSIGNED = /^(?:0|[1-9][0-9]*)$/u;
const SOURCE_RECEIPT_SUFFIX = ".source-snapshot.json";

export interface WorkflowPrivilegedProjectStore {
  ancestor: WorkflowBtrfsAncestor;
  store: BtrfsWorkflowStoreResult;
}

export interface WorkflowPrivilegedAuxiliaryProjectStore
extends WorkflowPrivilegedProjectStore {
  semanticPath: string;
}

export interface WorkflowPrivilegedProjectStores {
  primary: WorkflowPrivilegedProjectStore;
  auxiliary: WorkflowPrivilegedAuxiliaryProjectStore[];
}

export interface WorkflowPrivilegedAuxiliarySourceSnapshot {
  semanticPath: string;
  objectId: string;
  objectRoot: string;
  projectRoot: string;
  projectRelative: string;
  ancestorRoot: string;
  ancestorAuthority: BtrfsPhysicalAuthority;
  storeRoot: string;
  storeAuthority: BtrfsPhysicalAuthority;
  storageRoot: string;
  snapshot: BtrfsSubvolumeInspection;
  snapshotIoctlErrno: number;
  rootHash: string;
}

export interface WorkflowPrivilegedSourceSnapshot {
  format: "pi-workflow-privileged-source-snapshot";
  formatVersion: 3;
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
  auxiliaryRoots: WorkflowPrivilegedAuxiliarySourceSnapshot[];
  storagePolicyHash: string;
  quotas: WorkflowPrivilegedQuotaReceipt[];
  createdAt: string;
  receiptHash: string;
}

export interface WorkflowPrivilegedQuotaReceipt
extends WorkflowBtrfsQuotaObservation {
  filesystemUuid: string;
  metadataUuid: string;
  storeRoot: string;
  reserve: {
    capacityBytes: string;
    availableBytes: string;
    requiredBytes: string;
  };
  receiptHash: string;
}

export interface WorkflowPrivilegedStorageAdmission {
  quota?: WorkflowPrivilegedQuotaReceipt;
  objectPath: string;
  object: BtrfsSubvolumeInspection;
}

/**
 * Fixed root-side filesystem operations. Callers provide semantic run
 * authority, never a destination path or Btrfs operation argument.
 */
export class WorkflowPrivilegedPhysicalBroker {
  private readonly helper: BtrfsNativeHelper;
  private readonly releaseRoot: string;
  private physical?: Promise<WorkflowPrivilegedPhysicalClient>;
  private readonly stores = new Map<string, BtrfsWorkflowStoreResult>();

  constructor(releaseRoot: string) {
    this.releaseRoot = path.resolve(releaseRoot);
    this.helper = new BtrfsNativeHelper({
      helperPath: path.join(
        path.resolve(releaseRoot),
        "native",
        "workflow-btrfs-helper-client",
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
    await ensureRootDirectory(store.root, 0o711);
    return { ancestor, store };
  }

  async ensureProjectStores(
    context: WorkflowProposalRunContext,
    binding?: WorkflowProjectBindingRecord,
    signal?: AbortSignal,
  ): Promise<WorkflowPrivilegedProjectStores> {
    const primary = await this.ensureProjectStore(context, binding, signal);
    const auxiliary = await Promise.all(context.auxiliaryRoots.map(
      async semanticPath => {
        signal?.throwIfAborted();
        const hostRoot = semanticRoot(
          context.hostProjectRoot,
          semanticPath,
        );
        const ancestor = await inspectWorkflowBtrfsAncestor({
          projectRoot: hostRoot,
          projectCwd: hostRoot,
          helper: this.helper,
          ...(signal ? { signal } : {}),
        });
        if (
          ancestor.root !== hostRoot
          || ancestor.projectRelative !== "."
          || ancestor.cwdRelative !== "."
          || (
            ancestor.projectIdentity.deviceMajor
              === primary.ancestor.projectIdentity.deviceMajor
            && ancestor.projectIdentity.deviceMinor
              === primary.ancestor.projectIdentity.deviceMinor
            && ancestor.projectIdentity.mountId
              === primary.ancestor.projectIdentity.mountId
            && ancestor.projectIdentity.subvolumeId
              === primary.ancestor.projectIdentity.subvolumeId
          )
        ) {
          throw new Error(
            `Declared auxiliary root ${semanticPath} is not an exact nested Btrfs subvolume`,
          );
        }
        const store = await this.ensureStore(ancestor, signal);
        return { semanticPath, ancestor, store };
      },
    ));
    return { primary, auxiliary };
  }

  async snapshotRunSource(input: {
    runId: string;
    context: WorkflowProposalRunContext;
    bindingRoot: string;
    projectStores: WorkflowPrivilegedProjectStores;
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
    const prepared = input.projectStores.primary;
    const existing = await readOptionalSourceSnapshot(receiptPath);
    if (existing) {
      await this.validateSourceSnapshot(existing, input, input.projectStores);
      await this.validateRunQuotas(
        input.runId,
        existing.quotas,
        input.signal,
      );
      await this.validateRunQuotaMembers(
        input.runId,
        existing,
        input.signal,
      );
      input.onStage?.("source-receipt");
      return existing;
    }
    const admittedQuotas = await this.ensureRunQuotas(
      input.runId,
      input.projectStores,
      input.signal,
    );

    const runsRoot = path.join(prepared.store.root, "runs");
    const storageRoot = path.join(runsRoot, input.runId);
    const objectParent = path.join(storageRoot, "trees");
    await ensureRootDirectory(runsRoot, 0o711);
    await ensureRootDirectory(storageRoot, 0o711);
    await ensureRootDirectory(objectParent, 0o755);
    input.onStage?.("source-parent");
    const objectId = sourceObjectId(input.runId);
    const snapshotResult = await this.helper.snapshot({
      sourcePath: prepared.ancestor.root,
      parentPath: objectParent,
      name: objectId,
      readOnly: true,
      expectedSource: prepared.ancestor.inspection,
      ...(quotaForFilesystem(
        admittedQuotas,
        prepared.ancestor.inspection.filesystemUuid,
      ) ? { runId: input.runId } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const {
      snapshotIoctlErrno,
      ...createdSnapshot
    } = snapshotResult;
    const objectRoot = path.join(objectParent, objectId);
    const projectRoot = semanticRoot(
      objectRoot,
      prepared.ancestor.projectRelative,
    );
    const projectCwd = semanticRoot(
      projectRoot,
      prepared.ancestor.cwdRelative,
    );
    const createdAuxiliaryRoots = await Promise.all(
      input.projectStores.auxiliary.map(auxiliary =>
        this.snapshotAuxiliarySource(
          input,
          auxiliary,
          admittedQuotas,
        )),
    );
    const settledSnapshots = await this.settleSourceSnapshots([
      {
        label: "primary",
        objectRoot,
        snapshot: createdSnapshot,
      },
      ...createdAuxiliaryRoots.map(root => ({
        label: `auxiliary ${root.semanticPath}`,
        objectRoot: root.objectRoot,
        snapshot: root.snapshot,
      })),
    ], input.signal);
    const snapshot = settledSnapshots[0]!;
    const auxiliaryRoots = createdAuxiliaryRoots.map((root, index) => {
      const { rootHash: _rootHash, ...createdBody } = root;
      const body = {
        ...createdBody,
        snapshot: settledSnapshots[index + 1]!,
      };
      return {
        ...body,
        rootHash: stableHash(body),
      };
    });
    const quotas = await this.bindRunQuotaMembers(
      input.runId,
      admittedQuotas,
      [
        { path: objectRoot, inspection: snapshot },
        ...auxiliaryRoots.map(root => ({
          path: root.objectRoot,
          inspection: root.snapshot,
        })),
      ],
      input.signal,
    );
    input.onStage?.("source-q");
    await Promise.all([
      assertExactDirectory(projectRoot, "snapshotted project root"),
      assertExactDirectory(projectCwd, "snapshotted project cwd"),
    ]);
    input.onStage?.("source-paths");
    const body = {
      format: "pi-workflow-privileged-source-snapshot" as const,
      formatVersion: 3 as const,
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
      auxiliaryRoots,
      storagePolicyHash: WORKFLOW_STORAGE_POLICY_HASH,
      quotas,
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

  async admitOrdinaryRunStorage(input: {
    runId: string;
    runDirectory: string;
    projectBinding: WorkflowProjectBindingRecord;
    database: WorkflowRunDatabase;
    now?: () => Date;
    signal?: AbortSignal;
  }): Promise<WorkflowPrivilegedStorageAdmission> {
    assertExactWorkflowRunId(input.runId);
    input.signal?.throwIfAborted();
    const currentRun = input.database.readRun();
    const currentBinding = input.database.readProjectBinding();
    if (
      input.projectBinding.runId !== input.runId
      || input.projectBinding.bootstrapFormat
        !== "pi-workflow-btrfs-project"
      || currentRun.runId !== input.runId
      || currentRun.status !== "queued"
      || currentRun.projectBindingHash
        !== input.projectBinding.bindingHash
      || currentRun.storagePolicyHash
        !== WORKFLOW_STORAGE_POLICY_HASH
      || !currentBinding
      || stableJson(currentBinding)
        !== stableJson(input.projectBinding)
      || input.database.listRunStorageQuotas().length > 1
      || input.database.listRunStorageQuotaMembers().length > 1
    ) {
      throw new Error(
        "Ordinary workflow storage admission changed durable authority",
      );
    }
    const inspectionHelper = new BtrfsNativeHelper({
      helperPath: path.join(
        this.releaseRoot,
        "native",
        "workflow-btrfs-helper-client",
      ),
    });
    const source = await inspectionHelper.inspect(
      input.projectBinding.canonicalRoot,
      input.signal,
    );
    if (
      stableJson(btrfsPhysicalAuthority(source))
        !== stableJson(input.projectBinding.liveAuthority)
      || source.filesystemUuid
        !== input.projectBinding.storageFilesystemUuid
      || source.metadataUuid
        !== input.projectBinding.storageMetadataUuid
    ) {
      throw new Error(
        "Ordinary workflow project changed before storage admission",
      );
    }
    const trees = path.join(input.runDirectory, "trees");
    const reserve = await assertWorkflowStorageReserve(
      trees,
      "admission",
    );
    const physical = await (
      this.physical ??= WorkflowPrivilegedPhysicalClient.open(
        this.releaseRoot,
      )
    );
    const initial = await physical.ensureRunQuota({
      root: trees,
      runId: input.runId,
      filesystemUuid: source.filesystemUuid,
      metadataUuid: source.metadataUuid,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const observedAt = (input.now?.() ?? new Date()).toISOString();
    if (initial) {
      const pendingBody = {
        ...initial,
        filesystemUuid: source.filesystemUuid,
        metadataUuid: source.metadataUuid,
        storeRoot: trees,
        reserve,
      };
      input.database.recordRunStorageQuota({
        filesystemUuid: source.filesystemUuid,
        metadataUuid: source.metadataUuid,
        qgroupId: initial.qgroupId,
        statusFlags: initial.statusFlags,
        referencedBytes: initial.referencedBytes,
        exclusiveBytes: initial.exclusiveBytes,
        maximumExclusiveBytes: initial.maximumExclusiveBytes,
        receiptHash: stableHash({
          format: "pi-workflow-run-quota-receipt",
          policyHash: WORKFLOW_STORAGE_POLICY_HASH,
          ...pendingBody,
        }),
        observedAt,
      });
    }
    input.database.checkpointForHandoff();
    const helper = new BtrfsNativeHelper({
      helperPath: inspectionHelper.helperPath,
      ...(initial
        ? {
            runId: input.runId,
            quotaFilesystemUuids: [source.filesystemUuid],
          }
        : {}),
    });
    const projectStorage = new (await import(
      "../workspaces/btrfs-project-storage.js"
    )).WorkflowBtrfsProjectStorage(
      input.runDirectory,
      input.runId,
      input.database,
      helper,
      input.now,
    );
    const launch = await projectStorage.publishLaunch({
      projectRoot: input.projectBinding.canonicalRoot,
      projectCwd: path.join(
        input.projectBinding.canonicalRoot,
        input.projectBinding.cwdRelative === "."
          ? ""
          : input.projectBinding.cwdRelative,
      ),
      actionId: input.projectBinding.launchActionId,
      objectId: input.projectBinding.launchObjectId,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    let quota: WorkflowPrivilegedQuotaReceipt | undefined;
    if (initial) {
      const observation = await physical.inspectRunQuotaMember({
        root: trees,
        runId: input.runId,
        filesystemUuid: launch.launch.authority.filesystemUuid,
        metadataUuid: launch.launch.authority.metadataUuid,
        subvolumeId: launch.launch.inspection.subvolumeId,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (
        observation.qgroupId !== initial.qgroupId
        || observation.maximumExclusiveBytes
          !== initial.maximumExclusiveBytes
      ) {
        throw new Error(
          "Ordinary workflow launch changed quota authority",
        );
      }
      const quotaBody = {
        ...observation,
        filesystemUuid: source.filesystemUuid,
        metadataUuid: source.metadataUuid,
        storeRoot: trees,
        reserve,
      };
      quota = {
        ...quotaBody,
        receiptHash: stableHash({
          format: "pi-workflow-run-quota-receipt",
          policyHash: WORKFLOW_STORAGE_POLICY_HASH,
          ...quotaBody,
        }),
      };
      input.database.recordRunStorageQuota({
        filesystemUuid: quota.filesystemUuid,
        metadataUuid: quota.metadataUuid,
        qgroupId: quota.qgroupId,
        statusFlags: quota.statusFlags,
        referencedBytes: quota.referencedBytes,
        exclusiveBytes: quota.exclusiveBytes,
        maximumExclusiveBytes: quota.maximumExclusiveBytes,
        receiptHash: quota.receiptHash,
        observedAt,
      });
      input.database.recordRunStorageObservation({
        filesystemUuid: quota.filesystemUuid,
        kind: "admission",
        capacityBytes: reserve.capacityBytes,
        availableBytes: reserve.availableBytes,
        requiredReserveBytes: reserve.requiredBytes,
        referencedBytes: quota.referencedBytes,
        exclusiveBytes: quota.exclusiveBytes,
        observedAt,
      });
    }
    const objectPath = projectStorage.objects.objectPath(launch.launch);
    if (quota) {
      input.database.recordRunStorageQuotaMember({
        filesystemUuid: quota.filesystemUuid,
        subvolumeId: launch.launch.inspection.subvolumeId,
        subvolumeUuid: launch.launch.authority.subvolumeUuid,
        objectPath,
        authorityHash: stableHash(
          btrfsPhysicalAuthority(launch.launch.inspection),
        ),
        assignedAt: observedAt,
      });
    }
    if (
      stableJson(input.database.readProjectBinding())
        !== stableJson(input.projectBinding)
      || input.database.readRun().projectBindingHash
        !== input.projectBinding.bindingHash
    ) {
      throw new Error(
        "Ordinary workflow binding changed during storage admission",
      );
    }
    return {
      ...(quota ? { quota } : {}),
      objectPath,
      object: launch.launch.inspection,
    };
  }

  private async validateRunQuotas(
    runId: string,
    receipts: WorkflowPrivilegedQuotaReceipt[],
    signal?: AbortSignal,
  ): Promise<void> {
    const physical = await (
      this.physical ??= WorkflowPrivilegedPhysicalClient.open(
        this.releaseRoot,
      )
    );
    for (const receipt of receipts) {
      const current = await physical.inspectRunQuota({
        root: receipt.storeRoot,
        runId,
        filesystemUuid: receipt.filesystemUuid,
        metadataUuid: receipt.metadataUuid,
        ...(signal ? { signal } : {}),
      });
      if (
        current.qgroupId !== receipt.qgroupId
        || current.statusFlags !== receipt.statusFlags
        || current.maximumExclusiveBytes !== receipt.maximumExclusiveBytes
        || BigInt(current.exclusiveBytes)
          > BigInt(current.maximumExclusiveBytes)
      ) {
        throw new Error("Privileged run quota changed physical authority");
      }
      await assertWorkflowStorageReserve(receipt.storeRoot, "mutation");
    }
  }

  private async validateRunQuotaMembers(
    runId: string,
    receipt: WorkflowPrivilegedSourceSnapshot,
    signal?: AbortSignal,
  ): Promise<void> {
    const physical = await (
      this.physical ??= WorkflowPrivilegedPhysicalClient.open(
        this.releaseRoot,
      )
    );
    for (const member of [
      receipt.snapshot,
      ...receipt.auxiliaryRoots.map(root => root.snapshot),
    ]) {
      const quota = receipt.quotas.find(candidate =>
        candidate.filesystemUuid === member.filesystemUuid);
      if (!quota) continue;
      if (quota.metadataUuid !== member.metadataUuid) {
        throw new Error("Privileged source lost quota authority");
      }
      await physical.inspectRunQuotaMember({
        root: quota.storeRoot,
        runId,
        filesystemUuid: quota.filesystemUuid,
        metadataUuid: quota.metadataUuid,
        subvolumeId: member.subvolumeId,
        ...(signal ? { signal } : {}),
      });
    }
  }

  async reconcileRunQuotaMembers(input: {
    runId: string;
    receipts: WorkflowPrivilegedQuotaReceipt[];
    members: Array<{
      path: string;
      inspection: BtrfsSubvolumeInspection;
    }>;
    signal?: AbortSignal;
  }): Promise<WorkflowPrivilegedQuotaReceipt[]> {
    assertExactWorkflowRunId(input.runId);
    return await this.bindRunQuotaMembers(
      input.runId,
      input.receipts,
      input.members,
      input.signal,
    );
  }

  private async bindRunQuotaMembers(
    runId: string,
    receipts: WorkflowPrivilegedQuotaReceipt[],
    members: Array<{
      path: string;
      inspection: BtrfsSubvolumeInspection;
    }>,
    signal?: AbortSignal,
  ): Promise<WorkflowPrivilegedQuotaReceipt[]> {
    const physical = await (
      this.physical ??= WorkflowPrivilegedPhysicalClient.open(
        this.releaseRoot,
      )
    );
    for (const member of members) {
      const receipt = receipts.find(candidate =>
        candidate.filesystemUuid === member.inspection.filesystemUuid);
      if (!receipt) continue;
      if (receipt.metadataUuid !== member.inspection.metadataUuid) {
        throw new Error("Source snapshot lacks run quota authority");
      }
      await physical.inspectRunQuotaMember({
        root: receipt.storeRoot,
        runId,
        filesystemUuid: receipt.filesystemUuid,
        metadataUuid: receipt.metadataUuid,
        subvolumeId: member.inspection.subvolumeId,
        ...(signal ? { signal } : {}),
      });
    }
    const result: WorkflowPrivilegedQuotaReceipt[] = [];
    for (const prior of receipts) {
      const observation = await physical.inspectRunQuota({
        root: prior.storeRoot,
        runId,
        filesystemUuid: prior.filesystemUuid,
        metadataUuid: prior.metadataUuid,
        ...(signal ? { signal } : {}),
      });
      await assertWorkflowStorageReserve(
        prior.storeRoot,
        "mutation",
      );
      const body = {
        ...observation,
        filesystemUuid: prior.filesystemUuid,
        metadataUuid: prior.metadataUuid,
        storeRoot: prior.storeRoot,
        // Keep the admission observation in the durable source receipt.
        // The mutation check above is current launch authority, not a
        // replacement for the earlier 5 GiB admission evidence.
        reserve: prior.reserve,
      };
      result.push({
        ...body,
        receiptHash: stableHash({
          format: "pi-workflow-run-quota-receipt",
          policyHash: WORKFLOW_STORAGE_POLICY_HASH,
          ...body,
        }),
      });
    }
    return result.sort((left, right) =>
      left.filesystemUuid.localeCompare(right.filesystemUuid));
  }

  private async settleSourceSnapshots(
    snapshots: Array<{
      label: string;
      objectRoot: string;
      snapshot: BtrfsSubvolumeInspection;
    }>,
    signal?: AbortSignal,
  ): Promise<BtrfsSubvolumeInspection[]> {
    // Snapshot creation commits its transaction before the ioctl returns, but
    // a later Q on the same filesystem can advance an earlier Q's root-item
    // generation. Seal every inspection only after all primary and auxiliary
    // Q snapshots have finished.
    return await Promise.all(snapshots.map(async entry => {
      const settled = await this.helper.inspect(entry.objectRoot, signal);
      assertSettledSourceSnapshot(entry.snapshot, settled, entry.label);
      return settled;
    }));
  }

  private async validateSourceSnapshot(
    receipt: WorkflowPrivilegedSourceSnapshot,
    input: {
      runId: string;
      context: WorkflowProposalRunContext;
      bindingRoot: string;
      projectStores: WorkflowPrivilegedProjectStores;
      signal?: AbortSignal;
      onStage?: (
        stage:
          | "source-parent"
          | "source-q"
          | "source-paths"
          | "source-receipt",
      ) => void;
    },
    stores: WorkflowPrivilegedProjectStores,
  ): Promise<void> {
    const prepared = stores.primary;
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
      || receipt.auxiliaryRoots.length !== stores.auxiliary.length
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
      ...receipt.auxiliaryRoots.map(async (root, index) => {
        const expected = stores.auxiliary[index];
        if (!expected) {
          throw new Error("Privileged auxiliary source count changed");
        }
        await this.validateAuxiliarySourceSnapshot(
          receipt.runId,
          root,
          expected,
          input.signal,
        );
      }),
    ]);
  }

  private async ensureStore(
    ancestor: WorkflowBtrfsAncestor,
    signal?: AbortSignal,
  ): Promise<BtrfsWorkflowStoreResult> {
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
    await ensureRootDirectory(store.root, 0o711);
    return store;
  }

  private async snapshotAuxiliarySource(
    input: {
      runId: string;
      signal?: AbortSignal;
    },
    prepared: WorkflowPrivilegedAuxiliaryProjectStore,
    quotas: WorkflowPrivilegedQuotaReceipt[],
  ): Promise<WorkflowPrivilegedAuxiliarySourceSnapshot> {
    const storageRoot = auxiliaryStorageRoot(
      prepared.store.root,
      input.runId,
      prepared.semanticPath,
    );
    const objectParent = path.join(storageRoot, "trees");
    await ensureRootDirectory(
      path.join(prepared.store.root, "runs"),
      0o711,
    );
    await ensureRootDirectory(path.join(
      prepared.store.root,
      "runs",
      input.runId,
    ), 0o711);
    await ensureRootDirectory(path.dirname(storageRoot), 0o711);
    await ensureRootDirectory(storageRoot, 0o711);
    await ensureRootDirectory(objectParent, 0o755);
    await ensureStorageDirectory(path.join(storageRoot, "receipts"));
    const objectId = sourceObjectId(input.runId);
    const result = await this.helper.snapshot({
      sourcePath: prepared.ancestor.root,
      parentPath: objectParent,
      name: objectId,
      readOnly: true,
      expectedSource: prepared.ancestor.inspection,
      ...(quotaForFilesystem(
        quotas,
        prepared.ancestor.inspection.filesystemUuid,
      ) ? { runId: input.runId } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const { snapshotIoctlErrno, ...snapshot } = result;
    const body = {
      semanticPath: prepared.semanticPath,
      objectId,
      objectRoot: path.join(objectParent, objectId),
      projectRoot: semanticRoot(
        path.join(objectParent, objectId),
        prepared.ancestor.projectRelative,
      ),
      projectRelative: prepared.ancestor.projectRelative,
      ancestorRoot: prepared.ancestor.root,
      ancestorAuthority: btrfsPhysicalAuthority(
        prepared.ancestor.inspection,
      ),
      storeRoot: prepared.store.root,
      storeAuthority: btrfsPhysicalAuthority(
        prepared.store.inspection,
      ),
      storageRoot,
      snapshot,
      snapshotIoctlErrno,
    };
    await assertExactDirectory(
      body.projectRoot,
      `auxiliary source ${prepared.semanticPath}`,
    );
    return {
      ...body,
      rootHash: stableHash(body),
    };
  }

  private async ensureRunQuotas(
    runId: string,
    stores: WorkflowPrivilegedProjectStores,
    signal?: AbortSignal,
  ): Promise<WorkflowPrivilegedQuotaReceipt[]> {
    const physical = await (
      this.physical ??= WorkflowPrivilegedPhysicalClient.open(
        this.releaseRoot,
      )
    );
    const unique = new Map<string, WorkflowPrivilegedProjectStore>();
    for (const store of [stores.primary, ...stores.auxiliary]) {
      unique.set(store.ancestor.inspection.filesystemUuid, store);
    }
    const receipts: WorkflowPrivilegedQuotaReceipt[] = [];
    for (const store of unique.values()) {
      const authority = store.ancestor.inspection;
      const reserve = await assertWorkflowStorageReserve(
        store.store.root,
        "admission",
      );
      const quota = await physical.ensureRunQuota({
        root: store.store.root,
        runId,
        filesystemUuid: authority.filesystemUuid,
        metadataUuid: authority.metadataUuid,
        ...(signal ? { signal } : {}),
      });
      if (!quota) continue;
      const body = {
        ...quota,
        filesystemUuid: authority.filesystemUuid,
        metadataUuid: authority.metadataUuid,
        storeRoot: store.store.root,
        reserve,
      };
      receipts.push({
        ...body,
        receiptHash: stableHash({
          format: "pi-workflow-run-quota-receipt",
          policyHash: WORKFLOW_STORAGE_POLICY_HASH,
          ...body,
        }),
      });
    }
    return receipts.sort((left, right) =>
      left.filesystemUuid.localeCompare(right.filesystemUuid));
  }

  private async validateAuxiliarySourceSnapshot(
    runId: string,
    receipt: WorkflowPrivilegedAuxiliarySourceSnapshot,
    prepared: WorkflowPrivilegedAuxiliaryProjectStore,
    signal?: AbortSignal,
  ): Promise<void> {
    const storageRoot = auxiliaryStorageRoot(
      prepared.store.root,
      runId,
      prepared.semanticPath,
    );
    if (
      receipt.semanticPath !== prepared.semanticPath
      || receipt.objectId !== sourceObjectId(runId)
      || receipt.storageRoot !== storageRoot
      || receipt.objectRoot
        !== path.join(storageRoot, "trees", receipt.objectId)
      || receipt.projectRelative !== prepared.ancestor.projectRelative
      || receipt.projectRoot !== semanticRoot(
        receipt.objectRoot,
        receipt.projectRelative,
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
      throw new Error(
        `Privileged auxiliary source ${prepared.semanticPath} changed binding`,
      );
    }
    const inspected = await this.helper.inspect(receipt.objectRoot, signal);
    if (
      !inspected.readOnly
      || stableJson(inspected) !== stableJson(receipt.snapshot)
    ) {
      throw new Error(
        `Privileged auxiliary source ${prepared.semanticPath} changed authority`,
      );
    }
    await assertExactDirectory(
      receipt.projectRoot,
      `auxiliary source ${prepared.semanticPath}`,
    );
  }
}

function assertSettledSourceSnapshot(
  created: BtrfsSubvolumeInspection,
  settled: BtrfsSubvolumeInspection,
  label: string,
): void {
  if (
    BigInt(settled.generation) < BigInt(created.generation)
    || stableJson(settled) !== stableJson({
      ...created,
      generation: settled.generation,
    })
  ) {
    throw new Error(
      `Privileged ${label} source changed while synchronizing Q`,
    );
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
    "auxiliaryRoots",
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
    "quotas",
    "receiptHash",
    "runId",
    "snapshot",
    "snapshotIoctlErrno",
    "storagePolicyHash",
    "storeAuthority",
    "storeRoot",
  ];
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-privileged-source-snapshot"
    || value.formatVersion !== 3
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
    || value.storagePolicyHash !== WORKFLOW_STORAGE_POLICY_HASH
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
    auxiliaryRoots: normalizeAuxiliarySourceRoots(value.auxiliaryRoots),
    storagePolicyHash: value.storagePolicyHash,
    quotas: normalizeQuotaReceipts(value.quotas),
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

function normalizeQuotaReceipts(
  input: unknown,
): WorkflowPrivilegedQuotaReceipt[] {
  if (!Array.isArray(input) || input.length > 17) {
    throw new TypeError("Privileged quota receipts are invalid");
  }
  let previous: string | undefined;
  return input.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new TypeError("Privileged quota receipt is invalid");
    }
    const value = entry as Record<string, unknown>;
    const keys = [
      "exclusiveBytes",
      "filesystemUuid",
      "maximumExclusiveBytes",
      "metadataUuid",
      "qgroupId",
      "receiptHash",
      "referencedBytes",
      "relation",
      "reserve",
      "statusFlags",
      "storeRoot",
      "synced",
    ];
    if (
      Object.keys(value).sort().join(",") !== keys.sort().join(",")
      || ![
        value.filesystemUuid,
        value.metadataUuid,
      ].every(item => typeof item === "string" && UUID.test(item))
      || ![
        value.qgroupId,
        value.statusFlags,
        value.referencedBytes,
        value.exclusiveBytes,
        value.maximumExclusiveBytes,
      ].every(item =>
        typeof item === "string" && UNSIGNED.test(item))
      || value.maximumExclusiveBytes !== String(
        WORKFLOW_STORAGE_POLICY.qgroup
          .maximumExclusiveBytesPerRunAndFilesystem,
      )
      || typeof value.relation !== "boolean"
      || value.synced !== true
      || typeof value.receiptHash !== "string"
      || !HASH.test(value.receiptHash)
    ) {
      throw new TypeError("Privileged quota receipt changed shape");
    }
    const filesystemUuid = value.filesystemUuid as string;
    if (
      previous !== undefined
      && previous.localeCompare(filesystemUuid) >= 0
    ) {
      throw new TypeError("Privileged quota receipts are not canonical");
    }
    previous = filesystemUuid;
    const body = {
      qgroupId: value.qgroupId as string,
      statusFlags: value.statusFlags as string,
      referencedBytes: value.referencedBytes as string,
      exclusiveBytes: value.exclusiveBytes as string,
      maximumExclusiveBytes: value.maximumExclusiveBytes as string,
      relation: value.relation,
      synced: true as const,
      filesystemUuid,
      metadataUuid: value.metadataUuid as string,
      storeRoot: exactAbsolute(value.storeRoot, "quota store root"),
      reserve: quotaReserve(value.reserve),
    };
    if (stableHash({
      format: "pi-workflow-run-quota-receipt",
      policyHash: WORKFLOW_STORAGE_POLICY_HASH,
      ...body,
    }) !== value.receiptHash) {
      throw new TypeError("Privileged quota receipt hash changed");
    }
    return {
      ...body,
      receiptHash: value.receiptHash,
    } as WorkflowPrivilegedQuotaReceipt;
  });
}

function quotaForFilesystem(
  quotas: readonly WorkflowPrivilegedQuotaReceipt[],
  filesystemUuid: string,
): WorkflowPrivilegedQuotaReceipt | undefined {
  return quotas.find(quota => quota.filesystemUuid === filesystemUuid);
}

function quotaReserve(input: unknown): {
  capacityBytes: string;
  availableBytes: string;
  requiredBytes: string;
} {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Privileged quota reserve is invalid");
  }
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",")
      !== "availableBytes,capacityBytes,requiredBytes"
    || ![
      value.capacityBytes,
      value.availableBytes,
      value.requiredBytes,
    ].every(item => typeof item === "string" && UNSIGNED.test(item))
    || BigInt(value.availableBytes as string)
      > BigInt(value.capacityBytes as string)
    || value.requiredBytes !== String(
      WORKFLOW_STORAGE_POLICY.filesystem.admissionReserveBytes,
    )
  ) {
    throw new TypeError("Privileged quota reserve changed authority");
  }
  return value as {
    capacityBytes: string;
    availableBytes: string;
    requiredBytes: string;
  };
}

function normalizeAuxiliarySourceRoots(
  input: unknown,
): WorkflowPrivilegedAuxiliarySourceSnapshot[] {
  if (!Array.isArray(input) || input.length > 16) {
    throw new TypeError("Privileged auxiliary source roots are invalid");
  }
  let previous: string | undefined;
  return input.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new TypeError("Privileged auxiliary source root is invalid");
    }
    const value = entry as Record<string, unknown>;
    const keys = [
      "ancestorAuthority",
      "ancestorRoot",
      "objectId",
      "objectRoot",
      "projectRelative",
      "projectRoot",
      "rootHash",
      "semanticPath",
      "snapshot",
      "snapshotIoctlErrno",
      "storageRoot",
      "storeAuthority",
      "storeRoot",
    ];
    if (
      Object.keys(value).sort().join(",") !== keys.sort().join(",")
      || typeof value.objectId !== "string"
      || !OBJECT_ID.test(value.objectId)
      || typeof value.snapshotIoctlErrno !== "number"
      || !Number.isSafeInteger(value.snapshotIoctlErrno)
      || value.snapshotIoctlErrno < 0
      || typeof value.rootHash !== "string"
      || !HASH.test(value.rootHash)
    ) {
      throw new TypeError("Privileged auxiliary source root changed shape");
    }
    const semanticPath = exactRelative(
      value.semanticPath,
      "auxiliary semantic path",
    );
    if (
      semanticPath === "."
      || (previous !== undefined
        && Buffer.compare(Buffer.from(previous), Buffer.from(semanticPath))
          >= 0)
    ) {
      throw new TypeError(
        "Privileged auxiliary source roots are not canonical",
      );
    }
    previous = semanticPath;
    const body = {
      semanticPath,
      objectId: value.objectId,
      objectRoot: exactAbsolute(value.objectRoot, "auxiliary object root"),
      projectRoot: exactAbsolute(
        value.projectRoot,
        "auxiliary project root",
      ),
      projectRelative: exactRelative(
        value.projectRelative,
        "auxiliary project prefix",
      ),
      ancestorRoot: exactAbsolute(
        value.ancestorRoot,
        "auxiliary ancestor root",
      ),
      ancestorAuthority: physicalAuthority(
        value.ancestorAuthority,
        "auxiliary ancestor authority",
      ),
      storeRoot: exactAbsolute(value.storeRoot, "auxiliary store root"),
      storeAuthority: physicalAuthority(
        value.storeAuthority,
        "auxiliary store authority",
      ),
      storageRoot: exactAbsolute(
        value.storageRoot,
        "auxiliary storage root",
      ),
      snapshot: inspection(value.snapshot),
      snapshotIoctlErrno: value.snapshotIoctlErrno,
    };
    if (stableHash(body) !== value.rootHash) {
      throw new TypeError("Privileged auxiliary source root hash changed");
    }
    return {
      ...body,
      rootHash: value.rootHash,
    } as WorkflowPrivilegedAuxiliarySourceSnapshot;
  });
}

function sourceObjectId(runId: string): string {
  return `obj_${stableHash({
    format: "pi-workflow-ancestor-source-object",
    runId,
  }).slice(7, 39)}`;
}

function auxiliaryStorageRoot(
  storeRoot: string,
  runId: string,
  semanticPath: string,
): string {
  return path.join(
    storeRoot,
    "runs",
    runId,
    "auxiliary",
    stableHash({
      format: "pi-workflow-auxiliary-storage-root",
      semanticPath,
    }).slice(7, 39),
  );
}

async function ensureRootDirectory(
  directory: string,
  mode = 0o700,
): Promise<void> {
  let created = true;
  await fs.promises.mkdir(directory, { mode }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    created = false;
  });
  await fs.promises.chmod(directory, mode);
  const status = await fs.promises.lstat(directory);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || status.uid !== 0
    || status.gid !== 0
    || (status.mode & 0o7777) !== mode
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

async function ensureStorageDirectory(directory: string): Promise<void> {
  let created = true;
  await fs.promises.mkdir(directory, { mode: 0o700 }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    created = false;
  });
  await fs.promises.chown(directory, 1_000, 1_000);
  await fs.promises.chmod(directory, 0o700);
  const status = await fs.promises.lstat(directory);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || status.uid !== 1_000
    || status.gid !== 1_000
    || (status.mode & 0o7777) !== 0o700
  ) {
    throw new Error(`Unsafe semantic receipt directory ${directory}`);
  }
  if (created) {
    const parent = await fs.promises.open(path.dirname(directory), "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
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
    || (status.mode & 0o022) !== 0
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
  const handle = await fs.promises.open(target, "wx", 0o644);
  try {
    await handle.chmod(0o644);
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
