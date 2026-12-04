import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorkflowSubvolumeActionRecord, WorkflowSubvolumeObjectRecord } from "../persistence/run-database-types.js";
import { BtrfsNativeHelper, btrfsPhysicalAuthority, btrfsPhysicalAuthorityHash, type BtrfsSubvolumeInspection } from "./btrfs-native.js";
import { stableJson } from "../utils/stable-json.js";

const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const MAX_OBJECTS = 4_096;

export interface WorkflowSubvolumeObjectCatalog {
  readSubvolumeAction(actionId: string): WorkflowSubvolumeActionRecord | undefined;
  readSubvolumeObject(objectId: string): WorkflowSubvolumeObjectRecord | undefined;
  listSubvolumeActions(): WorkflowSubvolumeActionRecord[];
  listSubvolumeObjects(): WorkflowSubvolumeObjectRecord[];
}

export class WorkflowBtrfsObjectAuthorityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowBtrfsObjectAuthorityError";
  }
}

/**
 * Read-only view of one run's admitted Btrfs objects. Root creates and
 * receipts them during admission; this side only checks that the catalog and
 * `trees/` still agree and never issues a filesystem effect.
 */
export class WorkflowBtrfsObjectStore {
  readonly runDir: string;
  readonly treesDir: string;

  constructor(
    runDir: string,
    readonly runId: string,
    readonly catalog: WorkflowSubvolumeObjectCatalog,
    readonly helper: BtrfsNativeHelper = new BtrfsNativeHelper(),
  ) {
    this.runDir = path.resolve(runDir);
    this.treesDir = path.join(this.runDir, "trees");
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

  /** Every action committed, every live object present with its receipted
   * authority, and nothing else in `trees/`. Interrupted admission is root's
   * to finish; it is refused here, not recovered. */
  async verify(signal?: AbortSignal): Promise<WorkflowSubvolumeObjectRecord[]> {
    await assertRealDirectory(this.treesDir, "Btrfs object parent");
    for (const action of this.catalog.listSubvolumeActions()) {
      if (action.runId !== this.runId || action.state !== "committed") {
        throw new WorkflowBtrfsObjectAuthorityError(
          `Btrfs action ${action.actionId} of run ${action.runId} is ${action.state}; run ${this.runId} needs committed admission`,
        );
      }
    }
    const live = this.catalog.listSubvolumeObjects()
      .filter(object => object.lifecycle !== "deleted");
    const expected = live.map(object => object.storageName).sort(byteOrder);
    const present = await readObjectNames(this.treesDir);
    if (stableJson(present) !== stableJson(expected)) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Btrfs objects of run ${this.runId} differ from their receipts: expected [${expected.join(", ")}], found [${present.join(", ")}]`,
      );
    }
    for (const object of live) {
      signal?.throwIfAborted();
      await this.validateObject(object, signal);
    }
    return live;
  }

  objectPath(object: Pick<WorkflowSubvolumeObjectRecord, "objectId" | "storageName">): string {
    assertObjectId(object.objectId);
    assertObjectId(object.storageName);
    if (object.objectId !== object.storageName) {
      throw new WorkflowBtrfsObjectAuthorityError("Btrfs object locator changed identity");
    }
    return path.join(this.treesDir, object.storageName);
  }
}

export function mintWorkflowSubvolumeObjectId(): string {
  return `obj_${crypto.randomBytes(16).toString("hex")}`;
}

export function mintWorkflowSubvolumeActionId(): string {
  return `subvol_action_${crypto.randomBytes(16).toString("hex")}`;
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
  return names.sort(byteOrder);
}

function byteOrder(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function assertObjectId(value: string): void {
  if (typeof value !== "string" || !OBJECT_ID.test(value)) {
    throw new TypeError("Invalid Btrfs object id");
  }
}
