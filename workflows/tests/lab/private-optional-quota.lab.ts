import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { BtrfsNativeHelper } from "../../src/workspaces/btrfs-native.js";
import { privateScratchStorage } from "../../src/runtime/private-scratch-storage.js";

const root = process.env.PI_QUOTA_LAB_ROOT!;
const mode = process.env.PI_PRIVATE_QUOTA_MODE!;
const release = process.env.PI_PRIVATE_RELEASE!;
if (process.geteuid?.() !== 0 || !/^\/lab\/storage-capture-[a-f0-9]{12}\/optional$/u.test(root)
  || !["qgroup", "unlimited"].includes(mode)) throw new Error("Optional quota tests require the isolated root lab");
const helper = new BtrfsNativeHelper({ helperPath: path.join(release, "native/workflow-btrfs-helper") });

test(`native ${mode} scratch preserves custody and reports real limits`, async () => {
  const parent = path.join(root, "native");
  await fs.promises.mkdir(parent, { mode: 0o700 });
  const held = await fs.promises.open(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    const identity = await helper.inspect(path.dirname(root));
    const runId = `flow_${crypto.randomBytes(16).toString("hex")}`;
    const args = { root: held, runId, filesystemUuid: identity.filesystemUuid, metadataUuid: identity.metadataUuid };
    const storage = privateScratchStorage(path.join(release, "native/workflow-private-quota"));
    const created = await storage.create(args);
    expect(created.mode).toBe(mode);
    expect(await storage.inspect(args)).toEqual(created);
    if (mode === "unlimited") {
      expect(created).toMatchObject({ qgroupId: null, maximumReferencedBytes: null, referencedBytes: null });
    } else expect(created.maximumReferencedBytes).toBe("268435456");
    // A different filesystem is always an error, including without quotas.
    const refused = spawnSync(path.join(release, "native/workflow-private-quota"), [
      "quota", "ensure", runId, "11111111-1111-1111-1111-111111111111", identity.metadataUuid,
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe", held.fd] });
    expect(refused.status).toBe(1);
    expect(refused.stdout).toBe("error-v1 18\n"); // EXDEV, not malformed JSON with exit 0.
  } finally { await held.close(); }
});

test(`native ${mode} scratch enforces a ceiling only when qgroups are enabled`, async () => {
  const parent = path.join(root, "ceiling");
  await fs.promises.mkdir(parent, { mode: 0o700 });
  const held = await fs.promises.open(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    const identity = await helper.inspect(path.dirname(root));
    const runId = `flow_${crypto.randomBytes(16).toString("hex")}`;
    const program = process.env.PI_STORAGE_LOW_QUOTA!;
    const invoke = (operation: string) => spawnSync(program, ["scratch", operation, runId,
      identity.filesystemUuid, identity.metadataUuid],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe", held.fd] });
    const result = invoke("create");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const created = JSON.parse(result.stdout);
    expect(created.mode).toBe(mode);
    expect(created.maximumReferencedBytes).toBe(mode === "qgroup" ? "4194304" : null);
    const file = await fs.promises.open(path.join(parent, "scratch/data"), "wx", 0o600);
    let failure: unknown;
    try {
      const bytes = crypto.randomBytes(1024 * 1024);
      for (let i = 0; i < 8; i++) await file.writeFile(bytes);
      await file.sync();
    } catch (error) { failure = error; }
    finally { await file.close(); }
    if (mode === "qgroup") expect(Math.abs((failure as NodeJS.ErrnoException)?.errno ?? 0)).toBe(122); // EDQUOT
    else {
      expect(failure).toBeUndefined();
      expect((await fs.promises.stat(path.join(parent, "scratch/data"))).size).toBe(8 * 1024 * 1024);
    }
    const scratch = await fs.promises.open(path.join(parent, "scratch"), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { await helper.sealHeld(scratch, await helper.inspect(scratch)); }
    finally { await scratch.close(); }
    const final = invoke("inspect");
    expect(final.status, final.stdout + final.stderr).toBe(0);
    expect(JSON.parse(final.stdout)).toMatchObject({ mode, readOnly: true });
  } finally { await held.close(); }
});
