import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { fixture, helper } from "./ordinary-admission-fixture.js";
import { lockDirectory } from "../../src/runtime/directory-lease.js";
import { deriveWorkflowRootWorkspaceIdentity } from "../../src/workspaces/root-workspace.js";
import { BtrfsNativeHelper } from "../../src/workspaces/btrfs-native.js";

for (const quota of [false, true]) {
  test(`root admission creates Q and W exactly once, quota=${quota}`, async () => {
    const f = await fixture(`workspace-${quota}`, false, quota, true);
    try {
      await f.admit();
      const objects = f.database.listSubvolumeObjects();
      const q = objects.find(o => o.role === "launch")!;
      const w = objects.find(o => o.role === "workspace")!;
      expect(objects).toHaveLength(2);
      expect(w.authority.parentUuid).toBe(q.authority.subvolumeUuid);
      expect(w.authority.readOnly).toBe(false);
      expect(w.sourceObjectId).toBe(q.objectId);
      const identity = deriveWorkflowRootWorkspaceIdentity({
        runId: f.runId, rootScopeId: f.database.readRun().rootScopeId,
        sourceObjectId: q.objectId, sourceBindingHash: q.bindingHash,
      });
      expect(w.objectId).toBe(identity.objectId);
      const target = path.join(path.dirname(f.target), w.objectId);
      expect(fs.readFileSync(path.join(target, "body"), "utf8")).toBe(`body:workspace-${quota}`);
      await f.admit();
      expect(f.database.listSubvolumeObjects()).toEqual(objects);
      expect(f.database.listSubvolumeActions().map(a => a.syscallErrno)).toEqual([0, 0]);
      expect(f.database.listRunStorageQuotaMembers()).toHaveLength(quota ? 2 : 0);
      f.database.validateIntegrity();
      fs.writeFileSync(path.join(f.staging, "workspace.json"), JSON.stringify({
        objects, actions: f.database.listSubvolumeActions(), quotas: f.database.listRunStorageQuotas(),
        members: f.database.listRunStorageQuotaMembers(),
      }, null, 2));
    } finally { await f.close(); }
  });
}

for (const stage of ["workspace-intent", "workspace-created", "workspace-recorded"] as const) {
  test(`workspace interruption at ${stage} preserves exact recovery state`, async () => {
    const f = await fixture(stage, false, true, true);
    try {
      await expect(f.admit(current => { if (current === stage) throw new Error(stage); })).rejects.toThrow(stage);
      expect(fs.statSync(path.dirname(f.target)).uid).toBe(0);
      if (stage === "workspace-intent") {
        await expect(f.admit()).rejects.toMatchObject({ code: "ENOENT" });
        expect(f.database.listSubvolumeObjects()).toHaveLength(1);
        expect(f.database.listRunStorageQuotaMembers()).toHaveLength(1);
      } else {
        await f.admit();
        expect(f.database.listSubvolumeObjects()).toHaveLength(2);
        const action = f.database.listSubvolumeActions().find(a => a.ownerKind === "workspace")!;
        expect(action.syscallErrno).toBe(stage === "workspace-created" ? 17 : 0);
      }
      f.database.validateIntegrity();
    } finally { await f.close(); }
  });
}

test("a separately opened trees description blocks admission before intent or effects", async () => {
  const f = await fixture("lease-conflict", false, false, true);
  const held = await fs.promises.open(path.dirname(f.target), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    await lockDirectory(held);
    await expect(f.admit()).rejects.toThrow("lease is already held");
    expect(f.database.listSubvolumeActions()).toEqual([]);
    expect(fs.existsSync(path.join(f.staging, "objects.json"))).toBe(false);
  } finally { await held.close(); }
  try { await f.admit(); f.database.validateIntegrity(); } finally { await f.close(); }
});

test("independent concurrent admissions allow only one creating transition", async () => {
  const f = await fixture("lease-concurrent", false, false, true);
  const other = await fixture("lease-concurrent", true);
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const native = BtrfsNativeHelper.prototype.snapshot;
  let waiting = true;
  const spy = vi.spyOn(BtrfsNativeHelper.prototype, "snapshot").mockImplementation(async function (this: BtrfsNativeHelper, options) {
    if (waiting) { waiting = false; entered(); await gate; }
    return await native.call(this, options);
  });
  const first = f.admit();
  try {
    await Promise.race([ready, first.then(() => { throw new Error("Creating gate was not reached"); })]);
    await expect(other.admit()).rejects.toThrow("lease is already held");
    release();
    await first;
    expect(f.database.listSubvolumeActions()).toHaveLength(2);
    expect(f.database.listSubvolumeObjects()).toHaveLength(2);
    await other.admit();
  } finally { release(); await first; spy.mockRestore(); await f.close(); await other.close(); }
});

