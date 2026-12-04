import fs from "node:fs";
import path from "node:path";
import type { MeasurementProfileSnapshot } from "./profiles.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { DIR, READ, fd } from "../runtime/held.js";
import { STORAGE_UID } from "../runtime/identities.js";


export function assertIndependentEvaluator(profile: MeasurementProfileSnapshot, writePaths: readonly string[]) {
  if (!profile.evaluator) throw new Error("Measurement requires an independent pinned evaluator bundle");
  for (const file of profile.evaluator.files) {
    if (writePaths.some(p => p === "." || p === file || file.startsWith(`${p}/`) || p.startsWith(`${file}/`))) {
      throw new Error(`Evaluator resource overlaps candidate write paths: ${file}`);
    }
  }
  if (profile.env && Object.keys(profile.env).some(k => /^(?:NODE_|LD_|DYLD_)/u.test(k))) {
    throw new Error("Pinned evaluator refuses runtime injection environment");
  }
  return profile.evaluator;
}

/** Copy only declared files from immutable Q through no-follow held ancestry.
 * No project module is imported in the root owner. Retained copies, not paths
 * in a mutable candidate, supply every evaluator sample. */
export async function copyEvaluatorBundle(
  source: fs.promises.FileHandle, target: fs.promises.FileHandle,
  bundle: NonNullable<MeasurementProfileSnapshot["evaluator"]>,
) {
  let total = 0;
  const files: { path: string; sha256: string; bytes: number }[] = [];
  for (const name of bundle.files) {
    const handles: fs.promises.FileHandle[] = [];
    let parent = source;
    try {
      for (const part of name.split("/").slice(0, -1)) {
        parent = await fs.promises.open(`${fd(parent)}/${part}`, DIR);
        handles.push(parent);
      }
      const input = await fs.promises.open(`${fd(parent)}/${path.posix.basename(name)}`, READ);
      handles.push(input);
      const before = await input.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.uid !== 1000n || before.gid !== 1000n
        || before.size > 8n * 1024n * 1024n || (before.mode & 0o7000n)) {
        throw new Error("Evaluator input is not a bounded storage-owned regular file");
      }
      total += Number(before.size);
      if (total > 32 * 1024 * 1024) throw new Error("Evaluator bundle exceeds byte bound");
      const bytes = Buffer.alloc(Number(before.size) + 1);
      let length = 0;
      while (length < bytes.length) {
        const result = await input.read(bytes, length, bytes.length - length, length);
        if (!result.bytesRead) break;
        length += result.bytesRead;
      }
      const after = await input.stat({ bigint: true });
      if (length !== Number(before.size) || after.size !== before.size
        || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
        throw new Error("Evaluator input changed during copy");
      }
      const output = `${fd(target)}/${name}`;
      await fs.promises.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
      const body = bytes.subarray(0, length);
      await fs.promises.writeFile(output, body, { flag: "wx", mode: 0o400 });
      await fs.promises.chown(output, STORAGE_UID, STORAGE_UID);
      const opened = await fs.promises.open(output, READ);
      try { await opened.sync(); } finally { await opened.close(); }
      files.push({ path: name, sha256: sha256(body), bytes: body.length });
    } finally { for (const handle of handles.reverse()) await handle.close(); }
  }
  // copyPrivateInputTree requires storage ownership on all directories.
  async function seal(directory: string) {
    for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) await seal(`${directory}/${entry.name}`);
    }
    await fs.promises.chown(directory, STORAGE_UID, STORAGE_UID);
    const opened = await fs.promises.open(directory, DIR);
    try { await opened.sync(); } finally { await opened.close(); }
  }
  await seal(`${fd(target)}/.`);
  return { entry: bundle.entry, files, hash: stableHash({ entry: bundle.entry, files }) };
}
