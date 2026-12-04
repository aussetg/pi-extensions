import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sha256, stableHash } from "../utils/hashes.js";

const execute = promisify(execFile);
const PACKAGES = "/var/lib/pacman/local";
/** The loader's search cache. A library that changes the `ldd` closure
 * without touching a linked file still rewrites this. */
const LOADER_CACHE = "/etc/ld.so.cache";

export type MeasurementRuntime = Awaited<ReturnType<typeof captureMeasurementRuntime>>;
type Inputs = Awaited<ReturnType<typeof runtimeInputs>>;

/** This host uses pacman. Bind its complete installed-package inventory plus
 * the actual Node executable and loaded ELF dependency bytes. Root-controlled
 * package updates invalidate a series, including between its samples. This
 * does not claim to freeze an administrator's concurrent change-and-restore. */
export async function captureMeasurementRuntime(packageRoot = PACKAGES) {
  return await hashInputs(await runtimeInputs(packageRoot));
}

/** Run-scoped identity: the first check captures it, every later check
 * refuses a change. Bytes are re-hashed only when a stat in the stamp moved;
 * ctime cannot be set from userspace, so an unchanged stamp means unchanged
 * bytes. A check stats each input instead of hashing the package database. */
export function measurementRuntimeIdentity(packageRoot = PACKAGES) {
  let held: { identity: MeasurementRuntime; inputs: Inputs; stamp: string | undefined } | undefined;
  return {
    async check(): Promise<MeasurementRuntime> {
      if (held?.stamp !== undefined && held.stamp === await stamp(packageRoot, held.inputs)) return held.identity;
      const inputs = await runtimeInputs(packageRoot);
      // Stamp before hashing: a change during the hash moves the next stamp.
      const before = await stamp(packageRoot, inputs);
      const identity = await hashInputs(inputs);
      if (held && identity.hash !== held.identity.hash) {
        throw new Error("Private evaluator runtime changed during experiment series");
      }
      held = { identity: held?.identity ?? identity, inputs, stamp: before };
      return held.identity;
    },
  };
}

async function runtimeInputs(packageRoot: string) {
  const { stdout } = await execute("/usr/bin/ldd", ["/usr/bin/node"], {
    env: { PATH: "/usr/bin", LANG: "C" }, timeout: 5000, maxBuffer: 64 * 1024,
  });
  if (/not found/u.test(stdout)) throw new Error("Evaluator runtime dependency is missing");
  const libraries = [...stdout.matchAll(/(?:=>\s+|^\s*)(\/\S+)\s+\(0x[a-f0-9]+\)/gmu)].map(m => m[1]!);
  if (!libraries.length || libraries.length > 128) throw new Error("Evaluator runtime dependency closure refused");
  const linked = [...new Set(["/usr/bin/node", ...libraries])].sort();
  const runtime: string[] = [];
  for (const file of linked) {
    const resolved = await fs.promises.realpath(file);
    if (!resolved.startsWith("/usr/")) throw new Error("Evaluator runtime dependency escaped /usr");
    runtime.push(resolved);
  }
  const packages: { name: string; file: string }[] = [];
  const names = (await fs.promises.readdir(packageRoot)).sort();
  if (names.length > 16384) throw new Error("Evaluator package inventory exceeds bound");
  for (const name of names) {
    const entry = path.join(packageRoot, name);
    const stat = await fs.promises.lstat(entry);
    // Top-level regular files (ALPM_DB_VERSION, CachyOS's CACHY_UPDATE_NOTICE)
    // are database metadata: bind their bytes, do not refuse them.
    const items = stat.isFile() ? [""] : stat.isDirectory() ? ["desc", "files", "mtree"] : null;
    if (!items) throw new Error(`Evaluator package inventory entry ${name} is not a file or directory`);
    for (const item of items) packages.push({ name: item ? `${name}/${item}` : name, file: path.join(entry, item) });
  }
  return { linked, runtime, packages };
}

async function hashInputs(inputs: Inputs) {
  const runtime = [];
  for (const file of inputs.runtime) runtime.push({ path: file, sha256: sha256(await fs.promises.readFile(file)) });
  const packages = [];
  for (const { name, file } of inputs.packages) {
    const bytes = await fs.promises.readFile(file);
    if (bytes.length > 64 * 1024 * 1024) throw new Error("Evaluator package metadata exceeds bound");
    packages.push({ path: name, sha256: sha256(bytes) });
  }
  const data = { runtime, packagesHash: stableHash(packages) };
  return { ...data, hash: stableHash(data) };
}

/** Identity of every input inode, plus the package directory (entries added
 * or removed) and the loader cache. Undefined when any of them is missing. */
async function stamp(packageRoot: string, inputs: Inputs): Promise<string | undefined> {
  const files = [packageRoot, LOADER_CACHE, ...inputs.linked, ...inputs.runtime, ...inputs.packages.map(p => p.file)];
  try {
    const stats = await Promise.all(files.map(file => fs.promises.stat(file, { bigint: true })));
    return stableHash(stats.map((s, i) => [files[i], `${s.dev}:${s.ino}`, `${s.size}`, `${s.mtimeNs}`, `${s.ctimeNs}`]));
  } catch { return undefined; }
}
