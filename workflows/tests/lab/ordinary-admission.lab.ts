import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { expect, test, vi } from "vitest";
import { BtrfsNativeHelper } from "../../src/workspaces/btrfs-native.js";
import { fixture, helper, release, root } from "./ordinary-admission-fixture.js";
import type { OrdinaryAdmissionStage } from "../../src/runtime/ordinary-admission-objects.js";

for (const quota of [false, true]) {
  test(`native ordinary admission and exact retry, quota=${quota}`, async () => {
    const f = await fixture(quota ? "quota-normal" : "normal", false, quota);
    try {
      const result = await f.admit();
      expect(!!result.quota).toBe(quota);
      expect(result.object.readOnly).toBe(true);
      expect(result.objectPath).toBe(f.target);
      expect(fs.readFileSync(path.join(f.target, "body"), "utf8")).toBe(`body:${quota ? "quota-normal" : "normal"}`);
      const before = f.database.listSubvolumeObjects();
      const again = await f.admit();
      expect(again.object).toEqual(result.object);
      expect(f.database.listSubvolumeObjects()).toEqual(before);
      expect(f.database.listRunStorageQuotaMembers()).toHaveLength(quota ? 1 : 0);
      const trees = fs.statSync(path.dirname(f.target));
      expect([trees.uid, trees.gid, trees.mode & 0o7777]).toEqual([0, 1000, 0o750]);
      // The uid-1000 coordinator reads and inspects its launch without the
      // root-only physical socket, and still cannot add entries to trees.
      // Storage-admission custody returns the run directory to it first.
      fs.chownSync(f.runDirectory, 1000, 1000);
      const asStorage = (script: string, ...args: string[]) =>
        spawnSync("runuser", ["-u", "lab", "--", "sh", "-c", script, "sh", ...args], { encoding: "utf8" });
      expect(asStorage('cat "$1/body"', f.target).stdout).toBe(`body:${quota ? "quota-normal" : "normal"}`);
      const inspected = asStorage('exec "$1" inspect 3<"$2"', path.join(release, "native/workflow-btrfs-helper"), f.target);
      expect(inspected.status, inspected.stderr).toBe(0);
      expect(JSON.parse(inspected.stdout).subvolumeUuid).toBe(result.object.subvolumeUuid);
      expect(asStorage('mkdir "$1/unissued"', path.dirname(f.target)).status).not.toBe(0);
      f.database.validateIntegrity();
      fs.writeFileSync(path.join(f.staging, "result.json"), JSON.stringify({ result, again, objects: before }, null, 2));
    } finally { await f.close(); }
  });
}

test("run ancestor replacement cannot redirect quota or snapshot destination", async () => {
  const f = await fixture("run-replacement");
  const before = fs.statSync(path.dirname(f.target));
  try {
    await expect(f.admit(stage => {
      if (stage !== "trees-claimed") return;
      execFileSync("runuser", ["-u", "lab", "--", "mv", f.runDirectory, `${f.runDirectory}.held`]);
      execFileSync("runuser", ["-u", "lab", "--", "mkdir", "-p", path.join(f.runDirectory, "trees")]);
    })).rejects.toThrow("run name changed identity");
    expect(fs.readdirSync(path.join(f.runDirectory, "trees"))).toEqual([]);
    const heldTarget = f.target.replace(f.runId, `${f.runId}.held`);
    expect(fs.readFileSync(path.join(heldTarget, "body"), "utf8")).toBe("body:run-replacement");
    const after = fs.statSync(path.dirname(heldTarget));
    expect(after.ino).toBe(before.ino); expect(after.dev).toBe(before.dev); expect(after.uid).toBe(0);
    fs.writeFileSync(path.join(f.staging, "replacement.json"), JSON.stringify({ before: {dev: before.dev, ino: before.ino}, after: {dev: after.dev, ino: after.ino, uid: after.uid}, heldTarget }));
  } finally { await f.close(); }
});

test("source replacement does not substitute the held snapshot input", async () => {
  const f = await fixture("source-replacement");
  const replacement = path.join(f.directory, "replacement");
  execFileSync("btrfs", ["subvolume", "create", replacement]);
  fs.chownSync(replacement, 1000, 1000);
  fs.writeFileSync(path.join(replacement, "body"), "replacement body");
  try {
    await expect(f.admit(stage => {
      if (stage !== "trees-claimed") return;
      execFileSync("runuser", ["-u", "lab", "--", "mv", f.project, `${f.project}.held`]);
      execFileSync("runuser", ["-u", "lab", "--", "mv", replacement, f.project]);
    })).rejects.toThrow("source name changed identity");
    expect(fs.readFileSync(path.join(f.target, "body"), "utf8")).toBe("body:source-replacement");
    expect(fs.readFileSync(path.join(f.project, "body"), "utf8")).toBe("replacement body");
    expect(fs.statSync(path.dirname(f.target)).uid).toBe(0);
  } finally { await f.close(); }
});

