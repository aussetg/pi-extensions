import fs from "node:fs";
import path from "node:path";

/** The installed Pi and pinned SDK differ in whether asynchronous lock names
 * resolve symlinks. Support one existing canonical store only, so both owners
 * necessarily contend on the same auth.json.lock. Never create a parallel
 * lock, repair the store, or follow a second spelling of its location. */
export async function assertSharedAuthStore(agentDir: string) {
  if (!path.isAbsolute(agentDir) || path.resolve(agentDir) !== agentDir
    || await fs.promises.realpath(agentDir) !== agentDir) {
    throw new Error("Authentication requires a canonical agent directory");
  }
  const file = path.join(agentDir, "auth.json");
  const stat = await fs.promises.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1
    || stat.uid !== process.geteuid?.() || (stat.mode & 0o077)
    || await fs.promises.realpath(file) !== file) {
    throw new Error("Authentication requires an existing private canonical store");
  }
}
