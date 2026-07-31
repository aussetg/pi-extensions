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
} from "../persistence/run-database-types.js";
import { stableJson } from "../utils/stable-json.js";
import {
  BtrfsNativeHelper,
  btrfsPhysicalAuthority,
  btrfsPhysicalAuthorityHash,
  type BtrfsPhysicalAuthorityV1,
  type BtrfsSubvolumeInspection,
} from "./btrfs-native.js";

const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const ACTION_ID = /^subvol_action_[a-f0-9]{32}$/u;
const MAX_OBJECTS = 4_096;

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
    if (!action.sourceObjectId
      && (action.targetRole === "launch"
        || action.targetRole === "pre-apply")) {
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
    const result = await this.helper.snapshot({
      sourcePath,
      parentPath: this.treesDir,
      name: action.targetName,
      readOnly: action.requestedReadOnly,
      expectedSource: inspectedSource,
      ...(signal ? { signal } : {}),
    });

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

export function mintWorkflowSubvolumeObjectId(): string {
  return `obj_${crypto.randomBytes(16).toString("hex")}`;
}

export function mintWorkflowSubvolumeActionId(): string {
  return `subvol_action_${crypto.randomBytes(16).toString("hex")}`;
}

function assertExpectedAuthority(
  actual: BtrfsPhysicalAuthorityV1,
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