test("an ordinary preopened trees fd loses entry-write access during root custody", async () => {
  const f = await fixture("old-fd");
  const trees = await fs.promises.open(path.dirname(f.target), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    await f.admit(stage => {
      if (stage !== "trees-claimed") return;
      const script = `
        const fs = require("node:fs");
        const st = fs.fstatSync(3);
        try { fs.mkdirSync("/proc/self/fd/3/unissued"); process.exit(2); }
        catch (error) {
          console.log(JSON.stringify({ device: st.dev, inode: st.ino, uid: st.uid, error: error.code }));
          process.exit(error.code === "EACCES" && st.uid === 0 ? 0 : 1);
        }
      `;
      const result = spawnSync("runuser", ["-u", "lab", "--", "node", "-e", script],
        { stdio: ["ignore", "pipe", "pipe", trees.fd] });
      expect(result.status, result.stderr.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString()).inode).toBe(fs.fstatSync(trees.fd).ino);
      fs.writeFileSync(path.join(f.staging, "old-fd.json"), result.stdout);
    });
    expect(fs.existsSync(path.join(path.dirname(f.target), "unissued"))).toBe(false);
  } finally { await trees.close(); await f.close(); }
});

test("imported launch intents are not root-issued authorization", async () => {
  const f = await fixture("imported-intent");
  try {
    const b = f.input.projectBinding;
    f.database.beginSubvolumeSnapshotAction({
      actionId: b.launchActionId, runId: b.runId, objectId: b.launchObjectId,
      sourceAuthority: b.liveAuthority, targetRole: "launch", targetLifecycle: "retained",
      targetName: b.launchObjectId, requestedReadOnly: true, ownerKind: "launch", ownerId: b.runId,
      intentAt: new Date().toISOString(),
    });
    await expect(f.admit()).rejects.toThrow("unissued physical state");
    expect(fs.readdirSync(path.dirname(f.target))).toEqual([]);
    expect(fs.statSync(path.dirname(f.target)).uid).toBe(1000);
  } finally { await f.close(); }
});

test("wrong-run held directory is rejected before effect", async () => {
  const a = await fixture("wrong-run-a"), b = await fixture("wrong-run-b");
  try {
    await expect(a.broker.admitOrdinaryRunStorage({ ...a.input, runDirectoryHandle: b.runHandle })).rejects.toThrow("run descriptor changed identity");
    expect(fs.readdirSync(path.dirname(a.target))).toEqual([]);
    expect(fs.readdirSync(path.dirname(b.target))).toEqual([]);
  } finally { await a.close(); await b.close(); }
});

test("trees substitution after completed admission cannot change retained object authority", async () => {
  const f = await fixture("wrong-trees");
  try {
    await f.admit();
    const trees = path.dirname(f.target);
    fs.renameSync(trees, `${trees}.held`);
    fs.mkdirSync(trees, { mode: 0o700 }); fs.chownSync(trees, 1000, 1000);
    const before = fs.statSync(trees);
    await expect(f.admit()).rejects.toThrow("intent changed authority");
    expect(fs.statSync(trees).ino).toBe(before.ino);
    expect(fs.statSync(trees).uid).toBe(1000);
  } finally { await f.close(); }
});

test("a root-mounted different snapshot cannot replace the receipted launch on retry", async () => {
  const f = await fixture("foreign-snapshot");
  let mounted = false;
  try {
    const issued = await f.admit();
    const foreign = await helper.snapshot({
      sourcePath: f.project, parentPath: f.directory, name: `obj_${"6".repeat(32)}`,
      readOnly: true, expectedSource: await helper.inspect(f.project),
    });
    // Root-only fixture substitution. Neither read-only object is renamed
    // or modified; this is not an ordinary-user mount capability claim.
    execFileSync("mount", ["--bind", path.join(f.directory, `obj_${"6".repeat(32)}`), f.target]);
    mounted = true;
    await expect(f.admit()).rejects.toThrow("changed its object receipt");
    expect((await helper.inspect(f.target)).subvolumeUuid).toBe(foreign.subvolumeUuid);
    expect(f.database.listSubvolumeObjects()[0]!.inspection.subvolumeUuid).toBe(issued.object.subvolumeUuid);
    expect(fs.statSync(path.dirname(f.target)).uid).toBe(0);
    fs.writeFileSync(path.join(f.staging, "foreign.json"), JSON.stringify({ issued, foreign }, null, 2));
  } finally {
    try { if (mounted) execFileSync("umount", [f.target]); }
    finally { await f.close(); }
  }
});

