import fs from "node:fs";
import { STORAGE_UID } from "./identities.js";

/** A directory for descriptor-relative walks. The last component is never a symlink. */
export const DIR = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
/** A file to read. The last component is never a symlink, and a FIFO cannot block the open. */
export const READ = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

/** Names the held object itself, wherever its pathname now points. */
export const fd = (handle: fs.promises.FileHandle) => `/proc/self/fd/${handle.fd}`;

/** Creates `parent/name` as a new 0700 directory for the storage user and
 * holds it in `handles`. An existing name is an error, never a reuse. */
export async function fresh(parent: fs.promises.FileHandle, name: string, handles: fs.promises.FileHandle[]) {
  await fs.promises.mkdir(`${fd(parent)}/${name}`, { mode: 0o700 });
  const directory = await fs.promises.open(`${fd(parent)}/${name}`, DIR);
  handles.push(directory);
  await directory.chown(STORAGE_UID, STORAGE_UID);
  await directory.sync();
  return directory;
}

/** Closes `handles` newest first and empties the list. Close failures join an
 * earlier `failure` instead of hiding it. */
export async function closeHandles(handles: fs.promises.FileHandle[], message: string, failure?: unknown) {
  const errors: unknown[] = [];
  for (const handle of handles.splice(0).reverse()) {
    try { await handle.close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError([...(failure === undefined ? [] : [failure]), ...errors], message);
}

/** Runs `work` with its own handle list and closes whatever it opened, so a
 * lane's descriptors live as long as the lane, not as long as the run. */
export async function withHandles<T>(message: string,
  work: (handles: fs.promises.FileHandle[]) => Promise<T>): Promise<T> {
  const handles: fs.promises.FileHandle[] = [];
  let failure: unknown;
  try { return await work(handles); }
  catch (error) { failure = error; throw error; }
  finally { await closeHandles(handles, message, failure); }
}
