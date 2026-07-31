import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BtrfsNativeHelper,
  BtrfsNativeHelperError,
  ZERO_BTRFS_UUID,
  btrfsPhysicalAuthority,
  btrfsPhysicalAuthorityHash,
} from "../src/workspaces/btrfs-native.js";
import {
  WorkflowBtrfsObjectStore,
  mintWorkflowSubvolumeActionId,
  mintWorkflowSubvolumeObjectId,
  type WorkflowSubvolumeObjectCatalog,
} from "../src/workspaces/btrfs-object-store.js";
import {
  workflowHostProjectId,
  workflowProjectBindingHash,
  workflowSubvolumeObjectBindingHash,
  type BeginWorkflowSubvolumeSnapshotActionInput,
  type CommitWorkflowSubvolumeSnapshotActionInput,
  type RegisterWorkflowProjectBindingInput,
} from "../src/persistence/run-database.js";
import type {
  WorkflowProjectBindingRecord,
  WorkflowSubvolumeActionRecord,
  WorkflowSubvolumeObjectRecord,
} from "../src/persistence/run-database-types.js";
import type { JsonObject } from "../src/types.js";
import { stableHash } from "../src/utils/hashes.js";
import {
  createWorkflowProjectBindingInput,
  inspectWorkflowBtrfsProject,
  WorkflowBtrfsProjectStorage,
  type WorkflowBtrfsProjectCatalog,
} from "../src/workspaces/btrfs-project-storage.js";
import { projectRoot } from "../src/persistence/paths.js";

const execute = promisify(execFile);
const helper = new BtrfsNativeHelper();
let root = "";
let source = "";
let trees = "";
let project = "";
let gitDir = "";
const subvolumes: string[] = [];

