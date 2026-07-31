import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  BtrfsNativeHelper,
  ZERO_BTRFS_UUID,
  btrfsPhysicalAuthority,
  btrfsPhysicalAuthorityHash,
  type BtrfsPhysicalAuthorityV1,
  type BtrfsSubvolumeInspection,
} from "../workspaces/btrfs-native.js";

const execute = promisify(execFile);
const BTRFS = "/usr/bin/btrfs";
const BTRFS_SUPER_MAGIC = 0x9123_683e;
const LAB_FORMAT = "pi-workflow-btrfs-lab-v2";
const INIT_FORMAT = "pi-workflow-btrfs-lab-init-v2";
const EXPERIMENT_FORMAT = "pi-workflow-btrfs-lab-experiment-v2";
const LOCK_FORMAT = "pi-workflow-btrfs-lab-lock-v1";
const FIXTURE_FORMAT = "pi-workflow-btrfs-lab-fixture-v1";
const FIXTURE_PROFILE = "regular-create-v1";
const EVIDENCE_SCOPE = "single-process-test-evidence-v1";
const EXPERIMENT_ID = /^exp_[a-f0-9]{32}$/u;
const OBJECT_NAME = /^obj_[a-f0-9]{32}$/u;
const ACTION_ID = /^lab_action_[a-f0-9]{32}$/u;
const CONTROL_WRITE_TEMP = /^\.write-([1-9][0-9]*)-[a-f0-9]{16}$/u;
const MAX_CONTROL_FILE_BYTES = 1024 * 1024;
const MAX_CONTROL_WRITE_RESIDUES = 16;
const MAX_FIXTURE_STDERR_BYTES = 64 * 1024;
const FIXTURE_WRITER_TIMEOUT_MS = 10_000;

const FIXTURE_MESSAGE = "pi-workflow Btrfs fixture v1\n";
const FIXTURE_TOOL = "#!/bin/sh\nprintf '%s\\n' pi-workflow-fixture\n";
const FIXTURE_SPEC_HASH = stableHash({
  format: FIXTURE_FORMAT,
  profile: FIXTURE_PROFILE,
  paths: [
    { kind: "directory", mode: 0o755, path: "fixture" },
    {
      bytes: FIXTURE_MESSAGE,
      kind: "regular",
      mode: 0o644,
      path: "fixture/message.txt",
    },
    {
      bytes: FIXTURE_TOOL,
      kind: "regular",
      mode: 0o755,
      path: "fixture/tool.sh",
    },
    {
      kind: "symlink",
      path: "fixture/message-link",
      target: "message.txt",
    },
  ],
});
const FIXTURE_WRITER_SOURCE = String.raw`
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[1];
const gate = Buffer.alloc(1);
if (fs.readSync(0, gate, 0, 1, null) !== 1 || gate[0] !== 0x47) {
  process.exit(72);
}
const rootStatus = fs.lstatSync(root);
if (!rootStatus.isDirectory() || rootStatus.isSymbolicLink()
    || fs.realpathSync(root) !== path.resolve(root)
    || fs.readdirSync(root).length !== 0) {
  throw new Error("fixture workspace is not an empty real directory");
}
const directory = path.join(root, "fixture");
fs.mkdirSync(directory, { mode: 0o755 });
fs.chmodSync(directory, 0o755);
function write(name, bytes, mode) {
  const target = path.join(directory, name);
  const descriptor = fs.openSync(
    target,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
    mode,
  );
  try {
    fs.writeFileSync(descriptor, bytes, "utf8");
    fs.fchmodSync(descriptor, mode);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}
write("message.txt", ${JSON.stringify(FIXTURE_MESSAGE)}, 0o644);
write("tool.sh", ${JSON.stringify(FIXTURE_TOOL)}, 0o755);
fs.symlinkSync("message.txt", path.join(directory, "message-link"));
for (const target of [directory, root]) {
  const descriptor = fs.openSync(
    target,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
  );
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}
`;
const FIXTURE_WRITER_HASH = stableHash({
  format: "pi-workflow-btrfs-lab-fixture-writer-v1",
  source: FIXTURE_WRITER_SOURCE,
});

export const BTRFS_CHECKPOINT_LAB_LIMITS = Object.freeze({
  logicalWriteBudgetBytes: 32 * 1024 * 1024 * 1024,
  maximumRetainedSubvolumes: 128,
  maximumExperimentRecords: 256,
  maximumConcurrentExperiments: 1,
});

type LabLimits = typeof BTRFS_CHECKPOINT_LAB_LIMITS;
type LabObjectRole = "q0" | "w0" | "f1";
type LabObjectState =
  | "planned"
  | "intent"
  | "receipted"
  | "removal-intent"
  | "removed";
type ExperimentState =
  | "initializing"
  | "active"
  | "fixture-running"
  | "fixture-ready"
  | "sealing"
  | "sealed"
  | "cleanup-required"
  | "quarantined"
  | "cleaned";

type LabFixtureState = "planned" | "intent" | "running" | "exited";

export type BtrfsCheckpointLabFaultPoint =
  | "q0-after-intent"
  | "q0-after-snapshot"
  | "q0-after-receipt"
  | "w0-after-intent"
  | "w0-after-snapshot"
  | "w0-after-receipt"
  | "fixture-after-intent"
  | "fixture-after-writer-start"
  | "fixture-after-writer-exit"
  | "fixture-after-receipt"
  | "f1-after-intent"
  | "f1-after-snapshot"
  | "f1-after-receipt";

interface LabInitIntent {
  format: typeof INIT_FORMAT;
  labId: string;
  root: string;
  anchorName: string;
  ownerUid: number;
  ownerGid: number;
  createdAt: string;
  forbiddenRoots: string[];
  limits: LabLimits;
  intentHash: string;
}

export interface BtrfsCheckpointLabMarker {
  format: typeof LAB_FORMAT;
  labId: string;
  root: string;
  rootDevice: string;
  rootInode: string;
  ownerUid: number;
  ownerGid: number;
  createdAt: string;
  anchorName: string;
  anchorAuthority: BtrfsPhysicalAuthorityV1;
  anchorAuthorityHash: string;
  forbiddenRoots: string[];
  limits: LabLimits;
  bindingHash: string;
}

interface LabObjectRecord {
  role: LabObjectRole;
  name: string;
  actionId: string;
  sourceRole: "anchor" | "q0" | "w0";
  requestedReadOnly: boolean;
  state: LabObjectState;
  authority?: BtrfsPhysicalAuthorityV1;
  authorityHash?: string;
  snapshotIoctlErrno?: number;
}

interface LabFixtureWriterReceipt {
  pid: number;
  processStartTicks: string;
  startedAt: string;
  exitedAt: string;
  exitCode: 0 | null;
  exitSignal: string | null;
  completion:
    | "observed-zero-exit"
    | "recovered-exact-output-after-process-exit";
  processAbsent: true;
}

type LabFixtureWriterStart = Omit<
  LabFixtureWriterReceipt,
  "exitedAt" | "exitCode" | "exitSignal" | "completion" | "processAbsent"
>;

interface LabFixtureRecord {
  format: typeof FIXTURE_FORMAT;
  profile: typeof FIXTURE_PROFILE;
  evidenceScope: typeof EVIDENCE_SCOPE;
  productionAdmission: false;
  actionId: string;
  specHash: string;
  writerProgramHash: string;
  state: LabFixtureState;
  attempt: number;
  writer?: LabFixtureWriterStart | LabFixtureWriterReceipt;
  receiptHash?: string;
}

export interface BtrfsCheckpointLabExperiment {
  format: typeof EXPERIMENT_FORMAT;
  labId: string;
  labBindingHash: string;
  experimentId: string;
  label: string;
  evidenceScope: typeof EVIDENCE_SCOPE;
  productionAdmission: false;
  state: ExperimentState;
  createdAt: string;
  updatedAt: string;
  fixture: LabFixtureRecord;
  objects: [LabObjectRecord, LabObjectRecord, LabObjectRecord];
  failure?: string;
  manifestHash: string;
}

export interface BtrfsCheckpointLabObjectReport {
  role?: LabObjectRole | "anchor";
  name: string;
  ownership: "owned" | "unowned";
  state?: LabObjectState;
  exists: boolean;
  authorityMatches?: boolean;
  authority?: BtrfsPhysicalAuthorityV1;
  authorityHash?: string;
  hasEntries?: boolean;
  hasChildSubvolumes?: boolean;
  issue?: string;
}

export interface BtrfsCheckpointLabExperimentReport {
  experiment: BtrfsCheckpointLabExperiment;
  objects: BtrfsCheckpointLabObjectReport[];
}

export interface BtrfsCheckpointLabReport {
  marker: BtrfsCheckpointLabMarker;
  operationLock?: {
    pid: number;
    createdAt: string;
    alive: boolean;
  };
  experiments: BtrfsCheckpointLabExperimentReport[];
  unownedObjects: BtrfsCheckpointLabObjectReport[];
}

export interface BtrfsCheckpointLabCleanupPlan {
  experimentId: string;
  allowedWithoutBroker: boolean;
  entries: Array<{
    role: LabObjectRole;
    name: string;
    action: "already-absent" | "empty-rmdir" | "broker-required" | "blocked";
    reason?: string;
  }>;
}

export interface BtrfsCheckpointLabOptions {
  root: string;
  forbiddenRoots: string[];
  helper?: BtrfsNativeHelper;
  now?: () => Date;
  fault?: (
    point: BtrfsCheckpointLabFaultPoint,
  ) => void | Promise<void>;
}

interface LabLockRecord {
  format: typeof LOCK_FORMAT;
  pid: number;
  processStartTicks: string;
  createdAt: string;
}

interface OperationLockIdentity {
  device: number;
  inode: number;
}

class BtrfsCheckpointLabInjectedCrash extends Error {
  constructor(
    readonly point: BtrfsCheckpointLabFaultPoint,
    cause: unknown,
  ) {
    super(`Injected Btrfs checkpoint lab crash at ${point}`, { cause });
    this.name = "BtrfsCheckpointLabInjectedCrash";
  }
}

class BtrfsCheckpointLabWriterActive extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BtrfsCheckpointLabWriterActive";
  }
}

/**
 * Standalone laboratory storage. It deliberately has no imports from the
 * workflow runtime, run catalog, or production run database.
 */
export class BtrfsCheckpointLab {
  readonly root: string;
  readonly helper: BtrfsNativeHelper;
  private readonly forbiddenRoots: string[];
  private readonly now: () => Date;
  private readonly fault?: BtrfsCheckpointLabOptions["fault"];

  private constructor(
    options: BtrfsCheckpointLabOptions,
    root: string,
    forbiddenRoots: string[],
  ) {
    this.root = root;
    this.forbiddenRoots = forbiddenRoots;
    this.helper = options.helper ?? new BtrfsNativeHelper();
    this.now = options.now ?? (() => new Date());
    this.fault = options.fault;
  }

  static async initialize(
    options: BtrfsCheckpointLabOptions,
  ): Promise<BtrfsCheckpointLab> {
    const paths = await canonicalLabPaths(options);
    const lab = new BtrfsCheckpointLab(
      options,
      paths.root,
      paths.forbiddenRoots,
    );
    await lab.initializeRoot();
    await lab.readMarker();
    return lab;
  }

