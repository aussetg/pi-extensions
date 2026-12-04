import fs from "node:fs";
import { spawn } from "node:child_process";

const CONFLICT = 75;

/**
 * Takes an exclusive kernel flock on `handle`'s open file description. The
 * helper inherits that description; its exit does not release the lock, and
 * closing every duplicate does. Resolves false while another description
 * holds it: at once without `waitSeconds`, otherwise after that many seconds.
 */
export function flock(handle: fs.promises.FileHandle, waitSeconds?: number): Promise<boolean> {
  const wait = waitSeconds === undefined ? ["--nonblock"] : ["--timeout", String(waitSeconds)];
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn("/usr/bin/flock", ["--exclusive", ...wait, "--conflict-exit-code", String(CONFLICT), "3"], {
      stdio: ["ignore", "ignore", "ignore", handle.fd],
      timeout: 5_000 + (waitSeconds ?? 0) * 1_000,
      killSignal: "SIGKILL",
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve(true);
      else if (code === CONFLICT) resolve(false);
      else reject(new Error(`flock failed on descriptor ${handle.fd} (${code ?? signal})`));
    });
  });
}

/**
 * Keeps a kernel flock on this open file description until the body drains.
 * Never unlink the lock file: a replacement inode would split the lock domain.
 */
export async function withFileLock<T>(file: string, body: () => Promise<T>): Promise<T> {
  const handle = await fs.promises.open(file,
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid?.()
      || (stat.mode & 0o7777) !== 0o600) throw new Error(`Unsafe lock file ${file}`);
    if (!await flock(handle, 5)) throw new Error(`Could not acquire lock ${file} within 5 s`);
    return await body();
  } finally {
    await handle.close();
  }
}
