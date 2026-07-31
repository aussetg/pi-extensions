import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BTRFS_CHECKPOINT_LAB_LIMITS,
  BtrfsCheckpointLab,
} from "../src/experiments/btrfs-checkpoint-lab.js";
import { BtrfsNativeHelper } from "../src/workspaces/btrfs-native.js";

const execute = promisify(execFile);
let root = "";
let lab: BtrfsCheckpointLab;

class FailingSnapshotHelper extends BtrfsNativeHelper {
  override async snapshot(
    _options: Parameters<BtrfsNativeHelper["snapshot"]>[0],
  ): Promise<never> {
    throw new Error("injected snapshot failure");
  }
}

class PausingSnapshotHelper extends BtrfsNativeHelper {
  private enter!: () => void;
  private proceed!: () => void;
  readonly entered = new Promise<void>(resolve => {
    this.enter = resolve;
  });
  private readonly proceeded = new Promise<void>(resolve => {
    this.proceed = resolve;
  });

  continue(): void {
    this.proceed();
  }

  override async snapshot(
    options: Parameters<BtrfsNativeHelper["snapshot"]>[0],
  ): ReturnType<BtrfsNativeHelper["snapshot"]> {
    this.enter();
    await this.proceeded;
    return super.snapshot(options);
  }
}