  static async open(
    options: BtrfsCheckpointLabOptions,
  ): Promise<BtrfsCheckpointLab> {
    const paths = await canonicalLabPaths(options);
    const lab = new BtrfsCheckpointLab(
      options,
      paths.root,
      paths.forbiddenRoots,
    );
    await lab.readMarker();
    return lab;
  }

  async marker(): Promise<BtrfsCheckpointLabMarker> {
    return await this.readMarker();
  }

  async begin(label: string): Promise<BtrfsCheckpointLabExperimentReport> {
    const normalizedLabel = experimentLabel(label);
    return await this.withOperationLock(async () => {
      const marker = await this.readMarker();
      const manifests = await this.readAllExperiments();
      if (manifests.some(item => isLiveExperiment(item.state))) {
        throw new Error("Btrfs checkpoint lab already has an active experiment");
      }
      if (manifests.length >= marker.limits.maximumExperimentRecords) {
        throw new Error("Btrfs checkpoint lab experiment-record limit reached");
      }
      const inventory = await this.objectInventory(manifests);
      if (inventory.names.length + 3
        > marker.limits.maximumRetainedSubvolumes) {
        throw new Error("Btrfs checkpoint lab retained-subvolume limit reached");
      }
      if (inventory.unowned.length) {
        throw new Error("Btrfs checkpoint lab has unowned physical objects");
      }

      const experimentId = `exp_${crypto.randomBytes(16).toString("hex")}`;
      const at = this.timestamp();
      const q0 = plannedObject(marker, experimentId, "q0", "anchor", true);
      q0.state = "intent";
      const w0 = plannedObject(marker, experimentId, "w0", "q0", false);
      const f1 = plannedObject(marker, experimentId, "f1", "w0", true);
      let manifest = withManifestHash({
        format: EXPERIMENT_FORMAT,
        labId: marker.labId,
        labBindingHash: marker.bindingHash,
        experimentId,
        label: normalizedLabel,
        evidenceScope: EVIDENCE_SCOPE,
        productionAdmission: false,
        state: "initializing",
        createdAt: at,
        updatedAt: at,
        fixture: plannedFixture(marker, experimentId),
        objects: [q0, w0, f1],
      });
      await this.writeExperiment(manifest);
      await this.maybeCrash("q0-after-intent");
      try {
        manifest = await this.resumeUnlocked(marker, manifest);
      } catch (error) {
        if (!(error instanceof BtrfsCheckpointLabInjectedCrash)) {
          await this.quarantine(
            await this.readExperiment(experimentId).catch(() => manifest),
            error,
          );
        }
        throw error;
      }
      return await this.experimentReport(manifest);
    });
  }

  async resume(
    experimentId: string,
  ): Promise<BtrfsCheckpointLabExperimentReport> {
    assertExperimentId(experimentId);
    return await this.withOperationLock(async () => {
      const marker = await this.readMarker();
      const manifest = await this.readExperiment(experimentId);
      if (![
        "initializing",
        "active",
        "fixture-running",
        "fixture-ready",
        "sealing",
        "sealed",
      ].includes(manifest.state)) {
        throw new Error(`Btrfs checkpoint lab experiment is ${manifest.state}`);
      }
      try {
        if (manifest.state === "initializing") {
          return await this.experimentReport(
            await this.resumeUnlocked(marker, manifest),
          );
        }
        if (manifest.state === "fixture-running") {
          return await this.experimentReport(
            await this.applyFixtureUnlocked(marker, manifest),
          );
        }
        if (manifest.state === "sealing") {
          return await this.experimentReport(
            await this.sealUnlocked(marker, manifest),
          );
        }
        if (manifest.state === "active") {
          return await this.experimentReport(manifest);
        }
        if (manifest.state === "fixture-ready") {
          await this.assertFixtureReady(manifest);
          return await this.experimentReport(manifest);
        }
        if (manifest.state === "sealed") {
          await this.assertFixtureReady(manifest);
          await this.assertF1Receipt(marker, manifest);
          return await this.experimentReport(manifest);
        }
        throw new Error("Btrfs checkpoint lab recovery state is invalid");
      } catch (error) {
        if (!(error instanceof BtrfsCheckpointLabInjectedCrash)
          && !(error instanceof BtrfsCheckpointLabWriterActive)) {
          await this.quarantine(
            await this.readExperiment(experimentId).catch(() => manifest),
            error,
          );
        }
        throw error;
      }
    });
  }

  async applyFixture(
    experimentId: string,
  ): Promise<BtrfsCheckpointLabExperimentReport> {
    assertExperimentId(experimentId);
    return await this.withOperationLock(async () => {
      const marker = await this.readMarker();
      const manifest = await this.readExperiment(experimentId);
      if (manifest.state === "fixture-ready" || manifest.state === "sealed") {
        await this.assertFixtureReady(manifest);
        return await this.experimentReport(manifest);
      }
      if (manifest.state !== "active"
        && manifest.state !== "fixture-running") {
        throw new Error(`Btrfs checkpoint lab experiment is ${manifest.state}`);
      }
      try {
        return await this.experimentReport(
          await this.applyFixtureUnlocked(marker, manifest),
        );
      } catch (error) {
        if (!(error instanceof BtrfsCheckpointLabInjectedCrash)
          && !(error instanceof BtrfsCheckpointLabWriterActive)) {
          await this.quarantine(
            await this.readExperiment(experimentId).catch(() => manifest),
            error,
          );
        }
        throw error;
      }
    });
  }

  async seal(
    experimentId: string,
  ): Promise<BtrfsCheckpointLabExperimentReport> {
    assertExperimentId(experimentId);
    return await this.withOperationLock(async () => {
      const marker = await this.readMarker();
      const manifest = await this.readExperiment(experimentId);
      if (manifest.state === "sealed") {
        await this.assertFixtureReady(manifest);
        await this.assertF1Receipt(marker, manifest);
        return await this.experimentReport(manifest);
      }
      if (manifest.state !== "fixture-ready"
        && manifest.state !== "sealing") {
        throw new Error(`Btrfs checkpoint lab experiment is ${manifest.state}`);
      }
      try {
        return await this.experimentReport(
          await this.sealUnlocked(marker, manifest),
        );
      } catch (error) {
        if (!(error instanceof BtrfsCheckpointLabInjectedCrash)
          && !(error instanceof BtrfsCheckpointLabWriterActive)) {
          await this.quarantine(
            await this.readExperiment(experimentId).catch(() => manifest),
            error,
          );
        }
        throw error;
      }
    });
  }

  async abandon(
    experimentId: string,
  ): Promise<BtrfsCheckpointLabExperimentReport> {
    assertExperimentId(experimentId);
    return await this.withOperationLock(async () => {
      const manifest = await this.readExperiment(experimentId);
      if (!isLiveExperiment(manifest.state)) {
        throw new Error(`Btrfs checkpoint lab experiment is ${manifest.state}`);
      }
      if (
        manifest.fixture.writer
        && await processMatches(
          manifest.fixture.writer.pid,
          manifest.fixture.writer.processStartTicks,
        )
      ) {
        throw new BtrfsCheckpointLabWriterActive(
          "Btrfs checkpoint lab fixture writer is still active",
        );
      }
      const updated = await this.replaceExperiment(manifest, {
        state: "cleanup-required",
      });
      return await this.experimentReport(updated);
    });
  }

  async inspect(
    experimentId?: string,
  ): Promise<BtrfsCheckpointLabReport> {
    if (experimentId !== undefined) assertExperimentId(experimentId);
    const marker = await this.readMarker();
    const manifests = experimentId
      ? [await this.readExperiment(experimentId)]
      : await this.readAllExperiments();
    const inventory = await this.objectInventory(
      await this.readAllExperiments(),
    );
    return {
      marker,
      ...(await this.readOperationLock()),
      experiments: await Promise.all(
        manifests.map(manifest => this.experimentReport(manifest)),
      ),
      unownedObjects: await Promise.all(
        inventory.unowned.map(name => this.inspectUnownedObject(name)),
      ),
    };
  }

  async cleanupPlan(
    experimentId: string,
  ): Promise<BtrfsCheckpointLabCleanupPlan> {
    assertExperimentId(experimentId);
    await this.readMarker();
    const manifest = await this.readExperiment(experimentId);
    const entries: BtrfsCheckpointLabCleanupPlan["entries"] = [];
    if (
      manifest.fixture.writer
      && await processMatches(
        manifest.fixture.writer.pid,
        manifest.fixture.writer.processStartTicks,
      )
    ) {
      return {
        experimentId,
        allowedWithoutBroker: false,
        entries: (["f1", "w0", "q0"] as const).map(role => ({
          role,
          name: objectByRole(manifest, role).name,
          action: "blocked" as const,
          reason: "fixture writer is still active",
        })),
      };
    }
    for (const role of ["f1", "w0", "q0"] as const) {
      const object = objectByRole(manifest, role);
      const target = this.objectPath(object.name);
      const status = await lstatOptional(target);
      if (!status) {
        entries.push(object.state === "receipted"
          ? {
            role,
            name: object.name,
            action: "blocked",
            reason: "receipted physical object is missing",
          }
          : { role, name: object.name, action: "already-absent" });
        continue;
      }
      if (!object.authority || !object.authorityHash) {
        entries.push({
          role,
          name: object.name,
          action: "blocked",
          reason: "physical object exists without an authority receipt",
        });
        continue;
      }
      let inspected: BtrfsSubvolumeInspection;
      try {
        inspected = await this.helper.inspect(target);
      } catch (error) {
        entries.push({
          role,
          name: object.name,
          action: "blocked",
          reason: boundedError(error),
        });
        continue;
      }
      if (!samePhysicalIdentity(
        btrfsPhysicalAuthority(inspected),
        object.authority,
        object.state === "removal-intent",
      )) {
        entries.push({
          role,
          name: object.name,
          action: "blocked",
          reason: "physical authority differs from its receipt",
        });
        continue;
      }
      const children = await this.helper.children(target);
      if (children.hasChildren) {
        entries.push({
          role,
          name: object.name,
          action: "broker-required",
          reason: "object contains child subvolumes",
        });
        continue;
      }
      if (await hasDirectoryEntry(target)) {
        entries.push({
          role,
          name: object.name,
          action: "broker-required",
          reason: "populated subvolume deletion requires the deletion broker",
        });
        continue;
      }
      entries.push({ role, name: object.name, action: "empty-rmdir" });
    }
    return {
      experimentId,
      allowedWithoutBroker: entries.every(entry =>
        entry.action === "already-absent" || entry.action === "empty-rmdir"),
      entries,
    };
  }

