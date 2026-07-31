import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BTRFS_CHECKPOINT_LAB_LIMITS,
  BtrfsCheckpointLab,
  type BtrfsCheckpointLabFaultPoint,
} from "../src/experiments/btrfs-checkpoint-lab.js";
import {
  btrfsDeleteSubvolumeBrokerArgv,
  btrfsNoDataSendBrokerArgv,
  createBtrfsDeleteSubvolumeRequest,
  createBtrfsNoDataSendRequest,
} from "../src/experiments/btrfs-privileged-brokers.js";
import { BtrfsNativeHelper } from "../src/workspaces/btrfs-native.js";

const execute = promisify(execFile);
let root = "";
let lab: BtrfsCheckpointLab;

async function emptyFixtureObjectForTest(
  name: string,
  readOnly: boolean,
): Promise<void> {
  const object = path.join(root, "objects", name);
  expect((await fs.promises.readdir(object)).sort()).toEqual(["fixture"]);
  const fixture = path.join(object, "fixture");
  expect((await fs.promises.readdir(fixture)).sort()).toEqual([
    "message-link",
    "message.txt",
    "tool.sh",
  ]);
  if (readOnly) {
    await execute("/usr/bin/btrfs", [
      "property", "set", "-ts", object, "ro", "false",
    ]);
  }
  await fs.promises.unlink(path.join(fixture, "message-link"));
  await fs.promises.unlink(path.join(fixture, "message.txt"));
  await fs.promises.unlink(path.join(fixture, "tool.sh"));
  await fs.promises.rmdir(fixture);
  if (readOnly) {
    await execute("/usr/bin/btrfs", [
      "property", "set", "-ts", object, "ro", "true",
    ]);
  }
}

