import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { JsonObject } from "../types.js";
import type {
  BeginWorkflowSubvolumeSnapshotActionInput,
  CommitWorkflowSubvolumeSnapshotActionInput,
} from "../persistence/run-database.js";
import type {
  WorkflowBtrfsPhysicalAuthorityRecord,
  WorkflowSubvolumeActionOwnerKind,
  WorkflowSubvolumeActionRecord,
  WorkflowSubvolumeObjectLifecycle,
  WorkflowSubvolumeObjectRecord,
  WorkflowSubvolumeObjectRole,
  WorkflowProposalDatabaseSnapshot,
  WorkflowProposalStartupObservation,
} from "../persistence/run-database-types.js";
import {
  BtrfsNativeHelper,
  btrfsPhysicalAuthority,
  btrfsPhysicalAuthorityHash,
  btrfsSnapshotInspection,
  type BtrfsPhysicalAuthority,
  type BtrfsSubvolumeInspection,
  ZERO_BTRFS_UUID,
} from "./btrfs-native.js";
import {
  createProposalPhysicalObjectReceipt,
  normalizeProposalPhysicalObjectBinding,
  normalizeProposalPhysicalObjectReceipt,
} from "../proposals/settlement-contract.js";
import type {
  ProposalObjectRole,
  ProposalPhysicalAuthority,
  ProposalPhysicalObjectBinding,
  ProposalPhysicalObjectReceipt,
  ProposalPhysicalObservation,
} from "../proposals/settlement-types.js";
import {
} from "../proposals/settlement-policy.js";
import {
  createWorkflowProposalPhysicalAccounting,
  createWorkflowProposalStorageObservation,
} from "../proposals/settlement.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  assertWorkflowStorageReserve,
  normalizeStorageError,
  WORKFLOW_STORAGE_POLICY,
} from "./storage-policy.js";

const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const ACTION_ID = /^subvol_action_[a-f0-9]{32}$/u;
const UUID = /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000)$/u;
const UNSIGNED = /^(?:0|[1-9][0-9]*)$/u;
const MAX_OBJECTS = 4_096;
const HASH = /^sha256:[a-f0-9]{64}$/u;

export interface WorkflowSubvolumeObjectCatalog {
  readSubvolumeAction(actionId: string): WorkflowSubvolumeActionRecord | undefined;
  readSubvolumeObject(objectId: string): WorkflowSubvolumeObjectRecord | undefined;
  listSubvolumeActions(): WorkflowSubvolumeActionRecord[];
  listSubvolumeObjects(): WorkflowSubvolumeObjectRecord[];
  beginSubvolumeSnapshotAction(
    input: BeginWorkflowSubvolumeSnapshotActionInput,
  ): WorkflowSubvolumeActionRecord;
  commitSubvolumeSnapshotAction(
    input: CommitWorkflowSubvolumeSnapshotActionInput,
  ): WorkflowSubvolumeObjectRecord;
  quarantineSubvolumeAction(input: {
    actionId: string;
    failure: JsonObject;
    at: string;
  }): WorkflowSubvolumeActionRecord;
}

export type WorkflowBtrfsSnapshotSource =
  | {
      kind: "live";
      path: string;
      authority: WorkflowBtrfsPhysicalAuthorityRecord;
    }
  | {
      kind: "object";
      objectId: string;
    };

export interface CreateWorkflowBtrfsSnapshotInput {
  actionId: string;
  objectId: string;
  source: WorkflowBtrfsSnapshotSource;
  role: WorkflowSubvolumeObjectRole;
  lifecycle: Extract<WorkflowSubvolumeObjectLifecycle, "active" | "retained">;
  readOnly: boolean;
  ownerKind: WorkflowSubvolumeActionOwnerKind;
  ownerId: string;
  signal?: AbortSignal;
}

export interface WorkflowBtrfsReconciliationResult {
  objects: WorkflowSubvolumeObjectRecord[];
  recoveredActionIds: string[];
}

export interface WorkflowProposalBtrfsSourceObject {
  objectId: string;
  role: ProposalObjectRole;
  authority: ProposalPhysicalAuthority;
  authorityHash: string;
  receiptHash: string;
  readOnly: boolean;
}

export interface WorkflowProposalBtrfsObject
  extends WorkflowProposalBtrfsSourceObject {
  role: Exclude<ProposalObjectRole, "Q">;
  binding: ProposalPhysicalObjectBinding;
  receipt: ProposalPhysicalObjectReceipt;
  inspection: BtrfsSubvolumeInspection;
  snapshotIoctlErrno: number;
  path: string;
}

export class WorkflowBtrfsObjectAuthorityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowBtrfsObjectAuthorityError";
  }
}

/**
 * Publishes and revalidates exact per-run Btrfs objects around durable
 * SQLite intents. The filesystem effect never precedes its action intent.
 */
export class WorkflowBtrfsObjectStore {
  readonly runDir: string;
  readonly treesDir: string;