  async cleanupEmpty(
    experimentId: string,
  ): Promise<BtrfsCheckpointLabExperimentReport> {
    assertExperimentId(experimentId);
    return await this.withOperationLock(async () => {
      let manifest = await this.readExperiment(experimentId);
      if (!["cleanup-required", "quarantined", "initializing"].includes(
        manifest.state,
      )) {
        throw new Error(
          `Btrfs checkpoint lab experiment ${manifest.state} must be abandoned before cleanup`,
        );
      }
      const plan = await this.cleanupPlan(experimentId);
      if (!plan.allowedWithoutBroker) {
        const blocked = plan.entries.find(entry =>
          entry.action === "blocked" || entry.action === "broker-required");
        throw new Error(
          blocked?.reason
            ?? "Native Btrfs laboratory cleanup requires the deletion broker",
        );
      }

      for (const role of ["f1", "w0", "q0"] as const) {
        let object = objectByRole(manifest, role);
        if (object.state === "removed") continue;
        const target = this.objectPath(object.name);
        const status = await lstatOptional(target);
        if (!status) {
          if (object.state === "receipted") {
            throw new Error(
              "Btrfs checkpoint lab receipted physical object is missing",
            );
          }
          manifest = await this.replaceObject(manifest, {
            ...object,
            state: "removed",
          });
          continue;
        }
        if (!object.authority) {
          throw new Error("Btrfs checkpoint lab cleanup lost object authority");
        }
        const authority = object.authority;
        if (object.state !== "removal-intent") {
          object = { ...object, state: "removal-intent" };
          manifest = await this.replaceObject(manifest, object);
        }
        let inspected = await this.helper.inspect(target);
        if (!samePhysicalIdentity(
          btrfsPhysicalAuthority(inspected),
          authority,
          true,
        )) {
          throw new Error("Btrfs checkpoint lab cleanup authority changed");
        }
        const children = await this.helper.children(target);
        if (children.hasChildren || await hasDirectoryEntry(target)) {
          throw new Error(
            "Populated Btrfs laboratory cleanup requires the deletion broker",
          );
        }
        if (inspected.readOnly) {
          await setSubvolumeReadOnly(target, false);
          inspected = await this.helper.inspect(target);
          if (!samePhysicalIdentity(
            btrfsPhysicalAuthority(inspected),
            authority,
            true,
          ) || inspected.readOnly) {
            throw new Error(
              "Btrfs checkpoint lab cleanup could not unseal its exact object",
            );
          }
        }
        await fs.promises.rmdir(target);
        if (await lstatOptional(target)) {
          throw new Error("Btrfs checkpoint lab empty removal had no effect");
        }
        manifest = await this.replaceObject(manifest, {
          ...object,
          state: "removed",
        });
      }
      await this.helper.sync(this.root);
      manifest = await this.replaceExperiment(manifest, { state: "cleaned" });
      return await this.experimentReport(manifest);
    });
  }

  async clearStaleOperationLock(): Promise<void> {
    const lockPath = this.operationLockPath();
    const status = await lstatOptional(lockPath);
    if (!status) return;
    if (!status.isFile() || status.isSymbolicLink()) {
      throw new Error("Btrfs checkpoint lab operation lock is unsafe");
    }
    const lock = await readOperationLockFile(lockPath);
    if (await processMatches(
      lock.owner.pid,
      lock.owner.processStartTicks,
    )) {
      throw new Error("Btrfs checkpoint lab operation lock is still active");
    }
    if (lock.writeResidueName) {
      await unlinkOptional(
        path.join(this.controlPath(), lock.writeResidueName),
      );
    }
    await fs.promises.unlink(lockPath);
    await syncDirectory(this.controlPath());
  }

  private async initializeRoot(): Promise<void> {
    assertDisjoint(this.root, this.forbiddenRoots);
    await assertBtrfsPath(path.dirname(this.root));
    const existing = await lstatOptional(this.root);
    if (existing) {
      await assertPrivateRealDirectory(this.root);
      if (await lstatOptional(this.markerPath())) return;
      const names = await fs.promises.readdir(this.root);
      if (names.some(name =>
        !["control", "evidence", "objects"].includes(name))) {
        throw new Error("Btrfs checkpoint lab root is not empty or initialized");
      }
    } else {
      await fs.promises.mkdir(this.root, { mode: 0o700 });
    }
    await fs.promises.chmod(this.root, 0o700);
    await Promise.all([
      fs.promises.mkdir(this.controlPath(), { recursive: true, mode: 0o700 }),
      fs.promises.mkdir(this.evidenceRoot(), { recursive: true, mode: 0o700 }),
      fs.promises.mkdir(this.objectsPath(), { recursive: true, mode: 0o700 }),
      fs.promises.mkdir(this.experimentsPath(), {
        recursive: true,
        mode: 0o700,
      }),
    ]);

    let intent: LabInitIntent;
    if (await lstatOptional(this.initIntentPath())) {
      intent = await readInitIntent(this.initIntentPath());
      if (
        intent.root !== this.root
        || stableJson(intent.forbiddenRoots) !== stableJson(this.forbiddenRoots)
      ) {
        throw new Error("Btrfs checkpoint lab initialization intent changed");
      }
    } else {
      const labId = `lab_${crypto.randomBytes(16).toString("hex")}`;
      const createdAt = this.timestamp();
      intent = withIntentHash({
        format: INIT_FORMAT,
        labId,
        root: this.root,
        anchorName: objectName({ labId, role: "anchor" }),
        ownerUid: currentUid(),
        ownerGid: currentGid(),
        createdAt,
        forbiddenRoots: this.forbiddenRoots,
        limits: BTRFS_CHECKPOINT_LAB_LIMITS,
      });
      await writeControlJson(this.initIntentPath(), intent);
    }

    const anchorPath = this.objectPath(intent.anchorName);
    if (!await lstatOptional(anchorPath)) {
      await createEmptySubvolume(anchorPath);
    }
    let inspected = await this.helper.inspect(anchorPath);
    if (
      inspected.parentUuid !== ZERO_BTRFS_UUID
      || inspected.receivedUuid !== ZERO_BTRFS_UUID
    ) {
      throw new Error("Btrfs checkpoint lab anchor has unsafe provenance");
    }
    const children = await this.helper.children(anchorPath);
    if (children.hasChildren || await hasDirectoryEntry(anchorPath)) {
      throw new Error("Btrfs checkpoint lab anchor is not empty");
    }
    if (!inspected.readOnly) {
      await setSubvolumeReadOnly(anchorPath, true);
      inspected = await this.helper.inspect(anchorPath);
    }
    if (!inspected.readOnly) {
      throw new Error("Btrfs checkpoint lab anchor is not immutable");
    }

    const rootStatus = await fs.promises.lstat(this.root);
    const authority = btrfsPhysicalAuthority(inspected);
    const marker = withMarkerHash({
      format: LAB_FORMAT,
      labId: intent.labId,
      root: this.root,
      rootDevice: String(rootStatus.dev),
      rootInode: String(rootStatus.ino),
      ownerUid: intent.ownerUid,
      ownerGid: intent.ownerGid,
      createdAt: intent.createdAt,
      anchorName: intent.anchorName,
      anchorAuthority: authority,
      anchorAuthorityHash: btrfsPhysicalAuthorityHash(authority),
      forbiddenRoots: intent.forbiddenRoots,
      limits: intent.limits,
    });
    await writeControlJson(this.markerPath(), marker);
    await fs.promises.unlink(this.initIntentPath());
    await syncDirectory(this.controlPath());
  }

  private async readMarker(): Promise<BtrfsCheckpointLabMarker> {
    assertDisjoint(this.root, this.forbiddenRoots);
    await assertPrivateRealDirectory(this.root);
    await assertBtrfsPath(this.root);
    await Promise.all([
      assertPrivateRealDirectory(this.controlPath()),
      assertPrivateRealDirectory(this.experimentsPath()),
      assertPrivateRealDirectory(this.evidenceRoot()),
      assertPrivateRealDirectory(this.objectsPath()),
    ]);
    const marker = parseMarker(
      await readControlJson(this.markerPath(), "lab marker"),
    );
    const rootStatus = await fs.promises.lstat(this.root);
    if (
      marker.root !== this.root
      || marker.rootDevice !== String(rootStatus.dev)
      || marker.rootInode !== String(rootStatus.ino)
      || marker.ownerUid !== rootStatus.uid
      || marker.ownerGid !== rootStatus.gid
      || (rootStatus.mode & 0o777) !== 0o700
      || stableJson(marker.forbiddenRoots)
        !== stableJson(this.forbiddenRoots)
      || stableJson(marker.limits)
        !== stableJson(BTRFS_CHECKPOINT_LAB_LIMITS)
    ) {
      throw new Error("Btrfs checkpoint lab binding changed");
    }
    const anchorPath = this.objectPath(marker.anchorName);
    const inspected = await this.helper.inspect(anchorPath);
    const authority = btrfsPhysicalAuthority(inspected);
    if (
      !inspected.readOnly
      || btrfsPhysicalAuthorityHash(authority)
        !== marker.anchorAuthorityHash
      || stableJson(authority) !== stableJson(marker.anchorAuthority)
      || (await this.helper.children(anchorPath)).hasChildren
      || await hasDirectoryEntry(anchorPath)
    ) {
      throw new Error("Btrfs checkpoint lab anchor authority changed");
    }
    return marker;
  }

  private async resumeUnlocked(
    marker: BtrfsCheckpointLabMarker,
    input: BtrfsCheckpointLabExperiment,
  ): Promise<BtrfsCheckpointLabExperiment> {
    let manifest = input;
    let q0 = objectByRole(manifest, "q0");
    if (q0.state === "intent") {
      q0 = await this.receiptSnapshot(marker, manifest, q0);
      await this.maybeCrash("q0-after-snapshot");
      manifest = await this.replaceObject(manifest, q0);
      await this.maybeCrash("q0-after-receipt");
    } else if (q0.state !== "receipted") {
      throw new Error("Btrfs checkpoint lab Q0 action is not recoverable");
    }

    let w0 = objectByRole(manifest, "w0");
    if (w0.state === "planned") {
      w0 = { ...w0, state: "intent" };
      manifest = await this.replaceObject(manifest, w0);
      await this.maybeCrash("w0-after-intent");
    }
    if (w0.state === "intent") {
      w0 = await this.receiptSnapshot(marker, manifest, w0);
      await this.maybeCrash("w0-after-snapshot");
      manifest = await this.replaceObject(manifest, w0);
      await this.maybeCrash("w0-after-receipt");
    } else if (w0.state !== "receipted") {
      throw new Error("Btrfs checkpoint lab W0 action is not recoverable");
    }
    return await this.replaceExperiment(manifest, { state: "active" });
  }

