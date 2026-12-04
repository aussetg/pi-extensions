import fs from "node:fs";
import { DIR, READ, fd } from "./held.js";
import { STORAGE_UID } from "./identities.js";


/** Opaque, bounded copying while the SDK tree is frozen. No file is parsed.
 * Neither names nor content confer mount, checkpoint or execution authority. */
export async function copyPrivateInputTree(source: fs.promises.FileHandle, target: fs.promises.FileHandle) {
  let entries = 0, total = 0;
  async function copy(from: fs.promises.FileHandle, to: fs.promises.FileHandle, depth: number): Promise<void> {
    if (depth > 16) throw new Error("Private incoming evidence exceeds depth bound");
    const directory = await from.stat();
    if (directory.uid !== STORAGE_UID || directory.gid !== STORAGE_UID) throw new Error("Private incoming directory changed custody");
    const listing = await fs.promises.opendir(`${fd(from)}/.`);
    for await (const entry of listing) {
      if (++entries > 4096) throw new Error("Private incoming evidence exceeds entry bound");
      if (!entry.isFile() && !entry.isDirectory()) throw new Error("Private incoming evidence has an unsupported entry");
      const name = entry.name;
      const input = await fs.promises.open(`${fd(from)}/${name}`, entry.isDirectory() ? DIR : READ);
      try {
        const before = await input.stat({ bigint: true });
        if (before.uid !== 1000n || before.gid !== 1000n) throw new Error("Private incoming file changed custody");
        if (before.isDirectory() && entry.isDirectory()) {
          await fs.promises.mkdir(`${fd(to)}/${name}`, { mode: 0o700 });
          const child = await fs.promises.open(`${fd(to)}/${name}`, DIR);
          try {
            await child.chown(STORAGE_UID, STORAGE_UID);
            await copy(input, child, depth + 1);
          } finally { await child.close(); }
        } else {
          if (!before.isFile() || !entry.isFile() || before.nlink !== 1n || before.size > 32n * 1024n * 1024n) {
            throw new Error("Private incoming evidence is not a bounded single-link file");
          }
          total += Number(before.size);
          if (total > 64 * 1024 * 1024) throw new Error("Private incoming evidence exceeds byte bound");
          const bytes = Buffer.alloc(Number(before.size) + 1);
          let length = 0;
          while (length < bytes.length) {
            const read = await input.read(bytes, length, bytes.length - length, length);
            if (!read.bytesRead) break;
            length += read.bytesRead;
          }
          const after = await input.stat({ bigint: true });
          if (length !== Number(before.size) || after.size !== before.size
            || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
            throw new Error("Private incoming evidence changed during copy");
          }
          const output = await fs.promises.open(`${fd(to)}/${name}`, "wx", 0o400);
          try {
            await output.writeFile(bytes.subarray(0, length));
            await output.chown(STORAGE_UID, STORAGE_UID);
            await output.sync();
          } finally { await output.close(); }
        }
      } finally { await input.close(); }
    }
    await to.sync();
  }
  await copy(source, target, 0);
}