  constructor(
    runDir: string,
    readonly runId: string,
    readonly catalog: WorkflowSubvolumeObjectCatalog,
    readonly helper: BtrfsNativeHelper = new BtrfsNativeHelper(),
    private readonly now: () => Date = () => new Date(),
  ) {
    this.runDir = path.resolve(runDir);
    this.treesDir = path.join(this.runDir, "trees");
  }

  async createSnapshot(
    input: CreateWorkflowBtrfsSnapshotInput,
  ): Promise<WorkflowSubvolumeObjectRecord> {
    assertActionId(input.actionId);
    assertObjectId(input.objectId);
    assertRoleState(input.role, input.lifecycle, input.readOnly);
    const source = this.resolveRequestedSource(input.source);
    const action = this.catalog.beginSubvolumeSnapshotAction({
      actionId: input.actionId,
      runId: this.runId,
      objectId: input.objectId,
      ...(source.object ? { sourceObjectId: source.object.objectId } : {}),
      sourceAuthority: source.authority,
      targetRole: input.role,
      targetLifecycle: input.lifecycle,
      targetName: input.objectId,
      requestedReadOnly: input.readOnly,
      ownerKind: input.ownerKind,
      ownerId: input.ownerId,
      intentAt: this.now().toISOString(),
    });
    if (action.state === "quarantined") {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Btrfs action ${action.actionId} is quarantined`,
      );
    }
    if (action.state === "committed") {
      const object = this.catalog.readSubvolumeObject(action.objectId);
      if (!object) {
        throw new WorkflowBtrfsObjectAuthorityError(
          `Committed Btrfs action ${action.actionId} lost its object`,
        );
      }
      await this.validateObject(object, input.signal);
      return object;
    }
    if (source.object
      && (source.object.lifecycle === "deleted"
        || source.object.lifecycle === "quarantined")) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Btrfs source object ${source.object.objectId} is unavailable`,
      );
    }
    return await this.settlePendingSnapshot(action, source.path, input.signal);
  }

  async recoverSnapshot(
    actionId: string,
    options: { liveSourcePath?: string; signal?: AbortSignal } = {},
  ): Promise<WorkflowSubvolumeObjectRecord> {
    assertActionId(actionId);
    const action = this.catalog.readSubvolumeAction(actionId);
    if (!action || action.kind !== "snapshot") {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Missing Btrfs snapshot action ${actionId}`,
      );
    }
    if (action.state === "quarantined") {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Btrfs action ${actionId} is quarantined`,
      );
    }
    if (action.state === "committed") {
      const object = this.catalog.readSubvolumeObject(action.objectId);
      if (!object) {
        throw new WorkflowBtrfsObjectAuthorityError(
          `Committed Btrfs action ${actionId} lost its object`,
        );
      }
      await this.validateObject(object, options.signal);
      return object;
    }
    const sourcePath = action.sourceObjectId
      ? this.sourceObjectPath(action)
      : options.liveSourcePath;
    const targetPath = path.join(this.treesDir, action.targetName);
    if (!action.sourceObjectId && await exists(targetPath)) {
      return await this.receiptExistingTarget(action, options.signal);
    }
    if (!action.sourceObjectId && action.targetRole === "launch") {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Btrfs ${action.targetRole} action ${actionId} has no recoverable target`,
      );
    }
    if (!sourcePath) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Btrfs snapshot action ${actionId} requires its live source path`,
      );
    }
    return await this.settlePendingSnapshot(action, sourcePath, options.signal);
  }

  async validateObject(
    object: WorkflowSubvolumeObjectRecord,
    signal?: AbortSignal,
  ): Promise<BtrfsSubvolumeInspection> {
    if (object.runId !== this.runId
      || object.lifecycle === "deleted"
      || object.lifecycle === "quarantined") {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Btrfs object ${object.objectId} is not active authority`,
      );
    }
    await assertRealDirectory(this.treesDir, "Btrfs object parent");
    signal?.throwIfAborted();
    const inspected = await this.helper.inspect(this.objectPath(object), signal);
    const authority = btrfsPhysicalAuthority(inspected);
    if (btrfsPhysicalAuthorityHash(authority) !== object.authorityHash
      || stableJson(authority) !== stableJson(object.authority)) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Btrfs object ${object.objectId} changed physical authority`,
      );
    }
    const children = await this.helper.children(this.objectPath(object), signal);
    if (children.hasChildren) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Btrfs object ${object.objectId} contains nested subvolume authority`,
      );
    }
    return inspected;
  }

  async reconcile(options: {
    liveSourcePath?: (
      action: WorkflowSubvolumeActionRecord,
    ) => string | undefined | Promise<string | undefined>;
    signal?: AbortSignal;
  } = {}): Promise<WorkflowBtrfsReconciliationResult> {
    await assertRealDirectory(this.treesDir, "Btrfs object parent");
    options.signal?.throwIfAborted();
    const names = await readObjectNames(this.treesDir);
    const present = new Set(names);
    const actions = this.catalog.listSubvolumeActions();
    const before = this.catalog.listSubvolumeObjects();
    const known = new Set<string>();
    for (const action of actions) {
      if (action.runId !== this.runId) {
        throw new WorkflowBtrfsObjectAuthorityError(
          `Btrfs action ${action.actionId} belongs to another run`,
        );
      }
      known.add(action.targetName);
    }
    for (const object of before) {
      if (object.runId !== this.runId) {
        throw new WorkflowBtrfsObjectAuthorityError(
          `Btrfs object ${object.objectId} belongs to another run`,
        );
      }
      known.add(object.storageName);
    }
    const unknown = names.find(name => !known.has(name));
    if (unknown) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Unreceipted Btrfs object ${unknown} is present`,
      );
    }

    const recoveredActionIds: string[] = [];
    for (const action of actions) {
      options.signal?.throwIfAborted();
      if (action.kind !== "snapshot") continue;
      if (action.state === "quarantined") {
        if (present.has(action.targetName)) {
          throw new WorkflowBtrfsObjectAuthorityError(
            `Quarantined Btrfs action ${action.actionId} still has a target`,
          );
        }
        continue;
      }
      if (action.state === "pending") {
        const liveSourcePath = action.sourceObjectId
          ? undefined
          : await options.liveSourcePath?.(action);
        if (!action.sourceObjectId
          && !liveSourcePath
          && !present.has(action.targetName)) {
          continue;
        }
        await this.recoverSnapshot(action.actionId, {
          ...(liveSourcePath ? { liveSourcePath } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        recoveredActionIds.push(action.actionId);
      }
    }

    const objects = this.catalog.listSubvolumeObjects();
    const currentNames = new Set(await readObjectNames(this.treesDir));
    for (const object of objects) {
      options.signal?.throwIfAborted();
      if (object.lifecycle === "deleted") {
        if (currentNames.has(object.storageName)) {
          throw new WorkflowBtrfsObjectAuthorityError(
            `Deleted Btrfs object ${object.objectId} reappeared`,
          );
        }
        continue;
      }
      if (!currentNames.has(object.storageName)) {
        throw new WorkflowBtrfsObjectAuthorityError(
          `Receipted Btrfs object ${object.objectId} is missing`,
        );
      }
      await this.validateObject(object, options.signal);
    }
    return { objects, recoveredActionIds };
  }

  objectPath(object: Pick<WorkflowSubvolumeObjectRecord, "objectId" | "storageName">): string {
    assertObjectId(object.objectId);
    assertObjectId(object.storageName);
    if (object.objectId !== object.storageName) {
      throw new WorkflowBtrfsObjectAuthorityError("Btrfs object locator changed identity");
    }
    return path.join(this.treesDir, object.storageName);
  }

  quarantineAction(actionId: string, failure: JsonObject): WorkflowSubvolumeActionRecord {
    assertActionId(actionId);
    return this.catalog.quarantineSubvolumeAction({
      actionId,
      failure,
      at: this.now().toISOString(),
    });
  }

  private resolveRequestedSource(source: WorkflowBtrfsSnapshotSource): {
    path: string;
    authority: WorkflowBtrfsPhysicalAuthorityRecord;
    object?: WorkflowSubvolumeObjectRecord;
  } {
    if (source.kind === "live") {
      return {
        path: path.resolve(source.path),
        authority: structuredClone(source.authority),
      };
    }
    assertObjectId(source.objectId);
    const object = this.catalog.readSubvolumeObject(source.objectId);
    if (!object || object.runId !== this.runId) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Missing Btrfs source object ${source.objectId}`,
      );
    }
    return {
      path: this.objectPath(object),
      authority: structuredClone(object.authority),
      object,
    };
  }

  private sourceObjectPath(action: WorkflowSubvolumeActionRecord): string {
    const sourceId = action.sourceObjectId!;
    const object = this.catalog.readSubvolumeObject(sourceId);
    if (!object || object.runId !== this.runId
      || object.authorityHash !== action.sourceAuthorityHash
      || stableJson(object.authority) !== stableJson(action.sourceAuthority)
      || object.lifecycle === "deleted" || object.lifecycle === "quarantined") {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Btrfs action ${action.actionId} lost its source object`,
      );
    }
    return this.objectPath(object);
  }

  private async settlePendingSnapshot(
    action: WorkflowSubvolumeActionRecord,
    sourcePath: string,
    signal?: AbortSignal,
  ): Promise<WorkflowSubvolumeObjectRecord> {
    await assertRealDirectory(this.treesDir, "Btrfs object parent");
    signal?.throwIfAborted();
    const inspectedSource = await this.helper.inspect(sourcePath, signal);
    assertExpectedAuthority(
      btrfsPhysicalAuthority(inspectedSource),
      action.sourceAuthority,
      `Btrfs action ${action.actionId} source`,
    );
    const children = await this.helper.children(sourcePath, signal);
    if (children.hasChildren) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Btrfs action ${action.actionId} source contains nested subvolumes`,
      );
    }
    signal?.throwIfAborted();
    await assertWorkflowStorageReserve(this.treesDir, "mutation");
    let result;
    try {
      result = await this.helper.snapshot({
        sourcePath,
        parentPath: this.treesDir,
        name: action.targetName,
        readOnly: action.requestedReadOnly,
        expectedSource: inspectedSource,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      throw normalizeStorageError(error, "Btrfs object snapshot");
    }

    // Do not consult the AbortSignal between the filesystem commit and this
    // bounded SQLite receipt. If the helper was killed before evidence
    // arrived, the pending action is recovered through deterministic EEXIST.
    const {
      snapshotIoctlErrno,
      ...inspection
    } = result;
    return this.catalog.commitSubvolumeSnapshotAction({
      actionId: action.actionId,
      inspection,
      snapshotIoctlErrno,
      committedAt: this.now().toISOString(),
    });
  }

  private async receiptExistingTarget(
    action: WorkflowSubvolumeActionRecord,
    signal?: AbortSignal,
  ): Promise<WorkflowSubvolumeObjectRecord> {
    const target = path.join(this.treesDir, action.targetName);
    const inspection = await this.helper.inspect(target, signal);
    const children = await this.helper.children(target, signal);
    if (children.hasChildren) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Btrfs action ${action.actionId} target contains nested subvolumes`,
      );
    }
    return this.catalog.commitSubvolumeSnapshotAction({
      actionId: action.actionId,
      inspection,
      snapshotIoctlErrno: 17,
      committedAt: this.now().toISOString(),
    });
  }
}