  private async applyFixtureUnlocked(
    marker: BtrfsCheckpointLabMarker,
    input: BtrfsCheckpointLabExperiment,
  ): Promise<BtrfsCheckpointLabExperiment> {
    let manifest = input;
    if (manifest.fixture.state === "exited") {
      await this.assertFixtureReady(manifest);
      if (manifest.state !== "fixture-ready" && manifest.state !== "sealed") {
        manifest = await this.replaceExperiment(manifest, {
          state: "fixture-ready",
        });
      }
      return manifest;
    }
    if (manifest.fixture.state === "planned") {
      manifest = await this.replaceExperiment(manifest, {
        fixture: {
          ...manifest.fixture,
          state: "intent",
        },
        state: "fixture-running",
      });
      await this.maybeCrash("fixture-after-intent");
    }
    if (manifest.fixture.state === "running") {
      const running = runningFixtureWriter(manifest.fixture);
      if (await processMatches(running.pid, running.processStartTicks)) {
        throw new BtrfsCheckpointLabWriterActive(
          "Btrfs checkpoint lab fixture writer is still active",
        );
      }
      const workspace = await this.assertWritableWorkspace(marker, manifest);
      if (await hasDirectoryEntry(workspace.path)) {
        await assertDeterministicFixture(workspace.path);
        manifest = await this.replaceExperiment(manifest, {
          fixture: withFixtureReceipt(manifest.fixture, {
            ...running,
            exitedAt: this.timestamp(),
            exitCode: null,
            exitSignal: null,
            completion: "recovered-exact-output-after-process-exit",
            processAbsent: true,
          }),
          state: "fixture-ready",
        });
        await this.maybeCrash("fixture-after-receipt");
        return manifest;
      }
      manifest = await this.replaceExperiment(manifest, {
        fixture: fixtureIntent(manifest.fixture),
        state: "fixture-running",
      });
    }
    if (manifest.fixture.state !== "intent") {
      throw new Error("Btrfs checkpoint lab fixture action is not recoverable");
    }

    const workspace = await this.assertWritableWorkspace(marker, manifest);
    if (await hasDirectoryEntry(workspace.path)) {
      throw new Error(
        "Btrfs checkpoint lab fixture workspace is not initially empty",
      );
    }
    const startedAt = this.timestamp();
    const attempt = manifest.fixture.attempt + 1;
    const result = await runGatedFixtureWriter({
      target: workspace.path,
      startedAt,
      onStarted: async writer => {
        manifest = await this.replaceExperiment(manifest, {
          fixture: {
            ...manifest.fixture,
            state: "running",
            attempt,
            writer,
          },
          state: "fixture-running",
        });
        await this.maybeCrash("fixture-after-writer-start");
      },
    });
    if (await processMatches(result.pid, result.processStartTicks)) {
      throw new Error(
        "Btrfs checkpoint lab fixture writer remained alive after exit",
      );
    }
    await this.maybeCrash("fixture-after-writer-exit");
    await this.assertWritableWorkspace(marker, manifest);
    await assertDeterministicFixture(workspace.path);
    manifest = await this.replaceExperiment(manifest, {
      fixture: withFixtureReceipt(manifest.fixture, {
        ...result,
        exitedAt: this.timestamp(),
        completion: "observed-zero-exit",
        processAbsent: true,
      }),
      state: "fixture-ready",
    });
    await this.maybeCrash("fixture-after-receipt");
    return manifest;
  }

  private async sealUnlocked(
    marker: BtrfsCheckpointLabMarker,
    input: BtrfsCheckpointLabExperiment,
  ): Promise<BtrfsCheckpointLabExperiment> {
    let manifest = input;
    await this.assertFixtureReady(manifest);
    let f1 = objectByRole(manifest, "f1");
    if (f1.state === "planned") {
      f1 = { ...f1, state: "intent" };
      manifest = await this.replaceExperiment(manifest, {
        objects: replaceObjectRecord(manifest.objects, f1),
        state: "sealing",
      });
      await this.maybeCrash("f1-after-intent");
    }
    if (f1.state === "intent") {
      f1 = await this.receiptSnapshot(marker, manifest, f1);
      await this.maybeCrash("f1-after-snapshot");
      manifest = await this.replaceExperiment(manifest, {
        objects: replaceObjectRecord(manifest.objects, f1),
        state: "sealed",
      });
      await this.maybeCrash("f1-after-receipt");
    } else if (f1.state !== "receipted") {
      throw new Error("Btrfs checkpoint lab F1 action is not recoverable");
    } else if (manifest.state !== "sealed") {
      manifest = await this.replaceExperiment(manifest, { state: "sealed" });
    }
    await this.assertF1Receipt(marker, manifest);
    return manifest;
  }

  private async assertWritableWorkspace(
    marker: BtrfsCheckpointLabMarker,
    manifest: BtrfsCheckpointLabExperiment,
  ): Promise<{ path: string; inspection: BtrfsSubvolumeInspection }> {
    const w0 = objectByRole(manifest, "w0");
    if (
      w0.state !== "receipted"
      || !w0.authority
      || !w0.authorityHash
      || w0.authority.readOnly
    ) {
      throw new Error("Btrfs checkpoint lab writable workspace is unavailable");
    }
    const workspacePath = this.objectPath(w0.name);
    const inspection = await this.helper.inspect(workspacePath);
    const authority = btrfsPhysicalAuthority(inspection);
    if (
      stableJson(authority) !== stableJson(w0.authority)
      || btrfsPhysicalAuthorityHash(authority) !== w0.authorityHash
      || authority.filesystemUuid !== marker.anchorAuthority.filesystemUuid
      || authority.metadataUuid !== marker.anchorAuthority.metadataUuid
      || authority.receivedUuid !== ZERO_BTRFS_UUID
      || authority.readOnly
      || (await this.helper.children(workspacePath)).hasChildren
    ) {
      throw new Error("Btrfs checkpoint lab writable workspace authority changed");
    }
    return { path: workspacePath, inspection };
  }

  private async assertFixtureReady(
    manifest: BtrfsCheckpointLabExperiment,
  ): Promise<void> {
    const fixture = manifest.fixture;
    const writer = exitedFixtureWriter(fixture);
    if (await processMatches(writer.pid, writer.processStartTicks)) {
      throw new BtrfsCheckpointLabWriterActive(
        "Btrfs checkpoint lab receipted fixture writer is active",
      );
    }
    const w0 = objectByRole(manifest, "w0");
    if (!w0.authority || w0.state !== "receipted") {
      throw new Error("Btrfs checkpoint lab fixture lost W0 authority");
    }
    const workspacePath = this.objectPath(w0.name);
    const inspection = await this.helper.inspect(workspacePath);
    if (
      stableJson(btrfsPhysicalAuthority(inspection))
        !== stableJson(w0.authority)
      || inspection.readOnly
      || (await this.helper.children(workspacePath)).hasChildren
    ) {
      throw new Error("Btrfs checkpoint lab fixture workspace changed");
    }
    await assertDeterministicFixture(workspacePath);
  }

  private async assertF1Receipt(
    marker: BtrfsCheckpointLabMarker,
    manifest: BtrfsCheckpointLabExperiment,
  ): Promise<void> {
    const f1 = objectByRole(manifest, "f1");
    const w0 = objectByRole(manifest, "w0");
    if (
      f1.state !== "receipted"
      || !f1.authority
      || !f1.authorityHash
      || !w0.authority
    ) {
      throw new Error("Btrfs checkpoint lab F1 receipt is unavailable");
    }
    const target = this.objectPath(f1.name);
    const inspection = await this.helper.inspect(target);
    const authority = btrfsPhysicalAuthority(inspection);
    if (
      stableJson(authority) !== stableJson(f1.authority)
      || btrfsPhysicalAuthorityHash(authority) !== f1.authorityHash
      || authority.filesystemUuid !== marker.anchorAuthority.filesystemUuid
      || authority.metadataUuid !== marker.anchorAuthority.metadataUuid
      || authority.parentUuid !== w0.authority.subvolumeUuid
      || authority.receivedUuid !== ZERO_BTRFS_UUID
      || !authority.readOnly
      || (await this.helper.children(target)).hasChildren
    ) {
      throw new Error("Btrfs checkpoint lab F1 authority changed");
    }
    await assertDeterministicFixture(target);
  }

  private async receiptSnapshot(
    marker: BtrfsCheckpointLabMarker,
    manifest: BtrfsCheckpointLabExperiment,
    object: LabObjectRecord,
  ): Promise<LabObjectRecord> {
    if (object.state !== "intent") {
      throw new Error("Btrfs checkpoint lab snapshot lacks an intent");
    }
    const source = object.sourceRole === "anchor"
      ? {
        path: this.objectPath(marker.anchorName),
        authority: marker.anchorAuthority,
      }
      : (() => {
        const sourceObject = objectByRole(manifest, object.sourceRole);
        if (!sourceObject.authority || sourceObject.state !== "receipted") {
          throw new Error("Btrfs checkpoint lab snapshot source is unavailable");
        }
        return {
          path: this.objectPath(sourceObject.name),
          authority: sourceObject.authority,
        };
      })();
    const sourceInspection = await this.helper.inspect(source.path);
    if (
      stableJson(btrfsPhysicalAuthority(sourceInspection))
        !== stableJson(source.authority)
      || sourceInspection.readOnly !== source.authority.readOnly
      || (object.sourceRole === "w0"
        ? sourceInspection.readOnly
        : !sourceInspection.readOnly)
    ) {
      throw new Error("Btrfs checkpoint lab snapshot source changed");
    }
    const result = await this.helper.snapshot({
      sourcePath: source.path,
      parentPath: this.objectsPath(),
      name: object.name,
      readOnly: object.requestedReadOnly,
      expectedSource: sourceInspection,
    });
    const authority = btrfsPhysicalAuthority(result);
    if (
      authority.filesystemUuid !== marker.anchorAuthority.filesystemUuid
      || authority.metadataUuid !== marker.anchorAuthority.metadataUuid
      || authority.parentUuid !== source.authority.subvolumeUuid
      || authority.receivedUuid !== ZERO_BTRFS_UUID
      || authority.readOnly !== object.requestedReadOnly
      || (await this.helper.children(this.objectPath(object.name))).hasChildren
      || (object.role !== "f1"
        && await hasDirectoryEntry(this.objectPath(object.name)))
    ) {
      throw new Error("Btrfs checkpoint lab snapshot effect is invalid");
    }
    return {
      ...object,
      state: "receipted",
      authority,
      authorityHash: btrfsPhysicalAuthorityHash(authority),
      snapshotIoctlErrno: result.snapshotIoctlErrno,
    };
  }

  private async experimentReport(
    experiment: BtrfsCheckpointLabExperiment,
  ): Promise<BtrfsCheckpointLabExperimentReport> {
    return {
      experiment,
      objects: await Promise.all(
        experiment.objects.map(object => this.inspectOwnedObject(object)),
      ),
    };
  }

  private async inspectOwnedObject(
    object: LabObjectRecord,
  ): Promise<BtrfsCheckpointLabObjectReport> {
    const target = this.objectPath(object.name);
    if (!await lstatOptional(target)) {
      return {
        role: object.role,
        name: object.name,
        ownership: "owned",
        state: object.state,
        exists: false,
        ...(object.state !== "removed" && object.state !== "planned"
          ? { issue: "receipted or intended object is missing" }
          : {}),
      };
    }
    try {
      const inspected = await this.helper.inspect(target);
      const authority = btrfsPhysicalAuthority(inspected);
      const authorityHash = btrfsPhysicalAuthorityHash(authority);
      const authorityMatches = object.authority !== undefined
        && samePhysicalIdentity(
          authority,
          object.authority,
          object.state === "removal-intent",
        );
      return {
        role: object.role,
        name: object.name,
        ownership: "owned",
        state: object.state,
        exists: true,
        authorityMatches,
        authority,
        authorityHash,
        hasEntries: await hasDirectoryEntry(target),
        hasChildSubvolumes: (await this.helper.children(target)).hasChildren,
        ...(!authorityMatches
          ? { issue: "physical authority differs from its receipt" }
          : {}),
      };
    } catch (error) {
      return {
        role: object.role,
        name: object.name,
        ownership: "owned",
        state: object.state,
        exists: true,
        issue: boundedError(error),
      };
    }
  }