describe("disposable Btrfs checkpoint laboratory", () => {
  beforeAll(async () => {
    const cache = path.join(os.homedir(), ".cache");
    await fs.promises.mkdir(cache, { recursive: true, mode: 0o700 });
    root = await fs.promises.mkdtemp(
      path.join(cache, "pi-workflow-btrfs-lab-test-"),
    );
    await fs.promises.chmod(root, 0o700);
    lab = await BtrfsCheckpointLab.initialize({
      root,
      forbiddenRoots: [
        path.resolve(root, "..", "protected-project"),
        path.resolve(root, "..", "protected-runs"),
      ],
    });
  });

  afterAll(async () => {
    if (!root) return;
    const report = await lab.inspect();
    for (const experiment of report.experiments) {
      if (experiment.experiment.state === "active"
        || experiment.experiment.state === "initializing") {
        await lab.abandon(experiment.experiment.experimentId);
      }
      if (experiment.experiment.state !== "cleaned") {
        await lab.cleanupEmpty(experiment.experiment.experimentId);
      }
    }
    const marker = await lab.marker();
    const anchor = path.join(root, "objects", marker.anchorName);
    await execute("/usr/bin/btrfs", [
      "property", "set", "-ts", anchor, "ro", "false",
    ]);
    const unsealed = await lab.helper.inspect(anchor);
    expect(unsealed).toMatchObject({
      subvolumeUuid: marker.anchorAuthority.subvolumeUuid,
      readOnly: false,
    });
    expect(await fs.promises.readdir(anchor)).toEqual([]);
    await fs.promises.rmdir(anchor);
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it("pins an empty immutable anchor outside protected storage", async () => {
    const report = await lab.inspect();

    expect(report.marker.root).toBe(root);
    expect(report.marker.anchorAuthority).toMatchObject({
      readOnly: true,
      receivedUuid: "00000000-0000-0000-0000-000000000000",
    });
    expect(report.marker.limits).toEqual(BTRFS_CHECKPOINT_LAB_LIMITS);
    expect(report.experiments).toEqual([]);
    expect(report.unownedObjects).toEqual([]);
  });

  it("creates exact Q0/W0 objects and removes only verified empty subvolumes", async () => {
    const started = await lab.begin("empty lifecycle");
    const id = started.experiment.experimentId;

    expect(started.experiment.state).toBe("active");
    expect(started.objects.map(object => ({
      role: object.role,
      exists: object.exists,
      readOnly: object.authority?.readOnly,
      authorityMatches: object.authorityMatches,
    }))).toEqual([
      { role: "q0", exists: true, readOnly: true, authorityMatches: true },
      { role: "w0", exists: true, readOnly: false, authorityMatches: true },
    ]);
    expect(started.objects[1]!.authority?.parentUuid)
      .toBe(started.objects[0]!.authority?.subvolumeUuid);

    await expect(lab.begin("concurrent")).rejects.toThrow(
      "already has an active experiment",
    );
    expect((await lab.cleanupPlan(id)).allowedWithoutBroker).toBe(true);
    await lab.abandon(id);
    const cleaned = await lab.cleanupEmpty(id);
    expect(cleaned.experiment.state).toBe("cleaned");
    expect(cleaned.objects.every(object => !object.exists)).toBe(true);
    expect((await lab.inspect()).unownedObjects).toEqual([]);
  });

  it("refuses populated cleanup before changing any object authority", async () => {
    const started = await lab.begin("populated cleanup refusal");
    const id = started.experiment.experimentId;
    const q0 = started.objects.find(object => object.role === "q0")!;
    const w0 = started.objects.find(object => object.role === "w0")!;
    const q0Path = path.join(root, "objects", q0.name);
    const w0Path = path.join(root, "objects", w0.name);
    const fixture = path.join(w0Path, "fixture");
    await fs.promises.writeFile(fixture, "retained\n");
    await lab.abandon(id);

    const plan = await lab.cleanupPlan(id);
    expect(plan.allowedWithoutBroker).toBe(false);
    expect(plan.entries).toContainEqual({
      role: "w0",
      name: w0.name,
      action: "broker-required",
      reason: "populated subvolume deletion requires the deletion broker",
    });
    await expect(lab.cleanupEmpty(id)).rejects.toThrow(
      "populated subvolume deletion requires the deletion broker",
    );
    await expect(fs.promises.readFile(fixture, "utf8"))
      .resolves.toBe("retained\n");
    expect((await lab.helper.inspect(q0Path)).readOnly).toBe(true);

    await fs.promises.unlink(fixture);
    const cleaned = await lab.cleanupEmpty(id);
    expect(cleaned.experiment.state).toBe("cleaned");
  });

  it("cleans absent unreceipted objects after snapshot initialization fails", async () => {
    const failingLab = await BtrfsCheckpointLab.open({
      root,
      forbiddenRoots: [
        path.resolve(root, "..", "protected-project"),
        path.resolve(root, "..", "protected-runs"),
      ],
      helper: new FailingSnapshotHelper({
        helperPath: lab.helper.helperPath,
      }),
    });

    await expect(failingLab.begin("failed initialization")).rejects.toThrow(
      "injected snapshot failure",
    );
    const failed = (await failingLab.inspect()).experiments.find(item =>
      item.experiment.label === "failed initialization");
    expect(failed?.experiment.state).toBe("quarantined");
    expect(failed?.experiment.objects.map(object => object.state)).toEqual([
      "intent",
      "planned",
    ]);

    const cleaned = await failingLab.cleanupEmpty(
      failed!.experiment.experimentId,
    );
    expect(cleaned.experiment.state).toBe("cleaned");
    expect(cleaned.experiment.objects.map(object => object.state)).toEqual([
      "removed",
      "removed",
    ]);
    expect(cleaned.objects.every(object => !object.exists)).toBe(true);
  });

  it("removes interrupted control writes and stale operation locks", async () => {
    const experiments = path.join(root, "control", "experiments");
    const experimentResidue = path.join(
      experiments,
      `.write-${process.pid}-0000000000000000`,
    );
    await fs.promises.writeFile(experimentResidue, "{\"partial\":", {
      mode: 0o600,
    });

    await expect(lab.inspect()).resolves.toBeDefined();
    const started = await lab.begin("control write recovery");
    await expect(fs.promises.lstat(experimentResidue)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await lab.abandon(started.experiment.experimentId);
    await lab.cleanupEmpty(started.experiment.experimentId);

    const lockPath = path.join(root, "control", "operation.lock");
    const deadPid = 999_999_999;
    await fs.promises.writeFile(
      lockPath,
      `${JSON.stringify({
        createdAt: "2026-07-31T00:00:00.000Z",
        format: "pi-workflow-btrfs-lab-lock-v1",
        pid: deadPid,
        processStartTicks: "1",
      })}\n`,
      { flag: "wx", mode: 0o600 },
    );

    expect((await lab.inspect()).operationLock).toMatchObject({
      pid: deadPid,
      alive: false,
    });
    await lab.clearStaleOperationLock();
    await expect(fs.promises.lstat(lockPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("publishes a complete operation lock atomically", async () => {
    const helper = new PausingSnapshotHelper({
      helperPath: lab.helper.helperPath,
    });
    const pausingLab = await BtrfsCheckpointLab.open({
      root,
      forbiddenRoots: [
        path.resolve(root, "..", "protected-project"),
        path.resolve(root, "..", "protected-runs"),
      ],
      helper,
    });

    const beginning = pausingLab.begin("atomic operation lock");
    await helper.entered;
    const lockPath = path.join(root, "control", "operation.lock");
    let lockStatus: fs.Stats | undefined;
    let lockReport: Awaited<ReturnType<BtrfsCheckpointLab["inspect"]>>
      | undefined;
    let observationError: unknown;
    try {
      lockStatus = await fs.promises.lstat(lockPath);
      lockReport = await lab.inspect();
    } catch (error) {
      observationError = error;
    } finally {
      helper.continue();
    }

    const started = await beginning;
    if (observationError) throw observationError;
    expect(lockStatus?.isFile()).toBe(true);
    expect(lockStatus?.nlink).toBe(1);
    expect(lockReport?.operationLock).toMatchObject({
      pid: process.pid,
      alive: true,
    });
    await pausingLab.abandon(started.experiment.experimentId);
    await pausingLab.cleanupEmpty(started.experiment.experimentId);
  });

  it("refuses to claim protected storage as a laboratory", async () => {
    await expect(BtrfsCheckpointLab.initialize({
      root: path.resolve(root, "..", "protected-project", "lab"),
      forbiddenRoots: [path.resolve(root, "..", "protected-project")],
    })).rejects.toThrow("overlaps protected path");
  });

  it("resolves protected symlinks before checking storage overlap", async () => {
    const physical = `${root}-physical-protected`;
    const link = `${root}-protected-link`;
    await fs.promises.mkdir(physical, { mode: 0o700 });
    await fs.promises.symlink(physical, link);
    try {
      await expect(BtrfsCheckpointLab.initialize({
        root: path.join(physical, "lab"),
        forbiddenRoots: [link],
      })).rejects.toThrow("overlaps protected path");
      await expect(fs.promises.lstat(path.join(physical, "lab")))
        .rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.promises.unlink(link);
      await fs.promises.rmdir(physical);
    }
  });
});
