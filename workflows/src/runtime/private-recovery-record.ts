import fs from "node:fs";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { publishTerminalEvidenceFile, publishTerminalEvidenceRecord, recoverTerminalEvidenceStaging } from "./terminal-evidence-files.js";
import { READ } from "./held.js";
const BUNDLE_BYTES = 32 * 1024 * 1024;

/** Caller holds root directory/intake custody and serializes recovery. Only
 * known root-authored records are read; delegated scratch is never parsed. */
export async function readPrivateRecoveryRecord<T>(
  directory: string, name: string, maximumBytes = 65536,
): Promise<T | undefined> {
  const target = `${directory}/${name}`;
  try { await recoverTerminalEvidenceStaging(target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  let file: fs.promises.FileHandle;
  try { file = await fs.promises.open(target, READ); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid || before.gid || before.nlink !== 1n
      || (before.mode & 0o7777n) !== 0o600n || before.size < 1n || before.size > BigInt(maximumBytes)) {
      throw new Error("Private recovery record changed custody or exceeds bound");
    }
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (BigInt(used) !== before.size || after.size !== before.size || after.ctimeNs !== before.ctimeNs
      || after.mtimeNs !== before.mtimeNs) throw new Error("Private recovery record changed during read");
    const source = bytes.subarray(0, used).toString("utf8"), value: unknown = JSON.parse(source);
    if (!value || typeof value !== "object" || Array.isArray(value) || `${stableJson(value)}\n` !== source) {
      throw new Error("Private recovery record is not canonical");
    }
    return value as T;
  } finally { await file.close(); }
}

export async function publishPrivateRecoveryBundle(directory: string, value: unknown, prefix: "recovery" | "semantic" = "recovery") {
  const content = Buffer.from(`${stableJson(value)}\n`);
  if (content.length > BUNDLE_BYTES) throw new Error("Private recovery bundle exceeds bound");
  await publishTerminalEvidenceFile({ target: `${directory}/${prefix}.json`, content,
    bytes: content.length, hash: sha256(content) });
  const marker = { format: "pi-workflow-private-recovery-complete",
    bytes: content.length, fileHash: sha256(content), bundleHash: stableHash(value) };
  await publishTerminalEvidenceRecord(directory, `${prefix}-complete.json`, marker);
  return marker.bundleHash;
}

export async function readPrivateRecoveryBundle<T>(directory: string, prefix: "recovery" | "semantic" = "recovery") {
  const marker = await readPrivateRecoveryRecord<{
    format: string; bytes: number; fileHash: string; bundleHash: string;
  }>(directory, `${prefix}-complete.json`);
  if (!marker) throw new Error("Private execution has no committed recovery bundle; reconciliation required");
  const value = await readPrivateRecoveryRecord<T>(directory, `${prefix}.json`, BUNDLE_BYTES);
  const content = Buffer.from(`${stableJson(value)}\n`);
  if (marker.format !== "pi-workflow-private-recovery-complete"
    || marker.bytes !== content.length || marker.fileHash !== sha256(content) || marker.bundleHash !== stableHash(value)) {
    throw new Error("Private recovery bundle changed its committed identity");
  }
  return { value: value!, hash: marker.bundleHash };
}

