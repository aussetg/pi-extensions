import fs from "node:fs";
import path from "node:path";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import { BtrfsNativeHelper, btrfsPhysicalAuthority } from "../workspaces/btrfs-native.js";
import { stableJson } from "../utils/stable-json.js";
import { sha256 } from "../utils/hashes.js";
import { publishTerminalEvidenceFile } from "./terminal-evidence-files.js";
import { assertWorkflowStorageReserve } from "../workspaces/storage-policy.js";
import { lockDirectory } from "./directory-lease.js";
import { deriveWorkflowRootWorkspaceIdentity } from "../workspaces/root-workspace.js";
import { DIR, READ, fd } from "./held.js";
import { STORAGE_UID } from "./identities.js";

const identity = (st: fs.Stats) => ({ device: st.dev, inode: st.ino });
// Claimed trees: only root adds, renames or removes objects; the storage user
// (the ordinary coordinator) may read its launch object through them.
const claimedTrees = (st: fs.Stats) => st.uid === 0 && st.gid === STORAGE_UID && (st.mode & 0o7777) === 0o750;

// Admission permits Q and, for read-project runs, W. Three names reject
// everything else without materializing an ordinary-controlled directory.
async function treeNames(trees: fs.promises.FileHandle): Promise<string[]> {
  const directory = await fs.promises.opendir(fd(trees), { bufferSize: 3 });
  try {
    const names: string[] = [];
    for (let count = 0; count < 3; count++) {
      const entry = await directory.read();
      if (!entry) break;
      names.push(entry.name);
    }
    return names;
  } finally { await directory.close(); }
}
export type OrdinaryAdmissionStage =
  | "objects-intent" | "trees-claimed" | "snapshot-intent" | "snapshot-created" | "snapshot-recorded"
  | "workspace-intent" | "workspace-created" | "workspace-recorded";
export interface OrdinaryAdmissionObjects {
  source: fs.promises.FileHandle;
  trees: fs.promises.FileHandle;
}

/**
 * Only the root admission owner calls this function, with its held run and
 * private staging directories. No caller-provided pathname becomes a quota
 * or snapshot destination. The intent survives failure and exact queued retry.
 */
