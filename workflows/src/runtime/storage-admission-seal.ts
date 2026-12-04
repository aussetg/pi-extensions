import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { WorkflowRunDatabase } from "../persistence/run-database.js";
import { publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import { READ, fd } from "./held.js";


async function privateFile(file: string, maximum: number): Promise<fs.promises.FileHandle> {
  const handle = await fs.promises.open(file, READ);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.uid !== 0 || st.gid !== 0
      || (st.mode & 0o7777) !== 0o600 || st.size < 1 || st.size > maximum) {
      throw new Error("Storage admission seal: file changed custody");
    }
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

/** Closed, checkpointed SQLite only. No WAL may add unsealed authority. */
async function databaseAuthority(directory: string) {
  for (const suffix of ["-wal", "-shm"]) {
    try {
      await fs.promises.lstat(path.join(directory, `run.sqlite${suffix}`));
      throw new Error("Storage admission seal: database has sidecars");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const file = await privateFile(path.join(directory, "run.sqlite"), 256 * 1024 * 1024);
  try {
    const before = await file.stat({ bigint: true });
    const digest = crypto.createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let offset = 0;
    while (offset < Number(before.size)) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, Number(before.size) - offset), offset);
      if (!bytesRead) throw new Error("Storage admission seal: database changed while hashing");
      digest.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("Storage admission seal: database changed while hashing");
    }
    // A read-only WAL connection can leave newly created WAL/SHM behind.
    // This root-only inspection owns the staging lease and closes a writer
    // connection without changing the hashed image; SQLite retires its empty sidecars.
    const database = WorkflowRunDatabase.open(path.join(directory, "run.sqlite"));
    let authority: { runId: string; snapshotHash: string; projectBindingHash: string };
    try {
      database.validateIntegrity();
      const run = database.readRun();
      const binding = database.readProjectBinding();
      if (run.status !== "queued" || !binding || binding.runId !== run.runId
        || binding.bootstrapFormat !== "pi-workflow-btrfs-project") {
        throw new Error("Storage admission seal requires a queued ordinary run");
      }
      authority = { runId: run.runId, snapshotHash: run.workflow.snapshotHash, projectBindingHash: binding.bindingHash };
    } finally { database.close(); }
    const inspected = await file.stat({ bigint: true });
    if (before.size !== inspected.size || before.mtimeNs !== inspected.mtimeNs || before.ctimeNs !== inspected.ctimeNs) {
      throw new Error("Storage admission seal: database changed during inspection");
    }
    return { ...authority, databaseHash: `sha256:${digest.digest("hex")}` };
  } finally { await file.close(); }
}

/** Called only after successful physical admission, publication and release,
 * while the admission staging lease is still held. The sealed record marks the
 * admission complete: storage admission custody refuses to run again after it.
 */
export async function sealOrdinaryStorageAdmission(
  staging: fs.promises.FileHandle, runId: string, releaseHash: string,
): Promise<void> {
  if (process.geteuid?.() !== 0) throw new Error("Storage admission seal requires root");
  const authority = await databaseAuthority(fd(staging));
  if (authority.runId !== runId) throw new Error(`Storage admission seal for ${runId} found run ${authority.runId}`);
  await publishTerminalEvidenceRecord(fd(staging), "admitted.json", {
    format: "pi-workflow-coordinator-admission", ...authority, releaseHash,
  });
}
