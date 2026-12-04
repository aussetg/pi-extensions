import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { BtrfsNativeHelper } from "../../src/workspaces/btrfs-native.js";
import { runPrivateNativeProcess } from "../../src/runtime/private-native-process.js";
import { privateScratchStorage } from "../../src/runtime/private-scratch-storage.js";
import { lockDirectory } from "../../src/runtime/directory-lease.js";
import { stableHash } from "../../src/utils/hashes.js";

const root = process.env.PI_STORAGE_LAB_ROOT!;
const release = process.env.PI_PRIVATE_RELEASE!;
const source = process.env.PI_SEMANTIC_RUNTIME!;
if (process.geteuid?.() !== 0 || !/^\/lab\/storage-capture-[a-f0-9]{12}\/confinement$/u.test(root)) {
  throw new Error("Storage confinement requires the isolated root lab");
}
const DIR = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const helper = new BtrfsNativeHelper({ helperPath: path.join(release, "native/workflow-btrfs-helper-worker") });
const command = (program: string, args: string[], descriptors: number[] = []) => {
  const result = spawnSync(program, args, { encoding: "utf8", timeout: 30000,
    stdio: ["ignore", "pipe", "pipe", ...descriptors], env: { PATH: "/usr/bin", LANG: "C.UTF-8" } });
  return result;
};
async function directory(parent: string, name: string, uid = 0) {
  const target = path.join(parent, name);
  await fs.promises.mkdir(target, { mode: 0o700 });
  const held = await fs.promises.open(target, DIR);
  await held.chown(uid, uid);
  return held;
}
const fd = (h: fs.promises.FileHandle) => `/proc/self/fd/${h.fd}`;

test("scratch inspection refuses changed limits and missing membership without repair", async () => {
  const parent = await directory(root, "scratch-authority");
  try {
    const inspection = await helper.inspect(path.dirname(root));
    const runId = `flow_${crypto.randomBytes(16).toString("hex")}`;
    const args = { root: parent, runId, filesystemUuid: inspection.filesystemUuid, metadataUuid: inspection.metadataUuid };
    const storage = privateScratchStorage(path.join(release, "native/workflow-private-quota"));
    const created = await storage.create(args);
    expect((await storage.inspect(args)).subvolumeUuid).toBe(created.subvolumeUuid);
    const changed = command("/usr/bin/btrfs", ["qgroup", "limit", "128M", `0/${created.subvolumeId}`, "/proc/self/fd/3/."], [parent.fd]);
    expect(changed.status, changed.stderr).toBe(0);
    await expect(storage.inspect(args)).rejects.toThrow("refused");
    // Independent root fixture restoration; inspection did not repair it.
    expect(command("/usr/bin/btrfs", ["qgroup", "limit", "256M", `0/${created.subvolumeId}`, "/proc/self/fd/3/."], [parent.fd]).status).toBe(0);
    if (created.qgroupId === null) throw new Error("This fixture requires enabled qgroups");
    const group = BigInt(created.qgroupId);
    const unlink = command("/usr/bin/btrfs", ["qgroup", "remove", `0/${created.subvolumeId}`,
      `${group >> 48n}/${group & ((1n << 48n) - 1n)}`, "/proc/self/fd/3/."], [parent.fd]);
    expect(unlink.status, unlink.stderr).toBe(0);
    await expect(storage.inspect(args)).rejects.toThrow("refused");
    const different = command(path.join(release, "native/workflow-private-quota"), ["scratch", "create", runId,
      "11111111-1111-1111-1111-111111111111", args.metadataUuid], [parent.fd]);
    expect(different.status).toBe(1);
    expect((await fs.promises.stat(`${fd(parent)}/scratch`)).ino).toBe(256);
  } finally { await parent.close(); }
});