async function removeFixtureExperimentForTest(
  experimentId: string,
): Promise<void> {
  let report = await lab.inspect(experimentId);
  if (["fixture-running", "sealing"].includes(
    report.experiments[0]!.experiment.state,
  )) {
    await lab.resume(experimentId);
    report = await lab.inspect(experimentId);
  }
  const experiment = report.experiments[0]!;
  for (const object of experiment.objects) {
    if (!object.exists || !object.hasEntries) continue;
    expect(["w0", "f1"]).toContain(object.role);
    await emptyFixtureObjectForTest(
      object.name,
      object.authority?.readOnly ?? false,
    );
  }
  if (experiment.experiment.state !== "cleanup-required"
    && experiment.experiment.state !== "quarantined") {
    await lab.abandon(experimentId);
  }
  await lab.cleanupEmpty(experimentId);
}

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
      if (experiment.experiment.state !== "cleaned") {
        await removeFixtureExperimentForTest(
          experiment.experiment.experimentId,
        );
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
    expect(report.marker.format).toBe("pi-workflow-btrfs-lab-v2");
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
      {
        role: "f1",
        exists: false,
        readOnly: undefined,
        authorityMatches: undefined,
      },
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

  it("runs one fixed writer process and seals its exact F1 snapshot", async () => {
    const started = await lab.begin("single-process fixture");
    const id = started.experiment.experimentId;
    const fixtureReady = await lab.applyFixture(id);

    expect(fixtureReady.experiment).toMatchObject({
      evidenceScope: "single-process-test-evidence-v1",
      productionAdmission: false,
      state: "fixture-ready",
      fixture: {
        profile: "regular-create-v1",
        productionAdmission: false,
        state: "exited",
        attempt: 1,
        writer: {
          exitCode: 0,
          exitSignal: null,
          completion: "observed-zero-exit",
          processAbsent: true,
        },
      },
    });
    const w0 = fixtureReady.objects.find(object => object.role === "w0")!;
    await expect(fs.promises.readFile(
      path.join(root, "objects", w0.name, "fixture", "message.txt"),
      "utf8",
    )).resolves.toBe("pi-workflow Btrfs fixture v1\n");

    const sealed = await lab.seal(id);
    const f1 = sealed.objects.find(object => object.role === "f1")!;
    expect(sealed.experiment.state).toBe("sealed");
    expect(f1).toMatchObject({
      exists: true,
      authorityMatches: true,
      authority: {
        parentUuid: w0.authority?.subvolumeUuid,
        readOnly: true,
      },
      hasEntries: true,
      hasChildSubvolumes: false,
    });
    await expect(fs.promises.readlink(path.join(
      root,
      "objects",
      f1.name,
      "fixture",
      "message-link",
    ))).resolves.toBe("message.txt");
    await expect(lab.applyFixture(id)).resolves.toEqual(sealed);
    await expect(lab.seal(id)).resolves.toEqual(sealed);
    expect((await lab.cleanupPlan(id)).allowedWithoutBroker).toBe(false);

    const marker = await lab.marker();
    const sendRequest = createBtrfsNoDataSendRequest({
      marker,
      experiment: sealed.experiment,
    });
    expect(sendRequest).toMatchObject({
      operation: "send-no-data",
      protocolVersion: 1,
      flags: 9,
      sourceObjectName: sealed.experiment.objects[0].name,
      targetObjectName: sealed.experiment.objects[2].name,
    });
    expect(btrfsNoDataSendBrokerArgv(sendRequest, {
      device: 58,
      inode: 1234,
    })).toEqual([
      "send-no-data",
      sendRequest.sourceAuthority.filesystemUuid,
      sendRequest.sourceAuthority.metadataUuid,
      sendRequest.sourceAuthority.subvolumeUuid,
      sendRequest.sourceAuthority.parentUuid,
      sendRequest.targetAuthority.subvolumeUuid,
      sendRequest.targetAuthority.parentUuid,
      String(sendRequest.maximumStreamBytes),
      String(sendRequest.deadlineMilliseconds),
      "58",
      "1234",
    ]);
    expect(() => btrfsNoDataSendBrokerArgv({
      ...sendRequest,
      deadlineMilliseconds: sendRequest.deadlineMilliseconds + 1,
    }, {
      device: 58,
      inode: 1234,
    })).toThrow("request hash changed");
    const abandoned = await lab.abandon(id);
    const deleteRequest = createBtrfsDeleteSubvolumeRequest({
      marker,
      experiment: abandoned.experiment,
      role: "f1",
    });
    expect(btrfsDeleteSubvolumeBrokerArgv(deleteRequest, {
      device: 58,
      inode: 5678,
    })).toEqual([
      "delete-subvolume",
      f1.name,
      f1.authority!.filesystemUuid,
      f1.authority!.metadataUuid,
      f1.authority!.subvolumeUuid,
      f1.authority!.parentUuid,
      "1",
      "58",
      "5678",
      String(deleteRequest.deadlineMilliseconds),
    ]);

    await removeFixtureExperimentForTest(id);
  });

  it("quarantines changed fixture evidence instead of sealing it", async () => {
    const started = await lab.begin("changed fixture evidence");
    const id = started.experiment.experimentId;
    const fixtureReady = await lab.applyFixture(id);
    const w0 = fixtureReady.objects.find(object => object.role === "w0")!;
    await fs.promises.writeFile(
      path.join(root, "objects", w0.name, "fixture", "message.txt"),
      "changed after writer exit\n",
    );

    await expect(lab.seal(id)).rejects.toThrow(
      "fixture regular file changed",
    );
    expect((await lab.inspect(id)).experiments[0]?.experiment.state)
      .toBe("quarantined");
    await removeFixtureExperimentForTest(id);
  });

  it("recovers Q0 and W0 across every intent, effect, and receipt crash", async () => {
    const points: BtrfsCheckpointLabFaultPoint[] = [
      "q0-after-intent",
      "q0-after-snapshot",
      "q0-after-receipt",
      "w0-after-intent",
      "w0-after-snapshot",
      "w0-after-receipt",
    ];
    for (const point of points) {
      let injected = false;
      const crashingLab = await BtrfsCheckpointLab.open({
        root,
        forbiddenRoots: [
          path.resolve(root, "..", "protected-project"),
          path.resolve(root, "..", "protected-runs"),
        ],
        fault: candidate => {
          if (!injected && candidate === point) {
            injected = true;
            throw new Error(point);
          }
        },
      });
      const label = `initial snapshot crash ${point}`;
      await expect(crashingLab.begin(label)).rejects.toThrow(
        `Injected Btrfs checkpoint lab crash at ${point}`,
      );
      expect(injected).toBe(true);
      const pending = (await lab.inspect()).experiments.find(item =>
        item.experiment.label === label)!;
      expect(pending.experiment.state).toBe("initializing");

      const recovered = await lab.resume(pending.experiment.experimentId);
      expect(recovered.experiment.state).toBe("active");
      expect(recovered.experiment.objects.map(object => object.state)).toEqual([
        "receipted",
        "receipted",
        "planned",
      ]);
      if (point.endsWith("-after-snapshot")) {
        const role = point.startsWith("q0") ? "q0" : "w0";
        expect(recovered.experiment.objects.find(object =>
          object.role === role)?.snapshotIoctlErrno).toBe(17);
      }
      await lab.abandon(recovered.experiment.experimentId);
      await lab.cleanupEmpty(recovered.experiment.experimentId);
    }
  });

  it("recovers fixture execution and F1 across every durable crash boundary", async () => {
    const points: BtrfsCheckpointLabFaultPoint[] = [
      "fixture-after-intent",
      "fixture-after-writer-start",
      "fixture-after-writer-exit",
      "fixture-after-receipt",
      "f1-after-intent",
      "f1-after-snapshot",
      "f1-after-receipt",
    ];
    for (const point of points) {
      const started = await lab.begin(`fixture crash ${point}`);
      const id = started.experiment.experimentId;
      if (point.startsWith("f1-")) await lab.applyFixture(id);
      let injected = false;
      const crashingLab = await BtrfsCheckpointLab.open({
        root,
        forbiddenRoots: [
          path.resolve(root, "..", "protected-project"),
          path.resolve(root, "..", "protected-runs"),
        ],
        fault: candidate => {
          if (!injected && candidate === point) {
            injected = true;
            throw new Error(point);
          }
        },
      });
      const operation = point.startsWith("fixture-")
        ? crashingLab.applyFixture(id)
        : crashingLab.seal(id);
      await expect(operation).rejects.toThrow(
        `Injected Btrfs checkpoint lab crash at ${point}`,
      );
      expect(injected).toBe(true);

      const resumed = await lab.resume(id);
      expect([
        "fixture-ready",
        "sealed",
      ]).toContain(resumed.experiment.state);
      const sealed = resumed.experiment.state === "sealed"
        ? resumed
        : await lab.seal(id);
      expect(sealed.experiment.state).toBe("sealed");
      expect(sealed.experiment.fixture).toMatchObject({
        state: "exited",
        writer: { processAbsent: true },
      });
      if (point === "fixture-after-writer-start") {
        expect(sealed.experiment.fixture.attempt).toBe(2);
      }
      if (point === "fixture-after-writer-exit") {
        expect(sealed.experiment.fixture.writer).toMatchObject({
          exitCode: null,
          completion: "recovered-exact-output-after-process-exit",
        });
      }
      const f1 = sealed.experiment.objects.find(object => object.role === "f1")!;
      expect(f1).toMatchObject({
        state: "receipted",
        authority: { readOnly: true },
      });
      if (point === "f1-after-snapshot") {
        expect(f1.snapshotIoctlErrno).toBe(17);
      }
      await removeFixtureExperimentForTest(id);
    }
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
      "planned",
    ]);

    const cleaned = await failingLab.cleanupEmpty(
      failed!.experiment.experimentId,
    );
    expect(cleaned.experiment.state).toBe("cleaned");
    expect(cleaned.experiment.objects.map(object => object.state)).toEqual([
      "removed",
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
