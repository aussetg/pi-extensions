import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { sha256 } from "./release-io.mjs";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAX_RELEASE_BYTES = 512 * 1024 * 1024;

// This program contains no candidate imports. setpriv drops supplementary
// groups as well as all root IDs before resolving any source pathname.
const READER = `
const fs = require("node:fs");
const file = process.argv[1], maximum = Number(process.argv[2]);
const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
const stat = fs.fstatSync(fd);
if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum) throw Error("Unsafe source file");
const buffer = Buffer.alloc(65536);
let bytes = 0, count;
while ((count = fs.readSync(fd, buffer)) > 0) {
  bytes += count;
  if (bytes > maximum) throw Error("Source exceeds bound");
  fs.writeSync(1, buffer.subarray(0, count));
}
fs.closeSync(fd);
`;

export async function readUnprivilegedReleaseFile(file, maximum) {
  return await new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/setpriv", [
      "--reuid=1000", "--regid=1000", "--clear-groups", "--no-new-privs",
      "/usr/bin/node", "-e", READER, file, String(maximum),
    ], {
      cwd: "/", env: { PATH: "/usr/bin", LANG: "C.UTF-8" },
      stdio: ["ignore", "pipe", "ignore"], timeout: 30_000, killSignal: "SIGKILL",
    });
    const chunks = [];
    let bytes = 0;
    child.stdout.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > maximum) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.once("error", reject);
    child.once("close", (code, signal) => code === 0 && bytes <= maximum
      ? resolve(Buffer.concat(chunks))
      : reject(new Error(`Unprivileged release read refused (${signal ?? code})`)));
  });
}

// expectedManifestHash must come from the operator's independent review,
// never from the candidate's self-reported releaseHash.
export async function stageApprovedRelease(source, staging, expectedManifestHash, read = readUnprivilegedReleaseFile) {
  if (!HASH.test(expectedManifestHash)) throw new Error("An approved manifest SHA-256 is required");
  const raw = await read(path.join(source, "release.json"), 4 * 1024 * 1024);
  if (sha256(raw) !== expectedManifestHash) throw new Error("Release manifest differs from operator approval");
  const manifest = JSON.parse(raw.toString("utf8"));
  if (manifest.format !== "pi-workflow-release" || manifest.formatVersion !== 2
    || manifest.productionAdmission !== false || !HASH.test(manifest.releaseHash)
    || !Array.isArray(manifest.files) || manifest.files.length < 1 || manifest.files.length > 2048) {
    throw new Error("Invalid approved release inventory");
  }
  const seen = new Set(["release.json"]);
  let bytes = raw.length;
  for (const entry of manifest.files) {
    if (typeof entry.path !== "string" || !entry.path || entry.path.includes("\\")
      || entry.path.includes("\0") || path.posix.isAbsolute(entry.path)
      || entry.path.split("/").some(part => !part || part === "." || part === "..")
      || seen.has(entry.path) || !HASH.test(entry.sha256)
      || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || entry.bytes > MAX_FILE_BYTES
      || ![0o444, 0o555, 0o600, 0o644, 0o755].includes(entry.mode)) {
      throw new Error("Unsafe approved release inventory entry");
    }
    seen.add(entry.path);
    bytes += entry.bytes;
    if (bytes > MAX_RELEASE_BYTES) throw new Error("Approved release exceeds bound");
  }
  // Check prefix collisions before creating any staged file.
  for (const name of seen) {
    let parent = path.posix.dirname(name);
    while (parent !== ".") {
      if (seen.has(parent)) throw new Error("Approved release has a file/directory collision");
      parent = path.posix.dirname(parent);
    }
  }
  const status = await fs.promises.lstat(staging);
  if (!status.isDirectory() || status.isSymbolicLink() || status.uid !== process.geteuid()
    || (status.mode & 0o7777) !== 0o700 || (await fs.promises.readdir(staging)).length) {
    throw new Error("Release staging must be a private empty owned directory");
  }
  for (const entry of manifest.files) {
    const body = await read(path.join(source, entry.path), entry.bytes);
    if (body.length !== entry.bytes || sha256(body) !== entry.sha256) {
      throw new Error(`Approved release content changed: ${entry.path}`);
    }
    const target = path.join(staging, entry.path);
    await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(target, body, { flag: "wx", mode: entry.mode });
    await fs.promises.chmod(target, entry.mode);
  }
  await fs.promises.writeFile(path.join(staging, "release.json"), raw, { flag: "wx", mode: 0o600 });
  return manifest;
}

export function assertOfflineReleaseReplacement(currentHash, nextHash, retainedHashes) {
  if (currentHash !== undefined && !HASH.test(currentHash)) throw new Error("Invalid current release binding");
  if (!HASH.test(nextHash) || retainedHashes.some(hash => !HASH.test(hash))) throw new Error("Invalid retained release binding");
  if (currentHash !== nextHash && retainedHashes.some(hash => hash !== nextHash)) {
    throw new Error("Resolve retained run authority before replacing the installed release");
  }
}