  private async inspectUnownedObject(
    name: string,
  ): Promise<BtrfsCheckpointLabObjectReport> {
    const target = this.objectPath(name);
    try {
      const inspected = await this.helper.inspect(target);
      const authority = btrfsPhysicalAuthority(inspected);
      return {
        name,
        ownership: "unowned",
        exists: true,
        authority,
        authorityHash: btrfsPhysicalAuthorityHash(authority),
        hasEntries: await hasDirectoryEntry(target),
        hasChildSubvolumes: (await this.helper.children(target)).hasChildren,
        issue: "physical object has no experiment manifest",
      };
    } catch (error) {
      return {
        name,
        ownership: "unowned",
        exists: true,
        issue: boundedError(error),
      };
    }
  }

  private async objectInventory(
    manifests: BtrfsCheckpointLabExperiment[],
  ): Promise<{ names: string[]; unowned: string[] }> {
    const marker = await this.readMarker();
    const owned = new Set<string>([
      marker.anchorName,
      ...manifests.flatMap(manifest =>
        manifest.objects
          .filter(object => object.state !== "removed")
          .map(object => object.name)),
    ]);
    const entries = await fs.promises.readdir(this.objectsPath(), {
      withFileTypes: true,
    });
    if (entries.length > marker.limits.maximumRetainedSubvolumes + 1) {
      throw new Error("Btrfs checkpoint lab object inventory exceeds its bound");
    }
    const names = entries.map(entry => entry.name).sort();
    return {
      names,
      unowned: names.filter(name => !owned.has(name)),
    };
  }

  private async readAllExperiments(): Promise<BtrfsCheckpointLabExperiment[]> {
    const names = (await fs.promises.readdir(this.experimentsPath())).sort();
    const experimentNames: string[] = [];
    const writeResidueNames: string[] = [];
    for (const name of names) {
      if (/^exp_[a-f0-9]{32}\.json$/u.test(name)) {
        experimentNames.push(name);
        continue;
      }
      if (controlWriteProcessId(name) !== undefined) {
        writeResidueNames.push(name);
        continue;
      }
      throw new Error("Btrfs checkpoint lab has an unknown experiment record");
    }
    if (
      experimentNames.length
        > BTRFS_CHECKPOINT_LAB_LIMITS.maximumExperimentRecords
      || writeResidueNames.length > MAX_CONTROL_WRITE_RESIDUES
    ) {
      throw new Error("Btrfs checkpoint lab experiment inventory exceeds its bound");
    }
    await Promise.all(writeResidueNames.map(name =>
      inspectControlWriteResidue(this.experimentsPath(), name)));
    return await Promise.all(experimentNames.map(name => {
      const experimentId = name.slice(0, -".json".length);
      assertExperimentId(experimentId);
      return this.readExperiment(experimentId);
    }));
  }

  private async readExperiment(
    experimentId: string,
  ): Promise<BtrfsCheckpointLabExperiment> {
    assertExperimentId(experimentId);
    const manifest = parseExperiment(
      await readControlJson(
        this.experimentPath(experimentId),
        "experiment manifest",
      ),
    );
    const marker = await this.readMarker();
    if (
      manifest.labId !== marker.labId
      || manifest.labBindingHash !== marker.bindingHash
      || manifest.experimentId !== experimentId
    ) {
      throw new Error("Btrfs checkpoint lab experiment binding changed");
    }
    return manifest;
  }

  private async writeExperiment(
    manifest: BtrfsCheckpointLabExperiment,
  ): Promise<void> {
    parseExperiment(manifest);
    await writeControlJson(
      this.experimentPath(manifest.experimentId),
      manifest,
    );
  }

  private async replaceObject(
    manifest: BtrfsCheckpointLabExperiment,
    object: LabObjectRecord,
  ): Promise<BtrfsCheckpointLabExperiment> {
    const objects = replaceObjectRecord(manifest.objects, object);
    return await this.replaceExperiment(manifest, { objects });
  }

  private async replaceExperiment(
    manifest: BtrfsCheckpointLabExperiment,
    patch: Partial<Pick<
      BtrfsCheckpointLabExperiment,
      "state" | "fixture" | "objects" | "failure"
    >>,
  ): Promise<BtrfsCheckpointLabExperiment> {
    const body = withoutManifestHash(manifest);
    const updated = withManifestHash({
      ...body,
      ...patch,
      updatedAt: this.timestamp(),
    });
    await this.writeExperiment(updated);
    return updated;
  }

  private async quarantine(
    manifest: BtrfsCheckpointLabExperiment,
    error: unknown,
  ): Promise<void> {
    await this.replaceExperiment(manifest, {
      state: "quarantined",
      failure: boundedError(error),
    }).catch(() => undefined);
  }

  private async withOperationLock<T>(body: () => Promise<T>): Promise<T> {
    await this.readMarker();
    const lockPath = this.operationLockPath();
    const owner: LabLockRecord = {
      format: LOCK_FORMAT,
      pid: process.pid,
      processStartTicks: await processStartTicks(process.pid),
      createdAt: this.timestamp(),
    };
    let identity: OperationLockIdentity;
    try {
      identity = await acquireOperationLock(
        this.controlPath(),
        lockPath,
        owner,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(
          "Btrfs checkpoint lab operation lock exists; inspect or clear it",
        );
      }
      throw error;
    }
    try {
      await Promise.all([
        removeControlWriteResidues(this.controlPath()),
        removeControlWriteResidues(this.experimentsPath()),
      ]);
      return await body();
    } finally {
      await releaseOperationLock(this.controlPath(), lockPath, identity);
    }
  }

  private async readOperationLock(): Promise<
    Pick<BtrfsCheckpointLabReport, "operationLock">
  > {
    const lockPath = this.operationLockPath();
    const status = await lstatOptional(lockPath);
    if (!status) return {};
    if (!status.isFile() || status.isSymbolicLink()) {
      throw new Error("Btrfs checkpoint lab operation lock is unsafe");
    }
    const lock = await readOperationLockFile(lockPath);
    return {
      operationLock: {
        pid: lock.owner.pid,
        createdAt: lock.owner.createdAt,
        alive: await processMatches(
          lock.owner.pid,
          lock.owner.processStartTicks,
        ),
      },
    };
  }

  private timestamp(): string {
    const value = this.now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new TypeError("Btrfs checkpoint lab clock is invalid");
    }
    return value.toISOString();
  }

  private async maybeCrash(
    point: BtrfsCheckpointLabFaultPoint,
  ): Promise<void> {
    if (!this.fault) return;
    try {
      await this.fault(point);
    } catch (error) {
      throw new BtrfsCheckpointLabInjectedCrash(point, error);
    }
  }

  private controlPath(): string {
    return path.join(this.root, "control");
  }

  private evidenceRoot(): string {
    return path.join(this.root, "evidence");
  }

  private objectsPath(): string {
    return path.join(this.root, "objects");
  }

  private objectPath(name: string): string {
    if (!OBJECT_NAME.test(name)) {
      throw new TypeError("Btrfs checkpoint lab object name is invalid");
    }
    return path.join(this.objectsPath(), name);
  }

  private experimentsPath(): string {
    return path.join(this.controlPath(), "experiments");
  }

  private experimentPath(experimentId: string): string {
    assertExperimentId(experimentId);
    return path.join(this.experimentsPath(), `${experimentId}.json`);
  }

  private markerPath(): string {
    return path.join(this.controlPath(), "lab.json");
  }

  private initIntentPath(): string {
    return path.join(this.controlPath(), "init.json");
  }

  private operationLockPath(): string {
    return path.join(this.controlPath(), "operation.lock");
  }
}

function plannedObject(
  marker: BtrfsCheckpointLabMarker,
  experimentId: string,
  role: LabObjectRole,
  sourceRole: "anchor" | "q0" | "w0",
  requestedReadOnly: boolean,
): LabObjectRecord {
  return {
    role,
    name: objectName({ labId: marker.labId, experimentId, role }),
    actionId: `lab_action_${stableHash({
      format: "pi-workflow-btrfs-lab-action-v2",
      labId: marker.labId,
      experimentId,
      role,
    }).slice(7, 39)}`,
    sourceRole,
    requestedReadOnly,
    state: "planned",
  };
}

function plannedFixture(
  marker: BtrfsCheckpointLabMarker,
  experimentId: string,
): LabFixtureRecord {
  return {
    format: FIXTURE_FORMAT,
    profile: FIXTURE_PROFILE,
    evidenceScope: EVIDENCE_SCOPE,
    productionAdmission: false,
    actionId: `lab_action_${stableHash({
      format: "pi-workflow-btrfs-lab-fixture-action-v1",
      labId: marker.labId,
      experimentId,
    }).slice(7, 39)}`,
    specHash: FIXTURE_SPEC_HASH,
    writerProgramHash: FIXTURE_WRITER_HASH,
    state: "planned",
    attempt: 0,
  };
}

function fixtureIntent(fixture: LabFixtureRecord): LabFixtureRecord {
  return {
    format: fixture.format,
    profile: fixture.profile,
    evidenceScope: fixture.evidenceScope,
    productionAdmission: false,
    actionId: fixture.actionId,
    specHash: fixture.specHash,
    writerProgramHash: fixture.writerProgramHash,
    state: "intent",
    attempt: fixture.attempt,
  };
}

function withFixtureReceipt(
  fixture: LabFixtureRecord,
  writer: LabFixtureWriterReceipt,
): LabFixtureRecord {
  const body: Omit<LabFixtureRecord, "receiptHash"> = {
    format: fixture.format,
    profile: fixture.profile,
    evidenceScope: fixture.evidenceScope,
    productionAdmission: false,
    actionId: fixture.actionId,
    specHash: fixture.specHash,
    writerProgramHash: fixture.writerProgramHash,
    state: "exited",
    attempt: fixture.attempt,
    writer,
  };
  return { ...body, receiptHash: stableHash(body) };
}

function runningFixtureWriter(
  fixture: LabFixtureRecord,
): Extract<LabFixtureRecord["writer"], { pid: number }> {
  if (fixture.state !== "running" || !fixture.writer) {
    throw new Error("Btrfs checkpoint lab fixture writer is not running");
  }
  return fixture.writer;
}

function exitedFixtureWriter(
  fixture: LabFixtureRecord,
): LabFixtureWriterReceipt {
  if (
    fixture.state !== "exited"
    || !fixture.writer
    || !("exitedAt" in fixture.writer)
  ) {
    throw new Error("Btrfs checkpoint lab fixture writer has no exit receipt");
  }
  return fixture.writer;
}

function replaceObjectRecord(
  objects: BtrfsCheckpointLabExperiment["objects"],
  object: LabObjectRecord,
): BtrfsCheckpointLabExperiment["objects"] {
  const replaced = objects.map(current =>
    current.role === object.role ? object : current);
  return [
    objectByArrayRole(replaced, "q0"),
    objectByArrayRole(replaced, "w0"),
    objectByArrayRole(replaced, "f1"),
  ];
}

function objectByArrayRole(
  objects: LabObjectRecord[],
  role: LabObjectRole,
): LabObjectRecord {
  const object = objects.find(item => item.role === role);
  if (!object) throw new Error(`Btrfs checkpoint lab lost ${role}`);
  return object;
}

function objectName(identity: Record<string, string>): string {
  return `obj_${stableHash({
    format: "pi-workflow-btrfs-lab-object-v2",
    ...identity,
  }).slice(7, 39)}`;
}