for (const scenario of ["unissued-file", "root-source", "stopped", "trees-symlink"] as const) {
  test(`${scenario} is rejected without adopting physical state`, async () => {
    const f = await fixture(scenario);
    try {
      if (scenario === "unissued-file") {
        for (let index = 0; index < 512; index++) {
          fs.mkdirSync(path.join(path.dirname(f.target), `unissued-${index}`));
        }
      }
      if (scenario === "root-source") fs.chownSync(f.project, 0, 0);
      if (scenario === "stopped") f.database.transitionRun(f.database.readRun().revision, {
        status: "stopped", reason: { message: "fixture stopped" }, at: new Date().toISOString(),
      });
      if (scenario === "trees-symlink") {
        fs.renameSync(path.dirname(f.target), path.join(f.directory, "held-trees"));
        fs.symlinkSync(f.project, path.dirname(f.target));
      }
      const sourceBefore = await helper.inspect(f.project);
      const treeBefore = fs.lstatSync(path.dirname(f.target));
      await expect(f.admit()).rejects.toThrow();
      expect(await helper.inspect(f.project)).toEqual(sourceBefore);
      const treeAfter = fs.lstatSync(path.dirname(f.target));
      expect([treeAfter.dev, treeAfter.ino, treeAfter.uid, treeAfter.mode])
        .toEqual([treeBefore.dev, treeBefore.ino, treeBefore.uid, treeBefore.mode]);
      expect(f.database.listSubvolumeObjects()).toHaveLength(0);
      expect(f.database.listRunStorageQuotas()).toHaveLength(0);
    } finally { await f.close(); }
  });
}

for (const stage of ["objects-intent", "trees-claimed", "snapshot-intent", "snapshot-created", "snapshot-recorded"] as OrdinaryAdmissionStage[]) {
  test(`interruption at ${stage} retains root state for bounded retry`, async () => {
    const f = await fixture(`throw-${stage}`);
    try {
      await expect(f.admit(current => { if (current === stage) throw new Error("interrupt"); })).rejects.toThrow("interrupt");
      if (stage === "snapshot-intent") await expect(f.admit()).rejects.toThrow();
      else {
        await f.admit();
        expect(f.database.listSubvolumeObjects()).toHaveLength(1);
      }
      f.database.validateIntegrity();
      fs.writeFileSync(path.join(f.staging, "interruption.json"), JSON.stringify({
        stage, treesUid: fs.statSync(path.dirname(f.target)).uid,
        actions: f.database.listSubvolumeActions(), objects: f.database.listSubvolumeObjects(),
      }, null, 2));
    } finally { await f.close(); }
  });
}

test("borrowed native handles remain open and reject non-directory inputs", async () => {
  const f = await fixture("borrowed-fd");
  const source = await fs.promises.open(f.project, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  const file = await fs.promises.open(path.join(f.project, "body"), "r");
  try {
    await helper.inspect(source); await helper.children(source);
    expect((await source.stat()).isDirectory()).toBe(true);
    await expect(helper.inspect(file)).rejects.toThrow("descriptor");
    expect((await file.stat()).isFile()).toBe(true);
  } finally { await source.close(); await file.close(); await f.close(); }
  expect(root.startsWith("/lab/")).toBe(true);
});

test("pending recovery records actual native EEXIST rather than an inferred syscall", async () => {
  const f = await fixture("native-eexist");
  const native = BtrfsNativeHelper.prototype.snapshot;
  const observed: number[] = [];
  const spy = vi.spyOn(BtrfsNativeHelper.prototype, "snapshot").mockImplementation(async function (this: BtrfsNativeHelper, options) {
    const result = await native.call(this, options);
    observed.push(result.snapshotIoctlErrno);
    return result;
  });
  try {
    await expect(f.admit(stage => {
      if (stage === "snapshot-created") throw new Error("lost reply");
    })).rejects.toThrow("lost reply");
    expect(observed).toEqual([0]);
    await f.admit();
    expect(observed).toEqual([0, 17]);
    expect(f.database.listSubvolumeActions()[0]!.syscallErrno).toBe(17);
    await f.admit();
    expect(observed).toEqual([0, 17]);
    fs.writeFileSync(path.join(f.staging, "native-eexist.json"), JSON.stringify({
      nativeReturnCodes: observed, action: f.database.listSubvolumeActions()[0],
    }, null, 2));
  } finally { spy.mockRestore(); await f.close(); }
});
