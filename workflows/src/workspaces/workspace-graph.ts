import fs from "node:fs";
import path from "node:path";
import type { AgentWorkspaceHandle } from "../agents/executor.js";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import type {
  WorkflowPhysicalWorkspaceCheckpointRecord,
  WorkflowWorkspaceGenerationRecord,
  WorkflowWorkspaceReplacementRecord,
} from "../persistence/run-database-types.js";
import type { JsonObject } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  btrfsPhysicalAuthority,
  btrfsSnapshotInspection,
  BtrfsNativeHelper,
  type BtrfsSubvolumeInspection,
} from "./btrfs-native.js";
import {
  assertWorkflowStorageReserve,
  inspectWorkflowStorageReserve,
  normalizeStorageError,
  WorkflowStorageExhaustionError,
} from "./storage-policy.js";
import {
  createWorkflowProjectPrefixView,
  type WorkflowProjectPrefixView,
} from "./project-prefix-view.js";
import {
  WorkflowPrivilegedPhysicalClient,
} from "../runtime/privileged-physical-client.js";

export interface WorkflowMutableWorkspaceRoot {
  semanticPath: string;
  objectParent: string;
  projectRelative: string;
  path: string;
  inspection: BtrfsSubvolumeInspection;
}

export interface WorkflowWorkspaceCheckpointRoot {
  semanticPath: string;
  objectParent: string;
  projectRelative: string;
  path: string;
  inspection: BtrfsSubvolumeInspection;
  authorityHash: string;
  receiptHash: string;
}

export interface WorkflowWorkspaceCheckpoint {
  format: "pi-workflow-workspace-checkpoint";
  checkpointId: string;
  operationId: string;
  scopeId: string;
  objectId: string;
  stateHash: string;
  inventoryHash: string;
  changedPaths: string[];
  roots: WorkflowWorkspaceCheckpointRoot[];
  createdAt: string;
  checkpointHash: string;
}

export interface WorkflowWorkspaceCheckpointMetadata {
  stateHash: string;
  inventoryHash: string;
  changedPaths: string[];
}

export interface WorkflowWorkspaceCheckpointSnapshot {
  operationId: string;
  scopeId: string;
  objectId: string;
  roots: WorkflowWorkspaceCheckpointRoot[];
  signal: AbortSignal;
}

export interface WorkflowWorkspaceReplacement {
  replacementId: string;
  scopeId: string;
  operationId: string;
  sourceCheckpointId: string;
  targetCheckpointId: string;
  generationId: string;
  objectId: string;
  stateHash: string;
  inventoryHash: string;
  authorityHash: string;
  receiptHash: string;
}

export function workflowWorkspaceReplacementReceiptHash(input: {
  replacementId: string;
  generationId: string;
  targetCheckpointHash: string;
  authorityHash: string;
}): string {
  return stableHash({
    format: "pi-workflow-workspace-replacement-receipt",
    ...input,
  });
}

export type WorkflowWorkspaceCheckpointInspector = (
  input: WorkflowWorkspaceCheckpointSnapshot,
) => Promise<WorkflowWorkspaceCheckpointMetadata>;

export interface WorkflowRootWorkspaceInput {
  objectId: string;
  roots: WorkflowMutableWorkspaceRoot[];
  lineageHash: string;
  generationAnchorHash: string;
}

interface ScopeWorkspaceRuntime {
  scopeId: string;
  generationId: string;
  objectId: string;
  roots: WorkflowMutableWorkspaceRoot[];
  lineageHash: string;
  generationAnchorHash: string;
  forkCheckpointId?: string;
  agentViews: Partial<Record<"read" | "write", WorkflowProjectPrefixView>>;
}

/**
 * Runtime-owned physical workspace graph.
 *
 * Proposal settlement can provide or consume the root object, but it does not
 * own scope workspaces, checkpoints, branches, views, or graph recovery.
 */
export class WorkflowWorkspaceGraph {
  private root?: ScopeWorkspaceRuntime;
  private readonly branches = new Map<string, ScopeWorkspaceRuntime>();
  private readonly forkCheckpoints = new Map<
    string,
    WorkflowWorkspaceCheckpoint
  >();
  private readonly checkpoints = new Map<
    string,
    WorkflowWorkspaceCheckpoint
  >();
  private readonly checkpointViews = new Map<
    string,
    WorkflowProjectPrefixView
  >();
  private physicalClient?: Promise<WorkflowPrivilegedPhysicalClient>;

  constructor(readonly options: {
    database: WorkflowRunDatabase;
    helper: BtrfsNativeHelper;
    nativeRoot: string;
    cwdRelative: string;
    inspect: WorkflowWorkspaceCheckpointInspector;
    createView?: typeof createWorkflowProjectPrefixView;
    assertStorageReserve?: typeof assertWorkflowStorageReserve;
    inspectStorageReserve?: typeof inspectWorkflowStorageReserve;
    physicalClient?: Pick<
      WorkflowPrivilegedPhysicalClient,
      "inspectRunQuotaMember" | "retireSubvolume"
    >;
    now?: () => Date;
  }) {
    if (options.physicalClient) {
      this.physicalClient = Promise.resolve(
        options.physicalClient as WorkflowPrivilegedPhysicalClient,
      );
    }
  }

  get rootObjectId(): string | undefined {
    return this.root?.objectId;
  }

  get rootGenerationId(): string | undefined {
    return this.root?.generationId;
  }

  async createRootWorkspace<T>(input: {
    create: () => Promise<T>;
    describe: (
      workspace: T,
    ) => WorkflowRootWorkspaceInput | Promise<WorkflowRootWorkspaceInput>;
    signal: AbortSignal;
  }): Promise<T> {
    input.signal.throwIfAborted();
    const workspace = await input.create();
    await this.openRootWorkspace({
      ...await input.describe(workspace),
      signal: input.signal,
    });
    return workspace;
  }

  async openRootWorkspace(
    input: WorkflowRootWorkspaceInput & { signal: AbortSignal },
  ): Promise<void> {
    input.signal.throwIfAborted();
    const run = this.options.database.readRun();
    const initialGenerationId = initialWorkspaceGenerationId({
      runId: run.runId,
      scopeId: run.rootScopeId,
      objectId: input.objectId,
    });
    const existing = this.options.database.readScopeWorkspace(run.rootScopeId);
    const durableGeneration = existing
      ? this.options.database.readWorkspaceGeneration(existing.generationId)
      : undefined;
    if (
      existing
      && existing.generationId === initialGenerationId
    ) {
      const replacement = this.options.database.listWorkspaceReplacements()
        .find(candidate =>
          candidate.scopeId === run.rootScopeId
          && candidate.state !== "retired");
      if (replacement) {
        const generation = replacement.state === "active"
          ? this.options.database.readWorkspaceGeneration(
              replacement.newGenerationId,
            )
          : durableGeneration;
        if (!generation) {
          throw new Error("Root workspace replacement lost initial generation");
        }
        this.root = {
          scopeId: run.rootScopeId,
          generationId: generation.generationId,
          objectId: input.objectId,
          roots: replacement.state === "prepared"
            ? await this.rootsFromGenerationDuringReplacement(
                replacement,
                generation,
                input.signal,
              )
            : await this.rootsFromGenerationAtStorageName(
                generation,
                replacement.oldObjectId,
                input.signal,
              ),
          lineageHash: generation.lineageHash,
          generationAnchorHash: generation.generationAnchorHash,
          agentViews: {},
        };
        await this.enforceQuotaMembership(
          this.root.roots,
          "mutation",
          input.signal,
        );
        return;
      }
    }
    if (
      existing
      && existing.generationId !== initialGenerationId
    ) {
      if (
        !durableGeneration
        || durableGeneration.state !== "active"
        || durableGeneration.objectId !== input.objectId
        || durableGeneration.storageName !== input.objectId
      ) {
        throw new Error("Root workspace replacement changed durable authority");
      }
      const recoveredRoots = await this.rootsFromGeneration(
        durableGeneration,
        input.signal,
      );
      if (
        workspaceAuthorityHash(recoveredRoots) !== existing.authorityHash
      ) {
        throw new Error("Root workspace replacement changed physical authority");
      }
      this.root = {
        scopeId: run.rootScopeId,
        generationId: durableGeneration.generationId,
        objectId: input.objectId,
        roots: recoveredRoots,
        lineageHash: durableGeneration.lineageHash,
        generationAnchorHash:
          durableGeneration.generationAnchorHash,
        agentViews: {},
      };
      await this.enforceQuotaMembership(
        this.root.roots,
        "mutation",
        input.signal,
      );
      return;
    }
    const roots = await this.validateMutableRoots(
      cloneMutableRoots(input.roots),
      input.signal,
    );
    await this.enforceQuotaMembership(roots, "mutation", input.signal);
    assertWorkspaceRoots(input.objectId, roots);
    const authorityHash = workspaceAuthorityHash(roots);
    const generationId = initialGenerationId;
    if (this.root) {
      if (
        this.root.objectId !== input.objectId
        || this.root.generationId !== generationId
        || this.root.scopeId !== run.rootScopeId
        || this.root.lineageHash !== input.lineageHash
        || this.root.generationAnchorHash
          !== input.generationAnchorHash
        || workspaceAuthorityHash(this.root.roots) !== authorityHash
      ) {
        throw new Error("Root workspace changed physical authority");
      }
      this.root.roots = roots;
      return;
    }
    const createdAt = existing?.createdAt ?? this.timestamp();
    this.options.database.recordScopeWorkspace({
      scopeId: run.rootScopeId,
      generationId,
      objectId: input.objectId,
      ...(existing?.forkCheckpointId
        ? { forkCheckpointId: existing.forkCheckpointId }
        : {}),
      ...(existing?.currentCheckpointId
        ? { currentCheckpointId: existing.currentCheckpointId }
        : {}),
      state: existing?.state ?? "mutable",
      authorityHash,
      createdAt,
      updatedAt: existing?.updatedAt ?? createdAt,
      lineageHash: input.lineageHash,
      generationAnchorHash: input.generationAnchorHash,
      roots: generationRoots(roots),
    });
    this.root = {
      scopeId: run.rootScopeId,
      generationId,
      objectId: input.objectId,
      roots,
      lineageHash: input.lineageHash,
      generationAnchorHash: input.generationAnchorHash,
      agentViews: {},
    };
  }

