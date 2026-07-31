import path from "node:path";
import type {
  WorkflowBtrfsPhysicalAuthorityRecord,
  WorkflowSubvolumeActionRecord,
  WorkflowWorkspaceCheckpointRecord,
} from "../persistence/run-database-types.js";
import {
  WorkflowRunDatabase,
  WorkflowRunDatabaseReader,
} from "../persistence/run-database.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  BtrfsNativeHelper,
  btrfsPhysicalAuthority,
  btrfsPhysicalAuthorityHash,
} from "./btrfs-native.js";
import {
  WorkflowBtrfsObjectStore,
  mintWorkflowSubvolumeActionId,
  mintWorkflowSubvolumeObjectId,
} from "./btrfs-object-store.js";

export interface WorkflowReplayWorkspaceTarget {
  workspaceId: string;
  lineageHash: string;
  expectedObjectId: string;
  expectedMutationHead: string;
}

export interface WorkflowImportedWorkspaceCheckpoint {
  record: WorkflowWorkspaceCheckpointRecord;
  restored: boolean;
}

export class WorkflowReplayWorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowReplayWorkspaceError";
  }
}

/** Restore a target workspace by native snapshots of one exact source checkpoint. */
export class WorkflowReplayWorkspaceImporter {
  private readonly sourceRunDir: string;
  private readonly targetRunDir: string;
  private readonly targetObjects: WorkflowBtrfsObjectStore;
  private readonly helper = new BtrfsNativeHelper();

  constructor(
    sourceRunDir: string,
    private readonly source: WorkflowRunDatabaseReader,
    targetRunDir: string,
    private readonly target: WorkflowRunDatabase,
  ) {
    this.sourceRunDir = path.resolve(sourceRunDir);
    this.targetRunDir = path.resolve(targetRunDir);
    this.targetObjects = new WorkflowBtrfsObjectStore(
      this.targetRunDir,
      target.readRun().runId,
      target,
      this.helper,
    );
  }

  async importAndRestore(input: {
    source: WorkflowWorkspaceCheckpointRecord;
    targetOperationId: string;
    target: WorkflowReplayWorkspaceTarget;
    createdAt: string;
    signal?: AbortSignal;
  }): Promise<WorkflowImportedWorkspaceCheckpoint> {
    input.signal?.throwIfAborted();
    const sourceRun = this.source.readRun();
    const targetRun = this.target.readRun();
    const workspace = this.target.readCandidateWorkspace(
      input.target.workspaceId,
    );
    const current = workspace
      ? this.target.readActiveWorkspaceEpoch(workspace.workspaceId)
      : undefined;
    const operation = this.target.readOperation(input.targetOperationId);
    if (!workspace || workspace.runId !== targetRun.runId
      || workspace.state !== "mutable" || !current) {
      throw new WorkflowReplayWorkspaceError(
        "Replay requires one mutable target workspace epoch",
      );
    }
    if (current.objectId !== input.target.expectedObjectId
      || current.currentMutationHead !== input.target.expectedMutationHead) {
      throw new WorkflowReplayWorkspaceError(
        "Target workspace changed before replay restoration",
      );
    }
    if (!operation || operation.runId !== targetRun.runId
      || !insideWorkspace(this.target, operation.scopeId, workspace.bodyScopeId)) {
      throw new WorkflowReplayWorkspaceError(
        "Replay target operation is outside its candidate workspace",
      );
    }
    if (input.source.runId !== sourceRun.runId
      || !input.source.writeScopeHash
      || input.source.writeScopeHash !== workspace.writeScopeHash) {
      throw new WorkflowReplayWorkspaceError(
        "Source replay checkpoint identity or write scope is invalid",
      );
    }
    assertHash(input.target.lineageHash, "target replay workspace lineage");
    const sourceObject = this.source.readSubvolumeObject(
      input.source.checkpointObjectId,
    );
    if (!sourceObject
      || !["checkpoint", "replay"].includes(sourceObject.role)
      || sourceObject.lifecycle !== "retained"
      || !sourceObject.authority.readOnly) {
      throw new WorkflowReplayWorkspaceError(
        "Source replay checkpoint object is unavailable",
      );
    }
    const sourcePath = path.join(
      this.sourceRunDir,
      "trees",
      sourceObject.storageName,
    );
    const inspected = await this.helper.inspect(sourcePath, input.signal);
    const authority = btrfsPhysicalAuthority(inspected);
    if (btrfsPhysicalAuthorityHash(authority) !== sourceObject.authorityHash
      || stableJson(authority) !== stableJson(sourceObject.authority)) {
      throw new WorkflowReplayWorkspaceError(
        "Source replay checkpoint changed physical authority",
      );
    }
    if ((await this.helper.children(sourcePath, input.signal)).hasChildren) {
      throw new WorkflowReplayWorkspaceError(
        "Source replay checkpoint contains nested subvolume authority",
      );
    }
    const pathStates = this.source.listWorkspaceCheckpointPathStates(
      input.source.checkpointId,
    );
    const imported = await this.importObject(
      sourcePath,
      sourceObject.authority,
      operation.operationId,
      input.signal,
    );
    const alreadyRestored = current.baseObjectId === imported.objectId
      && current.currentMutationHead === input.source.mutationHead
      && stableJson(this.target.listWorkspacePathStates(workspace.workspaceId))
        === stableJson(pathStates);
    const nextEpochNumber = alreadyRestored
      ? current.epoch
      : current.epoch + 1;
    const writable = alreadyRestored
      ? this.target.readSubvolumeObject(current.objectId)!
      : await this.workspaceObject(
          workspace.workspaceId,
          nextEpochNumber,
          imported.objectId,
          input.signal,
        );
    if (!alreadyRestored) {
      this.target.advanceWorkspaceEpoch({
        workspaceId: workspace.workspaceId,
        expectedEpoch: current.epoch,
        expectedObjectId: current.objectId,
        expectedMutationHead: current.currentMutationHead,
        epoch: nextEpochNumber,
        objectId: writable.objectId,
        baseObjectId: imported.objectId,
        inheritedMutationHead: input.source.mutationHead,
        currentMutationHead: input.source.mutationHead,
        pathStates,
        at: input.createdAt,
      });
    }
    const checkpointId = `checkpoint_${stableHash({
      runId: targetRun.runId,
      operationId: operation.operationId,
      workspaceId: workspace.workspaceId,
      sourceCheckpointId: input.source.checkpointId,
      replayObjectId: imported.objectId,
      mutationHead: input.source.mutationHead,
      lineageHash: input.target.lineageHash,
    }).slice(7, 39)}`;
    const checkpoint = await this.checkpointObject(
      checkpointId,
      writable.objectId,
      input.signal,
    );
    return {
      record: {
        checkpointId,
        runId: targetRun.runId,
        operationId: operation.operationId,
        workspaceId: workspace.workspaceId,
        sourceEpoch: nextEpochNumber,
        sourceObjectId: writable.objectId,
        mutationHead: input.source.mutationHead,
        checkpointObjectId: checkpoint.objectId,
        lineageHash: input.target.lineageHash,
        writeScopeHash: workspace.writeScopeHash,
        createdAt: input.createdAt,
      },
      restored: !alreadyRestored,
    };
  }

