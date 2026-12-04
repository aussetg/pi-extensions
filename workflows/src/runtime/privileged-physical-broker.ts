import fs from "node:fs";
import {
  withOrdinaryAdmissionObjects,
  publishOrdinaryAdmissionLaunch,
  publishOrdinaryAdmissionWorkspace,
  type OrdinaryAdmissionStage,
} from "./ordinary-admission-objects.js";
import path from "node:path";
import {
  assertExactWorkflowRunId,
} from "./privileged-launch-contract.js";
import { BtrfsNativeHelper, btrfsPhysicalAuthority, type BtrfsSubvolumeInspection } from "../workspaces/btrfs-native.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import type {
  WorkflowProjectBindingRecord,
} from "../persistence/run-database-types.js";
import type {
  WorkflowRunDatabase,
} from "../persistence/run-database.js";
import { assertWorkflowStorageReserve, WORKFLOW_STORAGE_POLICY_HASH } from "../workspaces/storage-policy.js";
import {
  WorkflowPrivilegedPhysicalClient,
  type WorkflowBtrfsQuotaObservation,
} from "./privileged-physical-client.js";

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
  private readonly releaseRoot: string;
  private physical?: Promise<WorkflowPrivilegedPhysicalClient>;

  constructor(releaseRoot: string) {
    this.releaseRoot = path.resolve(releaseRoot);
  }

  async admitOrdinaryRunStorage(input: {
    runId: string;
    runDirectory: string;
    runDirectoryHandle: fs.promises.FileHandle;
    admissionDirectoryHandle: fs.promises.FileHandle;
    projectBinding: WorkflowProjectBindingRecord;
    database: WorkflowRunDatabase;
    now?: () => Date;
    signal?: AbortSignal;
    onStage?: (stage: OrdinaryAdmissionStage) => void;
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
      || input.database.listRunStorageQuotaMembers().length
        > (currentRun.capabilities.includes("read-project") ? 2 : 1)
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
    const runStatus = await input.runDirectoryHandle.stat();
    const linkedRun = await fs.promises.lstat(input.runDirectory);
    if (path.basename(input.runDirectory) !== input.runId || linkedRun.isSymbolicLink()
      || runStatus.dev !== linkedRun.dev || runStatus.ino !== linkedRun.ino) {
      throw new Error("Ordinary admission run descriptor changed identity");
    }
    // Keep the existing project/cwd/Git-pointer validation. These path reads
    // confer no physical effect authority; effects use the held objects below.
    const projectStorage = new (await import(
      "../workspaces/btrfs-project-storage.js"
    )).WorkflowBtrfsProjectStorage(
      input.runDirectory, input.runId, input.database, inspectionHelper,
    );
    await projectStorage.validateBinding(input.projectBinding, input.signal);
    const cwd = path.join(input.projectBinding.canonicalRoot, input.projectBinding.cwdRelative);
    if (!(await fs.promises.lstat(cwd)).isDirectory() || await fs.promises.realpath(cwd) !== cwd) {
      throw new Error("Ordinary admission cwd changed canonical identity");
    }
    return await withOrdinaryAdmissionObjects({
      runDirectory: input.runDirectoryHandle,
      staging: input.admissionDirectoryHandle,
      database: input.database, helper: inspectionHelper,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.onStage ? { onStage: input.onStage } : {}),
    }, async objects => {
      const source = await inspectionHelper.inspect(objects.source, input.signal);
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
        `/proc/self/fd/${objects.trees.fd}`,
        "admission",
      );
      const physical = await (
        this.physical ??= WorkflowPrivilegedPhysicalClient.open(
          this.releaseRoot,
        )
      );
      const initial = await physical.ensureRunQuota({
        root: objects.trees,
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
      const launch = await publishOrdinaryAdmissionLaunch({
        database: input.database, helper, objects,
        now: input.now ?? (() => new Date()),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.onStage ? { onStage: input.onStage } : {}),
      });
      const recordObjectQuota = async (object: typeof launch): Promise<WorkflowPrivilegedQuotaReceipt | undefined> => {
        if (!initial) return undefined;
        const observation = await physical.inspectRunQuotaMember({
          root: objects.trees,
          runId: input.runId,
          filesystemUuid: object.authority.filesystemUuid,
          metadataUuid: object.authority.metadataUuid,
          subvolumeId: object.inspection.subvolumeId,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        if (
          observation.qgroupId !== initial.qgroupId
          || observation.maximumExclusiveBytes
            !== initial.maximumExclusiveBytes
        ) {
          throw new Error(
            "Ordinary workflow object changed quota authority",
          );
        }
        const quotaBody = {
          ...observation,
          filesystemUuid: source.filesystemUuid,
          metadataUuid: source.metadataUuid,
          storeRoot: trees,
          reserve,
        };
        const quota = {
          ...quotaBody,
          receiptHash: stableHash({
            format: "pi-workflow-run-quota-receipt",
            policyHash: WORKFLOW_STORAGE_POLICY_HASH,
            ...quotaBody,
          }),
        };
        const observedAt = (input.now?.() ?? new Date()).toISOString();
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
        input.database.recordRunStorageQuotaMember({
          filesystemUuid: quota.filesystemUuid,
          subvolumeId: object.inspection.subvolumeId,
          subvolumeUuid: object.authority.subvolumeUuid,
          objectPath: projectStorage.objects.objectPath(object),
          authorityHash: stableHash(
            btrfsPhysicalAuthority(object.inspection),
          ),
          assignedAt: observedAt,
        });
        input.database.checkpointForHandoff();
        return quota;
      };
      // Complete Q accounting before issuing a second physical transition.
      let quota = await recordObjectQuota(launch);
      const workspace = await publishOrdinaryAdmissionWorkspace({
        database: input.database, helper, objects,
        now: input.now ?? (() => new Date()),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.onStage ? { onStage: input.onStage } : {}),
      });
      if (workspace) quota = await recordObjectQuota(workspace);
      const objectPath = projectStorage.objects.objectPath(launch);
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
      const finalRun = await fs.promises.lstat(input.runDirectory);
      if (finalRun.isSymbolicLink() || finalRun.dev !== runStatus.dev || finalRun.ino !== runStatus.ino
        || await fs.promises.realpath(input.runDirectory) !== input.runDirectory) {
        throw new Error("Ordinary admission run name changed identity");
      }
      input.database.checkpointForHandoff();
      return {
        ...(quota ? { quota } : {}),
        objectPath,
        object: launch.inspection,
      };
    });
  }
}