  async workspaceForScope(input: {
    scopeId: string;
    access: "write";
    signal: AbortSignal;
  }): Promise<Extract<AgentWorkspaceHandle, { mode: "read-write" }>>;
  async workspaceForScope(input: {
    scopeId: string;
    access: "read";
    signal: AbortSignal;
  }): Promise<Extract<AgentWorkspaceHandle, { mode: "read-only" }>>;
  async workspaceForScope(input: {
    scopeId: string;
    access: "read" | "write";
    signal: AbortSignal;
  }): Promise<AgentWorkspaceHandle> {
    const runtime = this.scopeRuntime(input.scopeId);
    await this.validateMutableRoots(runtime.roots, input.signal);
    await this.enforceQuotaMembership(
      runtime.roots,
      "mutation",
      input.signal,
    );
    const durable = this.options.database.readScopeWorkspace(input.scopeId);
    if (!durable || durable.state !== "mutable") {
      throw new Error(`Workflow scope ${input.scopeId} is not mutable`);
    }
    runtime.agentViews[input.access] ??= await this.createWorkspaceView(
      runtime,
      input.access,
      input.signal,
    );
    const view = runtime.agentViews[input.access]!;
    const authorityHash = workspaceAuthorityHash(runtime.roots);
    return {
      mode: input.access === "write" ? "read-write" : "read-only",
      root: "/workspace",
      cwd: workerWorkspaceCwd(
        view.root,
        view.cwd,
      ),
      hostRoot: view.root,
      hostCwd: view.cwd,
      authorityHash,
      workspace: {
        kind: "workspace",
        workspaceId: `workspace_${stableHash({
          format: "pi-workflow-scope-workspace-runtime",
          runId: this.options.database.readRun().runId,
          scopeId: runtime.scopeId,
          objectId: runtime.objectId,
          forkCheckpointId: runtime.forkCheckpointId ?? null,
        }).slice(7, 39)}`,
        objectId: runtime.objectId,
        authorityHash,
        generationAnchorHash: runtime.generationAnchorHash,
        lineageHash: runtime.lineageHash,
        writeScopeHash: stableHash({
          format: "pi-workflow-scope-write-authority",
          runId: this.options.database.readRun().runId,
          scopeId: runtime.scopeId,
          objectId: runtime.objectId,
        }),
      },
    };
  }

  async releaseRootView(): Promise<void> {
    if (!this.root) return;
    const views = Object.values(this.root.agentViews);
    this.root.agentViews = {};
    for (const view of views) await view.close();
  }

  async checkpoint(input: {
    operationId: string;
    scopeId: string;
    signal: AbortSignal;
  }): Promise<WorkflowWorkspaceCheckpoint> {
    const durable = this.options.database.listPhysicalWorkspaceCheckpoints()
      .find(checkpoint => checkpoint.operationId === input.operationId);
    if (durable) {
      return await this.restoreCheckpoint(
        checkpointFromRecord(durable),
        input.signal,
      );
    }
    const known = [...this.checkpoints.values()].find(
      checkpoint => checkpoint.operationId === input.operationId,
    );
    if (known) {
      return await this.restoreCheckpoint(known, input.signal);
    }
    const runId = this.options.database.readRun().runId;
    const objectId = `obj_${stableHash({
      format: "pi-workflow-workspace-checkpoint-object",
      runId,
      operationId: input.operationId,
      scopeId: input.scopeId,
    }).slice(7, 39)}`;
    const checkpoint = await this.captureCheckpoint({
      ...input,
      objectId,
    });
    this.checkpoints.set(checkpoint.checkpointId, checkpoint);
    this.persistCheckpoint(checkpoint);
    const workspace = this.options.database.readScopeWorkspace(input.scopeId);
    if (
      !workspace
      || workspace.generationId !== this.scopeRuntime(input.scopeId).generationId
      || workspace.currentCheckpointId !== checkpoint.checkpointId
    ) {
      throw new Error("Workspace checkpoint did not advance exact generation");
    }
    return structuredClone(checkpoint);
  }