export async function withOrdinaryAdmissionObjects<T>(
  input: {
    runDirectory: fs.promises.FileHandle;
    staging: fs.promises.FileHandle;
    database: WorkflowRunDatabase;
    helper: BtrfsNativeHelper;
    signal?: AbortSignal;
    onStage?: (stage: OrdinaryAdmissionStage) => void;
  },
  operation: (objects: OrdinaryAdmissionObjects) => Promise<T>,
): Promise<T> {
  if (process.geteuid?.() !== 0) throw new Error("Ordinary object custody requires root");
  const run = input.database.readRun();
  const binding = input.database.readProjectBinding();
  if (!binding || binding.runId !== run.runId || run.status !== "queued"
    || run.projectBindingHash !== binding.bindingHash) {
    throw new Error("Ordinary object custody changed queued run authority");
  }
  const runStatus = await input.runDirectory.stat();
  for (const handle of [input.runDirectory, input.staging]) {
    const st = await handle.stat();
    if (!st.isDirectory() || st.uid !== 0 || st.gid !== 0 || (st.mode & 0o7777) !== 0o700) {
      throw new Error("Ordinary object custody lacks a private root directory");
    }
  }
  const privateDatabase = await fs.promises.lstat(path.join(fd(input.staging), "run.sqlite"));
  const openedDatabasePath = await fs.promises.lstat(input.database.databasePath);
  if (!privateDatabase.isFile() || privateDatabase.nlink !== 1
    || privateDatabase.uid !== 0 || privateDatabase.gid !== 0 || (privateDatabase.mode & 0o7777) !== 0o600
    || openedDatabasePath.isSymbolicLink()
    || stableJson(identity(privateDatabase)) !== stableJson(identity(openedDatabasePath))) {
    throw new Error("Ordinary admission database is outside private custody");
  }
  let source: fs.promises.FileHandle | undefined;
  let trees: fs.promises.FileHandle | undefined;
  try {
    source = await fs.promises.open(binding.canonicalRoot, DIR);
    const sourceStatus = await source.stat();
    if (sourceStatus.uid !== STORAGE_UID || sourceStatus.gid !== STORAGE_UID
      || stableJson(btrfsPhysicalAuthority(await input.helper.inspect(source, input.signal)))
        !== stableJson(binding.liveAuthority)) {
      throw new Error("Ordinary admission source descriptor changed authority");
    }
    trees = await fs.promises.open(path.join(fd(input.runDirectory), "trees"), DIR);
    await lockDirectory(trees);
    const treeStatus = await trees.stat();
    const intent = {
      format: "pi-workflow-ordinary-object-custody", formatVersion: 1,
      runId: run.runId, bindingHash: binding.bindingHash,
      run: identity(runStatus), source: identity(sourceStatus), trees: identity(treeStatus),
    };
    const target = path.join(fd(input.staging), "objects.json");
    let existing = false;
    try {
      const file = await fs.promises.open(target, READ);
      try {
        const st = await file.stat();
        if (!st.isFile() || st.nlink !== 1 || st.uid !== 0 || st.gid !== 0
          || (st.mode & 0o7777) !== 0o600 || st.size > 16 * 1024) {
          throw new Error("Ordinary object intent changed custody");
        }
        if (await file.readFile("utf8") !== `${stableJson(intent)}\n`) {
          throw new Error("Ordinary object intent changed authority");
        }
        existing = true;
      } finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const fresh = treeStatus.uid === STORAGE_UID && treeStatus.gid === STORAGE_UID && (treeStatus.mode & 0o7777) === 0o700;
    if (!fresh && !(existing && claimedTrees(treeStatus))) {
      throw new Error("Ordinary trees directory changed custody");
    }
    if (!existing) {
      // Imported SQLite is evidence, not root-issued physical permission.
      if (input.database.listSubvolumeActions().length || input.database.listSubvolumeObjects().length
        || input.database.listRunStorageQuotas().length || input.database.listRunStorageQuotaMembers().length
        || (await treeNames(trees)).length) {
        throw new Error("Initial ordinary admission contains unissued physical state");
      }
      const bytes = Buffer.from(`${stableJson(intent)}\n`);
      await publishTerminalEvidenceFile({ target, bytes: bytes.length, hash: sha256(bytes), content: bytes });
    }
    input.onStage?.("objects-intent");
    await trees.chown(0, STORAGE_UID);
    await trees.chmod(0o750);
    await trees.sync();
    input.onStage?.("trees-claimed");
    // After ownership changes, previously opened ordinary directory fds no
    // longer permit entry mutation. Check again before issuing any effect.
    if (!input.database.listSubvolumeActions().length && (await treeNames(trees)).length) {
      throw new Error("Ordinary trees changed before custody was acquired");
    }
    const result = await operation({ source, trees });
    const linked = await fs.promises.lstat(binding.canonicalRoot);
    if (linked.isSymbolicLink() || stableJson(identity(linked)) !== stableJson(identity(sourceStatus))
      || await fs.promises.realpath(binding.canonicalRoot) !== binding.canonicalRoot) {
      throw new Error("Ordinary admission source name changed identity");
    }
    return result;
  } finally {
    // Trees stay claimed after admission: the coordinator reads the launch
    // object, but entry mutation remains root's alone.
    await Promise.all([trees?.close(), source?.close()]);
  }
}

/** One lifecycle verb: publish only the queued run's reserved immutable launch. */
export async function publishOrdinaryAdmissionLaunch(input: {
  database: WorkflowRunDatabase;
  helper: BtrfsNativeHelper;
  objects: OrdinaryAdmissionObjects;
  now: () => Date;
  signal?: AbortSignal;
  onStage?: (stage: OrdinaryAdmissionStage) => void;
}) {
  const { database, helper, objects, signal } = input;
  const binding = database.readProjectBinding();
  const trees = await objects.trees.stat();
  if (process.geteuid?.() !== 0 || database.readRun().status !== "queued"
    || !binding || binding.runId !== database.readRun().runId
    || !claimedTrees(trees)) {
    throw new Error("Ordinary launch requires root-owned queued admission");
  }
  const prior = database.readSubvolumeAction(binding.launchActionId);
  const launch = database.readSubvolumeObject(binding.launchObjectId);
  const workspace = launch && database.readRun().capabilities.includes("read-project")
    ? deriveWorkflowRootWorkspaceIdentity({
        runId: binding.runId, rootScopeId: database.readRun().rootScopeId,
        sourceObjectId: launch.objectId, sourceBindingHash: launch.bindingHash,
      }) : undefined;
  const names = await treeNames(objects.trees);
  if (names.some(name => name !== binding.launchObjectId
    && !(name === workspace?.objectId && database.readSubvolumeAction(workspace.actionId)))
    || (!prior && names.length)) {
    throw new Error("Ordinary launch contains an unissued target");
  }
  if (database.listSubvolumeActions().some(action =>
    action.actionId !== binding.launchActionId && action.actionId !== workspace?.actionId)
    || database.listSubvolumeObjects().some(object =>
      object.objectId !== binding.launchObjectId && object.objectId !== workspace?.objectId)) {
    throw new Error("Ordinary launch contains another lifecycle action");
  }
  const action = database.beginSubvolumeSnapshotAction({
    actionId: binding.launchActionId, runId: binding.runId, objectId: binding.launchObjectId,
    sourceAuthority: binding.liveAuthority, targetRole: "launch", targetLifecycle: "retained",
    targetName: binding.launchObjectId, requestedReadOnly: true,
    ownerKind: "launch", ownerId: binding.runId, intentAt: input.now().toISOString(),
  });
  if (action.state === "quarantined") throw new Error("Ordinary launch action is quarantined");
  database.checkpointForHandoff();
  input.onStage?.("snapshot-intent");
  let inspection;
  let snapshotIoctlErrno: number;
  if (prior) {
    // Preserve the existing recovery rule: a missing interrupted live-source
    // snapshot is not silently recreated from later live contents.
    const target = await fs.promises.open(path.join(fd(objects.trees), binding.launchObjectId), DIR);
    try {
      inspection = await helper.inspect(target, signal);
      if ((await helper.children(target, signal)).hasChildren) throw new Error("Ordinary launch has nested subvolumes");
    } finally { await target.close(); }
    if (prior.state === "committed") {
      if (prior.syscallErrno === undefined) throw new Error("Ordinary launch lost its syscall receipt");
      snapshotIoctlErrno = prior.syscallErrno;
    } else {
      // The held root-owned parent keeps the existing entry in custody.
      // Obtain real EEXIST evidence; an inspection is not a creating ioctl.
      const source = await helper.inspect(objects.source, signal);
      if (stableJson(btrfsPhysicalAuthority(source)) !== stableJson(binding.liveAuthority)) {
        throw new Error("Ordinary launch recovery source changed authority");
      }
      const result = await helper.snapshot({
        sourcePath: objects.source, parentPath: objects.trees, name: binding.launchObjectId,
        readOnly: true, expectedSource: source, ...(signal ? { signal } : {}),
      });
      if (result.snapshotIoctlErrno !== 17) {
        throw new Error("Ordinary launch recovery unexpectedly created a target");
      }
      ({ snapshotIoctlErrno, ...inspection } = result);
    }
  } else {
    const source = await helper.inspect(objects.source, signal);
    if (stableJson(btrfsPhysicalAuthority(source)) !== stableJson(binding.liveAuthority)
      || (await helper.children(objects.source, signal)).hasChildren) {
      throw new Error("Ordinary launch source changed authority");
    }
    await assertWorkflowStorageReserve(fd(objects.trees), "mutation");
    const result = await helper.snapshot({
      sourcePath: objects.source, parentPath: objects.trees, name: binding.launchObjectId,
      readOnly: true, expectedSource: source, ...(signal ? { signal } : {}),
    });
    ({ snapshotIoctlErrno, ...inspection } = result);
    input.onStage?.("snapshot-created");
  }
  const object = database.commitSubvolumeSnapshotAction({
    actionId: binding.launchActionId, inspection, snapshotIoctlErrno,
    committedAt: input.now().toISOString(),
  });
  database.checkpointForHandoff();
  input.onStage?.("snapshot-recorded");
  return object;
}

/** Root issues the one ordinary Q → W edge before coordinator exposure. */
export async function publishOrdinaryAdmissionWorkspace(
  input: Parameters<typeof publishOrdinaryAdmissionLaunch>[0],
) {
  const { database, helper, objects, signal } = input;
  const run = database.readRun();
  const binding = database.readProjectBinding();
  const status = await objects.trees.stat();
  if (process.geteuid?.() !== 0 || run.status !== "queued" || !binding
    || binding.runId !== run.runId || binding.bindingHash !== run.projectBindingHash
    || !claimedTrees(status)) {
    throw new Error("Ordinary workspace requires root-owned queued admission");
  }
  if (!run.capabilities.includes("read-project")) return undefined;
  const launch = database.readSubvolumeObject(binding.launchObjectId);
  if (!launch || launch.role !== "launch" || launch.lifecycle !== "retained"
    || launch.creationActionId !== binding.launchActionId || !launch.authority.readOnly) {
    throw new Error("Ordinary workspace lost admitted Q");
  }
  const identity = deriveWorkflowRootWorkspaceIdentity({
    runId: run.runId, rootScopeId: run.rootScopeId,
    sourceObjectId: launch.objectId, sourceBindingHash: launch.bindingHash,
  });
  const prior = database.readSubvolumeAction(identity.actionId);
  const names = await treeNames(objects.trees);
  if (names.some(name => name !== launch.objectId && name !== identity.objectId)
    || (!prior && names.includes(identity.objectId))) {
    throw new Error("Ordinary workspace contains an unissued target");
  }
  const source = await fs.promises.open(path.join(fd(objects.trees), launch.storageName), DIR);
  try {
    const expectedSource = await helper.inspect(source, signal);
    if (stableJson(expectedSource) !== stableJson(launch.inspection)
      || (await helper.children(source, signal)).hasChildren) {
      throw new Error("Ordinary workspace Q changed its receipt");
    }
    const action = database.beginSubvolumeSnapshotAction({
      ...identity, runId: run.runId, sourceObjectId: launch.objectId,
      sourceAuthority: launch.authority, targetRole: "workspace", targetLifecycle: "active",
      targetName: identity.objectId, requestedReadOnly: false,
      ownerKind: "workspace", ownerId: run.rootScopeId, intentAt: input.now().toISOString(),
    });
    if (action.state === "quarantined") throw new Error("Ordinary workspace action is quarantined");
    database.checkpointForHandoff();
    input.onStage?.("workspace-intent");
    let inspection;
    let snapshotIoctlErrno: number;
    if (prior) {
      // Do not silently replace any missing target, even though Q is immutable.
      const target = await fs.promises.open(path.join(fd(objects.trees), identity.objectId), DIR);
      try {
        inspection = await helper.inspect(target, signal);
        if ((await helper.children(target, signal)).hasChildren) {
          throw new Error("Ordinary workspace has nested subvolumes");
        }
      } finally { await target.close(); }
    }
    if (prior?.state === "committed") {
      if (prior.syscallErrno === undefined) throw new Error("Ordinary workspace lost syscall evidence");
      snapshotIoctlErrno = prior.syscallErrno;
    } else {
      await assertWorkflowStorageReserve(fd(objects.trees), "mutation");
      const result = await helper.snapshot({
        sourcePath: source, parentPath: objects.trees, name: identity.objectId,
        expectedSource, readOnly: false, ...(signal ? { signal } : {}),
      });
      if (result.snapshotIoctlErrno !== (prior ? 17 : 0)) {
        throw new Error("Ordinary workspace changed its creating disposition");
      }
      ({ snapshotIoctlErrno, ...inspection } = result);
      input.onStage?.("workspace-created");
    }
    const workspace = database.commitSubvolumeSnapshotAction({
      actionId: identity.actionId, inspection: inspection!, snapshotIoctlErrno,
      committedAt: input.now().toISOString(),
    });
    database.checkpointForHandoff();
    input.onStage?.("workspace-recorded");
    return workspace;
  } finally { await source.close(); }
}