test.each(["state", "evidence", "execution", "outputs"])("kernel bounds actual semantic writes through /%s", async mount => {
  const runId = `flow_${crypto.randomBytes(16).toString("hex")}`;
  const base = path.join(root, mount);
  await fs.promises.mkdir(base, { mode: 0o700 });
  const held = await fs.promises.open(base, DIR);
  const handles = [held];
  const hold = (h: fs.promises.FileHandle) => { handles.push(h); return h; };
  try {
    const inspection = await helper.inspect(path.dirname(root));
    const args = { root: held, runId, filesystemUuid: inspection.filesystemUuid, metadataUuid: inspection.metadataUuid };
    const low = process.env.PI_STORAGE_LOW_QUOTA!;
    const create = command(low, ["scratch", "create", runId, args.filesystemUuid, args.metadataUuid], [held.fd]);
    expect(create.status, create.stderr + create.stdout).toBe(0);
    const observed = JSON.parse(create.stdout);
    expect(observed.maximumReferencedBytes).toBe("4194304");
    // A smaller fixture must not be mistaken for the admitted production limit.
    await expect(privateScratchStorage(low).inspect(args)).rejects.toThrow("changed authority");
    const scratch = hold(await fs.promises.open(`${fd(held)}/scratch`, DIR));
    const state = hold(await directory(fd(scratch), "state", 1000));
    const notes = hold(await directory(fd(scratch), "notes", 1000));
    const execution = hold(await directory(fd(scratch), "execution", 1000));
    const inputs = hold(await directory(fd(scratch), "inputs", 1000));
    const output = `/execution/${runId}/outputs/operation_${"1".repeat(32)}`;
    await fs.promises.mkdir(`${fd(execution)}/${runId}/outputs/operation_${"1".repeat(32)}`, { recursive: true, mode: 0o700 });
    for (const name of [runId, `${runId}/outputs`, `${runId}/outputs/operation_${"1".repeat(32)}`]) {
      await fs.promises.chown(`${fd(execution)}/${name}`, 1000, 1000);
    }
    const project = `${base}/project`;
    expect(command("/usr/bin/btrfs", ["subvolume", "create", project]).status).toBe(0);
    await fs.promises.chown(project, 1000, 1000);
    await fs.promises.chmod(project, 0o700);
    const projectHandle = hold(await fs.promises.open(project, DIR));
    const runtime = hold(await fs.promises.open(release, DIR));
    const capsule = hold(await directory(base, "capsule", 1000));
    const identity = hold(await fs.promises.open(process.env.PI_STORAGE_IDENTITY!, DIR));
    await lockDirectory(identity);
    const groups = hold(await fs.promises.open(process.env.PI_SEMANTIC_CGROUP!, DIR));
    // The owner writes memory, pids and CPU limits into every issued group.
    await fs.promises.writeFile(`${fd(groups)}/cgroup.subtree_control`, "+memory +pids +cpu");
    const recovery = path.join(base, "host-recovery.json");
    await fs.promises.writeFile(recovery, '{"retained":true}', { mode: 0o600 });
    let returned: unknown;
    const payload = `const f=require('fs'),c=require('crypto');const d='/${mount}/unpublished';
      const h=f.openSync(d,'wx');const b=c.randomBytes(1048576);let n=0;
      try{for(;n<32;n++)f.writeSync(h,b);throw Error('quota bypass');}
      catch(e){if(e.code!=='EDQUOT')throw e;process.exitCode=77;}
      finally{f.closeSync(h);}`;
    try {
      returned = await runPrivateNativeProcess({
        runId, admissionHash: stableHash(runId), program: path.join(release, "native/workflow-private-command-worker"),
        entry: "src/runtime/private-command-entry.js", root: held, name: `${runId}-fill`,
        groups, lease: held, identity, runtime, execution, project: projectHandle,
        state, evidence: notes, inputs, capsule, mounts: [], cwdRelative: ".",
        outputLink: output, cpuAffinity: [],
        limits: { wallClockMs: 30_000, memoryBytes: 268435456, tasks: 32, cpuQuotaPercent: 100, cpuWeight: 100 },
        configuration: { role: "command", command: { invocation: {
          argv: ["/usr/bin/node", "-e", payload], env: {} }, limits: { timeoutMs: 10000, outputBytes: 4096 } } },
        grant: { access: "read", role: "command" }, async beforeGrant() {},
        async message() { throw new Error("Unexpected service request"); },
        async afterDrain(result) { return result; },
      });
      expect(returned).toMatchObject({ status: "completed", exitCode: 77 });
    } catch (error) {
      // A full evidence filesystem can also refuse the final command receipt.
      expect(String(error)).toMatch(/EDQUOT|Private scoped process|Private scoped worker|Private native/u);
    }
    const target = mount === "state" ? `${fd(state)}/unpublished`
      : mount === "evidence" ? `${fd(notes)}/unpublished`
      : mount === "execution" ? `${fd(execution)}/unpublished`
      : `${fd(execution)}/${runId}/outputs/operation_${"1".repeat(32)}/unpublished`;
    const bytes = (await fs.promises.stat(target)).size;
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(4194304);
    expect(await fs.promises.readFile(recovery, "utf8")).toBe('{"retained":true}');
    await fs.promises.writeFile(path.join(base, "failure-retained.json"), '{"complete":false}', { flag: "wx", mode: 0o600 });
    const duplicate = command(low, ["scratch", "create", runId, args.filesystemUuid, args.metadataUuid], [held.fd]);
    expect(duplicate.status).toBe(1);
    const before = await helper.inspect(scratch);
    const sealed = await helper.sealHeld(scratch, before);
    expect(sealed.readOnly).toBe(true);
    const final = command(low, ["scratch", "inspect", runId, args.filesystemUuid, args.metadataUuid], [held.fd]);
    expect(final.status, final.stdout + final.stderr).toBe(0);
    await fs.promises.writeFile(path.join(base, "observation.json"), JSON.stringify({
      productionAdmission: false, mount, bytes, returned: returned ?? null,
      scratch: JSON.parse(final.stdout), retainedRecovery: true, retired: sealed.readOnly,
      source,
    }), { mode: 0o600 });
    expect(await fs.promises.readdir(fd(groups))).not.toContain(`${runId}-fill`);
  } finally { for (const h of handles.reverse()) await h.close(); }
});
