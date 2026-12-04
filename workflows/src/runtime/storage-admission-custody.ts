import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PreparedWorkflowPrivilegedStorageRun } from "./privileged-run-binding.js";
import { stableJson } from "../utils/stable-json.js";
import { publishTerminalEvidenceFile } from "./terminal-evidence-files.js";
import { sha256 } from "../utils/hashes.js";
import { assertExactWorkflowRunId } from "./privileged-launch-contract.js";
import { openRootDirectory } from "./root-directory-custody.js";
import { lockDirectory } from "./directory-lease.js";
import { DIR, READ, fd } from "./held.js";
import { STORAGE_UID } from "./identities.js";

const MAXIMUM_DATABASE_BYTES = 256 * 1024 * 1024;

export interface StoragePathIdentity {
  device: number;
  inode: number;
}

export function storagePathIdentity(status: fs.Stats): StoragePathIdentity {
  return { device: status.dev, inode: status.ino };
}

function sameIdentity(status: fs.Stats, identity: StoragePathIdentity): boolean {
  return status.dev === identity.device && status.ino === identity.inode;
}

/** Copy only the held file. A bounded, unchanged input is required. */
export async function copyStorageDatabase(
  source: fs.promises.FileHandle,
  destination: fs.promises.FileHandle,
): Promise<void> {
  const before = await source.stat({ bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size < 1n
    || before.size > BigInt(MAXIMUM_DATABASE_BYTES)) {
    throw new Error("Storage admission database has unsafe type or size");
  }
  const buffer = Buffer.alloc(64 * 1024);
  let position = 0;
  while (position < Number(before.size)) {
    const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, Number(before.size) - position), position);
    if (!bytesRead) throw new Error("Storage admission database changed while copying");
    let written = 0;
    while (written < bytesRead) {
      const result = await destination.write(buffer, written, bytesRead - written, position + written);
      if (!result.bytesWritten) throw new Error("Storage admission copy made no progress");
      written += result.bytesWritten;
    }
    position += bytesRead;
  }
  const after = await source.stat({ bigint: true });
  if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error("Storage admission database changed while copying");
  }
  await destination.sync();
}

/**
 * One root broker owns ordinary storage admission. The private database is
 * retained on failure because it may contain physical-operation intents.
 * A kernel lease serializes this private database and handoff across processes.
 * Physical children separately retain the trees lease, not this staging fd.
 */