describe("native Btrfs authority helper", () => {
  beforeAll(async () => {
    const cache = path.join(os.homedir(), ".cache");
    await fs.promises.mkdir(cache, { recursive: true, mode: 0o700 });
    root = await fs.promises.mkdtemp(path.join(cache, "pi-btrfs-native-test-"));
    trees = path.join(root, "trees");
    source = path.join(root, "source");
    await fs.promises.mkdir(trees, { mode: 0o700 });
    await btrfs("subvolume", "create", source);
    subvolumes.push(source);
    await fs.promises.writeFile(path.join(source, "value"), "source\n");
    project = path.join(root, "project");
    gitDir = path.join(root, "repository.git");
    await fs.promises.mkdir(gitDir);
    await btrfs("subvolume", "create", project);
    subvolumes.push(project);
    await fs.promises.mkdir(path.join(project, "src"));
    await fs.promises.writeFile(path.join(project, "src", "value"), "project\n");
    await fs.promises.writeFile(path.join(project, ".git"), `gitdir: ${gitDir}\n`);
  });

  afterAll(async () => {
    for (const subvolume of [...subvolumes].reverse()) {
      await btrfs("property", "set", "-ts", subvolume, "ro", "false")
        .catch(() => undefined);
      await fs.promises.rm(subvolume, { recursive: true, force: true })
        .catch(() => undefined);
    }
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it("inspects exact roots and derives bounded physical authority", async () => {
    const inspected = await helper.inspect(source);
    const authority = btrfsPhysicalAuthority(inspected);

    expect(inspected).toMatchObject({
      format: "pi-workflow-btrfs-inspection-v1",
      parentUuid: ZERO_BTRFS_UUID,
      receivedUuid: ZERO_BTRFS_UUID,
      readOnly: false,
    });
    expect(authority).toEqual({
      format: "pi-workflow-btrfs-physical-authority-v1",
      filesystemUuid: inspected.filesystemUuid,
      metadataUuid: inspected.metadataUuid,
      subvolumeUuid: inspected.subvolumeUuid,
      parentUuid: ZERO_BTRFS_UUID,
      receivedUuid: ZERO_BTRFS_UUID,
      readOnly: false,
    });
    expect(btrfsPhysicalAuthorityHash(authority)).toMatch(/^sha256:[a-f0-9]{64}$/u);

    await expect(helper.inspect(trees)).rejects.toMatchObject({
      name: "BtrfsNativeHelperError",
      operation: "inspect",
      errno: 22,
    } satisfies Partial<BtrfsNativeHelperError>);
  });

  it("creates and recovers exact read-only and writable snapshots", async () => {
    const expectedSource = await helper.inspect(source);
    const readOnlyName = "obj_00000000000000000000000000000001";
    const readOnlyPath = path.join(trees, readOnlyName);
    const readOnly = await helper.snapshot({
      sourcePath: source,
      parentPath: trees,
      name: readOnlyName,
      readOnly: true,
      expectedSource,
    });
    subvolumes.push(readOnlyPath);

    expect(readOnly).toMatchObject({
      filesystemUuid: expectedSource.filesystemUuid,
      metadataUuid: expectedSource.metadataUuid,
      parentUuid: expectedSource.subvolumeUuid,
      receivedUuid: ZERO_BTRFS_UUID,
      readOnly: true,
      snapshotIoctlErrno: 0,
    });
    expect(readOnly.subvolumeUuid).not.toBe(expectedSource.subvolumeUuid);

    const recovered = await helper.snapshot({
      sourcePath: source,
      parentPath: trees,
      name: readOnlyName,
      readOnly: true,
      expectedSource,
    });
    expect(recovered.subvolumeUuid).toBe(readOnly.subvolumeUuid);
    expect(recovered.snapshotIoctlErrno).toBe(17);

    const writableName = "obj_00000000000000000000000000000002";
    const writablePath = path.join(trees, writableName);
    const writable = await helper.snapshot({
      sourcePath: readOnlyPath,
      parentPath: trees,
      name: writableName,
      readOnly: false,
      expectedSource: readOnly,
    });
    subvolumes.push(writablePath);
    expect(writable).toMatchObject({
      parentUuid: readOnly.subvolumeUuid,
      receivedUuid: ZERO_BTRFS_UUID,
      readOnly: false,
    });

    await helper.sync(writablePath);
  });

  it("publishes names atomically beneath exact writable authority", async () => {
    const authority = btrfsPhysicalAuthority(await helper.inspect(source));
    const parent = path.join(source, "publication");
    await fs.promises.mkdir(parent);
    await Promise.all([
      fs.promises.writeFile(path.join(parent, "stage"), "new\n"),
      fs.promises.writeFile(path.join(parent, "target"), "old\n"),
    ]);

    await helper.renameWithinSubvolume({
      rootPath: source,
      expectedRoot: authority,
      parentRelative: "publication",
      fromName: "stage",
      toName: "target",
      mode: "exchange",
    });
    await expect(fs.promises.readFile(path.join(parent, "target"), "utf8"))
      .resolves.toBe("new\n");
    await expect(fs.promises.readFile(path.join(parent, "stage"), "utf8"))
      .resolves.toBe("old\n");

    await fs.promises.writeFile(path.join(parent, "fresh"), "fresh\n");
    await expect(helper.renameWithinSubvolume({
      rootPath: source,
      expectedRoot: authority,
      parentRelative: "publication",
      fromName: "fresh",
      toName: "target",
      mode: "noreplace",
    })).rejects.toMatchObject({
      name: "BtrfsNativeHelperError",
      operation: "rename",
      errno: 17,
    } satisfies Partial<BtrfsNativeHelperError>);
    await fs.promises.unlink(path.join(parent, "target"));
    await helper.renameWithinSubvolume({
      rootPath: source,
      expectedRoot: authority,
      parentRelative: "publication",
      fromName: "fresh",
      toName: "target",
      mode: "noreplace",
    });
    await expect(fs.promises.readFile(path.join(parent, "target"), "utf8"))
      .resolves.toBe("fresh\n");

    await fs.promises.writeFile(path.join(parent, "stale"), "stale\n");
    await expect(helper.renameWithinSubvolume({
      rootPath: source,
      expectedRoot: { ...authority, subvolumeUuid: authority.parentUuid },
      parentRelative: "publication",
      fromName: "stale",
      toName: "target",
      mode: "exchange",
    })).rejects.toMatchObject({
      name: "BtrfsNativeHelperError",
      operation: "rename",
      errno: 116,
    } satisfies Partial<BtrfsNativeHelperError>);

    await fs.promises.symlink("publication", path.join(source, "publication-link"));
    await expect(helper.renameWithinSubvolume({
      rootPath: source,
      expectedRoot: authority,
      parentRelative: "publication-link",
      fromName: "stale",
      toName: "target",
      mode: "exchange",
    })).rejects.toMatchObject({
      name: "BtrfsNativeHelperError",
      operation: "rename",
    } satisfies Partial<BtrfsNativeHelperError>);
    await expect(helper.renameWithinSubvolume({
      rootPath: source,
      expectedRoot: authority,
      parentRelative: "../publication",
      fromName: "stale",
      toName: "target",
      mode: "exchange",
    })).rejects.toThrow("Descriptor-relative directory is invalid");
  });

  it("receipts object snapshots and recovers a crash after the kernel effect", async () => {
    const catalog = new MemorySubvolumeCatalog();
    const objectRunDir = path.join(root, "object-run");
    const objectTrees = path.join(objectRunDir, "trees");
    await fs.promises.mkdir(objectTrees, { recursive: true, mode: 0o700 });
    const store = new WorkflowBtrfsObjectStore(
      objectRunDir,
      "flow_btrfs_object_test",
      catalog,
      helper,
      sequenceClock(),
    );
    const sourceAuthority = btrfsPhysicalAuthority(await helper.inspect(source));
    const launchActionId = "subvol_action_00000000000000000000000000000010";
    const launchObjectId = "obj_00000000000000000000000000000010";
    const launchPath = path.join(objectTrees, launchObjectId);

    catalog.failNextCommit = true;
    await expect(store.createSnapshot({
      actionId: launchActionId,
      objectId: launchObjectId,
      source: { kind: "live", path: source, authority: sourceAuthority },
      role: "launch",
      lifecycle: "retained",
      readOnly: true,
      ownerKind: "launch",
      ownerId: "flow_btrfs_object_test",
    })).rejects.toThrow("injected receipt crash");
    subvolumes.push(launchPath);
    expect(catalog.readSubvolumeAction(launchActionId)?.state).toBe("pending");
    expect(catalog.readSubvolumeObject(launchObjectId)).toBeUndefined();

    const launch = await store.recoverSnapshot(launchActionId, {
      liveSourcePath: source,
    });
    expect(launch).toMatchObject({
      role: "launch",
      lifecycle: "retained",
      authority: {
        parentUuid: sourceAuthority.subvolumeUuid,
        readOnly: true,
      },
    });
    expect(catalog.readSubvolumeAction(launchActionId)).toMatchObject({
      state: "committed",
      syscallErrno: 17,
    });
    await expect(store.validateObject(launch)).resolves.toMatchObject({
      subvolumeUuid: launch.authority.subvolumeUuid,
      readOnly: true,
    });

    const workspaceActionId = "subvol_action_00000000000000000000000000000011";
    const workspaceObjectId = "obj_00000000000000000000000000000011";
    const workspacePath = path.join(objectTrees, workspaceObjectId);
    const workspace = await store.createSnapshot({
      actionId: workspaceActionId,
      objectId: workspaceObjectId,
      source: { kind: "object", objectId: launch.objectId },
      role: "workspace",
      lifecycle: "active",
      readOnly: false,
      ownerKind: "workspace-epoch",
      ownerId: "workspace_test:1",
    });
    subvolumes.push(workspacePath);
    expect(workspace).toMatchObject({
      sourceObjectId: launch.objectId,
      authority: {
        parentUuid: launch.authority.subvolumeUuid,
        readOnly: false,
      },
    });
    expect(await store.createSnapshot({
      actionId: workspaceActionId,
      objectId: workspaceObjectId,
      source: { kind: "object", objectId: launch.objectId },
      role: "workspace",
      lifecycle: "active",
      readOnly: false,
      ownerKind: "workspace-epoch",
      ownerId: "workspace_test:1",
    })).toEqual(workspace);
    await expect(store.reconcile()).resolves.toMatchObject({
      objects: [launch, workspace],
      recoveredActionIds: [],
    });

    const unknown = path.join(objectTrees, "obj_99999999999999999999999999999999");
    await btrfs("subvolume", "create", unknown);
    subvolumes.push(unknown);
    await expect(store.reconcile()).rejects.toThrow(
      "Unreceipted Btrfs object obj_99999999999999999999999999999999 is present",
    );

    const absentActionId = "subvol_action_00000000000000000000000000000012";
    const absentObjectId = "obj_00000000000000000000000000000012";
    catalog.beginSubvolumeSnapshotAction({
      actionId: absentActionId,
      runId: "flow_btrfs_object_test",
      objectId: absentObjectId,
      sourceAuthority,
      targetRole: "launch",
      targetLifecycle: "retained",
      targetName: absentObjectId,
      requestedReadOnly: true,
      ownerKind: "launch",
      ownerId: "flow_btrfs_object_test",
      intentAt: new Date().toISOString(),
    });
    await expect(store.recoverSnapshot(absentActionId, {
      liveSourcePath: source,
    })).rejects.toThrow("has no recoverable target");

    expect(mintWorkflowSubvolumeObjectId()).toMatch(/^obj_[a-f0-9]{32}$/u);
    expect(mintWorkflowSubvolumeActionId()).toMatch(/^subvol_action_[a-f0-9]{32}$/u);
  });

  it("admits an exact project binding and publishes its launch object", async () => {
    expect(projectRoot(path.join(project, "src"))).toBe(project);
    const catalog = new MemoryProjectCatalog();
    const runDir = path.join(root, "project-run");
    await fs.promises.mkdir(path.join(runDir, "trees"), {
      recursive: true,
      mode: 0o700,
    });
    const storage = new WorkflowBtrfsProjectStorage(
      runDir,
      "flow_btrfs_project_test",
      catalog,
      helper,
      sequenceClock(),
    );
    const actionId = "subvol_action_00000000000000000000000000000020";
    const objectId = "obj_00000000000000000000000000000020";
    const admission = await inspectWorkflowBtrfsProject(
      project,
      path.join(project, "src"),
      helper,
    );
    catalog.registerProjectBinding(createWorkflowProjectBindingInput({
      runId: "flow_btrfs_project_test",
      admission,
      actionId,
      objectId,
      admittedAt: "2026-07-30T12:00:00.000Z",
    }));
    const launch = await storage.publishLaunch({
      projectRoot: project,
      projectCwd: path.join(project, "src"),
      actionId,
      objectId,
    });
    subvolumes.push(launch.root);

    expect(launch.binding).toMatchObject({
      runId: "flow_btrfs_project_test",
      canonicalRoot: project,
      cwdRelative: "src",
      bootstrapVersion: "pi-workflow-btrfs-project-v1",
      launchActionId: actionId,
      launchObjectId: objectId,
      gitPointer: {
        gitDir,
        hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      },
    });
    expect(launch.launch).toMatchObject({
      objectId,
      role: "launch",
      lifecycle: "retained",
      authority: {
        parentUuid: launch.binding.liveAuthority.subvolumeUuid,
        readOnly: true,
      },
    });
    expect(launch.cwd).toBe(path.join(launch.root, "src"));
    await expect(fs.promises.readFile(
      path.join(launch.cwd, "value"),
      "utf8",
    )).resolves.toBe("project\n");
    expect(await storage.publishLaunch({
      projectRoot: project,
      projectCwd: path.join(project, "src"),
      actionId,
      objectId,
    })).toEqual(launch);
    await expect(storage.reconcile()).resolves.toEqual(launch);

    const otherGitDir = path.join(root, "other.git");
    await fs.promises.mkdir(otherGitDir);
    await fs.promises.writeFile(
      path.join(project, ".git"),
      `gitdir: ${otherGitDir}\n`,
    );
    await expect(storage.reconcile()).rejects.toThrow(
      "Btrfs project binding changed authority",
    );
    await fs.promises.writeFile(path.join(project, ".git"), `gitdir: ${gitDir}\n`);
  });

  it("detects nested subvolume authority without walking ordinary files", async () => {
    expect(await helper.children(source)).toEqual({
      hasChildren: false,
      visibleCount: 0,
    });

    const hiddenParent = path.join(source, "hidden");
    const nestedParent = path.join(hiddenParent, "deep");
    const nested = path.join(nestedParent, "nested");
    await fs.promises.mkdir(nestedParent, { recursive: true });
    await btrfs("subvolume", "create", nested);
    subvolumes.push(nested);
    await fs.promises.chmod(hiddenParent, 0o000);
    try {
      await expect(helper.children(source)).resolves.toMatchObject({
        hasChildren: true,
        visibleCount: 1,
        firstSubvolumeId: expect.stringMatching(/^[1-9][0-9]*$/u),
        firstDirectoryId: expect.stringMatching(/^[1-9][0-9]*$/u),
      });
    } finally {
      await fs.promises.chmod(hiddenParent, 0o700);
    }
  });
});

async function btrfs(...argv: string[]): Promise<void> {
  await execute("/usr/bin/btrfs", argv, {
    env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
  });
}

class MemorySubvolumeCatalog implements WorkflowSubvolumeObjectCatalog {
  readonly actions = new Map<string, WorkflowSubvolumeActionRecord>();
  readonly objects = new Map<string, WorkflowSubvolumeObjectRecord>();
  failNextCommit = false;

  readSubvolumeAction(actionId: string): WorkflowSubvolumeActionRecord | undefined {
    return this.actions.get(actionId);
  }

  readSubvolumeObject(objectId: string): WorkflowSubvolumeObjectRecord | undefined {
    return this.objects.get(objectId);
  }

  listSubvolumeActions(): WorkflowSubvolumeActionRecord[] {
    return [...this.actions.values()];
  }

  listSubvolumeObjects(): WorkflowSubvolumeObjectRecord[] {
    return [...this.objects.values()];
  }

  beginSubvolumeSnapshotAction(
    input: BeginWorkflowSubvolumeSnapshotActionInput,
  ): WorkflowSubvolumeActionRecord {
    const existing = this.actions.get(input.actionId);
    if (existing) return existing;
    const action: WorkflowSubvolumeActionRecord = {
      actionId: input.actionId,
      runId: input.runId,
      objectId: input.objectId,
      kind: "snapshot",
      state: "pending",
      ...(input.sourceObjectId ? { sourceObjectId: input.sourceObjectId } : {}),
      sourceAuthority: structuredClone(input.sourceAuthority),
      sourceAuthorityHash: stableHash(input.sourceAuthority),
      targetRole: input.targetRole,
      targetLifecycle: input.targetLifecycle,
      targetName: input.targetName,
      requestedReadOnly: input.requestedReadOnly,
      ownerKind: input.ownerKind,
      ownerId: input.ownerId,
      intentAt: input.intentAt,
    };
    this.actions.set(action.actionId, action);
    return action;
  }

  commitSubvolumeSnapshotAction(
    input: CommitWorkflowSubvolumeSnapshotActionInput,
  ): WorkflowSubvolumeObjectRecord {
    if (this.failNextCommit) {
      this.failNextCommit = false;
      throw new Error("injected receipt crash");
    }
    const action = this.actions.get(input.actionId)!;
    const existing = this.objects.get(action.objectId);
    if (existing) return existing;
    const authority = {
      format: "pi-workflow-btrfs-physical-authority-v1" as const,
      filesystemUuid: input.inspection.filesystemUuid,
      metadataUuid: input.inspection.metadataUuid,
      subvolumeUuid: input.inspection.subvolumeUuid,
      parentUuid: input.inspection.parentUuid,
      receivedUuid: input.inspection.receivedUuid,
      readOnly: input.inspection.readOnly,
    };
    const authorityHash = stableHash(authority);
    const bindingHash = workflowSubvolumeObjectBindingHash({
      runId: action.runId,
      objectId: action.objectId,
      role: action.targetRole,
      creationActionId: action.actionId,
      ...(action.sourceObjectId ? { sourceObjectId: action.sourceObjectId } : {}),
      authorityHash,
      storageName: action.targetName,
    });
    const object: WorkflowSubvolumeObjectRecord = {
      objectId: action.objectId,
      runId: action.runId,
      role: action.targetRole,
      lifecycle: action.targetLifecycle,
      creationActionId: action.actionId,
      ...(action.sourceObjectId ? { sourceObjectId: action.sourceObjectId } : {}),
      authority,
      authorityHash,
      bindingHash,
      storageName: action.targetName,
      inspection: structuredClone(input.inspection),
      createdAt: input.committedAt,
    };
    this.objects.set(object.objectId, object);
    this.actions.set(action.actionId, {
      ...action,
      state: "committed",
      syscallErrno: input.snapshotIoctlErrno,
      committedAt: input.committedAt,
    });
    return object;
  }

  quarantineSubvolumeAction(input: {
    actionId: string;
    failure: JsonObject;
    at: string;
  }): WorkflowSubvolumeActionRecord {
    const action = this.actions.get(input.actionId)!;
    const quarantined: WorkflowSubvolumeActionRecord = {
      ...action,
      state: "quarantined",
      failure: structuredClone(input.failure),
      quarantinedAt: input.at,
    };
    this.actions.set(action.actionId, quarantined);
    return quarantined;
  }
}

class MemoryProjectCatalog
  extends MemorySubvolumeCatalog
  implements WorkflowBtrfsProjectCatalog {
  private project?: WorkflowProjectBindingRecord;

  readProjectBinding(): WorkflowProjectBindingRecord | undefined {
    return this.project;
  }

  registerProjectBinding(
    input: RegisterWorkflowProjectBindingInput,
  ): WorkflowProjectBindingRecord {
    const liveAuthorityHash = stableHash(input.liveAuthority);
    const bindingHash = workflowProjectBindingHash({
      runId: input.runId,
      projectId: input.projectId,
      canonicalRoot: input.canonicalRoot,
      cwdRelative: input.cwdRelative,
      liveAuthorityHash,
      ...(input.gitPointer ? { gitPointer: input.gitPointer } : {}),
      storageFilesystemUuid: input.storageFilesystemUuid,
      storageMetadataUuid: input.storageMetadataUuid,
      bootstrapVersion: input.bootstrapVersion,
      launchActionId: input.launchActionId,
      launchObjectId: input.launchObjectId,
    });
    if (this.project) {
      if (this.project.bindingHash !== bindingHash) {
        throw new Error("project binding changed identity");
      }
      return this.project;
    }
    if (input.projectId !== workflowHostProjectId({
      canonicalRoot: input.canonicalRoot,
      liveAuthority: input.liveAuthority,
    })) {
      throw new Error("project id differs");
    }
    this.project = {
      ...structuredClone(input),
      liveAuthorityHash,
      bindingHash,
    };
    return this.project;
  }
}

function sequenceClock(): () => Date {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 6, 30, 12, 0, tick++));
}