  /**
   * Import one source-run checkpoint as a target-owned immutable derivative.
   *
   * Source IDs remain provenance only. The target checkpoint, object,
   * operation, scope, Btrfs receipts, and quota membership are all reminted
   * for this run.
   */
  async importReplayCheckpoint(input: {
    sourceRunId: string;
    sourceScopePath: string;
    sourceCheckpoint: WorkflowPhysicalWorkspaceCheckpointRecord;
    targetOperationId: string;
    targetScopeId: string;
    targetCheckpointOperationId?: string;
    advanceWorkspace?: boolean;
    signal: AbortSignal;
  }): Promise<WorkflowWorkspaceCheckpoint> {
    assertWorkspaceCoordinator();
    input.signal.throwIfAborted();
    const run = this.options.database.readRun();
    const source = input.sourceCheckpoint;
    if (
      input.sourceRunId === run.runId
      || source.runId !== input.sourceRunId
      || !this.options.database.readOperation(input.targetOperationId)
      || !this.options.database.readScope(input.targetScopeId)
    ) {
      throw new Error("Replay checkpoint changed cross-run authority");
    }
    const checkpointOperationId = input.targetCheckpointOperationId
      ?? input.targetOperationId;
    const durable = this.options.database.listPhysicalWorkspaceCheckpoints()
      .find(checkpoint =>
        checkpoint.operationId === checkpointOperationId);
    if (durable) {
      const imported = this.options.database
        .readPhysicalWorkspaceCheckpointImport(durable.checkpointId);
      if (
        !imported
        || imported.sourceRunId !== input.sourceRunId
        || imported.sourceCheckpointId !== source.checkpointId
        || imported.sourceCheckpointHash !== source.checkpointHash
        || imported.sourceOperationId !== source.ownerOperationId
        || imported.sourceScopePath !== input.sourceScopePath
      ) {
        throw new Error("Replay checkpoint import changed durable identity");
      }
      return await this.restoreCheckpoint(
        checkpointFromRecord(durable),
        input.signal,
      );
    }
    const runtime = this.scopeRuntime(input.targetScopeId);
    if (
      source.roots.length !== runtime.roots.length
      || source.roots.some((root, ordinal) => {
        const target = runtime.roots[ordinal];
        return !target
          || root.semanticPath !== target.semanticPath
          || root.projectRelative !== target.projectRelative;
      })
    ) {
      throw new Error("Replay checkpoint changed semantic root coverage");
    }
    const objectId = `obj_${stableHash({
      format: "pi-workflow-workspace-checkpoint-object",
      runId: run.runId,
      operationId: checkpointOperationId,
      scopeId: input.targetScopeId,
    }).slice(7, 39)}`;
    const roots: WorkflowWorkspaceCheckpointRoot[] = [];
    try {
      for (let ordinal = 0; ordinal < source.roots.length; ordinal++) {
        const sourceRoot = source.roots[ordinal]!;
        const targetRoot = runtime.roots[ordinal]!;
        const sourceInspection = structuredClone(
          sourceRoot.inspection,
        ) as unknown as BtrfsSubvolumeInspection;
        const inspection = await snapshotOrRecover({
          helper: this.options.helper,
          sourcePath: sourceRoot.objectPath,
          parentPath: targetRoot.objectParent,
          name: objectId,
          expectedSource: sourceInspection,
          signal: input.signal,
        });
        roots.push(workspaceCheckpointRoot({
          runId: run.runId,
          semanticPath: targetRoot.semanticPath,
          objectParent: targetRoot.objectParent,
          projectRelative: targetRoot.projectRelative,
          objectId,
          inspection,
        }));
      }
      await this.ensureQuotaMembership(roots, "checkpoint", input.signal);
    } catch (error) {
      await this.recordStorageExhaustion(
        error,
        runtime.roots,
      );
      if (roots.length) {
        await this.retireRoots(
          objectId,
          roots,
          true,
          input.signal,
        ).catch(() => undefined);
      }
      throw error;
    }
    const body = {
      format: "pi-workflow-workspace-checkpoint" as const,
      checkpointId: `checkpoint_${stableHash({
        format: "pi-workflow-workspace-checkpoint",
        runId: run.runId,
        operationId: checkpointOperationId,
        objectId,
        scopeId: input.targetScopeId,
      }).slice(7, 39)}`,
      operationId: checkpointOperationId,
      scopeId: input.targetScopeId,
      objectId,
      stateHash: source.stateHash,
      inventoryHash: source.inventoryHash,
      changedPaths: [...source.changedPaths],
      roots,
      createdAt: this.timestamp(),
    };
    const checkpoint = normalizeWorkspaceCheckpoint({
      ...body,
      checkpointHash: stableHash(body),
    });
    const sourceRoots = source.roots.map((root, ordinal) => {
      const rootBody = {
        ordinal,
        semanticPath: root.semanticPath,
        objectPath: root.objectPath,
        inspection: structuredClone(root.inspection),
        authorityHash: root.authorityHash,
      };
      return {
        ...rootBody,
        rootHash: stableHash({
          format: "pi-workflow-checkpoint-import-source-root",
          ...rootBody,
        }),
      };
    });
    try {
      this.options.database.recordPhysicalWorkspaceCheckpoint({
        checkpointId: checkpoint.checkpointId,
        ownerOperationId: input.targetOperationId,
        operationId: checkpoint.operationId,
        scopeId: checkpoint.scopeId,
        generationId: runtime.generationId,
        objectId: checkpoint.objectId,
        stateHash: checkpoint.stateHash,
        inventoryHash: checkpoint.inventoryHash,
        changedPaths: checkpoint.changedPaths,
        createdAt: checkpoint.createdAt,
        checkpointHash: checkpoint.checkpointHash,
        roots: checkpoint.roots.map(root => ({
          semanticPath: root.semanticPath,
          objectParent: root.objectParent,
          projectRelative: root.projectRelative,
          objectPath: root.path,
          inspection: structuredClone(root.inspection) as unknown as JsonObject,
          authorityHash: root.authorityHash,
          receiptHash: root.receiptHash,
        })),
        advanceWorkspace: input.advanceWorkspace ?? false,
        replaySource: {
          sourceRunId: input.sourceRunId,
          sourceCheckpointId: source.checkpointId,
          sourceCheckpointHash: source.checkpointHash,
          sourceOperationId: source.ownerOperationId,
          sourceScopePath: input.sourceScopePath,
          sourceRoots,
          importedAt: checkpoint.createdAt,
        },
      });
      this.checkpoints.set(checkpoint.checkpointId, checkpoint);
      return await this.restoreCheckpoint(checkpoint, input.signal);
    } catch (error) {
      await this.retireRoots(
        checkpoint.objectId,
        checkpoint.roots,
        true,
        input.signal,
      ).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Move root W to the selected imported checkpoint. The ordinary
   * replacement state machine supplies crash-idempotent snapshot, exchange,
   * SQLite cutover, and displaced-W retirement.
   */
  async seedReplayBoundary(input: {
    sourceRunId: string;
    sourceScopePath: string;
    sourceCheckpoint: WorkflowPhysicalWorkspaceCheckpointRecord;
    targetOperationId: string;
    targetCheckpointOperationId?: string;
    signal: AbortSignal;
  }): Promise<WorkflowWorkspaceReplacement> {
    const run = this.options.database.readRun();
    const baseline = await this.checkpoint({
      operationId: `${input.targetOperationId}:replay-base`,
      scopeId: run.rootScopeId,
      signal: input.signal,
    });
    const target = await this.importReplayCheckpoint({
      ...input,
      targetScopeId: run.rootScopeId,
      advanceWorkspace: false,
    });
    return await this.replaceScopeWorkspaceFromCheckpoint({
      scopeId: run.rootScopeId,
      operationId: input.targetOperationId,
      sourceCheckpointId: baseline.checkpointId,
      targetCheckpointId: target.checkpointId,
      signal: input.signal,
    });
  }

  async restoreCheckpoint(
    value: unknown,
    signal: AbortSignal,
  ): Promise<WorkflowWorkspaceCheckpoint> {
    const checkpoint = normalizeWorkspaceCheckpoint(value);
    return await this.validateCheckpoint(checkpoint, signal);
  }

  private async validateCheckpoint(
    checkpoint: WorkflowWorkspaceCheckpoint,
    signal: AbortSignal,
    runtime?: ScopeWorkspaceRuntime,
  ): Promise<WorkflowWorkspaceCheckpoint> {
    const runId = this.options.database.readRun().runId;
    const expectedObjectId = `obj_${stableHash({
      format: "pi-workflow-workspace-checkpoint-object",
      runId,
      operationId: checkpoint.operationId,
      scopeId: checkpoint.scopeId,
    }).slice(7, 39)}`;
    const expectedCheckpointId = `checkpoint_${stableHash({
      format: "pi-workflow-workspace-checkpoint",
      runId,
      operationId: checkpoint.operationId,
      objectId: checkpoint.objectId,
      scopeId: checkpoint.scopeId,
    }).slice(7, 39)}`;
    const durable = this.options.database.readPhysicalWorkspaceCheckpoint(
      checkpoint.checkpointId,
    );
    const imported = durable
      ? this.options.database.readPhysicalWorkspaceCheckpointImport(
          durable.checkpointId,
        )
      : undefined;
    const generation = durable
      ? this.options.database.readWorkspaceGeneration(durable.generationId)
      : runtime
      ? this.options.database.readWorkspaceGeneration(runtime.generationId)
      : undefined;
    if (!generation) {
      throw new Error("Workspace checkpoint lost its source generation");
    }
    if (
      checkpoint.objectId !== expectedObjectId
      || checkpoint.checkpointId !== expectedCheckpointId
      || checkpoint.roots.length !== generation.roots.length
      || checkpoint.roots.some((root, index) => {
        const expected = generation.roots[index];
        return !expected
          || root.semanticPath !== expected.semanticPath
          || root.objectParent !== expected.objectParent
          || root.projectRelative !== expected.projectRelative
          || root.receiptHash !== workspaceCheckpointRootReceipt({
            runId,
            semanticPath: root.semanticPath,
            objectId: checkpoint.objectId,
            authorityHash: root.authorityHash,
          });
      })
    ) {
      throw new Error("Workspace checkpoint names caller-controlled storage");
    }
    const existing = this.checkpoints.get(checkpoint.checkpointId);
    if (existing && stableJson(existing) !== stableJson(checkpoint)) {
      throw new Error("Workspace checkpoint changed identity");
    }
    for (const root of checkpoint.roots) {
      signal.throwIfAborted();
      const inspected = await this.options.helper.inspect(root.path, signal);
      const source = imported
        ? imported.sourceRoots.find(candidate =>
            candidate.semanticPath === root.semanticPath)
        : generation.roots.find(candidate =>
            candidate.semanticPath === root.semanticPath);
      if (
        !inspected.readOnly
        || stableJson(inspected) !== stableJson(root.inspection)
        || stableHash(btrfsPhysicalAuthority(inspected))
          !== root.authorityHash
        || !source
        || inspected.parentUuid !== (
          source.inspection as unknown as BtrfsSubvolumeInspection
        ).subvolumeUuid
      ) {
        throw new Error(
          `Workspace checkpoint ${checkpoint.checkpointId} changed physical authority`,
        );
      }
    }
    this.checkpoints.set(checkpoint.checkpointId, checkpoint);
    this.persistCheckpoint(checkpoint);
    return structuredClone(checkpoint);
  }

  async checkpointView(
    value: WorkflowWorkspaceCheckpoint,
    signal: AbortSignal,
  ): Promise<{ root: string; cwd: string }> {
    const checkpoint = await this.restoreCheckpoint(value, signal);
    let view = this.checkpointViews.get(checkpoint.checkpointId);
    if (!view) {
      const [primary, ...auxiliary] = checkpoint.roots;
      if (!primary || primary.semanticPath !== ".") {
        throw new Error("Workspace checkpoint lacks its primary root");
      }
      view = await createWorkflowProjectPrefixView({
        runId: this.options.database.readRun().runId,
        viewSuffix: `checkpoint-${checkpoint.checkpointId.slice(-16)}`,
        objectParent: primary.objectParent,
        objectId: checkpoint.objectId,
        projectRelative: primary.projectRelative,
        cwdRelative: this.options.cwdRelative,
        inspection: primary.inspection,
        helperPath: this.idmapHelperPath(),
        auxiliaryRoots: auxiliary.map(root => ({
          semanticPath: root.semanticPath,
          objectParent: root.objectParent,
          objectId: checkpoint.objectId,
          projectRelative: root.projectRelative,
          inspection: root.inspection,
        })),
        signal,
      });
      this.checkpointViews.set(checkpoint.checkpointId, view);
    }
    return { root: view.root, cwd: view.cwd };
  }

  async checkpointViewById(
    checkpointId: string,
    signal: AbortSignal,
  ): Promise<{ checkpointId: string; root: string; cwd: string }> {
    const record = this.options.database.readPhysicalWorkspaceCheckpoint(
      checkpointId,
    );
    if (!record) {
      throw new Error(`Workspace checkpoint ${checkpointId} is unavailable`);
    }
    const checkpoint = checkpointFromRecord(record);
    const view = await this.checkpointView(checkpoint, signal);
    return { checkpointId: checkpoint.checkpointId, ...view };
  }

  /**
   * Replace one mutable scope W with a writable derivative of an immutable
   * checkpoint. The destination is staged under a deterministic temporary
   * name, verified as a complete root set, then each Btrfs namespace swaps
   * the old and new names. SQLite cutover makes the new physical generation
   * authoritative; recovery completes either side of that boundary.
   */
  async replaceScopeWorkspaceFromCheckpoint(input: {
    scopeId: string;
    operationId: string;
    sourceCheckpointId: string;
    targetCheckpointId: string;
    signal: AbortSignal;
  }): Promise<WorkflowWorkspaceReplacement> {
    assertWorkspaceCoordinator();
    input.signal.throwIfAborted();
    const oldRuntime = this.scopeRuntime(input.scopeId);
    const sourceRecord = this.options.database
      .readPhysicalWorkspaceCheckpoint(input.sourceCheckpointId);
    const targetRecord = this.options.database
      .readPhysicalWorkspaceCheckpoint(input.targetCheckpointId);
    if (!sourceRecord || !targetRecord) {
      throw new Error("Workspace replacement checkpoint is unavailable");
    }
    const source = await this.restoreCheckpoint(
      checkpointFromRecord(sourceRecord),
      input.signal,
    );
    const target = await this.restoreCheckpoint(
      checkpointFromRecord(targetRecord),
      input.signal,
    );
    if (
      source.scopeId !== input.scopeId
      || target.scopeId !== input.scopeId
      || target.roots.length !== oldRuntime.roots.length
      || target.roots.some((root, index) => {
        const mutable = oldRuntime.roots[index];
        return !mutable
          || root.semanticPath !== mutable.semanticPath
          || root.objectParent !== mutable.objectParent
          || root.projectRelative !== mutable.projectRelative;
      })
    ) {
      throw new Error("Workspace replacement changed semantic roots");
    }
    let replacement = this.options.database.beginWorkspaceReplacement({
      scopeId: input.scopeId,
      operationId: input.operationId,
      sourceCheckpointId: source.checkpointId,
      targetCheckpointId: target.checkpointId,
      at: this.timestamp(),
    });
    if (replacement.state === "pending") {
      await this.validateMutableRoots(oldRuntime.roots, input.signal);
    }
    if (replacement.state === "prepared") {
      const stagedGeneration = this.options.database.readWorkspaceGeneration(
        replacement.newGenerationId,
      );
      const oldGeneration = this.options.database.readWorkspaceGeneration(
        replacement.oldGenerationId,
      );
      if (!stagedGeneration || !oldGeneration) {
        throw new Error("Workspace replacement lost prepared generations");
      }
      const stagedRoots = await this.rootsFromGenerationDuringReplacement(
        replacement,
        stagedGeneration,
        input.signal,
      );
      const oldRoots = await this.rootsFromGenerationDuringReplacement(
        replacement,
        oldGeneration,
        input.signal,
      );
      const preparedRuntime: ScopeWorkspaceRuntime = {
        scopeId: oldRuntime.scopeId,
        generationId: oldGeneration.generationId,
        objectId: oldRuntime.objectId,
        roots: oldRoots,
        lineageHash: oldGeneration.lineageHash,
        generationAnchorHash: oldGeneration.generationAnchorHash,
        ...(oldRuntime.forkCheckpointId
          ? { forkCheckpointId: oldRuntime.forkCheckpointId }
          : {}),
        agentViews: {},
      };
      await this.exchangeReplacementRoots(
        replacement,
        preparedRuntime,
        stagedRoots,
        input.signal,
      );
      const activeRoots = await this.rootsAtStorageName(
        target,
        replacement.oldObjectId,
        input.signal,
      );
      if (
        activeRoots.some((root, index) =>
          stableHash(btrfsPhysicalAuthority(root.inspection))
            !== stagedGeneration.roots[index]?.authorityHash)
      ) {
        throw new Error("Workspace replacement active UUID inventory changed");
      }
      await this.assertReplacementInventory({
        replacement,
        target,
        roots: activeRoots,
        signal: input.signal,
      });
      replacement = this.options.database.activateWorkspaceReplacement({
        replacementId: replacement.replacementId,
        at: this.timestamp(),
      }).replacement;
    }
    if (replacement.state === "active" || replacement.state === "retired") {
      const activeGeneration = this.options.database.readWorkspaceGeneration(
        replacement.newGenerationId,
      );
      if (!activeGeneration) {
        throw new Error("Workspace replacement lost active generation");
      }
      const activeRoots = await this.rootsAtStorageName(
        target,
        replacement.oldObjectId,
        input.signal,
      );
      await this.assertReplacementInventory({
        replacement,
        target,
        roots: activeRoots,
        signal: input.signal,
      });
      const activeRuntime: ScopeWorkspaceRuntime = {
        scopeId: oldRuntime.scopeId,
        generationId: activeGeneration.generationId,
        objectId: replacement.oldObjectId,
        roots: activeRoots,
        lineageHash: activeGeneration.lineageHash,
        generationAnchorHash:
          activeGeneration.generationAnchorHash,
        ...(oldRuntime.forkCheckpointId
          ? { forkCheckpointId: oldRuntime.forkCheckpointId }
          : {}),
        agentViews: {},
      };
      this.setScopeRuntime(activeRuntime);
      if (replacement.state === "active") {
        const displacedGeneration = this.options.database
          .readWorkspaceGeneration(replacement.oldGenerationId);
        if (!displacedGeneration) {
          throw new Error("Workspace replacement lost displaced generation");
        }
        const displaced = this.rootsFromGenerationEvidence(
          displacedGeneration,
        );
        await this.retireRootsAtStorageName(
          replacement.newObjectId,
          displaced,
          false,
          input.signal,
        );
        replacement = this.options.database.retireWorkspaceReplacement({
          replacementId: replacement.replacementId,
          at: this.timestamp(),
        });
      }
      return this.replacementResult(
        replacement,
        activeGeneration,
        target,
      );
    }
    if (
      replacement.oldGenerationId !== oldRuntime.generationId
      || replacement.oldObjectId !== oldRuntime.objectId
      || replacement.oldAuthorityHash
        !== workspaceAuthorityHash(oldRuntime.roots)
    ) {
      throw new Error("Workspace replacement changed current W authority");
    }
    await this.closeScopeViews(oldRuntime);

    const stagedRoots = await this.recoverReplacementRoots(
      replacement,
      target,
      oldRuntime,
      input.signal,
    );
    if (replacement.state === "pending") {
      const metadata = await this.inspectReplacementRoots({
        operationId: input.operationId,
        scopeId: input.scopeId,
        objectId: replacement.newObjectId,
        roots: stagedRoots,
        signal: input.signal,
      });
      const importedTarget = this.options.database
        .readPhysicalWorkspaceCheckpointImport(target.checkpointId);
      if (
        metadata.stateHash !== target.stateHash
        || metadata.inventoryHash !== target.inventoryHash
        || !importedTarget && stableJson(metadata.changedPaths)
          !== stableJson(target.changedPaths)
      ) {
        throw new Error(
          "Workspace replacement derivative differs from target checkpoint",
        );
      }
      replacement = this.options.database.prepareWorkspaceReplacement({
        replacementId: replacement.replacementId,
        authorityHash: workspaceAuthorityHash(stagedRoots),
        lineageHash: oldRuntime.lineageHash,
        generationAnchorHash: target.checkpointHash,
        at: this.timestamp(),
        oldRoots: generationRoots(oldRuntime.roots),
        roots: generationRoots(stagedRoots),
      });
    }
    if (replacement.state === "prepared") {
      return await this.replaceScopeWorkspaceFromCheckpoint(input);
    }

    const generation = this.options.database.readWorkspaceGeneration(
      replacement.newGenerationId,
    );
    if (
      !generation
      || (replacement.state !== "active" && replacement.state !== "retired")
      || generation.state !== "active"
      || generation.storageName !== replacement.oldObjectId
      || generation.sourceCheckpointId !== target.checkpointId
    ) {
      throw new Error("Workspace replacement lost active generation");
    }
    const activeRoots = await this.rootsAtStorageName(
      target,
      replacement.oldObjectId,
      input.signal,
    );
    await this.assertReplacementInventory({
      replacement,
      target,
      roots: activeRoots,
      signal: input.signal,
    });
    if (workspaceAuthorityHash(activeRoots) !== generation.authorityHash) {
      throw new Error("Workspace replacement changed active authority");
    }
    const activeRuntime: ScopeWorkspaceRuntime = {
      scopeId: oldRuntime.scopeId,
      generationId: generation.generationId,
      objectId: oldRuntime.objectId,
      roots: activeRoots,
      lineageHash: generation.lineageHash,
      generationAnchorHash: generation.generationAnchorHash,
      ...(oldRuntime.forkCheckpointId
        ? { forkCheckpointId: oldRuntime.forkCheckpointId }
        : {}),
      agentViews: {},
    };
    this.setScopeRuntime(activeRuntime);
    if (replacement.state === "active") {
      const displacedGeneration = this.options.database
        .readWorkspaceGeneration(replacement.oldGenerationId);
      if (!displacedGeneration) {
        throw new Error("Workspace replacement lost displaced generation");
      }
      const displaced = this.rootsFromGenerationEvidence(
        displacedGeneration,
      );
      await this.retireRootsAtStorageName(
        replacement.newObjectId,
        displaced,
        false,
        input.signal,
      );
      replacement = this.options.database.retireWorkspaceReplacement({
        replacementId: replacement.replacementId,
        at: this.timestamp(),
      });
    }
    return this.replacementResult(replacement, generation, target);
  }

  async fork(input: {
    operationId: string;
    parentScopeId: string;
    childScopes: Array<{ scopeId: string; laneKey?: string }>;
    signal: AbortSignal;
  }): Promise<void> {
    if (input.childScopes.length < 1) return;
    const parent = this.scopeRuntime(input.parentScopeId);
    const existingForkRecord = this.options.database
      .listPhysicalWorkspaceCheckpoints()
      .find(checkpoint =>
        checkpoint.operationId === `${input.operationId}:fork`);
    const checkpoint = existingForkRecord
      ? await this.validateCheckpoint(
          checkpointFromRecord(existingForkRecord),
          input.signal,
          parent,
        )
      : await this.checkpoint({
          operationId: `${input.operationId}:fork`,
          scopeId: input.parentScopeId,
          signal: input.signal,
        });
    const prior = this.forkCheckpoints.get(input.operationId);
    if (prior && stableJson(prior) !== stableJson(checkpoint)) {
      throw new Error("Workflow fork checkpoint changed identity");
    }
    this.forkCheckpoints.set(input.operationId, checkpoint);
    const alreadyJoined = this.options.database.listWorkspaceEdges().some(
      edge =>
        edge.kind === "join"
        && edge.operationId === input.operationId
        && edge.parentScopeId === input.parentScopeId,
    );
    if (!alreadyJoined) {
      await this.closeScopeViews(parent);
      this.options.database.updateScopeWorkspaceState({
        scopeId: input.parentScopeId,
        state: "dormant",
        at: checkpoint.createdAt,
      });
    }
    const runId = this.options.database.readRun().runId;
    for (const child of input.childScopes) {
      const existing = this.branches.get(child.scopeId);
      if (existing) {
        if (existing.forkCheckpointId !== checkpoint.checkpointId) {
          throw new Error(
            `Workflow branch ${child.scopeId} changed fork checkpoint`,
          );
        }
        await this.validateMutableRoots(existing.roots, input.signal);
        await this.enforceQuotaMembership(
          existing.roots,
          "mutation",
          input.signal,
        );
        continue;
      }
      const objectId = `obj_${stableHash({
        format: "pi-workflow-branch-workspace",
        runId,
        operationId: input.operationId,
        scopeId: child.scopeId,
        laneKey: child.laneKey ?? null,
        forkCheckpointId: checkpoint.checkpointId,
      }).slice(7, 39)}`;
      const roots: WorkflowMutableWorkspaceRoot[] = [];
      try {
        for (const root of checkpoint.roots) {
          roots.push({
            semanticPath: root.semanticPath,
            objectParent: root.objectParent,
            projectRelative: root.projectRelative,
            path: path.join(root.objectParent, objectId),
            inspection: await mutableSnapshotOrRecover({
              helper: this.options.helper,
              sourcePath: root.path,
              parentPath: root.objectParent,
              name: objectId,
              expectedSource: root.inspection,
              signal: input.signal,
            }),
          });
        }
        await this.ensureQuotaMembership(
          roots,
          "mutation",
          input.signal,
        );
      } catch (error) {
        await this.recordStorageExhaustion(error, checkpoint.roots);
        if (roots.length) {
          await this.retireRoots(
            objectId,
            roots,
            false,
            input.signal,
          ).catch(() => undefined);
        }
        throw error;
      }
      const branch: ScopeWorkspaceRuntime = {
        scopeId: child.scopeId,
        generationId: initialWorkspaceGenerationId({
          runId,
          scopeId: child.scopeId,
          objectId,
        }),
        objectId,
        roots,
        lineageHash: parent.lineageHash,
        generationAnchorHash: checkpoint.checkpointHash,
        forkCheckpointId: checkpoint.checkpointId,
        agentViews: {},
      };
      this.branches.set(child.scopeId, branch);
      const durable = this.options.database.readScopeWorkspace(child.scopeId);
      const createdAt = durable?.createdAt ?? this.timestamp();
      this.options.database.recordScopeWorkspace({
        scopeId: child.scopeId,
        generationId: branch.generationId,
        objectId,
        forkCheckpointId: checkpoint.checkpointId,
        ...(durable?.currentCheckpointId
          ? { currentCheckpointId: durable.currentCheckpointId }
          : {}),
        state: durable?.state ?? "mutable",
        authorityHash: workspaceAuthorityHash(roots),
        createdAt,
        updatedAt: durable?.updatedAt ?? createdAt,
        lineageHash: branch.lineageHash,
        generationAnchorHash: branch.generationAnchorHash,
        roots: generationRoots(roots),
      });
    }
  }

  async join(input: {
    operationId: string;
    lanes: Array<{
      scopeId: string;
      outcome: "success" | "failure" | "cancelled";
      terminalKey: string;
    }>;
    signal: AbortSignal;
  }): Promise<void> {
    const operation = this.options.database.readOperation(input.operationId);
    if (!operation) throw new Error("Workflow join operation disappeared");
    const forkRecord = this.options.database
      .listPhysicalWorkspaceCheckpoints()
      .find(checkpoint =>
        checkpoint.operationId === `${input.operationId}:fork`);
    const forkCheckpoint = this.forkCheckpoints.get(input.operationId)
      ?? (forkRecord
        ? await this.validateCheckpoint(
            checkpointFromRecord(forkRecord),
            input.signal,
            this.scopeRuntime(operation.scopeId),
          )
        : undefined);
    if (!forkCheckpoint) {
      throw new Error(
        `Workflow join ${input.operationId} lacks its fork checkpoint`,
      );
    }
    this.forkCheckpoints.set(input.operationId, forkCheckpoint);
    for (const lane of input.lanes) {
      const scopeId = lane.scopeId;
      const branch = this.branches.get(scopeId);
      if (!branch) throw new Error(`Workflow join lost branch ${scopeId}`);
      await this.validateMutableRoots(branch.roots, input.signal);
      const scope = this.options.database.readScope(scopeId);
      const workspace = this.options.database.readScopeWorkspace(scopeId);
      const terminal = workspace?.currentCheckpointId
        ? this.options.database.readPhysicalWorkspaceCheckpoint(
            workspace.currentCheckpointId,
          )
        : undefined;
      if (
        !scope
        || scope.status === "active"
        || scope.terminalKey !== lane.terminalKey
        || scopeLaneOutcome(scope.status) !== lane.outcome
        || !terminal
        || terminal.scopeId !== scopeId
        || terminal.ownerOperationId !== operation.operationId
        || terminal.operationId
          !== `${operation.operationId}:lane-${
            scopeId.slice("scope_".length)
          }`
      ) {
        throw new Error(
          `Workflow join lane ${scopeId} lacks its terminal checkpoint`,
        );
      }
      this.options.database.recordWorkspaceEdge({
        edgeId: `edge_${stableHash({
          format: "pi-workflow-join-evidence-edge",
          operationId: input.operationId,
          parentScopeId: operation.scopeId,
          childScopeId: scopeId,
          checkpointId: terminal.checkpointId,
          terminalKey: lane.terminalKey,
          outcome: lane.outcome,
        }).slice(7, 39)}`,
        kind: "join-evidence",
        operationId: input.operationId,
        parentScopeId: operation.scopeId,
        childScopeId: scopeId,
        sourceCheckpointId: terminal.checkpointId,
        laneTerminalKey: lane.terminalKey,
        laneOutcome: lane.outcome,
        createdAt: terminal.createdAt,
      });
      await this.closeScopeViews(branch);
    }
    this.options.database.resumeScopeWorkspaceAtJoin({
      scopeId: operation.scopeId,
      operationId: input.operationId,
      forkCheckpointId: forkCheckpoint.checkpointId,
      at: this.timestamp(),
    });
  }

  async recover(input: { signal: AbortSignal }): Promise<void> {
    if (!this.root) throw new Error("Workspace graph lacks its root W");
    for (const replacement of this.options.database
      .listWorkspaceReplacements()) {
      if (replacement.state === "retired") continue;
      await this.replaceScopeWorkspaceFromCheckpoint({
        scopeId: replacement.scopeId,
        operationId: replacement.operationId,
        sourceCheckpointId: replacement.sourceCheckpointId,
        targetCheckpointId: replacement.targetCheckpointId,
        signal: input.signal,
      });
    }
    const scopes = this.options.database.listScopes();
    const byOwner = new Map<string, typeof scopes>();
    for (const scope of scopes) {
      if (!scope.ownerOperationId) continue;
      const owned = byOwner.get(scope.ownerOperationId) ?? [];
      owned.push(scope);
      byOwner.set(scope.ownerOperationId, owned);
    }
    const operations = this.options.database.listOperations();
    for (const operation of operations) {
      if (operation.kind !== "parallel" && operation.kind !== "map") continue;
      const children = byOwner.get(operation.operationId) ?? [];
      if (!children.length) continue;
      await this.fork({
        operationId: operation.operationId,
        parentScopeId: operation.scopeId,
        childScopes: children.map(scope => ({
          scopeId: scope.scopeId,
          ...(scope.laneKey ? { laneKey: scope.laneKey } : {}),
        })),
        signal: input.signal,
      });
    }
    for (const checkpoint of this.options.database
      .listPhysicalWorkspaceCheckpoints()) {
      if (!this.options.database.readScopeWorkspace(checkpoint.scopeId)) {
        continue;
      }
      await this.restoreCheckpoint(checkpointFromRecord(checkpoint), input.signal);
    }
    for (const operation of operations) {
      if (operation.kind !== "parallel" && operation.kind !== "map") continue;
      const children = byOwner.get(operation.operationId) ?? [];
      if (!children.length) continue;
      if (
        operation.status === "completed"
        || operation.status === "failed"
      ) {
        await this.join({
          operationId: operation.operationId,
          lanes: children
            .filter(scope => scope.status !== "active")
            .map(scope => ({
              scopeId: scope.scopeId,
              outcome: scopeLaneOutcome(scope.status),
              terminalKey: scope.terminalKey!,
            })),
          signal: input.signal,
        });
      }
    }
  }

  async retire(input: {
    root?: boolean;
    branches?: boolean;
    checkpoints?: boolean;
    signal?: AbortSignal;
  }): Promise<void> {
    await this.closeViews();
    const signal = input.signal ?? new AbortController().signal;
    if (input.checkpoints) {
      for (const checkpoint of [...this.checkpoints.values()]) {
        await this.retireRoots(
          checkpoint.objectId,
          checkpoint.roots,
          true,
          signal,
        );
        this.checkpoints.delete(checkpoint.checkpointId);
      }
    }
    if (input.branches) {
      for (const [scopeId, branch] of this.branches) {
        await this.retireRoots(branch.objectId, branch.roots, false, signal);
        this.options.database.updateScopeWorkspaceState({
          scopeId,
          state: "retired",
          at: this.timestamp(),
        });
        this.branches.delete(scopeId);
      }
    }
    if (input.root && this.root) {
      await this.retireRoots(
        this.root.objectId,
        this.root.roots,
        false,
        signal,
      );
      this.options.database.updateScopeWorkspaceState({
        scopeId: this.root.scopeId,
        state: "retired",
        at: this.timestamp(),
      });
      this.root = undefined;
    }
  }

  async close(): Promise<void> {
    await this.closeViews();
  }

  private async captureCheckpoint(input: {
    operationId: string;
    objectId: string;
    scopeId: string;
    signal: AbortSignal;
  }): Promise<WorkflowWorkspaceCheckpoint> {
    assertWorkspaceCoordinator();
    const mutableRoots = await this.mutableRoots(input.scopeId, input.signal);
    const roots: WorkflowWorkspaceCheckpointRoot[] = [];
    try {
      for (const mutable of mutableRoots) {
        const inspection = await snapshotOrRecover({
          helper: this.options.helper,
          sourcePath: mutable.path,
          parentPath: mutable.objectParent,
          name: input.objectId,
          expectedSource: mutable.inspection,
          signal: input.signal,
        });
        roots.push(workspaceCheckpointRoot({
          runId: this.options.database.readRun().runId,
          semanticPath: mutable.semanticPath,
          objectParent: mutable.objectParent,
          projectRelative: mutable.projectRelative,
          objectId: input.objectId,
          inspection,
        }));
      }
      await this.ensureQuotaMembership(
        roots,
        "checkpoint",
        input.signal,
      );
    } catch (error) {
      await this.recordStorageExhaustion(error, mutableRoots);
      if (roots.length) {
        await this.retireRoots(
          input.objectId,
          roots,
          true,
          input.signal,
        ).catch(() => undefined);
      }
      throw error;
    }
    try {
      const metadata = await this.options.inspect({
        operationId: input.operationId,
        scopeId: input.scopeId,
        objectId: input.objectId,
        roots,
        signal: input.signal,
      });
      const changedPaths = normalizeChangedPaths(metadata.changedPaths);
      const runId = this.options.database.readRun().runId;
      const body = {
        format: "pi-workflow-workspace-checkpoint" as const,
        checkpointId: `checkpoint_${stableHash({
          format: "pi-workflow-workspace-checkpoint",
          runId,
          operationId: input.operationId,
          objectId: input.objectId,
          scopeId: input.scopeId,
        }).slice(7, 39)}`,
        operationId: input.operationId,
        scopeId: input.scopeId,
        objectId: input.objectId,
        stateHash: exactHash(metadata.stateHash, "workspace state hash"),
        inventoryHash: exactHash(
          metadata.inventoryHash,
          "workspace inventory hash",
        ),
        changedPaths,
        roots,
        createdAt: this.timestamp(),
      };
      return normalizeWorkspaceCheckpoint({
        ...body,
        checkpointHash: stableHash(body),
      });
    } catch (error) {
      await this.retireRoots(
        input.objectId,
        roots,
        true,
        input.signal,
      ).catch(() => undefined);
      throw error;
    }
  }

  private persistCheckpoint(checkpoint: WorkflowWorkspaceCheckpoint): void {
    const ownerOperationId = checkpoint.operationId.replace(
      /:[a-z][a-z0-9-]*$/u,
      "",
    );
    this.options.database.recordPhysicalWorkspaceCheckpoint({
      checkpointId: checkpoint.checkpointId,
      ownerOperationId,
      operationId: checkpoint.operationId,
      scopeId: checkpoint.scopeId,
      generationId: this.scopeRuntime(checkpoint.scopeId).generationId,
      objectId: checkpoint.objectId,
      stateHash: checkpoint.stateHash,
      inventoryHash: checkpoint.inventoryHash,
      changedPaths: checkpoint.changedPaths,
      createdAt: checkpoint.createdAt,
      checkpointHash: checkpoint.checkpointHash,
      roots: checkpoint.roots.map(root => ({
        semanticPath: root.semanticPath,
        objectParent: root.objectParent,
        projectRelative: root.projectRelative,
        objectPath: root.path,
        inspection: structuredClone(root.inspection) as unknown as JsonObject,
        authorityHash: root.authorityHash,
        receiptHash: root.receiptHash,
      })),
    });
  }

  private scopeRuntime(scopeId: string): ScopeWorkspaceRuntime {
    const run = this.options.database.readRun();
    const runtime = scopeId === run.rootScopeId
      ? this.root
      : this.branches.get(scopeId);
    if (!runtime) {
      throw new Error(`Workflow scope ${scopeId} lacks a workspace`);
    }
    return runtime;
  }

  private setScopeRuntime(runtime: ScopeWorkspaceRuntime): void {
    const run = this.options.database.readRun();
    if (runtime.scopeId === run.rootScopeId) this.root = runtime;
    else this.branches.set(runtime.scopeId, runtime);
  }

  private async recoverReplacementRoots(
    replacement: WorkflowWorkspaceReplacementRecord,
    target: WorkflowWorkspaceCheckpoint,
    oldRuntime: ScopeWorkspaceRuntime,
    signal: AbortSignal,
  ): Promise<WorkflowMutableWorkspaceRoot[]> {
    if (replacement.state === "pending") {
      const roots: WorkflowMutableWorkspaceRoot[] = [];
      try {
        for (const checkpointRoot of target.roots) {
          const inspection = await mutableSnapshotOrRecover({
            helper: this.options.helper,
            sourcePath: checkpointRoot.path,
            parentPath: checkpointRoot.objectParent,
            name: replacement.newObjectId,
            expectedSource: checkpointRoot.inspection,
            signal,
          });
          const children = await this.options.helper.children(
            path.join(checkpointRoot.objectParent, replacement.newObjectId),
            signal,
          );
          if (children.hasChildren) {
            throw new Error(
              `Workspace replacement root ${checkpointRoot.semanticPath} contains nested subvolumes`,
            );
          }
          roots.push({
            semanticPath: checkpointRoot.semanticPath,
            objectParent: checkpointRoot.objectParent,
            projectRelative: checkpointRoot.projectRelative,
            path: path.join(
              checkpointRoot.objectParent,
              replacement.newObjectId,
            ),
            inspection,
          });
        }
        await this.ensureQuotaMembership(roots, "mutation", signal);
        return roots;
      } catch (error) {
        await this.recordStorageExhaustion(error, target.roots);
        if (roots.length) {
          await this.retireRootsAtStorageName(
            replacement.newObjectId,
            roots,
            false,
            signal,
          ).catch(() => undefined);
        }
        throw error;
      }
    }
    if (replacement.state === "prepared") {
      const generation = this.options.database.readWorkspaceGeneration(
        replacement.newGenerationId,
      );
      if (!generation) {
        throw new Error("Prepared workspace replacement lost generation");
      }
      return await this.rootsFromGenerationDuringReplacement(
        replacement,
        generation,
        signal,
      );
    }
    return await this.rootsAtStorageName(
      target,
      replacement.oldObjectId,
      signal,
      oldRuntime.roots,
    );
  }

  private async inspectReplacementRoots(input: {
    operationId: string;
    scopeId: string;
    objectId: string;
    roots: WorkflowMutableWorkspaceRoot[];
    signal: AbortSignal;
  }): Promise<WorkflowWorkspaceCheckpointMetadata> {
    return await this.options.inspect({
      operationId: input.operationId,
      scopeId: input.scopeId,
      objectId: input.objectId,
      roots: input.roots.map(root => ({
        ...root,
        inspection: structuredClone(root.inspection),
        authorityHash: stableHash(btrfsPhysicalAuthority(root.inspection)),
        receiptHash: stableHash({
          format: "pi-workflow-workspace-replacement-inspection-root",
          objectId: input.objectId,
          semanticPath: root.semanticPath,
          authority: btrfsPhysicalAuthority(root.inspection),
        }),
      })),
      signal: input.signal,
    });
  }

  private async exchangeReplacementRoots(
    replacement: WorkflowWorkspaceReplacementRecord,
    oldRuntime: ScopeWorkspaceRuntime,
    stagedRoots: WorkflowMutableWorkspaceRoot[],
    signal: AbortSignal,
  ): Promise<void> {
    if (stagedRoots.length !== oldRuntime.roots.length) {
      throw new Error("Workspace replacement root count changed");
    }
    for (let index = 0; index < stagedRoots.length; index++) {
      const staged = stagedRoots[index]!;
      const old = oldRuntime.roots[index]!;
      if (
        staged.semanticPath !== old.semanticPath
        || staged.objectParent !== old.objectParent
      ) {
        throw new Error("Workspace replacement root order changed");
      }
      const oldPath = path.join(old.objectParent, replacement.oldObjectId);
      const displacedPath = path.join(
        old.objectParent,
        replacement.newObjectId,
      );
      if (await exists(displacedPath)) {
        // Before exchange, stagedPath is the replacement. After exchange it
        // is the displaced old W. Exact UUIDs distinguish the two states.
        const [active, other] = await Promise.all([
          this.options.helper.inspect(oldPath, signal),
          this.options.helper.inspect(displacedPath, signal),
        ]);
        const exchanged = stableHash(btrfsPhysicalAuthority(active))
            === stableHash(btrfsPhysicalAuthority(staged.inspection))
          && stableHash(btrfsPhysicalAuthority(other))
            === stableHash(btrfsPhysicalAuthority(old.inspection));
        if (exchanged) continue;
        const notExchanged = stableHash(btrfsPhysicalAuthority(active))
            === stableHash(btrfsPhysicalAuthority(old.inspection))
          && stableHash(btrfsPhysicalAuthority(other))
            === stableHash(btrfsPhysicalAuthority(staged.inspection));
        if (!notExchanged) {
          throw new Error(
            `Workspace replacement ${old.semanticPath} changed swap authority`,
          );
        }
      } else {
        throw new Error(
          `Workspace replacement ${old.semanticPath} lost a swap endpoint`,
        );
      }
      await this.options.helper.renameWithinHost({
        rootPath: old.objectParent,
        parentRelative: ".",
        fromName: replacement.oldObjectId,
        toName: replacement.newObjectId,
        mode: "exchange",
        signal,
      });
      const [active, displaced] = await Promise.all([
        this.options.helper.inspect(oldPath, signal),
        this.options.helper.inspect(displacedPath, signal),
      ]);
      if (
        active.readOnly
        || stableHash(btrfsPhysicalAuthority(active))
          !== stableHash(btrfsPhysicalAuthority(staged.inspection))
        || displaced.readOnly
        || stableHash(btrfsPhysicalAuthority(displaced))
          !== stableHash(btrfsPhysicalAuthority(old.inspection))
      ) {
        throw new Error(
          `Workspace replacement ${old.semanticPath} swap changed authority`,
        );
      }
    }
  }

  private async rootsAtStorageName(
    checkpoint: WorkflowWorkspaceCheckpoint,
    storageName: string,
    signal: AbortSignal,
    expectedRoots?: readonly WorkflowMutableWorkspaceRoot[],
  ): Promise<WorkflowMutableWorkspaceRoot[]> {
    const roots = checkpoint.roots.map((root, index) => ({
      semanticPath: root.semanticPath,
      objectParent: root.objectParent,
      projectRelative: root.projectRelative,
      path: path.join(root.objectParent, storageName),
      inspection: expectedRoots?.[index]?.inspection ?? root.inspection,
    }));
    for (const [index, root] of roots.entries()) {
      const inspected = await this.options.helper.inspect(root.path, signal);
      const expected = expectedRoots?.[index];
      if (
        inspected.readOnly
        || inspected.filesystemUuid !== root.inspection.filesystemUuid
        || inspected.metadataUuid !== root.inspection.metadataUuid
        || (
          expected
            ? stableHash(btrfsPhysicalAuthority(inspected))
              !== stableHash(btrfsPhysicalAuthority(expected.inspection))
            : inspected.parentUuid
              !== checkpoint.roots[index]!.inspection.subvolumeUuid
        )
      ) {
        throw new Error(
          `Workspace replacement root ${root.semanticPath} changed authority`,
        );
      }
      const children = await this.options.helper.children(root.path, signal);
      if (children.hasChildren) {
        throw new Error(
          `Workspace replacement root ${root.semanticPath} contains nested subvolumes`,
        );
      }
      root.inspection = inspected;
    }
    return roots;
  }

  private async rootsFromGeneration(
    generation: WorkflowWorkspaceGenerationRecord,
    signal: AbortSignal,
  ): Promise<WorkflowMutableWorkspaceRoot[]> {
    return await this.rootsFromGenerationAtStorageName(
      generation,
      generation.storageName,
      signal,
    );
  }

  private rootsFromGenerationEvidence(
    generation: WorkflowWorkspaceGenerationRecord,
  ): WorkflowMutableWorkspaceRoot[] {
    return generation.roots.map(root => ({
      semanticPath: root.semanticPath,
      objectParent: root.objectParent,
      projectRelative: root.projectRelative,
      path: path.join(root.objectParent, generation.storageName),
      inspection: structuredClone(
        root.inspection,
      ) as unknown as BtrfsSubvolumeInspection,
    }));
  }

  private async rootsFromGenerationAtStorageName(
    generation: WorkflowWorkspaceGenerationRecord,
    storageName: string,
    signal: AbortSignal,
  ): Promise<WorkflowMutableWorkspaceRoot[]> {
    const roots = generation.roots.map(root => ({
      semanticPath: root.semanticPath,
      objectParent: root.objectParent,
      projectRelative: root.projectRelative,
      path: path.join(root.objectParent, storageName),
      inspection: structuredClone(
        root.inspection,
      ) as unknown as BtrfsSubvolumeInspection,
    }));
    return await this.validateMutableRoots(roots, signal);
  }

  private async rootsFromGenerationDuringReplacement(
    replacement: WorkflowWorkspaceReplacementRecord,
    generation: WorkflowWorkspaceGenerationRecord,
    signal: AbortSignal,
  ): Promise<WorkflowMutableWorkspaceRoot[]> {
    const roots: WorkflowMutableWorkspaceRoot[] = [];
    for (const root of generation.roots) {
      signal.throwIfAborted();
      const oldPath = path.join(root.objectParent, replacement.oldObjectId);
      const newPath = path.join(root.objectParent, replacement.newObjectId);
      const [atOld, atNew] = await Promise.all([
        this.options.helper.inspect(oldPath, signal),
        this.options.helper.inspect(newPath, signal),
      ]);
      const authorityHash = root.authorityHash;
      const oldMatches = stableHash(btrfsPhysicalAuthority(atOld))
        === authorityHash;
      const newMatches = stableHash(btrfsPhysicalAuthority(atNew))
        === authorityHash;
      if (oldMatches === newMatches) {
        throw new Error(
          `Workspace replacement root ${root.semanticPath} has ambiguous generation authority`,
        );
      }
      const inspection = oldMatches ? atOld : atNew;
      roots.push({
        semanticPath: root.semanticPath,
        objectParent: root.objectParent,
        projectRelative: root.projectRelative,
        path: oldMatches ? oldPath : newPath,
        inspection,
      });
    }
    return roots;
  }

  private replacementResult(
    replacement: WorkflowWorkspaceReplacementRecord,
    generation: WorkflowWorkspaceGenerationRecord,
    target: WorkflowWorkspaceCheckpoint,
  ): WorkflowWorkspaceReplacement {
    return {
      replacementId: replacement.replacementId,
      scopeId: replacement.scopeId,
      operationId: replacement.operationId,
      sourceCheckpointId: replacement.sourceCheckpointId,
      targetCheckpointId: replacement.targetCheckpointId,
      generationId: generation.generationId,
      objectId: replacement.oldObjectId,
      stateHash: target.stateHash,
      inventoryHash: target.inventoryHash,
      authorityHash: generation.authorityHash,
      receiptHash: workflowWorkspaceReplacementReceiptHash({
        replacementId: replacement.replacementId,
        generationId: generation.generationId,
        targetCheckpointHash: target.checkpointHash,
        authorityHash: generation.authorityHash,
      }),
    };
  }

  private async assertReplacementInventory(input: {
    replacement: WorkflowWorkspaceReplacementRecord;
    target: WorkflowWorkspaceCheckpoint;
    roots: WorkflowMutableWorkspaceRoot[];
    signal: AbortSignal;
  }): Promise<void> {
    const metadata = await this.inspectReplacementRoots({
      operationId: input.replacement.operationId,
      scopeId: input.replacement.scopeId,
      objectId: input.replacement.oldObjectId,
      roots: input.roots,
      signal: input.signal,
    });
    const imported = this.options.database
      .readPhysicalWorkspaceCheckpointImport(
        input.target.checkpointId,
      );
    if (
      metadata.stateHash !== input.target.stateHash
      || metadata.inventoryHash !== input.target.inventoryHash
      || !imported && stableJson(metadata.changedPaths)
        !== stableJson(input.target.changedPaths)
    ) {
      throw new Error(
        "Workspace replacement active inventory changed authority",
      );
    }
  }

  private async mutableRoots(
    scopeId: string,
    signal: AbortSignal,
  ): Promise<WorkflowMutableWorkspaceRoot[]> {
    return await this.validateMutableRoots(
      this.scopeRuntime(scopeId).roots,
      signal,
    );
  }

  private async validateMutableRoots(
    roots: WorkflowMutableWorkspaceRoot[],
    signal: AbortSignal,
  ): Promise<WorkflowMutableWorkspaceRoot[]> {
    for (const root of roots) {
      const inspection = await this.options.helper.inspect(root.path, signal);
      if (
        inspection.readOnly
        || stableHash(btrfsPhysicalAuthority(inspection))
          !== stableHash(btrfsPhysicalAuthority(root.inspection))
      ) {
        throw new Error(
          `Mutable workspace root ${root.semanticPath} changed authority`,
        );
      }
      root.inspection = inspection;
    }
    return roots;
  }

  private async ensureQuotaMembership(
    roots: readonly (
      WorkflowMutableWorkspaceRoot | WorkflowWorkspaceCheckpointRoot
    )[],
    observationKind: "mutation" | "checkpoint",
    signal: AbortSignal,
  ): Promise<void> {
    const run = this.options.database.readRun();
    const quotas = new Map(
      this.options.database.listRunStorageQuotas().map(quota =>
        [quota.filesystemUuid, quota]),
    );
    for (const root of roots) {
      const reserve = await (
        this.options.assertStorageReserve
          ?? assertWorkflowStorageReserve
      )(root.objectParent, "mutation");
      const quota = quotas.get(root.inspection.filesystemUuid);
      if (!quota) continue;
      if (
        quota.metadataUuid !== root.inspection.metadataUuid
        || quota.state !== "active"
      ) {
        throw new Error(
          `Workspace root ${root.semanticPath} lacks active quota authority`,
        );
      }
      const physical = await (
        this.physicalClient ??= WorkflowPrivilegedPhysicalClient.open(
          this.options.nativeRoot,
          this.physicalClientOptions(),
        )
      );
      const observation = await physical.inspectRunQuotaMember({
        root: root.objectParent,
        runId: run.runId,
        filesystemUuid: root.inspection.filesystemUuid,
        metadataUuid: root.inspection.metadataUuid,
        subvolumeId: root.inspection.subvolumeId,
        signal,
      });
      const observedAt = this.timestamp();
      this.options.database.recordRunStorageQuota({
        filesystemUuid: root.inspection.filesystemUuid,
        metadataUuid: root.inspection.metadataUuid,
        qgroupId: observation.qgroupId,
        statusFlags: observation.statusFlags,
        referencedBytes: observation.referencedBytes,
        exclusiveBytes: observation.exclusiveBytes,
        maximumExclusiveBytes: observation.maximumExclusiveBytes,
        receiptHash: stableHash({
          format: "pi-workflow-run-quota-observation",
          runId: run.runId,
          ...observation,
          observedAt,
        }),
        observedAt,
      });
      this.options.database.recordRunStorageQuotaMember({
        filesystemUuid: root.inspection.filesystemUuid,
        subvolumeId: root.inspection.subvolumeId,
        subvolumeUuid: root.inspection.subvolumeUuid,
        objectPath: root.path,
        authorityHash: stableHash(btrfsPhysicalAuthority(root.inspection)),
        assignedAt: observedAt,
      });
      this.options.database.recordRunStorageObservation({
        filesystemUuid: root.inspection.filesystemUuid,
        kind: observationKind,
        capacityBytes: reserve.capacityBytes,
        availableBytes: reserve.availableBytes,
        requiredReserveBytes: reserve.requiredBytes,
        referencedBytes: observation.referencedBytes,
        exclusiveBytes: observation.exclusiveBytes,
        observedAt,
      });
    }
  }

  private async recordStorageExhaustion(
    error: unknown,
    roots: readonly (
      WorkflowMutableWorkspaceRoot | WorkflowWorkspaceCheckpointRoot
    )[],
  ): Promise<void> {
    const exhaustion = normalizeStorageError(
      error,
      "Workflow workspace storage",
    );
    if (!(exhaustion instanceof WorkflowStorageExhaustionError)) return;
    const quotas = new Map(
      this.options.database.listRunStorageQuotas().map(quota =>
        [quota.filesystemUuid, quota]),
    );
    const seen = new Set<string>();
    for (const root of roots) {
      const quota = quotas.get(root.inspection.filesystemUuid);
      if (!quota || seen.has(quota.filesystemUuid)) continue;
      seen.add(quota.filesystemUuid);
      const reserve = await (
        this.options.inspectStorageReserve
          ?? inspectWorkflowStorageReserve
      )(root.objectParent, "mutation");
      const observedAt = this.timestamp();
      if (exhaustion.kind === "quota") {
        this.options.database.markRunStorageQuotaExceeded({
          filesystemUuid: quota.filesystemUuid,
          at: observedAt,
        });
      }
      this.options.database.recordRunStorageObservation({
        filesystemUuid: quota.filesystemUuid,
        kind: "exceeded",
        capacityBytes: reserve.capacityBytes,
        availableBytes: reserve.availableBytes,
        requiredReserveBytes: reserve.requiredBytes,
        ...(quota.referencedBytes
          ? { referencedBytes: quota.referencedBytes }
          : {}),
        ...(quota.exclusiveBytes
          ? { exclusiveBytes: quota.exclusiveBytes }
          : {}),
        observedAt,
      });
    }
  }

  private async enforceQuotaMembership(
    roots: readonly (
      WorkflowMutableWorkspaceRoot | WorkflowWorkspaceCheckpointRoot
    )[],
    observationKind: "mutation" | "checkpoint",
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.ensureQuotaMembership(
        roots,
        observationKind,
        signal,
      );
    } catch (error) {
      await this.recordStorageExhaustion(error, roots);
      throw error;
    }
  }

  private physicalClientOptions(): {
    requireRootOwnership: boolean;
  } {
    return {
      requireRootOwnership: Boolean(
        process.env.PI_WORKFLOW_RELEASE_ROOT,
      ),
    };
  }

  private async createWorkspaceView(
    runtime: ScopeWorkspaceRuntime,
    access: "read" | "write",
    signal: AbortSignal,
  ): Promise<WorkflowProjectPrefixView> {
    const [primary, ...auxiliary] = runtime.roots;
    if (!primary || primary.semanticPath !== ".") {
      throw new Error("Scope workspace lacks its primary root");
    }
    return await (this.options.createView ?? createWorkflowProjectPrefixView)({
      runId: this.options.database.readRun().runId,
      viewSuffix: `scope-${runtime.scopeId.slice(-12)}-${access}`,
      objectParent: primary.objectParent,
      objectId: runtime.objectId,
      projectRelative: primary.projectRelative,
      cwdRelative: this.options.cwdRelative,
      inspection: primary.inspection,
      access: access === "write" ? "read-write" : "read-only",
      helperPath: this.idmapHelperPath(),
      auxiliaryRoots: auxiliary.map(root => ({
        semanticPath: root.semanticPath,
        objectParent: root.objectParent,
        objectId: runtime.objectId,
        projectRelative: root.projectRelative,
        inspection: root.inspection,
      })),
      signal,
    });
  }

  private async closeViews(): Promise<void> {
    const views: WorkflowProjectPrefixView[] = [];
    if (this.root) {
      views.push(...Object.values(this.root.agentViews));
      this.root.agentViews = {};
    }
    for (const branch of this.branches.values()) {
      views.push(...Object.values(branch.agentViews));
      branch.agentViews = {};
    }
    views.push(...this.checkpointViews.values());
    this.checkpointViews.clear();
    for (const view of views) await view.close();
  }

  private async closeScopeViews(
    runtime: ScopeWorkspaceRuntime,
  ): Promise<void> {
    const views = Object.values(runtime.agentViews);
    runtime.agentViews = {};
    for (const view of views) await view.close();
  }

  private async retireRoots(
    objectId: string,
    roots: readonly (
      WorkflowMutableWorkspaceRoot | WorkflowWorkspaceCheckpointRoot
    )[],
    expectedReadOnly: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    await this.retireRootsAtStorageName(
      objectId,
      roots,
      expectedReadOnly,
      signal,
    );
  }

  private async retireRootsAtStorageName(
    storageName: string,
    roots: readonly (
      WorkflowMutableWorkspaceRoot | WorkflowWorkspaceCheckpointRoot
    )[],
    expectedReadOnly: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const physical = await (
      this.physicalClient ??= WorkflowPrivilegedPhysicalClient.open(
        this.options.nativeRoot,
        this.physicalClientOptions(),
      )
    );
    for (const root of roots) {
      const target = path.join(root.objectParent, storageName);
      try {
        await fs.promises.lstat(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          this.options.database.retireRunStorageQuotaMember({
            filesystemUuid: root.inspection.filesystemUuid,
            subvolumeUuid: root.inspection.subvolumeUuid,
            at: this.timestamp(),
          });
          continue;
        }
        throw error;
      }
      const inspection = await this.options.helper.inspect(target, signal);
      if (
        inspection.readOnly !== expectedReadOnly
        || stableHash(btrfsPhysicalAuthority(inspection))
          !== stableHash(btrfsPhysicalAuthority(root.inspection))
      ) {
        throw new Error(
          `Workspace retirement changed ${root.semanticPath} authority`,
        );
      }
      await physical.retireSubvolume({
        parent: root.objectParent,
        objectId: storageName,
        inspection,
        signal,
      });
      this.options.database.retireRunStorageQuotaMember({
        filesystemUuid: inspection.filesystemUuid,
        subvolumeUuid: inspection.subvolumeUuid,
        at: this.timestamp(),
      });
    }
  }

  private idmapHelperPath(): string {
    return path.join(
      this.options.nativeRoot,
      "native",
      "workflow-idmap-mount",
    );
  }

  private timestamp(): string {
    return (this.options.now ?? (() => new Date()))().toISOString();
  }
}

function workspaceCheckpointRoot(input: {
  runId: string;
  semanticPath: string;
  objectParent: string;
  projectRelative: string;
  objectId: string;
  inspection: BtrfsSubvolumeInspection;
}): WorkflowWorkspaceCheckpointRoot {
  const inspection = structuredClone(input.inspection);
  const authorityHash = stableHash(btrfsPhysicalAuthority(inspection));
  return {
    semanticPath: input.semanticPath,
    objectParent: input.objectParent,
    projectRelative: input.projectRelative,
    path: path.join(input.objectParent, input.objectId),
    inspection,
    authorityHash,
    receiptHash: workspaceCheckpointRootReceipt({
      runId: input.runId,
      semanticPath: input.semanticPath,
      objectId: input.objectId,
      authorityHash,
    }),
  };
}

function workspaceCheckpointRootReceipt(input: {
  runId: string;
  semanticPath: string;
  objectId: string;
  authorityHash: string;
}): string {
  return stableHash({
    format: "pi-workflow-workspace-checkpoint-root-receipt",
    ...input,
  });
}

async function snapshotOrRecover(input: {
  helper: BtrfsNativeHelper;
  sourcePath: string;
  parentPath: string;
  name: string;
  expectedSource: BtrfsSubvolumeInspection;
  signal: AbortSignal;
}): Promise<BtrfsSubvolumeInspection> {
  const target = path.join(input.parentPath, input.name);
  if (await exists(target)) {
    const inspection = await input.helper.inspect(target, input.signal);
    if (
      !inspection.readOnly
      || inspection.filesystemUuid !== input.expectedSource.filesystemUuid
      || inspection.metadataUuid !== input.expectedSource.metadataUuid
      || inspection.parentUuid !== input.expectedSource.subvolumeUuid
    ) {
      throw new Error(
        `Recovered workspace checkpoint ${input.name} changed lineage`,
      );
    }
    return inspection;
  }
  await assertWorkflowStorageReserve(input.parentPath, "mutation");
  let result;
  try {
    result = await input.helper.snapshot({
      sourcePath: input.sourcePath,
      parentPath: input.parentPath,
      name: input.name,
      readOnly: true,
      expectedSource: input.expectedSource,
      signal: input.signal,
    });
  } catch (error) {
    throw normalizeStorageError(error, "Workspace checkpoint snapshot");
  }
  return btrfsSnapshotInspection(result);
}

async function mutableSnapshotOrRecover(input: {
  helper: BtrfsNativeHelper;
  sourcePath: string;
  parentPath: string;
  name: string;
  expectedSource: BtrfsSubvolumeInspection;
  signal: AbortSignal;
}): Promise<BtrfsSubvolumeInspection> {
  const target = path.join(input.parentPath, input.name);
  if (await exists(target)) {
    const inspection = await input.helper.inspect(target, input.signal);
    if (
      inspection.readOnly
      || inspection.filesystemUuid !== input.expectedSource.filesystemUuid
      || inspection.metadataUuid !== input.expectedSource.metadataUuid
      || inspection.parentUuid !== input.expectedSource.subvolumeUuid
    ) {
      throw new Error(
        `Recovered branch workspace ${input.name} changed lineage`,
      );
    }
    return inspection;
  }
  await assertWorkflowStorageReserve(input.parentPath, "mutation");
  let result;
  try {
    result = await input.helper.snapshot({
      sourcePath: input.sourcePath,
      parentPath: input.parentPath,
      name: input.name,
      readOnly: false,
      expectedSource: input.expectedSource,
      signal: input.signal,
    });
  } catch (error) {
    throw normalizeStorageError(error, "Branch workspace snapshot");
  }
  return btrfsSnapshotInspection(result);
}

export function normalizeWorkspaceCheckpoint(
  input: unknown,
): WorkflowWorkspaceCheckpoint {
  const value = record(input);
  const keys = [
    "changedPaths",
    "checkpointHash",
    "checkpointId",
    "createdAt",
    "format",
    "inventoryHash",
    "objectId",
    "operationId",
    "roots",
    "scopeId",
    "stateHash",
  ];
  if (
    Object.keys(value).sort().join("\0") !== keys.sort().join("\0")
    || value.format !== "pi-workflow-workspace-checkpoint"
    || typeof value.checkpointId !== "string"
    || !/^checkpoint_[a-f0-9]{32}$/u.test(value.checkpointId)
    || typeof value.objectId !== "string"
    || !/^obj_[a-f0-9]{32}$/u.test(value.objectId)
    || typeof value.operationId !== "string"
    || !/^operation_[a-f0-9]{32}(?::[a-z][a-z0-9-]{0,63})?$/u
      .test(value.operationId)
    || typeof value.scopeId !== "string"
    || !/^scope_[a-f0-9]{32}$/u.test(value.scopeId)
    || typeof value.stateHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(value.stateHash)
    || typeof value.inventoryHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(value.inventoryHash)
    || typeof value.checkpointHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(value.checkpointHash)
    || typeof value.createdAt !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u
      .test(value.createdAt)
    || !Array.isArray(value.changedPaths)
    || !Array.isArray(value.roots)
  ) {
    throw new TypeError("Workspace checkpoint is invalid");
  }
  const changedPaths = normalizeChangedPaths(value.changedPaths);
  const objectId = value.objectId;
  const roots = value.roots.map((entry, index) => {
    const root = record(entry);
    const rootKeys = [
      "authorityHash",
      "inspection",
      "objectParent",
      "path",
      "projectRelative",
      "receiptHash",
      "semanticPath",
    ];
    if (
      Object.keys(root).sort().join("\0")
        !== rootKeys.sort().join("\0")
      || typeof root.semanticPath !== "string"
      || typeof root.objectParent !== "string"
      || path.resolve(root.objectParent) !== root.objectParent
      || typeof root.path !== "string"
      || root.path !== path.join(root.objectParent, objectId)
      || typeof root.projectRelative !== "string"
      || typeof root.authorityHash !== "string"
      || !/^sha256:[a-f0-9]{64}$/u.test(root.authorityHash)
      || typeof root.receiptHash !== "string"
      || !/^sha256:[a-f0-9]{64}$/u.test(root.receiptHash)
      || !root.inspection
      || typeof root.inspection !== "object"
      || Array.isArray(root.inspection)
      || index === 0 && root.semanticPath !== "."
    ) {
      throw new TypeError("Workspace checkpoint root is invalid");
    }
    return structuredClone(root) as unknown as WorkflowWorkspaceCheckpointRoot;
  });
  if (
    roots.length < 1
    || roots.length > 64
    || new Set(roots.map(root => root.semanticPath)).size !== roots.length
  ) {
    throw new TypeError("Workspace checkpoint roots are invalid");
  }
  const body = {
    format: value.format,
    checkpointId: value.checkpointId,
    operationId: value.operationId,
    scopeId: value.scopeId,
    objectId: value.objectId,
    stateHash: value.stateHash,
    inventoryHash: value.inventoryHash,
    changedPaths,
    roots,
    createdAt: value.createdAt,
  };
  if (stableHash(body) !== value.checkpointHash) {
    throw new TypeError("Workspace checkpoint hash is invalid");
  }
  return structuredClone({
    ...body,
    checkpointHash: value.checkpointHash,
  }) as WorkflowWorkspaceCheckpoint;
}

function checkpointFromRecord(
  record: WorkflowPhysicalWorkspaceCheckpointRecord,
): WorkflowWorkspaceCheckpoint {
  return normalizeWorkspaceCheckpoint({
    format: "pi-workflow-workspace-checkpoint",
    checkpointId: record.checkpointId,
    operationId: record.operationId,
    scopeId: record.scopeId,
    objectId: record.objectId,
    stateHash: record.stateHash,
    inventoryHash: record.inventoryHash,
    changedPaths: record.changedPaths,
    roots: record.roots.map(root => ({
      semanticPath: root.semanticPath,
      objectParent: root.objectParent,
      projectRelative: root.projectRelative,
      path: root.objectPath,
      inspection: root.inspection,
      authorityHash: root.authorityHash,
      receiptHash: root.receiptHash,
    })),
    createdAt: record.createdAt,
    checkpointHash: record.checkpointHash,
  });
}

function cloneMutableRoots(
  roots: readonly WorkflowMutableWorkspaceRoot[],
): WorkflowMutableWorkspaceRoot[] {
  if (roots.length < 1 || roots.length > 64) {
    throw new TypeError("Workspace roots exceed their bounds");
  }
  return roots.map(root => ({
    ...root,
    inspection: structuredClone(root.inspection),
  }));
}

function initialWorkspaceGenerationId(input: {
  runId: string;
  scopeId: string;
  objectId: string;
}): string {
  return `generation_${stableHash({
    format: "pi-workflow-initial-workspace-generation",
    ...input,
  }).slice(7, 39)}`;
}

function generationRoots(
  roots: readonly WorkflowMutableWorkspaceRoot[],
) {
  return roots.map(root => ({
    semanticPath: root.semanticPath,
    objectParent: root.objectParent,
    projectRelative: root.projectRelative,
    inspection: structuredClone(root.inspection) as unknown as JsonObject,
    authorityHash: stableHash(btrfsPhysicalAuthority(root.inspection)),
  }));
}

function assertWorkspaceRoots(
  objectId: string,
  roots: readonly WorkflowMutableWorkspaceRoot[],
): void {
  if (
    !/^obj_[a-f0-9]{32}$/u.test(objectId)
    || roots[0]?.semanticPath !== "."
    || new Set(roots.map(root => root.semanticPath)).size !== roots.length
    || roots.some(root =>
      path.resolve(root.objectParent) !== root.objectParent
      || root.path !== path.join(root.objectParent, objectId)
      || root.inspection.readOnly)
  ) {
    throw new TypeError("Mutable workspace roots changed authority");
  }
}

function workspaceAuthorityHash(
  roots: readonly WorkflowMutableWorkspaceRoot[],
): string {
  return stableHash({
    format: "pi-workflow-workspace-authority",
    roots: roots.map(root => ({
      semanticPath: root.semanticPath,
      authority: btrfsPhysicalAuthority(root.inspection),
    })),
  });
}

function workerWorkspaceCwd(root: string, cwd: string): string {
  const relative = path.relative(root, cwd);
  if (
    relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new Error("Workspace cwd escapes its view");
  }
  return relative && relative !== "."
    ? path.posix.join("/workspace", ...relative.split(path.sep))
    : "/workspace";
}

function normalizeChangedPaths(input: unknown): string[] {
  if (
    !Array.isArray(input)
    || input.length > 10_000
    || input.some(value =>
      typeof value !== "string"
      || value.length < 1
      || value.length > 4_096
      || value.startsWith("/")
      || value.includes("\0")
      || value.split("/").some(part => part === "" || part === "." || part === ".."))
  ) {
    throw new TypeError("Workspace checkpoint changed paths are invalid");
  }
  return [...new Set(input)].sort((left, right) =>
    Buffer.from(left).compare(Buffer.from(right)));
}

function exactHash(value: string, label: string): string {
  if (!/^sha256:[a-f0-9]{64}$/u.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function scopeLaneOutcome(
  status: import("../persistence/run-database-types.js").WorkflowScopeRecord["status"],
): "success" | "failure" | "cancelled" {
  if (status === "completed") return "success";
  if (status === "failed") return "failure";
  if (status === "cancelled") return "cancelled";
  throw new Error("Active scope has no terminal lane outcome");
}

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Workspace checkpoint must be an object");
  }
  return input as Record<string, unknown>;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function assertWorkspaceCoordinator(): void {
  if (
    (process.geteuid?.() ?? -1) !== 1_000
    || (process.getegid?.() ?? -1) !== 1_000
  ) {
    throw new Error(
      "Workspace graph requires the admitted UID-1000 coordinator; production admission remains disabled",
    );
  }
}
