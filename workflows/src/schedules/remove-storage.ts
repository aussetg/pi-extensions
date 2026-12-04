import fs from "node:fs";
import path from "node:path";

/** Only detached, test/owner-authorized schedule garbage enters here.
 * Directory permission changes enable unlinking sealed capsules. File modes
 * stay unchanged, and links, mount crossings and foreign objects refuse.
 */
export async function removeScheduleStorage(root: string, afterRemove?: () => void | Promise<void>): Promise<void> {
  const initial = await fs.promises.lstat(root);
  const uid = process.geteuid?.();
  async function remove(file: string): Promise<void> {
    const stat = await fs.promises.lstat(file);
    if (stat.uid !== uid || stat.dev !== initial.dev || stat.isSymbolicLink()
      || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) {
      throw new Error(`Unsafe detached schedule storage ${file}`);
    }
    if (stat.isDirectory()) {
      await fs.promises.chmod(file, 0o700);
      for (const name of await fs.promises.readdir(file)) await remove(path.join(file, name));
      await fs.promises.rmdir(file);
    } else {
      await fs.promises.unlink(file);
    }
    await afterRemove?.();
  }
  await remove(root);
}