function objectByRole(
  manifest: BtrfsCheckpointLabExperiment,
  role: LabObjectRole,
): LabObjectRecord {
  const object = manifest.objects.find(item => item.role === role);
  if (!object) throw new Error(`Btrfs checkpoint lab lost ${role}`);
  return object;
}

function withIntentHash(
  value: Omit<LabInitIntent, "intentHash">,
): LabInitIntent {
  return { ...value, intentHash: stableHash(value) };
}

function withMarkerHash(
  value: Omit<BtrfsCheckpointLabMarker, "bindingHash">,
): BtrfsCheckpointLabMarker {
  return { ...value, bindingHash: stableHash(value) };
}

function withManifestHash(
  value: Omit<BtrfsCheckpointLabExperiment, "manifestHash">,
): BtrfsCheckpointLabExperiment {
  return { ...value, manifestHash: stableHash(value) };
}

function withoutManifestHash(
  value: BtrfsCheckpointLabExperiment,
): Omit<BtrfsCheckpointLabExperiment, "manifestHash"> {
  const {
    format,
    labId,
    labBindingHash,
    experimentId,
    label,
    evidenceScope,
    productionAdmission,
    state,
    createdAt,
    updatedAt,
    fixture,
    objects,
    failure,
  } = value;
  return {
    format,
    labId,
    labBindingHash,
    experimentId,
    label,
    evidenceScope,
    productionAdmission,
    state,
    createdAt,
    updatedAt,
    fixture,
    objects,
    ...(failure === undefined ? {} : { failure }),
  };
}

function parseMarker(value: JsonValue): BtrfsCheckpointLabMarker {
  const marker = record(value, "lab marker") as unknown as BtrfsCheckpointLabMarker;
  exactKeys(marker as unknown as Record<string, unknown>, [
    "anchorAuthority",
    "anchorAuthorityHash",
    "anchorName",
    "bindingHash",
    "createdAt",
    "forbiddenRoots",
    "format",
    "labId",
    "limits",
    "ownerGid",
    "ownerUid",
    "root",
    "rootDevice",
    "rootInode",
  ], "lab marker");
  if (
    marker.format !== LAB_FORMAT
    || !/^lab_[a-f0-9]{32}$/u.test(marker.labId)
    || !path.isAbsolute(marker.root)
    || !OBJECT_NAME.test(marker.anchorName)
    || !Number.isSafeInteger(marker.ownerUid)
    || !Number.isSafeInteger(marker.ownerGid)
    || !/^[0-9]+$/u.test(marker.rootDevice)
    || !/^[0-9]+$/u.test(marker.rootInode)
    || !Array.isArray(marker.forbiddenRoots)
    || marker.forbiddenRoots.some(item => typeof item !== "string")
    || stableJson(marker.limits) !== stableJson(BTRFS_CHECKPOINT_LAB_LIMITS)
    || marker.anchorAuthorityHash
      !== btrfsPhysicalAuthorityHash(marker.anchorAuthority)
  ) {
    throw new Error("Btrfs checkpoint lab marker is invalid");
  }
  const { bindingHash, ...body } = marker;
  if (bindingHash !== stableHash(body)) {
    throw new Error("Btrfs checkpoint lab marker hash is invalid");
  }
  assertIsoDate(marker.createdAt);
  return marker;
}

function parseExperiment(value: unknown): BtrfsCheckpointLabExperiment {
  const manifest = record(
    value,
    "experiment manifest",
  ) as unknown as BtrfsCheckpointLabExperiment;
  exactKeys(manifest as unknown as Record<string, unknown>, [
    "createdAt",
    "evidenceScope",
    ...(manifest.failure === undefined ? [] : ["failure"]),
    "experimentId",
    "fixture",
    "format",
    "labBindingHash",
    "labId",
    "label",
    "manifestHash",
    "objects",
    "productionAdmission",
    "state",
    "updatedAt",
  ], "experiment manifest");
  if (
    manifest.format !== EXPERIMENT_FORMAT
    || !/^lab_[a-f0-9]{32}$/u.test(manifest.labId)
    || !EXPERIMENT_ID.test(manifest.experimentId)
    || typeof manifest.labBindingHash !== "string"
    || manifest.evidenceScope !== EVIDENCE_SCOPE
    || manifest.productionAdmission !== false
    || !Array.isArray(manifest.objects)
    || manifest.objects.length !== 3
    || ![
      "initializing",
      "active",
      "fixture-running",
      "fixture-ready",
      "sealing",
      "sealed",
      "cleanup-required",
      "quarantined",
      "cleaned",
    ]
      .includes(manifest.state)
    || experimentLabel(manifest.label) !== manifest.label
    || (manifest.failure !== undefined
      && (typeof manifest.failure !== "string" || !manifest.failure))
  ) {
    throw new Error("Btrfs checkpoint lab experiment is invalid");
  }
  parseFixture(manifest.fixture);
  const roles = manifest.objects.map(object => parseLabObject(object).role);
  if (roles[0] !== "q0" || roles[1] !== "w0" || roles[2] !== "f1") {
    throw new Error("Btrfs checkpoint lab experiment objects are not canonical");
  }
  assertExperimentPhase(manifest);
  const { manifestHash, ...body } = manifest;
  if (manifestHash !== stableHash(body)) {
    throw new Error("Btrfs checkpoint lab experiment hash is invalid");
  }
  assertIsoDate(manifest.createdAt);
  assertIsoDate(manifest.updatedAt);
  return manifest;
}

function parseLabObject(value: unknown): LabObjectRecord {
  const object = record(value, "lab object") as unknown as LabObjectRecord;
  exactKeys(object as unknown as Record<string, unknown>, [
    "actionId",
    ...(object.authority === undefined ? [] : ["authority"]),
    ...(object.authorityHash === undefined ? [] : ["authorityHash"]),
    "name",
    "requestedReadOnly",
    "role",
    ...(object.snapshotIoctlErrno === undefined ? [] : ["snapshotIoctlErrno"]),
    "sourceRole",
    "state",
  ], "lab object");
  if (
    !["q0", "w0", "f1"].includes(object.role)
    || !OBJECT_NAME.test(object.name)
    || !ACTION_ID.test(object.actionId)
    || !["anchor", "q0", "w0"].includes(object.sourceRole)
    || typeof object.requestedReadOnly !== "boolean"
    || !["planned", "intent", "receipted", "removal-intent", "removed"]
      .includes(object.state)
    || (object.role === "q0"
      ? object.sourceRole !== "anchor" || !object.requestedReadOnly
      : object.role === "w0"
        ? object.sourceRole !== "q0" || object.requestedReadOnly
        : object.sourceRole !== "w0" || !object.requestedReadOnly)
  ) {
    throw new Error("Btrfs checkpoint lab object is invalid");
  }
  const hasReceipt = object.authority !== undefined
    || object.authorityHash !== undefined
    || object.snapshotIoctlErrno !== undefined;
  if (hasReceipt) {
    if (
      object.authority === undefined
      || object.authorityHash
        !== btrfsPhysicalAuthorityHash(object.authority)
      || !Number.isSafeInteger(object.snapshotIoctlErrno)
      || object.snapshotIoctlErrno! < 0
      || object.snapshotIoctlErrno! > 4_096
    ) {
      throw new Error("Btrfs checkpoint lab object receipt is invalid");
    }
  } else if (object.state === "receipted" || object.state === "removal-intent") {
    throw new Error("Btrfs checkpoint lab object receipt is missing");
  }
  return object;
}

function parseFixture(value: unknown): LabFixtureRecord {
  const fixture = record(value, "lab fixture") as unknown as LabFixtureRecord;
  exactKeys(fixture as unknown as Record<string, unknown>, [
    "actionId",
    "attempt",
    "evidenceScope",
    "format",
    "productionAdmission",
    "profile",
    ...(fixture.receiptHash === undefined ? [] : ["receiptHash"]),
    "specHash",
    "state",
    ...(fixture.writer === undefined ? [] : ["writer"]),
    "writerProgramHash",
  ], "lab fixture");
  if (
    fixture.format !== FIXTURE_FORMAT
    || fixture.profile !== FIXTURE_PROFILE
    || fixture.evidenceScope !== EVIDENCE_SCOPE
    || fixture.productionAdmission !== false
    || !ACTION_ID.test(fixture.actionId)
    || fixture.specHash !== FIXTURE_SPEC_HASH
    || fixture.writerProgramHash !== FIXTURE_WRITER_HASH
    || !["planned", "intent", "running", "exited"].includes(fixture.state)
    || !Number.isSafeInteger(fixture.attempt)
    || fixture.attempt < 0
    || fixture.attempt > 16
  ) {
    throw new Error("Btrfs checkpoint lab fixture is invalid");
  }
  if (fixture.state === "planned" || fixture.state === "intent") {
    if (
      fixture.writer !== undefined
      || fixture.receiptHash !== undefined
      || (fixture.state === "planned" && fixture.attempt !== 0)
    ) {
      throw new Error("Btrfs checkpoint lab fixture intent is invalid");
    }
    return fixture;
  }
  if (!fixture.writer || fixture.attempt < 1) {
    throw new Error("Btrfs checkpoint lab fixture writer is missing");
  }
  parseFixtureWriter(fixture.writer, fixture.state === "exited");
  if (fixture.state === "running") {
    if (fixture.receiptHash !== undefined) {
      throw new Error("Btrfs checkpoint lab running fixture has a receipt");
    }
    return fixture;
  }
  if (!("exitedAt" in fixture.writer)) {
    throw new Error("Btrfs checkpoint lab fixture exit receipt is missing");
  }
  const { receiptHash, ...body } = fixture;
  if (receiptHash !== stableHash(body)) {
    throw new Error("Btrfs checkpoint lab fixture receipt hash is invalid");
  }
  return fixture;
}

function parseFixtureWriter(
  writer: unknown,
  exited: boolean,
): void {
  const value = record(writer, "fixture writer");
  exactKeys(value, exited
    ? [
      "completion",
      "exitCode",
      "exitSignal",
      "exitedAt",
      "pid",
      "processAbsent",
      "processStartTicks",
      "startedAt",
    ]
    : ["pid", "processStartTicks", "startedAt"], "fixture writer");
  if (
    !Number.isSafeInteger(value.pid)
    || (value.pid as number) < 1
    || typeof value.processStartTicks !== "string"
    || !/^[0-9]+$/u.test(value.processStartTicks)
    || typeof value.startedAt !== "string"
  ) {
    throw new Error("Btrfs checkpoint lab fixture writer is invalid");
  }
  assertIsoDate(value.startedAt);
  if (!exited) return;
  if (
    typeof value.exitedAt !== "string"
    || value.exitSignal !== null
    || value.processAbsent !== true
    || ![
      "observed-zero-exit",
      "recovered-exact-output-after-process-exit",
    ].includes(value.completion as string)
    || (value.completion === "observed-zero-exit"
      ? value.exitCode !== 0
      : value.exitCode !== null)
  ) {
    throw new Error("Btrfs checkpoint lab fixture exit receipt is invalid");
  }
  assertIsoDate(value.exitedAt);
  if ((value.exitedAt as string) < value.startedAt) {
    throw new Error("Btrfs checkpoint lab fixture writer times are invalid");
  }
}

