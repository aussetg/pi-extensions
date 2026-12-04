import type fs from "node:fs";
import { flock } from "../utils/file-lock.js";

/**
 * Lock this fresh open file description, not a pathname or a PID file.
 * Closing every duplicate releases the lock. In particular, a native worker
 * holding a transferred trees fd keeps the lease after its root caller dies.
 * Callers must not unlock explicitly or reopen the fd for physical effects.
 * `waitSeconds` turns a held lease into a bounded wait instead of a refusal.
 */
export async function lockDirectory(handle: fs.promises.FileHandle, options: { waitSeconds?: number } = {}): Promise<void> {
  if (!await tryLockDirectory(handle, options.waitSeconds)) throw new Error("Directory lease is already held");
}

/** Same lease, but a live holder is an answer rather than an error. */
export async function tryLockDirectory(handle: fs.promises.FileHandle, waitSeconds?: number): Promise<boolean> {
  if (process.geteuid?.() !== 0 || !(await handle.stat()).isDirectory()) {
    throw new Error("Directory lease requires root and a directory");
  }
  return flock(handle, waitSeconds);
}
