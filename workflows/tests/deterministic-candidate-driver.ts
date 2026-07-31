import fs from "node:fs";
import path from "node:path";
import {
  type WorkflowCandidateWorkspaceDriver,
  type WorkflowFrozenCandidateWorkspace,
  type WorkflowPreparedCandidateWorkspace,
  type WorkflowCandidateWorkspaceHandle,
  workflowCheckpointId,
} from "../src/candidates/runtime.js";
import {
  enforceCandidateWriteScope,
} from "../src/candidates/runtime.js";
import type { CandidateWriteScope } from "../src/runtime/durable-types.js";
import type { WorkflowArtifactStore } from "../src/artifacts/store.js";
import type { WorkflowRunDatabase } from "../src/persistence/run-database.js";
import type {
  WorkflowCandidatePathStateRecord,
  WorkflowCandidateRecord,
  WorkflowCandidateWorkspaceRecord,
  WorkflowOperationRecord,
  WorkflowRunRecord,
  WorkflowScopeRecord,
  WorkflowWorkspaceCheckpointRecord,
} from "../src/persistence/run-database-types.js";
import type { JsonObject, JsonValue } from "../src/types.js";
import { sha256, stableHash } from "../src/utils/hashes.js";
import {
  publishWorkflowTestLaunch,
  publishWorkflowTestObject,
} from "./workflow-btrfs-fixture.js";

type Tree = Awaited<ReturnType<typeof scanTestTree>>;
type TreeEntry = Tree["entries"][number];

/**
 * Ordinary-directory candidate driver for semantic tests only. It emits exact
 * synthetic object receipts while keeping test setup independent of Btrfs.
 */
