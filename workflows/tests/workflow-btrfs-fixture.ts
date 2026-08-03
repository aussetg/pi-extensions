import {
  type WorkflowRunDatabase,
  workflowHostProjectId,
  type RegisterWorkflowProjectBindingInput,
} from "../src/persistence/run-database.js";
import type {
  WorkflowBtrfsPhysicalAuthorityRecord,
  WorkflowSubvolumeActionOwnerKind,
  WorkflowSubvolumeObjectRecord,
  WorkflowSubvolumeObjectRole,
} from "../src/persistence/run-database-types.js";
import { stableHash } from "../src/utils/hashes.js";
import {
  BtrfsNativeHelper,
  BtrfsNativeHelperError,
} from "../src/workspaces/btrfs-native.js";

const FILESYSTEM_UUID = "11111111-1111-4111-8111-111111111111";
const METADATA_UUID = "22222222-2222-4222-8222-222222222222";

export function workflowTestProjectBinding(
  runId: string,
  admittedAt: string,
  root = `/tmp/pi-workflow-tests/${runId}`,
): RegisterWorkflowProjectBindingInput {
  const suffix = stableHash({ runId, root }).slice(7, 39);
  const liveAuthority = {
    format: "pi-workflow-btrfs-physical-authority" as const,
    filesystemUuid: FILESYSTEM_UUID,
    metadataUuid: METADATA_UUID,
    subvolumeUuid: uuidFromHash(stableHash({ runId, root, kind: "live" })),
    parentUuid: "00000000-0000-0000-0000-000000000000",
    receivedUuid: "00000000-0000-0000-0000-000000000000",
    readOnly: false,
  };
  return {
    runId,
    projectId: workflowHostProjectId({
      canonicalRoot: root,
      liveAuthority,
    }),
    canonicalRoot: root,
    cwdRelative: ".",
    liveAuthority,
    storageFilesystemUuid: FILESYSTEM_UUID,
    storageMetadataUuid: METADATA_UUID,
    bootstrapFormat: "pi-workflow-btrfs-project",
    launchActionId: `subvol_action_${suffix}`,
    launchObjectId: `obj_${suffix}`,
    admittedAt,
  };
}

export function publishWorkflowTestLaunch(
  database: WorkflowRunDatabase,
): WorkflowSubvolumeObjectRecord {
  const binding = database.readProjectBinding();
  if (!binding) throw new Error("Test project binding is unavailable");
  return publishWorkflowTestObject(database, {
    actionId: binding.launchActionId,
    objectId: binding.launchObjectId,
    sourceAuthority: binding.liveAuthority,
    role: "launch",
    readOnly: true,
    ownerKind: "launch",
    ownerId: binding.runId,
    at: binding.admittedAt,
  });
}

export function workflowTestWorkspacePlan(
  database: WorkflowRunDatabase,
  label: string,
) {
  const launch = database.readSubvolumeObject(
    database.readProjectBinding()!.launchObjectId,
  ) ?? publishWorkflowTestLaunch(database);
  const suffix = stableHash({ label, runId: database.readRun().runId })
    .slice(7, 39);
  return {
    baseObjectId: launch.objectId,
    baseLineageHash: stableHash({ label, kind: "base-lineage" }),
    inheritedMutationHead: stableHash({ label, kind: "mutation-head" }),
    initialActionId: `subvol_action_${
      stableHash({ suffix, kind: "workspace-action" }).slice(7, 39)
    }`,
    initialObjectId: `obj_${
      stableHash({ suffix, kind: "workspace-object" }).slice(7, 39)
    }`,
  };
}

