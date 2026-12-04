import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkflowRunDatabase } from "../src/persistence/run-database.js";
import {
  BtrfsNativeHelper,
  ZERO_BTRFS_UUID,
  btrfsPhysicalAuthority,
  type BtrfsSubvolumeInspection,
} from "../src/workspaces/btrfs-native.js";
import { WorkflowBtrfsProjectStorage } from "../src/workspaces/btrfs-project-storage.js";
import { terminalRunFixture } from "./fixtures/terminal-run.js";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const runId = `flow_${"c".repeat(32)}`;
const launchObjectId = `obj_${"4".repeat(32)}`;
const filesystem = "11111111-1111-4111-8111-111111111111";

// Root admits ordinary storage; the uid-1000 coordinator must be able to run
// without the root-only physical socket (/run/pi-workflows/physical.sock).
describe("ordinary coordinator storage", () => {
  it("bundles no route to the physical broker", async () => {
    const result = await build({
      absWorkingDir: packageRoot,
      entryPoints: ["src/runtime/coordinator-entry.js"],
      bundle: true, write: false, metafile: true,
      platform: "node", format: "esm", target: "node22.19",
      packages: "external", logLevel: "silent",
    });
    const modules = Object.keys(result.metafile.inputs);
    expect(modules).toContain("src/runtime/prepared-workflow-run.ts");
    expect(modules.filter(module => /privileged-physical-(client|broker)/u.test(module))).toEqual([]);
    const text = result.outputFiles[0]!.text;
    for (const reference of [
      "/run/pi-workflows/physical.sock",
      "workflow-btrfs-helper-client",
      "workflow-btrfs-quota-client",
    ]) {
      expect(text).not.toContain(reference);
    }
  });

  it("defaults to the unprivileged helper, not the socket client", () => {
    const f = fixture();
    const storage = new WorkflowBtrfsProjectStorage(f.runDir, runId, f.database);
    expect(path.basename(storage.helper.helperPath)).toBe("workflow-btrfs-helper");
  });

  it("verifies the admitted launch with read-only inspection only", async () => {
    const f = fixture();
    commitLaunch(f.database);
    fs.mkdirSync(f.launch);
    const helper = new RecordingHelper(f.views);
    const verified = await new WorkflowBtrfsProjectStorage(f.runDir, runId, f.database, helper).verify();
    expect(verified.root).toBe(f.launch);
    expect(verified.cwd).toBe(f.launch);
    expect(helper.calls).toEqual([
      `inspect ${f.project}`, `children ${f.project}`,
      `inspect ${f.launch}`, `children ${f.launch}`,
    ]);
  });

  it("refuses interrupted admission instead of receipting its target", async () => {
    const f = fixture();
    beginLaunch(f.database);
    fs.mkdirSync(f.launch);
    const helper = new RecordingHelper(f.views);
    await expect(new WorkflowBtrfsProjectStorage(f.runDir, runId, f.database, helper).verify())
      .rejects.toThrow(/is pending; run flow_c+ needs committed admission/u);
    expect(f.database.listSubvolumeActions().map(action => action.state)).toEqual(["pending"]);
    expect(f.database.listSubvolumeObjects()).toEqual([]);
  });

  it("refuses unreceipted objects beside the launch", async () => {
    const f = fixture();
    commitLaunch(f.database);
    fs.mkdirSync(f.launch);
    fs.mkdirSync(path.join(f.runDir, "trees", `obj_${"9".repeat(32)}`));
    await expect(new WorkflowBtrfsProjectStorage(f.runDir, runId, f.database, new RecordingHelper(f.views)).verify())
      .rejects.toThrow("differ from their receipts");
  });
});

const live: BtrfsSubvolumeInspection = {
  format: "pi-workflow-btrfs-inspection",
  filesystemUuid: filesystem, metadataUuid: filesystem,
  subvolumeUuid: "22222222-2222-4222-8222-222222222222",
  parentUuid: ZERO_BTRFS_UUID, receivedUuid: ZERO_BTRFS_UUID, readOnly: false,
  subvolumeId: "256", generation: "10", changeTransaction: "10", creationTransaction: "5", rootItemFlags: "0",
};
const launch: BtrfsSubvolumeInspection = {
  ...live,
  subvolumeUuid: "33333333-3333-4333-8333-333333333333",
  parentUuid: live.subvolumeUuid, readOnly: true,
  subvolumeId: "257", generation: "11", changeTransaction: "11", creationTransaction: "11", rootItemFlags: "1",
};

/** inspect/children only. Every other verb reaches the real spawn path with a
 * missing binary and fails, so any physical effect fails the test. */
class RecordingHelper extends BtrfsNativeHelper {
  readonly calls: string[] = [];

  constructor(private readonly views: ReadonlyMap<string, BtrfsSubvolumeInspection>) {
    super({ helperPath: "/nonexistent/workflow-btrfs-helper" });
  }

  override async inspect(target: string | fs.promises.FileHandle) {
    this.calls.push(`inspect ${String(target)}`);
    const view = this.views.get(String(target));
    if (!view) throw new Error(`No Btrfs view for ${String(target)}`);
    return view;
  }

  override async children(target: string | fs.promises.FileHandle) {
    this.calls.push(`children ${String(target)}`);
    return { hasChildren: false, visibleCount: 0 };
  }
}

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.reverse()) step();
  cleanup = [];
});

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ordinary-storage-")));
  const project = path.join(root, "project");
  const runDir = path.join(root, runId);
  fs.mkdirSync(project);
  fs.mkdirSync(path.join(runDir, "trees"), { recursive: true });
  const database = terminalRunFixture({
    runDir, projectRoot: project, runId, sourceObjectId: launchObjectId,
    liveAuthority: btrfsPhysicalAuthority(live), status: "queued",
    bootstrapFormat: "pi-workflow-btrfs-project",
  });
  cleanup.push(() => {
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const launchPath = path.join(runDir, "trees", launchObjectId);
  return {
    project, runDir, database, launch: launchPath,
    views: new Map([[project, live], [launchPath, launch]]),
  };
}

function beginLaunch(database: WorkflowRunDatabase) {
  const binding = database.readProjectBinding()!;
  database.beginSubvolumeSnapshotAction({
    actionId: binding.launchActionId, runId, objectId: launchObjectId,
    sourceAuthority: binding.liveAuthority, targetRole: "launch", targetLifecycle: "retained",
    targetName: launchObjectId, requestedReadOnly: true,
    ownerKind: "launch", ownerId: runId, intentAt: "2026-09-08T00:00:01.000Z",
  });
}

function commitLaunch(database: WorkflowRunDatabase) {
  beginLaunch(database);
  database.commitSubvolumeSnapshotAction({
    actionId: database.readProjectBinding()!.launchActionId,
    inspection: launch, snapshotIoctlErrno: 0, committedAt: "2026-09-08T00:00:02.000Z",
  });
}