export class DeterministicCandidateDriver
implements WorkflowCandidateWorkspaceDriver {
  private readonly roots = new Map<string, string>();

  constructor(
    private readonly runDir: string,
    private readonly database: WorkflowRunDatabase,
    private readonly store: WorkflowArtifactStore,
    private readonly launchRoot: string,
  ) {}

  async plan(input: {
    run: WorkflowRunRecord;
    operation: WorkflowOperationRecord;
    bodyScope: WorkflowScopeRecord;
    parent?: WorkflowCandidateRecord;
    writeScope: CandidateWriteScope;
    signal: AbortSignal;
  }): Promise<WorkflowPreparedCandidateWorkspace> {
    input.signal.throwIfAborted();
    let base = input.parent
      ? this.database.readSubvolumeObject(input.parent.finalObjectId)
      : this.database.readSubvolumeObject(
          this.database.readProjectBinding()!.launchObjectId,
        );
    if (!base && !input.parent) base = publishWorkflowTestLaunch(this.database);
    if (!base) throw new Error("Deterministic candidate base is unavailable");
    const suffix = stableHash({
      runId: input.run.runId,
      operationId: input.operation.operationId,
    }).slice(7, 39);
    return {
      workspaceId: `workspace_${suffix}`,
      baseObjectId: base.objectId,
      baseLineageHash: input.parent?.lineageHash
        ?? this.database.readProjectBinding()!.bindingHash,
      inheritedMutationHead: input.parent?.mutationHead
        ?? stableHash({ kind: "test-empty-mutation-head" }),
      writeScope: input.writeScope,
      writeScopeHash: stableHash(input.writeScope),
      initialActionId: `subvol_action_${stableHash({
        suffix,
        kind: "workspace-action",
      }).slice(7, 39)}`,
      initialObjectId: `obj_${stableHash({ suffix, kind: "workspace-object" }).slice(7, 39)}`,
    };
  }

  async describe(input: {
    record: WorkflowCandidateWorkspaceRecord;
    signal: AbortSignal;
  }): Promise<WorkflowCandidateWorkspaceHandle> {
    input.signal.throwIfAborted();
    let record = this.database.readCandidateWorkspace(input.record.workspaceId)!;
    let epoch = this.database.readActiveWorkspaceEpoch(record.workspaceId);
    if (!epoch) {
      const source = this.database.readSubvolumeObject(record.baseObjectId)!;
      const object = publishWorkflowTestObject(this.database, {
        actionId: record.initialActionId,
        objectId: record.initialObjectId,
        sourceObjectId: source.objectId,
        sourceAuthority: source.authority,
        role: "workspace",
        readOnly: false,
        ownerKind: "workspace-epoch",
        ownerId: `${record.workspaceId}_1`,
        at: record.createdAt,
      });
      const root = path.join(this.runDir, "test-workspaces", record.workspaceId);
      const sourceRoot = this.roots.get(record.baseObjectId) ?? this.launchRoot;
      await fs.promises.rm(root, { recursive: true, force: true });
      await fs.promises.mkdir(path.dirname(root), { recursive: true });
      await fs.promises.cp(sourceRoot, root, { recursive: true });
      this.roots.set(object.objectId, root);
      this.database.activateWorkspaceEpoch({
        workspaceId: record.workspaceId,
        epoch: 1,
        objectId: object.objectId,
        at: record.createdAt,
      });
      record = this.database.readCandidateWorkspace(record.workspaceId)!;
      epoch = this.database.readActiveWorkspaceEpoch(record.workspaceId);
    }
    const object = this.database.readSubvolumeObject(epoch!.objectId)!;
    return {
      record,
      epoch: epoch!,
      object,
      root: this.roots.get(object.objectId)!,
      cwd: this.roots.get(object.objectId)!,
      authorityHash: object.bindingHash,
      mutationHead: epoch!.currentMutationHead,
    };
  }

  async describeCandidate(input: {
    candidate: WorkflowCandidateRecord;
    workspace: WorkflowCandidateWorkspaceRecord;
    signal: AbortSignal;
  }): Promise<WorkflowCandidateWorkspaceHandle> {
    input.signal.throwIfAborted();
    const epoch = this.database.readLatestWorkspaceEpoch(
      input.workspace.workspaceId,
    )!;
    const object = this.database.readSubvolumeObject(
      input.candidate.finalObjectId,
    )!;
    return {
      record: input.workspace,
      epoch,
      object,
      root: this.roots.get(object.objectId)!,
      cwd: this.roots.get(object.objectId)!,
      authorityHash: object.bindingHash,
      mutationHead: input.candidate.mutationHead,
    };
  }

  async freeze(input: {
    run: WorkflowRunRecord;
    operation: WorkflowOperationRecord;
    workspace: WorkflowCandidateWorkspaceRecord;
    output: JsonValue;
    signal: AbortSignal;
  }): Promise<WorkflowFrozenCandidateWorkspace> {
    const handle = await this.describe({
      record: input.workspace,
      signal: input.signal,
    });
    const baseRoot = this.roots.get(input.workspace.baseObjectId)
      ?? this.launchRoot;
    const [before, after] = await Promise.all([
      scanTestTree(baseRoot, input.signal),
      scanTestTree(handle.root, input.signal),
    ]);
    const pathStates = changedPathStates(before, after);
    enforceCandidateWriteScope(
      input.workspace.writeScope as CandidateWriteScope,
      pathStates.map(state => state.path),
    );
    const suffix = stableHash({
      operationId: input.operation.operationId,
      kind: "candidate",
    }).slice(7, 39);
    const object = publishWorkflowTestObject(this.database, {
      actionId: `subvol_action_${suffix}`,
      objectId: `obj_${suffix}`,
      sourceObjectId: handle.object.objectId,
      sourceAuthority: handle.object.authority,
      role: "candidate",
      readOnly: true,
      ownerKind: "candidate",
      ownerId: input.operation.operationId,
      at: input.workspace.createdAt,
    });
    this.roots.set(object.objectId, handle.root);
    const objectRoot = path.join(this.runDir, "trees", object.storageName);
    await fs.promises.rm(objectRoot, { recursive: true, force: true });
    await fs.promises.mkdir(path.dirname(objectRoot), { recursive: true });
    await fs.promises.cp(handle.root, objectRoot, { recursive: true });
    const lineageHash = stableHash({
      base: input.workspace.baseLineageHash,
      objectId: object.objectId,
      output: input.output,
    });
    const authority = await this.store.putJson({
      kind: "candidate-authority",
      value: {
        objectId: object.objectId,
        bindingHash: object.bindingHash,
        mutationHead: handle.mutationHead,
      },
    });
    const changes = await this.store.putJson({
      kind: "candidate-changes",
      value: {
        mutationHead: handle.mutationHead,
        paths: structuredClone(pathStates) as unknown as JsonValue,
      },
    });
    return {
      finalObjectId: object.objectId,
      mutationHead: handle.mutationHead,
      lineageHash,
      pathStates,
      authorityArtifact: authority.record,
      changesArtifact: changes.record,
    };
  }

  async checkpoint(input: {
    run: WorkflowRunRecord;
    operation: WorkflowOperationRecord;
    workspace: WorkflowCandidateWorkspaceRecord;
    signal: AbortSignal;
  }): Promise<WorkflowWorkspaceCheckpointRecord> {
    const handle = await this.describe({
      record: input.workspace,
      signal: input.signal,
    });
    const checkpointId = workflowCheckpointId(
      input.run.runId,
      input.operation.operationId,
      input.workspace.workspaceId,
    );
    const suffix = stableHash({ checkpointId, kind: "object" }).slice(7, 39);
    const object = publishWorkflowTestObject(this.database, {
      actionId: `subvol_action_${suffix}`,
      objectId: `obj_${suffix}`,
      sourceObjectId: handle.object.objectId,
      sourceAuthority: handle.object.authority,
      role: "checkpoint",
      readOnly: true,
      ownerKind: "checkpoint",
      ownerId: checkpointId,
      at: input.workspace.createdAt,
    });
    this.roots.set(object.objectId, handle.root);
    return {
      checkpointId,
      runId: input.run.runId,
      operationId: input.operation.operationId,
      workspaceId: input.workspace.workspaceId,
      sourceEpoch: handle.epoch.epoch,
      sourceObjectId: handle.object.objectId,
      mutationHead: handle.mutationHead,
      checkpointObjectId: object.objectId,
      lineageHash: input.workspace.baseLineageHash,
      writeScopeHash: input.workspace.writeScopeHash,
      createdAt: input.workspace.createdAt,
    };
  }
}

