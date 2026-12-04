import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sha256 } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { STORAGE_UID } from "./identities.js";
import { READ } from "./held.js";

const STAGING = /^\.pending-[a-f0-9]{16}-[a-f0-9-]{36}$/u;
export type TerminalEvidenceVisibility = "private" | "source" | "presentation";
const CUSTODY = {
  private: { gid: 0, mode: 0o600 },
  source: { gid: 0, mode: 0o644 },
  presentation: { gid: STORAGE_UID, mode: 0o440 },
} as const;
export type TerminalEvidenceStage = "created" | "chunk-written" | "written" | "owned" | "mode-set" | "synced" | "linked" | "directory-synced";

/** Canonical root-private lifecycle record, using the same durable publisher as bodies. */
export async function publishTerminalEvidenceRecord(
  directory: string, name: string, value: unknown,
): Promise<void> {
  const content = Buffer.from(`${stableJson(value)}\n`);
  if (content.length > 65_536) throw new Error("Lifecycle record exceeds its byte bound");
  await publishTerminalEvidenceFile({
    target: path.join(directory, name), content,
    bytes: content.length, hash: sha256(content),
  });
}

function stagingPrefix(target: string): string {
  return `.pending-${crypto.createHash("sha256")
    .update(path.basename(target)).digest("hex").slice(0, 16)}-`;
}

/** Presentation directories are searchable, not listable, by their reader.
 * One fixed staging name lets that reader authenticate the two-link window. */
export function terminalPresentationStagingPath(target: string): string {
  return path.join(path.dirname(target), `${stagingPrefix(target)}00000000-0000-4000-8000-000000000000`);
}

/** Only root-owned, unpublished cleanup staging may be reclaimed. */
export async function recoverTerminalEvidenceStaging(
  target: string, visibility: TerminalEvidenceVisibility = "private",
): Promise<void> {
  const directory = path.dirname(target);
  const prefix = stagingPrefix(target);
  let names: string[];
  try { names = await fs.promises.readdir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const pending = names.filter(name => name.startsWith(prefix) && STAGING.test(name));
  for (const name of pending) {
    const target = path.join(directory, name);
    let status: fs.Stats;
    try { status = await fs.promises.lstat(target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const custody = CUSTODY[visibility];
    const privateStage = status.gid === 0 && (status.mode & 0o7777) === 0o600;
    const ownedStage = status.gid === custody.gid && (status.mode & 0o7777) === 0o600;
    const completeStage = status.gid === custody.gid && (status.mode & 0o7777) === custody.mode;
    if (!status.isFile() || status.isSymbolicLink()
      || status.uid !== 0 || (!privateStage && !ownedStage && !completeStage) || status.nlink > 2) {
      throw new Error("Terminal evidence staging changed custody");
    }
    await fs.promises.unlink(target).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
  if (pending.length) await syncDirectory(directory);
}

export async function verifyTerminalEvidenceFile(
  target: string, bytes: number, hash: string, visibility: TerminalEvidenceVisibility = "private",
): Promise<void> {
  const file = await fs.promises.open(target, READ);
  try {
    const custody = CUSTODY[visibility];
    const status = await file.stat();
    if (!status.isFile() || status.uid !== 0 || status.gid !== custody.gid
      || status.nlink !== 1 || (status.mode & 0o7777) !== custody.mode
      || status.size !== bytes) {
      throw new Error("Terminal evidence file changed custody or size");
    }
    const digest = crypto.createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > bytes) throw new Error("Terminal evidence file grew");
      digest.update(buffer.subarray(0, bytesRead));
    }
    if (total !== bytes || `sha256:${digest.digest("hex")}` !== hash) {
      throw new Error("Terminal evidence file changed content");
    }
  } finally { await file.close(); }
}

/**
 * Caller owns the root-only evidence directory and serializes cleanup.
 * The final name is linked only after complete bytes have been synced.
 * Recovery removes the pending name after a crash between link and unlink.
 */
export async function publishTerminalEvidenceFile(input: {
  target: string;
  bytes: number;
  hash: string;
  content: Buffer | AsyncIterable<Uint8Array>;
  visibility?: TerminalEvidenceVisibility;
  onStage?: (stage: TerminalEvidenceStage) => void;
}): Promise<void> {
  // Reject malformed expectations before creating even an unpublished file.
  // The caller supplies stricter per-record and per-body resource bounds.
  if (!Number.isSafeInteger(input.bytes) || input.bytes < 0
    || !/^sha256:[a-f0-9]{64}$/u.test(input.hash)) {
    throw new TypeError("Terminal evidence has invalid size or digest");
  }
  const visibility = input.visibility ?? "private";
  const custody = CUSTODY[visibility];
  if (!custody) throw new TypeError("Terminal evidence has invalid visibility");
  const directory = path.dirname(input.target);
  await recoverTerminalEvidenceStaging(input.target, visibility);
  try {
    await fs.promises.lstat(input.target);
    await verifyTerminalEvidenceFile(input.target, input.bytes, input.hash, visibility);
    await syncDirectory(directory);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = visibility === "presentation" ? terminalPresentationStagingPath(input.target)
    : path.join(directory, `${stagingPrefix(input.target)}${crypto.randomUUID()}`);
  const handle = await fs.promises.open(temporary, "wx", 0o600);
  try {
    input.onStage?.("created");
    const digest = crypto.createHash("sha256");
    let total = 0;
    const chunks = Buffer.isBuffer(input.content) ? [input.content] : input.content;
    for await (const chunk of chunks) {
      total += chunk.byteLength;
      if (total > input.bytes) throw new Error("Terminal evidence source exceeds its bound");
      digest.update(chunk);
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
        if (!bytesWritten) throw new Error("Terminal evidence write made no progress");
        offset += bytesWritten;
        input.onStage?.("chunk-written");
      }
    }
    if (total !== input.bytes || `sha256:${digest.digest("hex")}` !== input.hash) {
      throw new Error("Terminal evidence source changed content");
    }
    input.onStage?.("written");
    if (custody.gid !== 0) await handle.chown(0, custody.gid);
    input.onStage?.("owned");
    if (custody.mode !== 0o600) await handle.chmod(custody.mode);
    input.onStage?.("mode-set");
    await handle.sync();
    input.onStage?.("synced");
    try { await fs.promises.link(temporary, input.target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await verifyTerminalEvidenceFile(input.target, input.bytes, input.hash, visibility);
    }
    input.onStage?.("linked");
  } finally {
    await handle.close();
    await fs.promises.unlink(temporary).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
  await syncDirectory(directory);
  input.onStage?.("directory-synced");
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}