  private async importObject(
    sourcePath: string,
    sourceAuthority: WorkflowBtrfsPhysicalAuthorityRecord,
    ownerId: string,
    signal?: AbortSignal,
  ) {
    const prior = findAction(this.target, "replay", ownerId);
    return prior
      ? await this.targetObjects.recoverSnapshot(prior.actionId, {
          liveSourcePath: sourcePath,
          ...(signal ? { signal } : {}),
        })
      : await this.targetObjects.createSnapshot({
          actionId: mintWorkflowSubvolumeActionId(),
          objectId: mintWorkflowSubvolumeObjectId(),
          source: {
            kind: "live",
            path: sourcePath,
            authority: sourceAuthority,
          },
          role: "replay",
          lifecycle: "retained",
          readOnly: true,
          ownerKind: "operation",
          ownerId,
          ...(signal ? { signal } : {}),
        });
  }

  private async workspaceObject(
    workspaceId: string,
    epoch: number,
    sourceObjectId: string,
    signal?: AbortSignal,
  ) {
    const ownerId = `${workspaceId}_${epoch}`;
    const prior = findAction(this.target, "workspace", ownerId);
    return prior
      ? await this.targetObjects.recoverSnapshot(prior.actionId, {
          ...(signal ? { signal } : {}),
        })
      : await this.targetObjects.createSnapshot({
          actionId: mintWorkflowSubvolumeActionId(),
          objectId: mintWorkflowSubvolumeObjectId(),
          source: { kind: "object", objectId: sourceObjectId },
          role: "workspace",
          lifecycle: "active",
          readOnly: false,
          ownerKind: "workspace-epoch",
          ownerId,
          ...(signal ? { signal } : {}),
        });
  }

  private async checkpointObject(
    checkpointId: string,
    sourceObjectId: string,
    signal?: AbortSignal,
  ) {
    const prior = findAction(this.target, "checkpoint", checkpointId);
    return prior
      ? await this.targetObjects.recoverSnapshot(prior.actionId, {
          ...(signal ? { signal } : {}),
        })
      : await this.targetObjects.createSnapshot({
          actionId: mintWorkflowSubvolumeActionId(),
          objectId: mintWorkflowSubvolumeObjectId(),
          source: { kind: "object", objectId: sourceObjectId },
          role: "checkpoint",
          lifecycle: "retained",
          readOnly: true,
          ownerKind: "checkpoint",
          ownerId: checkpointId,
          ...(signal ? { signal } : {}),
        });
  }
}

function findAction(
  database: WorkflowRunDatabase,
  role: WorkflowSubvolumeActionRecord["targetRole"],
  ownerId: string,
): WorkflowSubvolumeActionRecord | undefined {
  const actions = database.listSubvolumeActions().filter(action =>
    action.kind === "snapshot"
      && action.targetRole === role
      && action.ownerId === ownerId);
  if (actions.length > 1) {
    throw new WorkflowReplayWorkspaceError(
      `Replay ${role} owner has multiple snapshot actions`,
    );
  }
  return actions[0];
}

function insideWorkspace(
  database: WorkflowRunDatabase,
  scopeId: string,
  bodyScopeId: string,
): boolean {
  let scope = database.readScope(scopeId);
  while (scope) {
    if (scope.scopeId === bodyScopeId) return true;
    scope = scope.parentScopeId
      ? database.readScope(scope.parentScopeId)
      : undefined;
  }
  return false;
}

function assertHash(value: string, label: string): void {
  if (!/^sha256:[a-f0-9]{64}$/u.test(value)) {
    throw new TypeError(`Invalid ${label} hash`);
  }
}