test("retry refuses a different mutable W even when its parent is the same Q", async () => {
  const f = await fixture("workspace-substitution", false, false, true);
  try {
    await f.admit();
    const w = f.database.listSubvolumeObjects().find(o => o.role === "workspace")!;
    const target = path.join(path.dirname(f.target), w.objectId);
    const other = path.join(f.directory, "other-workspace");
    execFileSync("btrfs", ["subvolume", "snapshot", f.target, other]);
    // Root performs this bounded fixture substitution; no ordinary mount or
    // access capability is inferred from it.
    fs.renameSync(target, `${target}.held`);
    fs.renameSync(other, target);
    fs.renameSync(`${target}.held`, path.join(f.directory, "held-workspace"));
    const before = await helper.inspect(target);
    await expect(f.admit()).rejects.toThrow("changed its object receipt");
    expect(await helper.inspect(target)).toEqual(before);
    expect(f.database.readSubvolumeObject(w.objectId)).toEqual(w);
    fs.writeFileSync(path.join(f.staging, "substitution.json"), JSON.stringify({ issued: w, foreign: before }));
  } finally { await f.close(); }
});

test("the native snapshot parent descriptor retains the trees lease", async () => {
  const f = await fixture("lease-native", false, false, true);
  try {
    await f.admit();
    // Probe the actual helper fd plumbing: inherited fd 4 is the borrowed
    // parent. Reopening it must conflict with the original locked description.
    const wrapper = path.join(f.staging, "helper");
    fs.writeFileSync(wrapper, `#!/usr/bin/python3
import os,sys,fcntl
fd=os.open("/proc/self/fd/4/.",os.O_RDONLY|os.O_DIRECTORY)
try:
 fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
 sys.exit(90)
except BlockingIOError: pass
os.close(fd)
os.execv(${JSON.stringify(helper.helperPath)},[${JSON.stringify(helper.helperPath)},*sys.argv[1:]])
`, { mode: 0o700 });
    const trees = await fs.promises.open(path.dirname(f.target), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      await lockDirectory(trees);
      const result = await new BtrfsNativeHelper({ helperPath: wrapper }).snapshot({
        sourcePath: f.target, parentPath: trees, name: `obj_${"a".repeat(32)}`,
        readOnly: true, expectedSource: await helper.inspect(f.target),
      });
      expect(result.snapshotIoctlErrno).toBe(0);
      fs.writeFileSync(path.join(f.staging, "native-lease.json"), JSON.stringify(result));
    } finally { await trees.close(); }
  } finally { await f.close(); }
});

test("SCM_RIGHTS receiver keeps a lease after the issuing process is killed", async () => {
  const f = await fixture("lease-transfer");
  // One Node owner runs the production lease function. A Python relay sends
  // its inherited fd over a real seqpacket, then waits for the receiver.
  const script = path.join(f.staging, "owner.mjs");
  fs.writeFileSync(script, `
    import fs from "node:fs"; import {spawn} from "node:child_process";
    import {lockDirectory} from ${JSON.stringify(new URL("../../src/runtime/directory-lease.js", new URL(`file://${path.resolve("test-native/tests/lab/ordinary-workspace.lab.js")}`)).href)};
    const h=await fs.promises.open(${JSON.stringify(f.staging)},fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
    await lockDirectory(h);
    spawn("/usr/bin/python3",["-c",${JSON.stringify(`
import os,socket,array,time,signal
left,right=socket.socketpair(socket.AF_UNIX,socket.SOCK_SEQPACKET)
pid=os.fork()
if pid==0:
 left.close(); os.close(3)
 data,anc,flags,address=right.recvmsg(1,socket.CMSG_SPACE(4))
 fds=array.array("i"); fds.frombytes(anc[0][2]); right.close()
 print("receiver",os.getpid(),flush=True)
 time.sleep(8); os.close(fds[0]); os._exit(0)
right.close(); left.sendmsg([b"x"],[(socket.SOL_SOCKET,socket.SCM_RIGHTS,array.array("i",[3]))])
left.close(); os.close(3); os.waitpid(pid,0)
`)}],{stdio:["ignore","inherit","inherit",h.fd]});
    setInterval(()=>{},1000);
  `);
  const child = spawn("/usr/bin/node", [script], { stdio: ["ignore", "pipe", "pipe"] });
  const output: string[] = [];
  const ready = new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Lease receiver readiness timeout")), 5_000);
    child.stdout.on("data", data => {
      output.push(String(data));
      const match = output.join("").match(/receiver (\d+)/u);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
  });
  let receiver: number | undefined;
  try {
    receiver = await ready;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    expect((await exited)[1]).toBe("SIGKILL");
    const attempt = () => spawnSync("/usr/bin/flock", ["-n", "-E", "75", f.staging, "true"]).status;
    expect(attempt()).toBe(75);
    process.kill(receiver, "SIGTERM");
    for (let count = 0; count < 100 && attempt() === 75; count++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(attempt()).toBe(0);
    fs.writeFileSync(path.join(f.staging, "lease-transfer.json"), JSON.stringify({
      owner: child.pid, signal: "SIGKILL", receiver, heldAfterOwnerDeath: true, releasedAfterReceiverExit: true,
    }));
  } finally {
    child.kill("SIGKILL");
    if (receiver) { try { process.kill(receiver, "SIGTERM"); } catch { /* already gone */ } }
    await f.close();
  }
});
