import fs from "node:fs";
import { STORAGE_UID } from "./identities.js";
import { READ, fd } from "./held.js";

/** One root-held allowance shared by commands and evaluator samples. Reserve
 * before issuance, refund only inspected unused bytes after native drain. */
export class PrivateCommandOutputBudget {
  private available: number;
  constructor(maximumBytes: number) {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1) throw new Error("Invalid private output budget");
    this.available = Math.min(maximumBytes, 64 * 1024 * 1024);
  }
  reserve(maximumBytes: number) {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > this.available) {
      throw new Error("Private command output allowance exhausted");
    }
    this.available -= maximumBytes;
    let consumed = false;
    return async (notes: fs.promises.FileHandle) => {
      if (consumed) throw new Error("Private command reservation is consumed");
      consumed = true;
      let used = 0;
      for (const name of ["stdout", "stderr"]) {
        const file = await fs.promises.open(`${fd(notes)}/${name}`, READ);
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== STORAGE_UID || stat.gid !== STORAGE_UID) {
            throw new Error("Private command output lost custody");
          }
          used += stat.size;
        } finally { await file.close(); }
      }
      if (used > maximumBytes) throw new Error("Private command exceeded its output reservation");
      this.available += maximumBytes - used;
      return { maximumBytes, usedBytes: used, remainingBytes: this.available };
    };
  }
}
