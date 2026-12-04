import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

export const sha256 = body => `sha256:${crypto.createHash("sha256").update(body).digest("hex")}`;

export async function command(program, args, options = {}) {
  await new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: "inherit", ...options });
    child.once("error", reject);
    child.once("close", (code, signal) => code === 0 ? resolve()
      : reject(new Error(`${program} failed (${signal ?? code})`)));
  });
}

// The parent holds the open description. Never unlink this lock inode.
export async function withReleaseLock(file, body) {
  const handle = await fs.promises.open(file,
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid()
      || (stat.mode & 0o7777) !== 0o600) throw new Error("Unsafe release lock");
    await command("/usr/bin/flock", ["--exclusive", "--timeout", "300", "3"], {
      stdio: ["ignore", "inherit", "inherit", handle.fd],
    });
    return await body();
  } finally { await handle.close(); }
}

// Copy bytes, never hardlink them. All build tools, source and dependencies
// subsequently resolve inside this one private input tree.
export async function snapshotBuildInputs(source, target) {
  for (const name of ["src", "native", "systemd", "scripts", "node_modules",
    "workflow-api.d.ts", "package.json", "package-lock.json"]) {
    await fs.promises.cp(path.join(source, name), path.join(target, name), {
      recursive: true, dereference: true, errorOnExist: true, force: false,
    });
    await makeReadOnly(path.join(target, name));
  }
}

async function makeReadOnly(file) {
  const stat = await fs.promises.lstat(file);
  if (stat.isDirectory()) {
    for (const name of await fs.promises.readdir(file)) await makeReadOnly(path.join(file, name));
    await fs.promises.chmod(file, 0o555);
  } else if (stat.isFile()) {
    await fs.promises.chmod(file, stat.mode & 0o111 ? 0o555 : 0o444);
  } else { throw new Error(`Unsafe build input: ${file}`); }
}

export async function removeOwnedBuildTree(root) {
  // Only a unique tree created by this caller; no scan for other builders.
  async function writable(file) {
    const stat = await fs.promises.lstat(file);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    await fs.promises.chmod(file, 0o700);
    for (const name of await fs.promises.readdir(file)) await writable(path.join(file, name));
  }
  await writable(root);
  await fs.promises.rm(root, { recursive: true });
}

export async function publishBuild(root, complete, releaseHash) {
  if (!/^sha256:[a-f0-9]{64}$/u.test(releaseHash)) throw new Error("Invalid build release hash");
  await syncTree(complete);
  const generations = path.join(root, ".workflow-builds");
  await fs.promises.mkdir(generations, { recursive: true, mode: 0o755 });
  const generation = await fs.promises.mkdtemp(path.join(generations, `${releaseHash.slice(7)}-`));
  await fs.promises.rename(complete, path.join(generation, "dist"));
  const pointer = path.join(generation, "pointer");
  await fs.promises.symlink(path.relative(root, path.join(generation, "dist")), pointer);
  await syncDirectory(generation);
  await syncDirectory(generations);
  const output = path.join(root, "dist");
  try {
    await fs.promises.lstat(output);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await fs.promises.rename(pointer, output);
    await syncDirectory(root);
    await syncDirectory(generation);
    return;
  }
  // Linux renameat2(RENAME_EXCHANGE): supports the first real-directory →
  // symlink transition too, without a missing-name or recursive deletion gap.
  // The old pointer/tree stays named in this generation; readers may retain it.
  await command("/usr/bin/mv", ["--exchange", "--no-copy", "-T", pointer, output]);
  await syncDirectory(root);
  await syncDirectory(generation);
}

async function syncDirectory(directory) {
  const handle = await fs.promises.open(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function syncTree(directory) {
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await syncTree(file);
    else if (entry.isFile()) {
      const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try { await handle.sync(); } finally { await handle.close(); }
    } else { throw new Error("Build publication contains an unsafe object"); }
  }
  await syncDirectory(directory);
}