function assertExperimentPhase(
  manifest: BtrfsCheckpointLabExperiment,
): void {
  if (["cleanup-required", "quarantined"].includes(manifest.state)) return;
  const q0 = objectByRole(manifest, "q0");
  const w0 = objectByRole(manifest, "w0");
  const f1 = objectByRole(manifest, "f1");
  if (manifest.state === "cleaned") {
    if (manifest.objects.some(object => object.state !== "removed")) {
      throw new Error("Btrfs checkpoint lab cleaned experiment retains objects");
    }
    return;
  }
  if (manifest.state === "initializing") {
    if (manifest.fixture.state !== "planned" || f1.state !== "planned") {
      throw new Error("Btrfs checkpoint lab initialization phase is invalid");
    }
    return;
  }
  if (q0.state !== "receipted" || w0.state !== "receipted") {
    throw new Error("Btrfs checkpoint lab active experiment lost Q0 or W0");
  }
  if (manifest.state === "active") {
    if (manifest.fixture.state !== "planned" || f1.state !== "planned") {
      throw new Error("Btrfs checkpoint lab active phase is invalid");
    }
  } else if (manifest.state === "fixture-running") {
    if (
      !["intent", "running"].includes(manifest.fixture.state)
      || f1.state !== "planned"
    ) {
      throw new Error("Btrfs checkpoint lab fixture phase is invalid");
    }
  } else if (manifest.state === "fixture-ready") {
    if (manifest.fixture.state !== "exited" || f1.state !== "planned") {
      throw new Error("Btrfs checkpoint lab fixture receipt phase is invalid");
    }
  } else if (manifest.state === "sealing") {
    if (
      manifest.fixture.state !== "exited"
      || !["intent", "receipted"].includes(f1.state)
    ) {
      throw new Error("Btrfs checkpoint lab sealing phase is invalid");
    }
  } else if (
    manifest.state === "sealed"
    && (manifest.fixture.state !== "exited" || f1.state !== "receipted")
  ) {
    throw new Error("Btrfs checkpoint lab sealed phase is invalid");
  }
}

async function readInitIntent(file: string): Promise<LabInitIntent> {
  const value = record(
    await readControlJson(file, "initialization intent"),
    "initialization intent",
  ) as unknown as LabInitIntent;
  exactKeys(value as unknown as Record<string, unknown>, [
    "anchorName",
    "createdAt",
    "forbiddenRoots",
    "format",
    "intentHash",
    "labId",
    "limits",
    "ownerGid",
    "ownerUid",
    "root",
  ], "initialization intent");
  if (
    value.format !== INIT_FORMAT
    || !/^lab_[a-f0-9]{32}$/u.test(value.labId)
    || !path.isAbsolute(value.root)
    || !OBJECT_NAME.test(value.anchorName)
    || !Array.isArray(value.forbiddenRoots)
    || value.forbiddenRoots.some(item => typeof item !== "string")
    || !Number.isSafeInteger(value.ownerUid)
    || !Number.isSafeInteger(value.ownerGid)
    || stableJson(value.limits) !== stableJson(BTRFS_CHECKPOINT_LAB_LIMITS)
  ) {
    throw new Error("Btrfs checkpoint lab initialization intent is invalid");
  }
  const { intentHash, ...body } = value;
  if (intentHash !== stableHash(body)) {
    throw new Error("Btrfs checkpoint lab initialization intent hash is invalid");
  }
  assertIsoDate(value.createdAt);
  return value;
}

async function readLockRecord(
  file: string,
  allowedLinkCounts: readonly number[] = [1],
): Promise<LabLockRecord> {
  const value = record(
    await readControlJson(file, "operation lock", allowedLinkCounts),
    "operation lock",
  ) as unknown as LabLockRecord;
  exactKeys(value as unknown as Record<string, unknown>, [
    "createdAt",
    "format",
    "pid",
    "processStartTicks",
  ], "operation lock");
  if (
    value.format !== LOCK_FORMAT
    || !Number.isSafeInteger(value.pid)
    || value.pid < 1
    || !/^[0-9]+$/u.test(value.processStartTicks)
  ) {
    throw new Error("Btrfs checkpoint lab operation lock is invalid");
  }
  assertIsoDate(value.createdAt);
  return value;
}

async function readControlJson(
  file: string,
  label: string,
  allowedLinkCounts: readonly number[] = [1],
): Promise<JsonValue> {
  const status = await fs.promises.lstat(file);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || !allowedLinkCounts.includes(status.nlink)
    || status.uid !== currentUid()
    || status.size < 2
    || status.size > MAX_CONTROL_FILE_BYTES
  ) {
    throw new Error(`Unsafe Btrfs checkpoint ${label}`);
  }
  const bytes = await fs.promises.readFile(file);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`Btrfs checkpoint ${label} is not UTF-8`);
  }
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    throw new Error(`Btrfs checkpoint ${label} is not JSON`);
  }
}

