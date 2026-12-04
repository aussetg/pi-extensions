import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { copyPrivateInputTree } from "../src/runtime/private-input-tree.js";

for (const variant of ["copy", "symlink", "hardlink", "fifo", "depth", "size", "existing"] as const) {
  test(`opaque incoming evidence: ${variant}`, async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-input-tree-"));
    const source = path.join(root, "source"), target = path.join(root, "target");
    await fs.promises.mkdir(source, { mode: 0o700 });
    await fs.promises.mkdir(target, { mode: 0o700 });
    await fs.promises.mkdir(path.join(source, "prior"));
    await fs.promises.writeFile(path.join(source, "prior/result.json"), '{"summary":"prior answer"}');
    if (variant === "symlink") await fs.promises.symlink("/etc/passwd", path.join(source, "foreign"));
    if (variant === "hardlink") await fs.promises.link(path.join(source, "prior/result.json"), path.join(source, "linked"));
    if (variant === "fifo") {
      const { execFileSync } = await import("node:child_process");
      execFileSync("mkfifo", [path.join(source, "fifo")]);
    }
    if (variant === "depth") await fs.promises.mkdir(path.join(source, ...Array(18).fill("nested")), { recursive: true });
    if (variant === "size") {
      const file = await fs.promises.open(path.join(source, "large"), "wx");
      try { await file.truncate(32 * 1024 * 1024 + 1); } finally { await file.close(); }
    }
    if (variant === "existing") await fs.promises.mkdir(path.join(target, "prior"));
    const from = await fs.promises.open(source, "r"), to = await fs.promises.open(target, "r");
    try {
      if (variant === "copy") {
        await copyPrivateInputTree(from, to);
        expect(await fs.promises.readFile(path.join(target, "prior/result.json"), "utf8")).toBe('{"summary":"prior answer"}');
        expect((await fs.promises.stat(path.join(target, "prior/result.json"))).mode & 0o777).toBe(0o400);
      } else await expect(copyPrivateInputTree(from, to)).rejects.toThrow();
    } finally {
      await from.close(); await to.close();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
}
