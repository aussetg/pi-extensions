import assert from "node:assert/strict";
import { constants } from "node:fs";
import {
  copyFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  cleanShellFullOutputFilePath,
  contextShellText,
} from "../src/rich-tools/shell-full-output.ts";

const BTRFS_SUPER_MAGIC = 0x9123683e;

test("clean full output leaves already-clean files untouched", async () => {
  const dir = await mkdtemp(path.join("/tmp", "pi-rich-tools-clean-"));
  const outputPath = path.join(dir, "output.log");
  const content = Buffer.concat([
    Buffer.from("plain output\n".repeat(10_000)),
    Buffer.from([0xff]),
  ]);

  try {
    await writeFile(outputPath, content);
    const before = await stat(outputPath);
    const result = await cleanShellFullOutputFilePath(outputPath);
    const after = await stat(outputPath);

    assert.equal(result, "unchanged");
    assert.equal(after.ino, before.ino);
    assert.deepEqual(await readFile(outputPath), content);
    assert.deepEqual(await readdir(dir), ["output.log"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("clean full output atomically rewrites dirty output without reflink support", async () => {
  const dir = await mkdtemp(path.join("/tmp", "pi-rich-tools-clean-"));
  const outputPath = path.join(dir, "output.log");
  const content = `${"plain prefix\n".repeat(10_000)}\u001b[31mred\u001b[0m\r\n`;

  try {
    await writeFile(outputPath, content);
    const result = await cleanShellFullOutputFilePath(outputPath);

    assert.equal(result, "rewrite");
    assert.equal(await readFile(outputPath, "utf8"), contextShellText(content));
    assert.deepEqual(await readdir(dir), ["output.log"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("overwritten progress frames are dropped, line endings are kept", () => {
  const bar = Array.from({ length: 200 }, (_, i) => `\rdownloading ${i + 1}%`).join("");
  for (const [input, expected] of [
    [`${bar}\nfinished\n`, "downloading 200%\nfinished\n"],
    ["one\r\ntwo\r\n", "one\ntwo\n"],
    ["50%\r100%\r\ndone", "100%\ndone"],
    ["50%\r\x1b[K100%\r\x1b[K", "100%"],
    ["\r\r\n", "\n"],
    ["plain\n", "plain\n"],
  ]) {
    assert.equal(contextShellText(input), expected);
  }
});

test("clean full output drops progress frames across read chunks", async () => {
  const dir = await mkdtemp(path.join("/tmp", "pi-rich-tools-clean-"));
  const outputPath = path.join(dir, "output.log");
  // Deterministic mix of plain lines, CRLF lines, long lines and progress bars around the 64 KiB reads.
  let seed = 7;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const bar = (frames) => Array.from({ length: frames }, (_, i) => `\r\x1b[K🚀 ${"=".repeat(random(60))}> ${i}`).join("");
  try {
    for (let round = 0; round < 40; round += 1) {
      const parts = Array.from({ length: 1 + random(12) }, () => [
        () => `${"plain é\n".repeat(random(4000))}`,
        () => `${"crlf line\r\n".repeat(random(4000))}`,
        () => `${"x".repeat(random(90_000))}\n`,
        () => `${bar(random(9000))}${random(2) ? "\r\n" : "\n"}`,
      ][random(4)]());
      const content = parts.join("") + (random(2) ? bar(3000) : "end");
      await writeFile(outputPath, content);
      await cleanShellFullOutputFilePath(outputPath);
      assert.ok(await readFile(outputPath, "utf8") === contextShellText(content), `round ${round}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("clean full output uses a Btrfs reflink for dirty output", async (t) => {
  const fs = await statfs(process.cwd());
  if (fs.type !== BTRFS_SUPER_MAGIC) {
    t.skip("working tree is not on Btrfs");
    return;
  }

  const dir = await mkdtemp(path.join(process.cwd(), ".shell-clean-test-"));
  const outputPath = path.join(dir, "output.log");
  const baselinePath = path.join(dir, "baseline.log");
  const prefix = `${"shared prefix 🚀\n".repeat(20_000)}`;
  const content = `${prefix}\u001b[32mgreen\u001b[0m\r\n`;

  try {
    await writeFile(outputPath, content);
    // Keep another reflink alive so the cleaned file's untouched prefix remains
    // observably shared rather than merely eligible for sharing.
    await copyFile(outputPath, baselinePath, constants.COPYFILE_FICLONE_FORCE);

    const result = await cleanShellFullOutputFilePath(outputPath);

    assert.equal(result, "reflink");
    assert.equal(await readFile(outputPath, "utf8"), `${prefix}green\n`);
    assert.equal(await readFile(baselinePath, "utf8"), content);
    assert.deepEqual((await readdir(dir)).sort(), ["baseline.log", "output.log"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