export async function withStorageAdmissionCustody(
  prepared: PreparedWorkflowPrivilegedStorageRun,
  operation: (databasePath: string, staging: fs.promises.FileHandle) => Promise<void>,
  onStage?: (stage: "intent" | "claimed" | "imported" | "operated" | "output-synced" | "published" | "released") => void,
  afterRelease?: (staging: fs.promises.FileHandle) => Promise<void>,
): Promise<void> {
  if (process.geteuid?.() !== 0) throw new Error("Storage admission custody requires root");
  assertExactWorkflowRunId(prepared.run.runId);
  const directory = prepared.directoryHandle;
  const source = prepared.databaseHandle;
  let staging: fs.promises.FileHandle | undefined;
  let claimed = false;
  let originalMode = 0;
  let operationError: unknown;
  let completed = false;
  try {
    const status = await directory.stat();
    if (!sameIdentity(status, prepared.directoryIdentity)) {
      throw new Error("Storage admission run directory changed identity");
    }
    const base = fd(directory);
    const databaseStatus = await source.stat();
    if (!databaseStatus.isFile() || databaseStatus.nlink !== 1
      || !sameIdentity(databaseStatus, prepared.databaseIdentity)) {
      throw new Error("Storage admission input database changed identity");
    }
    const parent = await openRootDirectory(prepared.policy.bindingRoot);
    const name = `${prepared.run.runId}.storage-admission`;
    try {
      await fs.promises.mkdir(path.join(fd(parent), name), { mode: 0o700 }).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
      staging = await fs.promises.open(path.join(fd(parent), name), DIR);
      const custody = await staging.stat();
      if (custody.uid !== 0 || custody.gid !== 0 || (custody.mode & 0o7777) !== 0o700) {
        throw new Error("Storage admission staging changed custody");
      }
      await parent.sync();
    } finally { await parent.close(); }

    await lockDirectory(staging);
    const stage = fd(staging);
    for (const name of ["admitted.json", "coordinator"]) {
      try {
        await fs.promises.lstat(path.join(stage, name));
        throw new Error("Completed storage admission requires lifecycle ownership");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const intentPath = path.join(stage, "custody.json");
    let intent: { directoryIdentity: StoragePathIdentity; mode: number; runId: string; runDirectory: string; snapshotHash: string; projectBindingHash: string };
    try {
      const file = await fs.promises.open(intentPath, READ);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.uid !== 0 || stat.gid !== 0 || stat.nlink !== 1
          || (stat.mode & 0o7777) !== 0o600 || stat.size > 16 * 1024) {
          throw new Error("Storage admission intent changed custody");
        }
        intent = JSON.parse(await file.readFile("utf8"));
      } finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (status.uid !== STORAGE_UID || status.gid !== STORAGE_UID) {
        throw new Error("Initial storage admission requires a storage-owned run directory");
      }
      intent = {
        directoryIdentity: prepared.directoryIdentity, mode: status.mode & 0o7777,
        runId: prepared.run.runId, runDirectory: prepared.runDirectory,
        snapshotHash: prepared.run.workflow.snapshotHash, projectBindingHash: prepared.projectBinding.bindingHash,
      };
      const bytes = Buffer.from(`${stableJson(intent)}\n`);
      await publishTerminalEvidenceFile({ target: intentPath, bytes: bytes.length, hash: sha256(bytes), content: bytes });
    }
    if (stableJson(intent.directoryIdentity) !== stableJson(prepared.directoryIdentity)
      || intent.runId !== prepared.run.runId || intent.runDirectory !== prepared.runDirectory
      || intent.snapshotHash !== prepared.run.workflow.snapshotHash
      || intent.projectBindingHash !== prepared.projectBinding.bindingHash
      || !Number.isInteger(intent.mode) || intent.mode < 0 || (intent.mode & ~0o770) !== 0
      || !((status.uid === STORAGE_UID && status.gid === STORAGE_UID) || (status.uid === 0 && status.gid === 0))) {
      throw new Error("Storage admission intent changed authority");
    }
    originalMode = intent.mode;
    onStage?.("intent");
    await directory.chown(0, 0);
    claimed = true;
    await directory.chmod(0o700);
    await directory.sync();
    onStage?.("claimed");

    async function assertCurrent() {
      const current = await fs.promises.lstat(prepared.runDirectory);
      const file = await fs.promises.lstat(path.join(base, "run.sqlite"));
      if (!sameIdentity(current, prepared.directoryIdentity) || current.isSymbolicLink()
        || await fs.promises.realpath(prepared.runDirectory) !== prepared.runDirectory
        || !sameIdentity(file, prepared.databaseIdentity) || file.isSymbolicLink()) {
        throw new Error("Storage admission destination changed identity");
      }
    }
    await assertCurrent();
    const workPath = path.join(stage, "run.sqlite");
    try {
      const work = await fs.promises.open(workPath, READ);
      try {
        const stat = await work.stat();
        if (!stat.isFile() || stat.uid !== 0 || stat.gid !== 0 || stat.nlink !== 1
          || (stat.mode & 0o7777) !== 0o600) throw new Error("Admission database changed custody");
      } finally { await work.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const temporary = path.join(stage, `input-${crypto.randomUUID()}.sqlite`);
      const copy = await fs.promises.open(temporary, "wx", 0o600);
      try {
        const validated = await fs.promises.open(prepared.validationDatabasePath, READ);
        try {
          const stat = await validated.stat();
          if (stat.uid !== 0 || stat.gid !== 0 || (stat.mode & 0o7777) !== 0o600) {
            throw new Error("Validated admission input changed custody");
          }
          await copyStorageDatabase(validated, copy);
        } finally { await validated.close(); }
        await fs.promises.rename(temporary, workPath);
        await staging.sync();
      } finally {
        await copy.close();
        await fs.promises.unlink(temporary).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      }
    }
    onStage?.("imported");
    await operation(workPath, staging);
    onStage?.("operated");
    await assertCurrent();
    const temporary = path.join(base, `.storage-admission-${crypto.randomUUID()}.sqlite`);
    const output = await fs.promises.open(temporary, "wx", 0o600);
    try {
      const work = await fs.promises.open(workPath, READ);
      try { await copyStorageDatabase(work, output); } finally { await work.close(); }
      // Ownership is granted only to this newly created output inode, before
      // it becomes visible. The imported file is never chowned or chmodded.
      await output.chown(STORAGE_UID, STORAGE_UID);
      await output.chmod(0o600);
      await output.sync();
      onStage?.("output-synced");
      // Do not associate an old input's WAL/SHM with the new output inode.
      for (const suffix of ["-wal", "-shm"]) {
        await fs.promises.unlink(path.join(base, `run.sqlite${suffix}`)).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      }
      await fs.promises.rename(temporary, path.join(base, "run.sqlite"));
      await directory.sync();
      onStage?.("published");
      completed = true;
    } finally {
      await output.close();
      await fs.promises.unlink(temporary).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
    }
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    try {
      if (claimed) {
        await directory.chmod(originalMode);
        await directory.chown(STORAGE_UID, STORAGE_UID);
        await directory.sync();
        onStage?.("released");
        if (completed && operationError === undefined && staging) await afterRelease?.(staging);
      }
    } catch (error) {
      if (operationError !== undefined) {
        throw new AggregateError([operationError, error],
          "Storage admission failed and directory custody could not be restored",
          { cause: operationError });
      }
      throw error;
    } finally {
      await staging?.close();
    }
  }
}