export function publishWorkflowTestPreApply(
  database: WorkflowRunDatabase,
  operationId: string,
): WorkflowSubvolumeObjectRecord {
  const binding = database.readProjectBinding();
  if (!binding) throw new Error("Test project binding is unavailable");
  const suffix = stableHash({
    runId: binding.runId,
    operationId,
    kind: "pre-apply",
  }).slice(7, 39);
  return publishWorkflowTestObject(database, {
    actionId: `subvol_action_${suffix}`,
    objectId: `obj_${suffix}`,
    sourceAuthority: binding.liveAuthority,
    role: "pre-apply",
    readOnly: true,
    ownerKind: "apply",
    ownerId: operationId,
    at: binding.admittedAt,
  });
}

export function publishWorkflowTestObject(
  database: WorkflowRunDatabase,
  input: {
    actionId: string;
    objectId: string;
    sourceAuthority: WorkflowBtrfsPhysicalAuthorityRecord;
    sourceObjectId?: string;
    role: WorkflowSubvolumeObjectRole;
    readOnly: boolean;
    ownerKind: WorkflowSubvolumeActionOwnerKind;
    ownerId: string;
    at: string;
  },
): WorkflowSubvolumeObjectRecord {
  const runId = database.readRun().runId;
  database.beginSubvolumeSnapshotAction({
    actionId: input.actionId,
    runId,
    objectId: input.objectId,
    ...(input.sourceObjectId
      ? { sourceObjectId: input.sourceObjectId }
      : {}),
    sourceAuthority: input.sourceAuthority,
    targetRole: input.role,
    targetLifecycle: input.role === "workspace" ? "active" : "retained",
    targetName: input.objectId,
    requestedReadOnly: input.readOnly,
    ownerKind: input.ownerKind,
    ownerId: input.ownerId,
    intentAt: input.at,
  });
  const subvolumeUuid = uuidFromHash(stableHash({
    runId,
    objectId: input.objectId,
  }));
  return database.commitSubvolumeSnapshotAction({
    actionId: input.actionId,
    snapshotIoctlErrno: 0,
    inspection: {
      format: "pi-workflow-btrfs-inspection",
      filesystemUuid: input.sourceAuthority.filesystemUuid,
      metadataUuid: input.sourceAuthority.metadataUuid,
      subvolumeId: String(
        Number.parseInt(stableHash(input.objectId).slice(7, 15), 16),
      ),
      subvolumeUuid,
      parentUuid: input.sourceAuthority.subvolumeUuid,
      receivedUuid: "00000000-0000-0000-0000-000000000000",
      generation: "1",
      changeTransaction: "1",
      creationTransaction: "1",
      rootItemFlags: input.readOnly ? "1" : "0",
      readOnly: input.readOnly,
    },
    committedAt: input.at,
  });
}

function uuidFromHash(hash: string): string {
  const value = hash.slice(7, 39);
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-4${
    value.slice(13, 16)
  }-8${value.slice(17, 20)}-${value.slice(20, 32)}`;
}
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export function createWorkflowTestSubvolume(target: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  execFileSync("/usr/bin/btrfs", ["subvolume", "create", target], {
    stdio: "ignore",
  });
}

export async function removeWorkflowTestTree(root: string): Promise<void> {
  const helper = new BtrfsNativeHelper();
  await removeEntry(path.resolve(root), helper);
}

async function removeEntry(
  target: string,
  helper: BtrfsNativeHelper,
): Promise<void> {
  let status: fs.Stats;
  try {
    status = await fs.promises.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!status.isDirectory() || status.isSymbolicLink()) {
    await fs.promises.unlink(target);
    return;
  }
  try {
    const inspected = await helper.inspect(target);
    if (inspected.readOnly) {
      execFileSync(
        "/usr/bin/btrfs",
        ["property", "set", "-ts", target, "ro", "false"],
        { stdio: "ignore" },
      );
    }
  } catch (error) {
    if (!(error instanceof BtrfsNativeHelperError)
      || error.errno !== 22) {
      throw error;
    }
  }
  await fs.promises.chmod(target, status.mode | 0o700);
  for (const entry of await fs.promises.readdir(target)) {
    await removeEntry(path.join(target, entry), helper);
  }
  await fs.promises.rmdir(target);
}