/**
 * Physical Q/W/P/C/F store for the proposal lifecycle.
 *
 * Transition and selection bindings are durable before this class runs. It
 * creates only the one snapshot allowed by the exact role edge and returns
 * the receipt that the semantic reducer can commit.
 */
export class WorkflowProposalBtrfsObjectStore {
  readonly root: string;
  readonly treesDir: string;

  constructor(
    root: string,
    readonly helper: BtrfsNativeHelper = new BtrfsNativeHelper(),
  ) {
    this.root = path.resolve(root);
    this.treesDir = path.join(this.root, "trees");
  }

  objectPath(objectId: string): string {
    assertObjectId(objectId);
    return path.join(this.treesDir, objectId);
  }

  async createSnapshot(input: {
    binding: ProposalPhysicalObjectBinding;
    source: WorkflowProposalBtrfsSourceObject;
    createdAt: string;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalBtrfsObject> {
    const binding = normalizeProposalPhysicalObjectBinding(input.binding);
    assertProposalSnapshotEdge(binding, input.source);
    await assertRealDirectory(
      this.treesDir,
      "managed proposal object parent",
    );
    const sourceInspection = await this.validateSource(
      input.source,
      input.signal,
    );
    await assertWorkflowStorageReserve(this.treesDir, "mutation");
    let result;
    try {
      result = await this.helper.snapshot({
        sourcePath: this.objectPath(input.source.objectId),
        parentPath: this.treesDir,
        name: binding.storageName,
        readOnly: binding.expectedReadOnly,
        expectedSource: sourceInspection,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      throw normalizeStorageError(error, "Proposal Btrfs snapshot");
    }
    const children = await this.helper.children(
      this.objectPath(binding.objectId),
      input.signal,
    );
    if (children.hasChildren) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Proposal object ${binding.objectId} contains nested subvolumes`,
      );
    }
    const inspection = btrfsSnapshotInspection(result);
    const authority = proposalPhysicalAuthority(inspection);
    const receipt = createProposalPhysicalObjectReceipt({
      binding,
      authority,
      readOnly: result.readOnly,
      inspectionHash: proposalBtrfsInspectionHash(binding, inspection),
      createdAt: input.createdAt,
    });
    return {
      objectId: binding.objectId,
      role: binding.role,
      authority,
      authorityHash: receipt.authorityHash,
      receiptHash: receipt.receiptHash,
      readOnly: receipt.readOnly,
      binding,
      receipt,
      inspection,
      snapshotIoctlErrno: result.snapshotIoctlErrno,
      path: this.objectPath(binding.objectId),
    };
  }

  async validateObject(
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
    const inspection = await this.helper.inspect(
      this.objectPath(binding.objectId),
      signal,
    );
    const authority = proposalPhysicalAuthority(inspection);
    if (
      !sameProposalPhysicalIdentity(receipt.authority, authority)
      || inspection.readOnly !== receipt.readOnly
      || (receipt.readOnly
        && (
          stableJson(receipt.authority) !== stableJson(authority)
          || receipt.authorityHash !== proposalPhysicalAuthorityHash(authority)
          || receipt.inspectionHash
            !== proposalBtrfsInspectionHash(binding, inspection)
        ))
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Proposal object ${binding.objectId} changed physical authority`,
      );
    }
    const children = await this.helper.children(
      this.objectPath(binding.objectId),
      signal,
    );
    if (children.hasChildren) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Proposal object ${binding.objectId} contains nested subvolumes`,
      );
    }
    return inspection;
  }

  private async validateSource(
    source: WorkflowProposalBtrfsSourceObject,
    signal?: AbortSignal,
  ): Promise<BtrfsSubvolumeInspection> {
    assertProposalSourceObject(source);
    const inspection = await this.helper.inspect(
      this.objectPath(source.objectId),
      signal,
    );
    const authority = proposalPhysicalAuthority(inspection);
    if (
      !sameProposalPhysicalIdentity(authority, source.authority)
      || inspection.readOnly !== source.readOnly
      || BigInt(authority.generation) < BigInt(source.authority.generation)
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Proposal source ${source.objectId} changed physical authority`,
      );
    }
    const children = await this.helper.children(
      this.objectPath(source.objectId),
      signal,
    );
    if (children.hasChildren) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Proposal source ${source.objectId} contains nested subvolumes`,
      );
    }
    return inspection;
  }
}

/**
 * Exact settlement startup scan. It never creates, deletes, freezes, or resumes an
 * object. Unknown names remain visible as orphan observations.
 */
export class WorkflowProposalBtrfsPhysicalObserver {
  readonly root: string;
  readonly treesDir: string;
  readonly objects: WorkflowProposalBtrfsObjectStore;

  constructor(
    root: string,
    readonly helper: BtrfsNativeHelper = new BtrfsNativeHelper(),
    private readonly now: () => Date = () => new Date(),
    readonly projectRelative: string = ".",
  ) {
    this.root = path.resolve(root);
    this.treesDir = path.join(this.root, "trees");
    if (
      path.isAbsolute(projectRelative)
      || path.normalize(projectRelative) !== projectRelative
      || projectRelative === ".."
      || projectRelative.startsWith(`..${path.sep}`)
    ) {
      throw new TypeError(
        "Proposal accounting project prefix is invalid",
      );
    }
    this.objects = new WorkflowProposalBtrfsObjectStore(
      this.root,
      this.helper,
    );
  }

  async observe(input: {
    snapshot: WorkflowProposalDatabaseSnapshot;
    activeWorkspace?: {
      objectId: string;
      inspection: BtrfsSubvolumeInspection;
      originalReceiptHash?: string;
      generationId?: string;
      authorityHash?: string;
      sourceCheckpointId?: string;
    };
    signal?: AbortSignal;
  }): Promise<WorkflowProposalStartupObservation> {
    await assertRealDirectory(
      this.treesDir,
      "managed proposal object parent",
    );
    input.signal?.throwIfAborted();
    const measuredAt = exactObserverTime(this.now());
    const names = await readObjectNames(this.treesDir);
    const present = new Set(names);
    const acceptedIds = new Set(
      input.snapshot.acceptedLineages.map(entry => entry.acceptedObjectId),
    );
    const knownIds = new Set<string>();
    const accounting: ReturnType<
      typeof createWorkflowProposalPhysicalAccounting
    >[] = [];
    const transitions: WorkflowProposalStartupObservation["settlements"] = [];

    for (const state of input.snapshot.settlements) {
      const bindings = [
        state.reservation.writableObject,
        state.reservation.proposalObject,
        ...(state.selectionObjects
          ? [
              state.selectionObjects.curatedObject,
              state.selectionObjects.finalObject,
            ]
          : []),
      ];
      const observations: ProposalPhysicalObservation[] = [];
      for (const binding of bindings) {
        input.signal?.throwIfAborted();
        knownIds.add(binding.objectId);
        if (!present.has(binding.objectId)) {
          observations.push({
            transitionId: state.reservation.transitionId,
            objectId: binding.objectId,
            bindingHash: binding.bindingHash,
            exists: false,
            readOnly: null,
            receiptHash: null,
          });
          continue;
        }
        const objectPath = this.objects.objectPath(binding.objectId);
        const inspection = await this.helper.inspect(
          objectPath,
          input.signal,
        );
        const children = await this.helper.children(
          this.objects.objectPath(binding.objectId),
          input.signal,
        );
        if (children.hasChildren) {
          throw new WorkflowBtrfsObjectAuthorityError(
            `Proposal object ${binding.objectId} contains nested subvolumes`,
          );
        }
        const authority = proposalPhysicalAuthority(inspection);
        const receipt = state.objectReceipts.find(entry =>
          entry.objectId === binding.objectId);
        const activeReplacement = binding.role === "W"
          && input.activeWorkspace?.objectId === binding.objectId
          && typeof input.activeWorkspace.originalReceiptHash === "string"
          && input.activeWorkspace.originalReceiptHash
            === receipt?.receiptHash
          && typeof input.activeWorkspace.generationId === "string"
          && typeof input.activeWorkspace.sourceCheckpointId === "string"
          && input.activeWorkspace.authorityHash
            === stableHash({
              format: "pi-workflow-workspace-authority",
              roots: [{
                semanticPath: ".",
                authority: btrfsPhysicalAuthority(inspection),
              }],
            })
          && stableJson(input.activeWorkspace.inspection)
            === stableJson(inspection);
        const exactReceipt = receipt
          && receipt.readOnly === inspection.readOnly
          && (
            sameProposalPhysicalIdentity(receipt.authority, authority)
            || activeReplacement
          )
          && (
            !receipt.readOnly
            || (
              receipt.authorityHash
                === proposalPhysicalAuthorityHash(authority)
              && receipt.inspectionHash
                === proposalBtrfsInspectionHash(binding, inspection)
              && stableJson(receipt.authority) === stableJson(authority)
            )
          );
        observations.push({
          transitionId: state.reservation.transitionId,
          objectId: binding.objectId,
          bindingHash: binding.bindingHash,
          exists: true,
          readOnly: inspection.readOnly,
          receiptHash: activeReplacement && receipt
            ? receipt.receiptHash
            : exactReceipt
            ? receipt.receiptHash
            : observedObjectHash(binding.objectId, authority, inspection.readOnly),
        });
        const measured = await measureBoundedLogicalTree(
          this.accountingRoot(objectPath),
          input.signal,
        );
        accounting.push(createWorkflowProposalPhysicalAccounting({
          objectId: binding.objectId,
          createdAt:
            receipt?.createdAt ?? state.reservation.reservedAt,
          logicalBytes: measured.logicalBytes,
          sizeComplete: measured.complete,
          measuredAt,
        }));
      }
      transitions.push({
        transitionId: state.reservation.transitionId,
        objects: observations,
      });
    }

    const orphanedObjects: ProposalPhysicalObservation[] = [];
    for (const objectId of names) {
      input.signal?.throwIfAborted();
      if (knownIds.has(objectId) || acceptedIds.has(objectId)) continue;
      const objectPath = this.objects.objectPath(objectId);
      const [inspection, status] = await Promise.all([
        this.helper.inspect(objectPath, input.signal),
        fs.promises.lstat(objectPath),
      ]);
      const authority = proposalPhysicalAuthority(inspection);
      const transitionId = `transition_${stableHash({
        format: "pi-workflow-orphan-transition",
        objectId,
      }).slice(7, 39)}`;
      orphanedObjects.push({
        transitionId,
        objectId,
        bindingHash: stableHash({
          format: "pi-workflow-orphan-object-binding",
          objectId,
        }),
        exists: true,
        readOnly: inspection.readOnly,
        receiptHash: observedObjectHash(
          objectId,
          authority,
          inspection.readOnly,
        ),
      });
      const measured = await measureBoundedLogicalTree(
        this.accountingRoot(objectPath),
        input.signal,
      );
      accounting.push(createWorkflowProposalPhysicalAccounting({
        objectId,
        createdAt: objectCreationTime(status, measuredAt),
        logicalBytes: measured.logicalBytes,
        sizeComplete: measured.complete,
        measuredAt,
      }));
    }
    const accountedIds = new Set(accounting.map(entry => entry.objectId));
    const acceptedObjects:
      NonNullable<WorkflowProposalStartupObservation["acceptedObjects"]> = [];
    for (const lineage of input.snapshot.acceptedLineages) {
      input.signal?.throwIfAborted();
      if (!present.has(lineage.acceptedObjectId)) {
        acceptedObjects.push({
          projectId: lineage.projectId,
          objectId: lineage.acceptedObjectId,
          exists: false,
          readOnly: null,
          receiptHash: null,
          authorityHash: null,
        });
        continue;
      }
      const objectPath = this.objects.objectPath(lineage.acceptedObjectId);
      const inspection = await this.helper.inspect(
        objectPath,
        input.signal,
      );
      const authority = proposalPhysicalAuthority(inspection);
      const authorityHash = proposalPhysicalAuthorityHash(authority);
      const exact = inspection.readOnly
        && authorityHash === lineage.acceptedAuthorityHash;
      acceptedObjects.push({
        projectId: lineage.projectId,
        objectId: lineage.acceptedObjectId,
        exists: true,
        readOnly: inspection.readOnly,
        receiptHash: exact
          ? lineage.acceptedObjectReceiptHash
          : observedObjectHash(
              lineage.acceptedObjectId,
              authority,
              inspection.readOnly,
            ),
        authorityHash,
      });
      if (!accountedIds.has(lineage.acceptedObjectId)) {
        const measured = await measureBoundedLogicalTree(
          this.accountingRoot(objectPath),
          input.signal,
        );
        accounting.push(createWorkflowProposalPhysicalAccounting({
          objectId: lineage.acceptedObjectId,
          createdAt: lineage.acceptedAt,
          logicalBytes: measured.logicalBytes,
          sizeComplete: measured.complete,
          measuredAt,
        }));
      }
    }
    const filesystem = await fs.promises.statfs(
      this.treesDir,
      { bigint: true },
    );
    return {
      settlements: transitions,
      orphanedObjects,
      acceptedObjects,
      accounting,
      storage: createWorkflowProposalStorageObservation({
        capacityBytes: String(filesystem.blocks * filesystem.bsize),
        availableBytes: String(filesystem.bavail * filesystem.bsize),
        observedAt: measuredAt,
      }),
    };
  }

  private accountingRoot(objectPath: string): string {
    return this.projectRelative === "."
      ? objectPath
      : path.join(objectPath, this.projectRelative);
  }
}

export function proposalPhysicalAuthority(
  inspection: BtrfsSubvolumeInspection,
): ProposalPhysicalAuthority {
  const btrfs = btrfsPhysicalAuthority(inspection);
  return {
    filesystemUuid: btrfs.filesystemUuid,
    metadataUuid: btrfs.metadataUuid,
    subvolumeUuid: btrfs.subvolumeUuid,
    parentUuid: btrfs.parentUuid,
    receivedUuid: btrfs.receivedUuid,
    subvolumeId: inspection.subvolumeId,
    generation: inspection.generation,
  };
}

export function proposalPhysicalAuthorityHash(
  authority: ProposalPhysicalAuthority,
): string {
  const { generation: _generation, ...identity } = authority;
  return stableHash({
    format: "pi-workflow-proposal-record-hash",
    domain: "physical-authority",
    value: identity,
  });
}

export function proposalBtrfsInspectionHash(
  binding: Pick<ProposalPhysicalObjectBinding, "bindingHash">,
  inspection: BtrfsSubvolumeInspection,
): string {
  return stableHash({
    format: "pi-workflow-proposal-btrfs-inspection",
    bindingHash: binding.bindingHash,
    inspection,
  });
}

export function mintWorkflowSubvolumeObjectId(): string {
  return `obj_${crypto.randomBytes(16).toString("hex")}`;
}

export function mintWorkflowSubvolumeActionId(): string {
  return `subvol_action_${crypto.randomBytes(16).toString("hex")}`;
}

function assertExpectedAuthority(
  actual: BtrfsPhysicalAuthority,
  expected: WorkflowBtrfsPhysicalAuthorityRecord,
  label: string,
): void {
  if (btrfsPhysicalAuthorityHash(actual) !== btrfsPhysicalAuthorityHash(expected)
    || stableJson(actual) !== stableJson(expected)) {
    throw new WorkflowBtrfsObjectAuthorityError(`${label} changed physical authority`);
  }
}

async function assertRealDirectory(directory: string, label: string): Promise<void> {
  const [status, real] = await Promise.all([
    fs.promises.lstat(directory),
    fs.promises.realpath(directory),
  ]);
  if (!status.isDirectory() || status.isSymbolicLink() || real !== directory) {
    throw new WorkflowBtrfsObjectAuthorityError(`${label} is unsafe`);
  }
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

async function readObjectNames(directory: string): Promise<string[]> {
  const encoded = await fs.promises.readdir(directory, { encoding: "buffer" });
  if (encoded.length > MAX_OBJECTS) {
    throw new WorkflowBtrfsObjectAuthorityError("Btrfs object parent exceeds its object limit");
  }
  const names = encoded.map(name => {
    const decoded = name.toString("utf8");
    if (!Buffer.from(decoded).equals(name) || !OBJECT_ID.test(decoded)) {
      throw new WorkflowBtrfsObjectAuthorityError("Btrfs object parent contains an invalid name");
    }
    return decoded;
  });
  return names.sort((left, right) =>
    Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

async function measureBoundedLogicalTree(
  root: string,
  signal?: AbortSignal,
): Promise<{ logicalBytes: string; complete: true }> {
  const limits = WORKFLOW_STORAGE_POLICY.inventory;
  let entries = 0;
  let logicalBytes = 0;
  const visit = async (directory: string, depth: number): Promise<void> => {
    signal?.throwIfAborted();
    if (depth > limits.maximumDepth) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Proposal object accounting exceeds its depth bound",
      );
    }
    const stream = await fs.promises.opendir(directory);
    try {
      for await (const entry of stream) {
        signal?.throwIfAborted();
        entries++;
        if (entries > limits.maximumEntries) {
          throw new WorkflowBtrfsObjectAuthorityError(
            "Proposal object accounting exceeds its entry bound",
          );
        }
        const target = path.join(directory, entry.name);
        const status = await fs.promises.lstat(target);
        if (status.isDirectory() && !status.isSymbolicLink()) {
          await visit(target, depth + 1);
        } else if (status.isFile() && !status.isSymbolicLink()) {
          if (status.size > limits.maximumFileLogicalBytes) {
            throw new WorkflowBtrfsObjectAuthorityError(
              "Proposal object accounting exceeds its file bound",
            );
          }
          logicalBytes += status.size;
          if (logicalBytes > limits.maximumAggregateLogicalBytes) {
            throw new WorkflowBtrfsObjectAuthorityError(
              "Proposal object accounting exceeds its logical byte bound",
            );
          }
        } else if (status.isSymbolicLink()) {
          const link = await fs.promises.readlink(target);
          if (Buffer.byteLength(link) > limits.maximumSymlinkBytes) {
            throw new WorkflowBtrfsObjectAuthorityError(
              "Proposal object accounting exceeds its symlink bound",
            );
          }
        } else {
          throw new WorkflowBtrfsObjectAuthorityError(
            "Proposal object accounting found unsupported state",
          );
        }
      }
    } finally {
      await stream.close().catch(() => undefined);
    }
  };
  await visit(root, 0);
  return { logicalBytes: String(logicalBytes), complete: true };
}

function observedObjectHash(
  objectId: string,
  authority: ProposalPhysicalAuthority,
  readOnly: boolean,
): string {
  return stableHash({
    format: "pi-workflow-observed-proposal-object",
    objectId,
    authority,
    readOnly,
  });
}

function exactObserverTime(value: Date): string {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("Invalid proposal observer clock");
  }
  return value.toISOString();
}

function objectCreationTime(status: fs.Stats, fallback: string): string {
  const milliseconds = status.birthtimeMs > 0
    ? status.birthtimeMs
    : status.ctimeMs;
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return fallback;
  const value = new Date(milliseconds).toISOString();
  return value > fallback ? fallback : value;
}

function assertObjectId(value: string): void {
  if (typeof value !== "string" || !OBJECT_ID.test(value)) {
    throw new TypeError("Invalid Btrfs object id");
  }
}

function assertActionId(value: string): void {
  if (typeof value !== "string" || !ACTION_ID.test(value)) {
    throw new TypeError("Invalid Btrfs action id");
  }
}

function assertRoleState(
  role: WorkflowSubvolumeObjectRole,
  lifecycle: Extract<WorkflowSubvolumeObjectLifecycle, "active" | "retained">,
  readOnly: boolean,
): void {
  const workspace = role === "workspace";
  if (workspace !== (lifecycle === "active") || workspace === readOnly) {
    throw new TypeError("Btrfs object role, lifecycle, and read-only state differ");
  }
}

function assertProposalSnapshotEdge(
  binding: ProposalPhysicalObjectBinding,
  source: WorkflowProposalBtrfsSourceObject,
): void {
  assertProposalSourceObject(source);
  const expectedSourceRole = {
    W: "Q",
    P: "W",
    C: "Q",
    F: "C",
  } as const;
  if (
    binding.sourceObjectId !== source.objectId
    || source.role !== expectedSourceRole[binding.role]
  ) {
    throw new WorkflowBtrfsObjectAuthorityError(
      `Proposal ${binding.role} source differs from its exact role edge`,
    );
  }
}

function assertProposalSourceObject(
  source: WorkflowProposalBtrfsSourceObject,
): void {
  assertObjectId(source.objectId);
  if (
    !["Q", "W", "C"].includes(source.role)
    || source.readOnly !== (source.role === "Q")
    || !HASH.test(source.authorityHash)
    || !HASH.test(source.receiptHash)
    || Object.keys(source.authority).sort().join(",") !== [
      "filesystemUuid",
      "generation",
      "metadataUuid",
      "parentUuid",
      "receivedUuid",
      "subvolumeId",
      "subvolumeUuid",
    ].sort().join(",")
  ) {
    throw new TypeError("Invalid proposal Btrfs source object");
  }
  for (const value of [
    source.authority.filesystemUuid,
    source.authority.metadataUuid,
    source.authority.subvolumeUuid,
    source.authority.parentUuid,
    source.authority.receivedUuid,
  ]) {
    if (!UUID.test(value)) {
      throw new TypeError("Invalid proposal Btrfs source authority");
    }
  }
  if (
    source.authority.receivedUuid !== ZERO_BTRFS_UUID
    || !UNSIGNED.test(source.authority.subvolumeId)
    || !UNSIGNED.test(source.authority.generation)
    || proposalPhysicalAuthorityHash(source.authority)
      !== source.authorityHash
  ) {
    throw new TypeError("Invalid proposal Btrfs source authority");
  }
}

function sameProposalPhysicalIdentity(
  left: ProposalPhysicalAuthority,
  right: ProposalPhysicalAuthority,
): boolean {
  return left.filesystemUuid === right.filesystemUuid
    && left.metadataUuid === right.metadataUuid
    && left.subvolumeUuid === right.subvolumeUuid
    && left.parentUuid === right.parentUuid
    && left.receivedUuid === right.receivedUuid
    && left.subvolumeId === right.subvolumeId;
}