function changedPathStates(
  before: Tree,
  after: Tree,
): WorkflowCandidatePathStateRecord[] {
  const left = new Map(before.entries.map(entry => [entry.path, entry]));
  const right = new Map(after.entries.map(entry => [entry.path, entry]));
  return [...new Set([...left.keys(), ...right.keys()])]
    .sort()
    .filter(entryPath =>
      left.get(entryPath)?.type !== "directory"
        && right.get(entryPath)?.type !== "directory")
    .filter(entryPath =>
      stableHash(left.get(entryPath) ?? null)
        !== stableHash(right.get(entryPath) ?? null))
    .map((entryPath, ordinal) => {
      const launchFingerprint = treeFingerprint(left.get(entryPath));
      const finalFingerprint = treeFingerprint(right.get(entryPath));
      return {
        ordinal,
        path: entryPath,
        launchFingerprint,
        launchFingerprintHash: stableHash(launchFingerprint),
        finalFingerprint,
        finalFingerprintHash: stableHash(finalFingerprint),
        lastMutationId: `mutation_${stableHash({ entryPath }).slice(7, 39)}`,
      };
    });
}

function treeFingerprint(entry: TreeEntry | undefined): JsonObject {
  if (!entry) return { format: "pi-workflow-path-v1", kind: "absent" };
  const common = {
    format: "pi-workflow-path-v1",
    kind: entry.type,
    mode: entry.mode,
    uid: 0,
    gid: 0,
    xattrs: [],
  };
  if (entry.type === "file") {
    return { ...common, bytes: entry.bytes, digest: entry.digest };
  }
  if (entry.type === "symlink") {
    return {
      ...common,
      targetBase64: Buffer.from(entry.target, "utf8").toString("base64"),
    };
  }
  return common;
}

async function scanTestTree(
  root: string,
  signal: AbortSignal,
): Promise<{ entries: TestTreeEntry[] }> {
  const entries: TestTreeEntry[] = [];
  const visit = async (directory: string): Promise<void> => {
    signal.throwIfAborted();
    for (const name of (await fs.promises.readdir(directory)).sort()) {
      signal.throwIfAborted();
      const absolute = path.join(directory, name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      const status = await fs.promises.lstat(absolute);
      const mode = status.mode & 0o7777;
      if (status.isDirectory()) {
        entries.push({ path: relative, type: "directory", mode });
        await visit(absolute);
      } else if (status.isSymbolicLink()) {
        entries.push({
          path: relative,
          type: "symlink",
          mode,
          target: await fs.promises.readlink(absolute),
        });
      } else if (status.isFile()) {
        const bytes = await fs.promises.readFile(absolute);
        entries.push({
          path: relative,
          type: "file",
          mode,
          bytes: bytes.byteLength,
          digest: sha256(bytes),
        });
      } else {
        throw new Error(`Unsupported deterministic test entry ${relative}`);
      }
    }
  };
  await visit(root);
  return { entries };
}

type TestTreeEntry =
  | { path: string; type: "directory"; mode: number }
  | {
      path: string;
      type: "symlink";
      mode: number;
      target: string;
    }
  | {
      path: string;
      type: "file";
      mode: number;
      bytes: number;
      digest: string;
    };