async function writeControlJson(file: string, value: unknown): Promise<void> {
  const parent = path.dirname(file);
  await assertPrivateRealDirectory(parent);
  const temporary = path.join(
    parent,
    `.write-${process.pid}-${crypto.randomBytes(8).toString("hex")}`,
  );
  let created = false;
  let published = false;
  try {
    const handle = await fs.promises.open(temporary, "wx", 0o600);
    created = true;
    try {
      await handle.writeFile(`${stableJson(value)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.promises.rename(temporary, file);
    published = true;
    await syncDirectory(parent);
  } finally {
    if (created && !published) {
      await unlinkOptional(temporary);
    }
  }
}

async function acquireOperationLock(
  controlPath: string,
  lockPath: string,
  owner: LabLockRecord,
): Promise<OperationLockIdentity> {
  const temporary = path.join(
    controlPath,
    `.write-${process.pid}-${crypto.randomBytes(8).toString("hex")}`,
  );
  let created = false;
  let linked = false;
  let identity: OperationLockIdentity | undefined;
  try {
    const handle = await fs.promises.open(temporary, "wx", 0o600);
    created = true;
    try {
      await handle.writeFile(`${stableJson(owner)}\n`, "utf8");
      await handle.sync();
      const status = await handle.stat();
      identity = { device: status.dev, inode: status.ino };
    } finally {
      await handle.close();
    }
    await fs.promises.link(temporary, lockPath);
    linked = true;
    await fs.promises.unlink(temporary);
    created = false;
    await syncDirectory(controlPath);
    const published = await fs.promises.lstat(lockPath);
    if (
      !published.isFile()
      || published.isSymbolicLink()
      || published.dev !== identity.device
      || published.ino !== identity.inode
      || published.nlink !== 1
    ) {
      throw new Error("Btrfs checkpoint lab operation lock publication changed");
    }
    return identity;
  } catch (error) {
    if (linked && identity) {
      const published = await lstatOptional(lockPath);
      if (
        published
        && published.isFile()
        && !published.isSymbolicLink()
        && published.dev === identity.device
        && published.ino === identity.inode
      ) {
        await unlinkOptional(lockPath);
        await syncDirectory(controlPath).catch(() => undefined);
      }
    }
    throw error;
  } finally {
    if (created) await unlinkOptional(temporary);
  }
}

async function releaseOperationLock(
  controlPath: string,
  lockPath: string,
  identity: OperationLockIdentity,
): Promise<void> {
  const status = await fs.promises.lstat(lockPath);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.dev !== identity.device
    || status.ino !== identity.inode
    || status.nlink !== 1
  ) {
    throw new Error("Btrfs checkpoint lab operation lock authority changed");
  }
  await fs.promises.unlink(lockPath);
  await syncDirectory(controlPath);
}

async function inspectControlWriteResidue(
  directory: string,
  name: string,
  allowedLinkCounts: readonly number[] = [1],
): Promise<fs.Stats | undefined> {
  if (controlWriteProcessId(name) === undefined) {
    throw new Error("Btrfs checkpoint lab control-write residue is invalid");
  }
  const status = await lstatOptional(path.join(directory, name));
  if (!status) return undefined;
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || !allowedLinkCounts.includes(status.nlink)
    || status.uid !== currentUid()
    || (status.mode & 0o077) !== 0
    || status.size > MAX_CONTROL_FILE_BYTES
  ) {
    throw new Error("Btrfs checkpoint lab control-write residue is unsafe");
  }
  return status;
}

async function removeControlWriteResidues(directory: string): Promise<void> {
  const names = (await fs.promises.readdir(directory))
    .filter(name => controlWriteProcessId(name) !== undefined);
  if (names.length > MAX_CONTROL_WRITE_RESIDUES) {
    throw new Error("Btrfs checkpoint lab control-write residue limit reached");
  }
  const inspected = await Promise.all(names.map(async name => ({
    name,
    status: await inspectControlWriteResidue(directory, name),
  })));
  let removed = false;
  for (const item of inspected) {
    if (!item.status) continue;
    await fs.promises.unlink(path.join(directory, item.name));
    removed = true;
  }
  if (removed) await syncDirectory(directory);
}

async function readOperationLockFile(lockPath: string): Promise<{
  owner: LabLockRecord;
  writeResidueName?: string;
}> {
  const status = await fs.promises.lstat(lockPath);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || ![1, 2].includes(status.nlink)
    || status.uid !== currentUid()
    || (status.mode & 0o077) !== 0
    || status.size < 2
    || status.size > MAX_CONTROL_FILE_BYTES
  ) {
    throw new Error("Btrfs checkpoint lab operation lock is unsafe");
  }
  let writeResidueName: string | undefined;
  if (status.nlink === 2) {
    const names = (await fs.promises.readdir(path.dirname(lockPath)))
      .filter(name => controlWriteProcessId(name) !== undefined);
    if (names.length > MAX_CONTROL_WRITE_RESIDUES) {
      throw new Error("Btrfs checkpoint lab control-write residue limit reached");
    }
    const matches: string[] = [];
    for (const name of names) {
      const residue = await inspectControlWriteResidue(
        path.dirname(lockPath),
        name,
        [1, 2],
      );
      if (
        residue
        && residue.dev === status.dev
        && residue.ino === status.ino
      ) {
        matches.push(name);
      }
    }
    if (matches.length !== 1) {
      const current = await lstatOptional(lockPath);
      if (
        current
        && current.isFile()
        && !current.isSymbolicLink()
        && current.dev === status.dev
        && current.ino === status.ino
        && current.nlink === 1
      ) {
        return { owner: await readLockRecord(lockPath) };
      }
      throw new Error(
        "Btrfs checkpoint lab operation lock staging link is invalid",
      );
    }
    [writeResidueName] = matches;
  }
  const owner = await readLockRecord(lockPath, [1, 2]);
  if (
    writeResidueName
    && controlWriteProcessId(writeResidueName) !== owner.pid
  ) {
    throw new Error(
      "Btrfs checkpoint lab operation lock staging owner changed",
    );
  }
  return {
    owner,
    ...(writeResidueName ? { writeResidueName } : {}),
  };
}

async function runGatedFixtureWriter(options: {
  target: string;
  startedAt: string;
  onStarted: (writer: LabFixtureWriterStart) => Promise<void>;
}): Promise<LabFixtureWriterStart & {
  exitCode: 0;
  exitSignal: null;
}> {
  const child = spawn(
    "/usr/bin/node",
    [
      "--input-type=commonjs",
      "--eval",
      FIXTURE_WRITER_SOURCE,
      options.target,
    ],
    {
      cwd: "/",
      env: fixedEnvironment(),
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    },
  );
  const pid = child.pid;
  if (!pid) {
    child.kill("SIGKILL");
    throw new Error("Btrfs checkpoint lab fixture writer did not start");
  }
  let stderr = Buffer.alloc(0);
  let stderrOverflow = false;
  let timedOut = false;
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < MAX_FIXTURE_STDERR_BYTES) {
      stderr = Buffer.concat([
        stderr,
        chunk.subarray(0, MAX_FIXTURE_STDERR_BYTES - stderr.length),
      ]);
    }
    if (stderr.length >= MAX_FIXTURE_STDERR_BYTES) {
      stderrOverflow = true;
      child.kill("SIGKILL");
    }
  });
  const completion = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, FIXTURE_WRITER_TIMEOUT_MS);
  timer.unref();
  try {
    const writer: LabFixtureWriterStart = {
      pid,
      processStartTicks: await processStartTicks(pid),
      startedAt: options.startedAt,
    };
    await options.onStarted(writer);
    child.stdin.end(Buffer.from("G", "ascii"));
    const result = await completion;
    if (
      timedOut
      || stderrOverflow
      || result.code !== 0
      || result.signal !== null
    ) {
      throw new Error(
        "Btrfs checkpoint lab fixture writer failed"
        + ` (code=${String(result.code)}, signal=${String(result.signal)}`
        + `, stderr=${boundedText(stderr)})`,
      );
    }
    return {
      ...writer,
      exitCode: 0,
      exitSignal: null,
    };
  } catch (error) {
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await completion.catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function assertDeterministicFixture(root: string): Promise<void> {
  await assertExactDirectoryEntries(root, ["fixture"]);
  const directory = path.join(root, "fixture");
  const directoryStatus = await fs.promises.lstat(directory);
  if (
    !directoryStatus.isDirectory()
    || directoryStatus.isSymbolicLink()
    || directoryStatus.uid !== currentUid()
    || directoryStatus.gid !== currentGid()
    || (directoryStatus.mode & 0o7777) !== 0o755
  ) {
    throw new Error("Btrfs checkpoint lab fixture directory changed");
  }
  await assertExactDirectoryEntries(directory, [
    "message-link",
    "message.txt",
    "tool.sh",
  ]);
  await assertFixtureRegular(
    path.join(directory, "message.txt"),
    FIXTURE_MESSAGE,
    0o644,
  );
  await assertFixtureRegular(
    path.join(directory, "tool.sh"),
    FIXTURE_TOOL,
    0o755,
  );
  const link = path.join(directory, "message-link");
  const linkStatus = await fs.promises.lstat(link);
  if (
    !linkStatus.isSymbolicLink()
    || linkStatus.uid !== currentUid()
    || linkStatus.gid !== currentGid()
    || await fs.promises.readlink(link, "utf8") !== "message.txt"
  ) {
    throw new Error("Btrfs checkpoint lab fixture symlink changed");
  }
}

async function assertExactDirectoryEntries(
  directory: string,
  expected: string[],
): Promise<void> {
  const names = (await fs.promises.readdir(directory)).sort((left, right) =>
    Buffer.compare(Buffer.from(left), Buffer.from(right)));
  if (stableJson(names) !== stableJson(expected)) {
    throw new Error("Btrfs checkpoint lab fixture path set changed");
  }
}

async function assertFixtureRegular(
  target: string,
  expected: string,
  mode: number,
): Promise<void> {
  const status = await fs.promises.lstat(target);
  const expectedBytes = Buffer.from(expected, "utf8");
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || status.uid !== currentUid()
    || status.gid !== currentGid()
    || (status.mode & 0o7777) !== mode
    || status.size !== expectedBytes.length
  ) {
    throw new Error("Btrfs checkpoint lab fixture regular file changed");
  }
  const actual = await fs.promises.readFile(target);
  if (!actual.equals(expectedBytes)) {
    throw new Error("Btrfs checkpoint lab fixture bytes changed");
  }
}

async function createEmptySubvolume(target: string): Promise<void> {
  await execute(BTRFS, ["subvolume", "create", target], {
    cwd: "/",
    env: fixedEnvironment(),
    timeout: 30_000,
    maxBuffer: 8 * 1024,
  });
}

async function setSubvolumeReadOnly(
  target: string,
  readOnly: boolean,
): Promise<void> {
  await execute(BTRFS, [
    "property",
    "set",
    "-ts",
    target,
    "ro",
    readOnly ? "true" : "false",
  ], {
    cwd: "/",
    env: fixedEnvironment(),
    timeout: 30_000,
    maxBuffer: 8 * 1024,
  });
}

function fixedEnvironment(): NodeJS.ProcessEnv {
  return {
    HOME: "/nonexistent",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    PATH: "/usr/bin:/bin",
  };
}

async function assertBtrfsPath(target: string): Promise<void> {
  const stats = await fs.promises.statfs(target);
  if (stats.type !== BTRFS_SUPER_MAGIC) {
    throw new Error("Btrfs checkpoint lab path is not on Btrfs");
  }
}

async function assertPrivateRealDirectory(target: string): Promise<void> {
  const absolute = path.resolve(target);
  const [status, real] = await Promise.all([
    fs.promises.lstat(absolute),
    fs.promises.realpath(absolute),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== absolute
    || status.uid !== currentUid()
    || (status.mode & 0o077) !== 0
  ) {
    throw new Error("Unsafe Btrfs checkpoint lab directory");
  }
}

function assertDisjoint(root: string, forbiddenRoots: string[]): void {
  for (const forbidden of forbiddenRoots) {
    if (containsPath(root, forbidden) || containsPath(forbidden, root)) {
      throw new Error(
        `Btrfs checkpoint lab overlaps protected path ${forbidden}`,
      );
    }
  }
}

function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === ""
    || (relative !== ".."
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative));
}

async function canonicalLabPaths(
  options: BtrfsCheckpointLabOptions,
): Promise<{ root: string; forbiddenRoots: string[] }> {
  if (typeof options.root !== "string") {
    throw new TypeError("Btrfs checkpoint lab root is invalid");
  }
  const root = path.resolve(options.root);
  if (await canonicalPhysicalPath(root, "root") !== root) {
    throw new Error("Btrfs checkpoint lab root path contains a symlink");
  }
  return {
    root,
    forbiddenRoots: await canonicalForbiddenRootList(options.forbiddenRoots),
  };
}

async function canonicalForbiddenRootList(
  values: string[],
): Promise<string[]> {
  if (!Array.isArray(values) || !values.length) {
    throw new TypeError("Btrfs checkpoint lab requires protected roots");
  }
  const canonical = await Promise.all(values.map(value => {
    if (typeof value !== "string" || !path.isAbsolute(value)) {
      throw new TypeError("Btrfs checkpoint lab protected root is invalid");
    }
    return canonicalPhysicalPath(
      path.resolve(value),
      "protected root",
    );
  }));
  return [...new Set(canonical)].sort();
}

async function canonicalPhysicalPath(
  requested: string,
  label: string,
): Promise<string> {
  let current = requested;
  const suffix: string[] = [];
  while (true) {
    try {
      return path.join(await fs.promises.realpath(current), ...suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const status = await lstatOptional(current);
      if (status?.isSymbolicLink()) {
        throw new Error(`Btrfs checkpoint lab ${label} is a dangling symlink`);
      }
      if (status) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function currentUid(): number {
  const value = process.getuid?.();
  if (!Number.isSafeInteger(value) || value! < 0) {
    throw new Error("Btrfs checkpoint lab requires a Linux UID");
  }
  return value!;
}

function currentGid(): number {
  const value = process.getgid?.();
  if (!Number.isSafeInteger(value) || value! < 0) {
    throw new Error("Btrfs checkpoint lab requires a Linux GID");
  }
  return value!;
}

async function hasDirectoryEntry(target: string): Promise<boolean> {
  const directory = await fs.promises.opendir(target);
  try {
    return await directory.read() !== null;
  } finally {
    await directory.close();
  }
}

async function lstatOptional(target: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function unlinkOptional(target: string): Promise<void> {
  try {
    await fs.promises.unlink(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function syncDirectory(target: string): Promise<void> {
  const handle = await fs.promises.open(
    target,
    fs.constants.O_RDONLY
      | fs.constants.O_DIRECTORY
      | fs.constants.O_NOFOLLOW,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function samePhysicalIdentity(
  actual: BtrfsPhysicalAuthorityV1,
  expected: BtrfsPhysicalAuthorityV1,
  allowReadOnlyDifference: boolean,
): boolean {
  return actual.format === expected.format
    && actual.filesystemUuid === expected.filesystemUuid
    && actual.metadataUuid === expected.metadataUuid
    && actual.subvolumeUuid === expected.subvolumeUuid
    && actual.parentUuid === expected.parentUuid
    && actual.receivedUuid === expected.receivedUuid
    && (allowReadOnlyDifference || actual.readOnly === expected.readOnly);
}

function experimentLabel(value: string): string {
  if (
    typeof value !== "string"
    || !value.trim()
    || Buffer.byteLength(value, "utf8") > 128
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError("Btrfs checkpoint lab experiment label is invalid");
  }
  return value;
}

function assertExperimentId(value: string): void {
  if (!EXPERIMENT_ID.test(value)) {
    throw new TypeError("Btrfs checkpoint lab experiment ID is invalid");
  }
}

function isLiveExperiment(state: ExperimentState): boolean {
  return [
    "initializing",
    "active",
    "fixture-running",
    "fixture-ready",
    "sealing",
    "sealed",
  ].includes(state);
}

function controlWriteProcessId(name: string): number | undefined {
  const match = CONTROL_WRITE_TEMP.exec(name);
  if (!match) return undefined;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

function assertIsoDate(value: string): void {
  if (
    typeof value !== "string"
    || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value
  ) {
    throw new Error("Btrfs checkpoint lab timestamp is invalid");
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Btrfs checkpoint ${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: string[],
  label: string,
): void {
  if (Object.keys(value).sort().join(",") !== [...expected].sort().join(",")) {
    throw new Error(`Btrfs checkpoint ${label} has unexpected fields`);
  }
}

function boundedError(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error);
  return Array.from(value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim())
    .slice(0, 1_024)
    .join("") || "unknown laboratory failure";
}

function boundedText(value: Buffer): string {
  return Array.from(value.toString("utf8")
    .replace(/[\u0000-\u001f\u007f]/gu, " ").trim())
    .slice(0, 1_024)
    .join("") || "(empty)";
}

async function processStartTicks(pid: number): Promise<string> {
  const text = await fs.promises.readFile(`/proc/${pid}/stat`, "utf8");
  const close = text.lastIndexOf(")");
  const fields = close < 0 ? [] : text.slice(close + 2).trim().split(/\s+/u);
  const start = fields[19];
  if (!start || !/^[0-9]+$/u.test(start)) {
    throw new Error("Could not read laboratory process identity");
  }
  return start;
}

async function processMatches(pid: number, start: string): Promise<boolean> {
  try {
    return await processStartTicks(pid) === start;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
