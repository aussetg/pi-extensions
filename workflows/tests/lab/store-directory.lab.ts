import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import {
  ensureRootStoreDirectory,
  ensureStorageReceiptDirectory,
  openRootDirectory,
} from "../../src/runtime/root-directory-custody.js";

const root = process.env.PI_DIRECTORY_ROOT ?? "";
if (process.geteuid?.() !== 0 || !/^\/lab\/remediation-r04-directories-[a-f0-9]{12}$/u.test(root)) {
  throw new Error("Store-directory tests require the isolated root lab");
}
const mkdir = (target: string, mode = 0o755) => {
  fs.mkdirSync(target, { mode });
  fs.chmodSync(target, mode);
  return target;
};
const fixture = (name: string) => mkdir(path.join(root, name));
function identity(target: string) {
  const st = fs.lstatSync(target);
  return { uid: st.uid, gid: st.gid, mode: st.mode & 0o7777, inode: String(st.ino), device: String(st.dev),
    bytes: st.isFile() ? fs.readFileSync(target).toString("hex") : null };
}
function evidence(directory: string, value: unknown) {
  fs.writeFileSync(path.join(directory, "evidence.json"), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}
const owners = [
  { name: "root", uid: 0, mode: 0o711, ensure: (target: string) => ensureRootStoreDirectory(target, 0o711) },
  { name: "storage", uid: 1000, mode: 0o700, ensure: ensureStorageReceiptDirectory },
];

for (const owner of owners) {
  test(`${owner.name}: new creation and existing verification preserve identity and contents`, async () => {
    const dir = fixture(`${owner.name}-normal`);
    const target = path.join(dir, "target");
    const oldMask = process.umask(0o077);
    try { await owner.ensure(target); } finally { process.umask(oldMask); }
    expect(identity(target)).toMatchObject({ uid: owner.uid, gid: owner.uid, mode: owner.mode });
    fs.writeFileSync(path.join(target, "body"), "retained body", { mode: 0o600 });
    const before = identity(target);
    const body = identity(path.join(target, "body"));
    await owner.ensure(target);
    await owner.ensure(target);
    expect(identity(target)).toEqual(before);
    expect(identity(path.join(target, "body"))).toEqual(body);
    evidence(dir, { before, after: identity(target), body });
  });

  for (const kind of ["symlink", "file", "wrong-owner", "wrong-mode"] as const) {
    test(`${owner.name}: rejects ${kind} without changing preexisting metadata`, async () => {
      const dir = fixture(`${owner.name}-${kind}`);
      const target = path.join(dir, "target");
      const marker = kind === "symlink" ? path.join(dir, "marker") : target;
      if (kind === "file") fs.writeFileSync(marker, "retained marker", { mode: 0o600 });
      else mkdir(marker, kind === "wrong-mode" ? 0o500 : owner.mode);
      if (kind === "wrong-owner") fs.chownSync(marker, owner.uid === 0 ? 1000 : 0, owner.uid === 0 ? 1000 : 0);
      else if (kind === "wrong-mode") fs.chownSync(marker, owner.uid, owner.uid);
      if (kind === "symlink") fs.symlinkSync(marker, target);
      const before = identity(marker);
      await expect(owner.ensure(target)).rejects.toThrow();
      expect(identity(marker)).toEqual(before);
      evidence(dir, { before, after: identity(marker) });
    });
  }
}

test.each(["owner", "writable", "symlink"])("rejects %s ancestry before creating a child", async kind => {
  const dir = fixture(`ancestor-${kind}`);
  const parent = mkdir(path.join(dir, "parent"));
  let target = path.join(parent, "child");
  if (kind === "owner") fs.chownSync(parent, 1000, 1000);
  if (kind === "writable") fs.chmodSync(parent, 0o777);
  if (kind === "symlink") {
    fs.symlinkSync(parent, path.join(dir, "alias"));
    target = path.join(dir, "alias", "child");
  }
  const before = identity(parent);
  await expect(ensureStorageReceiptDirectory(target)).rejects.toThrow();
  expect(fs.existsSync(path.join(parent, "child"))).toBe(false);
  expect(identity(parent)).toEqual(before);
  evidence(dir, { before, after: identity(parent) });
});

test("rejects erased unsupported root modes before creation", async () => {
  const dir = fixture("unsupported-mode");
  expect(() => ensureRootStoreDirectory(path.join(dir, "child"), 0o777 as 0o711)).toThrow("Unsupported");
  expect(fs.existsSync(path.join(dir, "child"))).toBe(false);
});

test("ordinary entry changes are denied after parent acquisition", async () => {
  const dir = fixture("parent-custody");
  const target = path.join(dir, "target");
  const held = await openRootDirectory(dir);
  try {
    await ensureStorageReceiptDirectory(target, stage => {
      if (stage !== "created" && stage !== "opened") return;
      const result = spawnSync("runuser", ["-u", "lab", "--", "mv", "--", target, `${target}.moved`]);
      expect(result.status).not.toBe(0);
      evidence(dir, { stage, status: result.status, stderr: result.stderr.toString() });
    });
    expect(fs.statSync(target).uid).toBe(1000);
    expect(fs.existsSync(`${target}.moved`)).toBe(false);
  } finally { await held.close(); }
});

test("metadata changes remain on the held new inode if root renames its entry", async () => {
  const dir = fixture("held-inode");
  const target = path.join(dir, "target");
  const marker = mkdir(path.join(dir, "marker"), 0o500);
  const before = identity(marker);
  await expect(ensureStorageReceiptDirectory(target, stage => {
    if (stage !== "opened") return;
    // This substitution requires root. It checks descriptor use, not whether
    // an ordinary process can change entries in a root-controlled parent.
    fs.renameSync(target, `${target}.held`);
    fs.renameSync(marker, target);
  })).rejects.toThrow("name changed identity");
  expect(identity(target)).toEqual(before);
  expect(fs.statSync(`${target}.held`).uid).toBe(1000);
  evidence(dir, { before, after: identity(target), held: identity(`${target}.held`) });
});

for (const owner of owners) {
  for (const boundary of ["created", "opened", "mode", "owner", "synced"] as const) {
    test(`${owner.name}: interruption at ${boundary} never repairs an unverified existing entry`, async () => {
      const dir = fixture(`${owner.name}-interrupt-${boundary}`);
      const target = path.join(dir, "target");
      const hook = (stage: string) => { if (stage === boundary) throw new Error(`interrupt ${stage}`); };
      await expect(owner.name === "root"
        ? ensureRootStoreDirectory(target, 0o711, hook)
        : ensureStorageReceiptDirectory(target, hook)).rejects.toThrow(`interrupt ${boundary}`);
      const before = identity(target);
      const complete = before.uid === owner.uid && before.gid === owner.uid && before.mode === owner.mode;
      if (complete) await owner.ensure(target);
      else await expect(owner.ensure(target)).rejects.toThrow("explicit recovery");
      expect(identity(target)).toEqual(before);
      evidence(dir, { boundary, complete, before, after: identity(target) });
    });

    test(`${owner.name}: SIGKILL at ${boundary} preserves exact completed or incomplete custody`, async () => {
      const dir = fixture(`${owner.name}-kill-${boundary}`);
      const target = path.join(dir, "target");
      const module = pathToFileURL(path.join(process.cwd(), "test-native/src/runtime/root-directory-custody.js")).href;
      const script = `
        const { ensureRootStoreDirectory, ensureStorageReceiptDirectory } = await import(process.argv[1]);
        const [target, owner, boundary] = process.argv.slice(2);
        const stop = stage => { if (stage === boundary) process.kill(process.pid, "SIGKILL"); };
        if (owner === "root") await ensureRootStoreDirectory(target, 0o711, stop);
        else await ensureStorageReceiptDirectory(target, stop);
        throw new Error("Requested crash stage was not reached");
      `;
      const child = spawnSync("node", ["--input-type=module", "-e", script, module, target, owner.name, boundary], { timeout: 10_000 });
      expect(child.signal, child.stderr.toString()).toBe("SIGKILL");
      const before = identity(target);
      const complete = before.uid === owner.uid && before.gid === owner.uid && before.mode === owner.mode;
      if (complete) await owner.ensure(target);
      else await expect(owner.ensure(target)).rejects.toThrow("explicit recovery");
      expect(identity(target)).toEqual(before);
      evidence(dir, { boundary, signal: child.signal, complete, before, after: identity(target) });
    });
  }
}

test("the original directory helpers reproduce metadata changes on disposable symlink fixtures", async () => {
  const baselinePath = process.env.PI_DIRECTORY_BASELINE ?? "";
  if (!baselinePath.startsWith(`${root}/native/`)) throw new Error("Baseline helper is outside the lab");
  const baseline = await import(pathToFileURL(baselinePath).href);
  for (const owner of owners) {
    const dir = fixture(`baseline-${owner.name}`);
    const marker = mkdir(path.join(dir, "marker"), 0o500);
    fs.symlinkSync(marker, path.join(dir, "target"));
    const before = identity(marker);
    if (owner.name === "root") await expect(baseline.ensureRootDirectory(path.join(dir, "target"), 0o711)).rejects.toThrow();
    else await expect(baseline.ensureStorageDirectory(path.join(dir, "target"))).rejects.toThrow();
    const after = identity(marker);
    expect(after.inode).toBe(before.inode);
    expect(after.mode).toBe(owner.mode);
    expect(after.uid).toBe(owner.uid);
    expect(after).not.toEqual(before);
    evidence(dir, { diagnosticOnly: true, before, after });
  }
});

test("native store creation requires a root-controlled parent before any subvolume effect", async () => {
  const helper = process.env.PI_DIRECTORY_HELPER ?? "";
  const baselineHelper = process.env.PI_DIRECTORY_BASELINE_HELPER ?? "";
  if (![helper, baselineHelper].every(p => p.startsWith(`${root}/native/`))) throw new Error("Native helper is outside the lab");
  const uuid = process.env.PI_DIRECTORY_FILESYSTEM_UUID ?? "";
  expect(uuid).toMatch(/^[a-f0-9-]{36}$/u);
  const observations = [];
  for (const variant of ["root", "user", "writable", "symlink", "baseline-user"] as const) {
    const dir = fixture(`native-${variant}`);
    const parent = mkdir(path.join(dir, "parent"));
    if (variant === "user" || variant === "baseline-user") fs.chownSync(parent, 1000, 1000);
    if (variant === "writable") fs.chmodSync(parent, 0o777);
    const marker = mkdir(path.join(dir, "marker"), 0o500);
    const before = identity(marker);
    const store = path.join(parent, ".pi-workflow-store");
    if (variant === "symlink") fs.symlinkSync(marker, store);
    const fd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const binary = variant === "baseline-user" ? baselineHelper : helper;
      const result = spawnSync(binary, ["store", uuid, uuid], { stdio: ["ignore", "pipe", "pipe", fd], timeout: 10_000 });
      const expected = variant === "root" || variant === "baseline-user";
      expect(result.status, result.stderr.toString()).toBe(expected ? 0 : 1);
      if (variant === "user" || variant === "writable") expect(fs.existsSync(store)).toBe(false);
      expect(identity(marker)).toEqual(before);
      if (variant === "root") {
        expect(identity(store)).toMatchObject({ uid: 0, gid: 0, mode: 0o700 });
        const retry = spawnSync(binary, ["store", uuid, uuid], { stdio: ["ignore", "pipe", "pipe", fd], timeout: 10_000 });
        expect(retry.status).toBe(0);
        expect(JSON.parse(retry.stdout.toString()).created).toBe(false);
        fs.chmodSync(store, 0o711);
        const wrong = identity(store);
        const denied = spawnSync(binary, ["store", uuid, uuid], { stdio: ["ignore", "pipe", "pipe", fd], timeout: 10_000 });
        expect(denied.status).toBe(1);
        expect(identity(store)).toEqual(wrong);
      }
      observations.push({ variant, argv: ["store", uuid, uuid], parent: identity(parent),
        markerBefore: before, markerAfter: identity(marker), code: result.status, stdout: result.stdout.toString(),
        stderr: result.stderr.toString(), store: fs.existsSync(store) && variant !== "symlink" ? identity(store) : null });
    } finally { fs.closeSync(fd); }
  }
  fs.writeFileSync(path.join(root, "native-observations.json"), `${JSON.stringify(observations, null, 2)}\n`);
});
