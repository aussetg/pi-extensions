import fs from "node:fs";
import path from "node:path";
import { DIR, READ, fd } from "./held.js";
import { STORAGE_UID } from "./identities.js";


/** Open each component through its held parent; ordinary-writable ancestry is forbidden. */
export async function openRootDirectory(target: string, access: "read" | "search" = "read"): Promise<fs.promises.FileHandle> {
  if (path.resolve(target) !== target) throw new Error("Root directory path is not canonical");
  // Linux O_PATH permits an ordinary reader to traverse root-owned 0711
  // ancestry without granting directory listing or relaxing custody checks.
  const flags = access === "search"
    ? 0x200000 | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
    : DIR;
  let current = await fs.promises.open("/", flags);
  try {
    for (const component of target.split("/").filter(Boolean)) {
      const next = await fs.promises.open(path.join(fd(current), component), flags);
      await current.close();
      current = next;
      const status = await current.stat();
      if (status.uid !== 0 || status.gid !== 0 || (status.mode & 0o022) !== 0) {
        throw new Error("Directory ancestry is not root controlled");
      }
    }
    return current;
  } catch (error) {
    await current.close();
    throw error;
  }
}

type CreationStage = "created" | "opened" | "mode" | "owner" | "synced";
type CreationHook = (stage: CreationStage) => void;

export function ensureRootStoreDirectory(
  directory: string, mode: 0o700 | 0o711 | 0o755 = 0o700, onStage?: CreationHook,
): Promise<void> {
  if (![0o700, 0o711, 0o755].includes(mode)) {
    throw new Error("Unsupported privileged store directory mode");
  }
  return ensureDirectory(directory, 0, mode, onStage);
}

export function ensureStorageReceiptDirectory(directory: string, onStage?: CreationHook): Promise<void> {
  return ensureDirectory(directory, 1000, 0o700, onStage);
}

/**
 * Existing entries are verification-only. Only this call's newly created,
 * descriptor-held directory may receive metadata changes. An interrupted
 * creation with mismatching metadata is retained for explicit recovery, not
 * adopted as permission to change an arbitrary preexisting entry.
 */
async function ensureDirectory(
  directory: string, uid: 0 | typeof STORAGE_UID, mode: number, onStage?: CreationHook,
): Promise<void> {
  if (process.geteuid?.() !== 0) throw new Error("Privileged directory creation requires root");
  if (path.resolve(directory) !== directory || directory === "/") {
    throw new Error("Privileged directory path is not canonical");
  }
  const parent = await openRootDirectory(path.dirname(directory));
  const target = path.join(fd(parent), path.basename(directory));
  let handle: fs.promises.FileHandle | undefined;
  try {
    let created = true;
    await fs.promises.mkdir(target, { mode: 0o700 }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      created = false;
    });
    if (created) onStage?.("created");
    handle = await fs.promises.open(target, DIR);
    const before = await handle.stat();
    if (created) {
      if (before.uid !== 0 || before.gid !== 0 || (before.mode & 0o077) !== 0) {
        throw new Error("New privileged directory changed custody");
      }
      onStage?.("opened");
      await handle.chmod(mode);
      onStage?.("mode");
      if (uid === STORAGE_UID) await handle.chown(uid, uid);
      onStage?.("owner");
    }
    const status = await handle.stat();
    if (status.uid !== uid || status.gid !== uid || (status.mode & 0o7777) !== mode) {
      throw new Error(`Privileged directory requires explicit recovery: ${directory}`);
    }
    const published = await fs.promises.lstat(target);
    if (published.isSymbolicLink() || published.dev !== status.dev || published.ino !== status.ino) {
      throw new Error("Privileged directory name changed identity");
    }
    // Sync even an existing valid entry: a previous owner may have stopped
    // after metadata completion but before its durability acknowledgments.
    await handle.sync();
    await parent.sync();
    if (created) onStage?.("synced");
  } finally {
    await Promise.all([handle?.close(), parent.close()]);
  }
}

const retained = () => new Error("Root lifecycle state requires explicit reconciliation");

/** Read one small root-private JSON record, or undefined when it is absent. */
export async function readRootLifecycleRecord(base: string, name: string): Promise<unknown | undefined> {
  let h;
  try { h = await fs.promises.open(path.join(base, name), READ); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const st = await h.stat();
    if (!st.isFile() || st.uid !== 0 || st.gid !== 0 || st.nlink !== 1
      || (st.mode & 0o7777) !== 0o600 || st.size < 1 || st.size > 65536) throw retained();
    const value: unknown = JSON.parse(await h.readFile("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw retained();
    return value;
  } finally { await h.close(); }
}

/** Open one root-owned 0700 child directory without following links. */
export async function openRootLifecycleDirectory(base: string, name: string) {
  const h = await fs.promises.open(path.join(base, name), DIR);
  const st = await h.stat();
  if (st.uid !== 0 || st.gid !== 0 || (st.mode & 0o7777) !== 0o700) {
    await h.close(); throw retained();
  }
  return h;
}
