import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const BTRFS_SUPER_MAGIC = 0x9123683e;
// The walk needs STATX_SUBVOL, which tmpfs lacks; the package lives on Btrfs.
const fixtureParent = fileURLToPath(new URL("../node_modules/.cache/workflow-native-tests/", import.meta.url));
fs.mkdirSync(fixtureParent, { recursive: true });
const onBtrfs = fs.statfsSync(fixtureParent).type === BTRFS_SUPER_MAGIC;

it.skipIf(!onBtrfs)("immutable tree walk equals per-path state and honours exact exclusions", async () => {
  expect(process.geteuid?.()).not.toBe(0);
  const build = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-tree-walk-test-"));
  const binary = path.join(build, "immutable-tree-walk");
  const compile = spawnSync("gcc", [
    "-std=gnu11", "-g", "-O1", "-fsanitize=address,undefined,bounds", "-fno-sanitize-recover=all",
    "-fno-omit-frame-pointer", fileURLToPath(new URL("native/immutable-tree-walk.c", import.meta.url)),
    "-o", binary, "-lcrypto",
  ], { encoding: "utf8", timeout: 45_000, maxBuffer: 1024 * 1024 });
  expect(compile.status, compile.stderr).toBe(0);
  const result = spawnSync(binary, [fixtureParent], {
    encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024,
    env: { ...process.env, ASAN_OPTIONS: "detect_leaks=1:abort_on_error=1", UBSAN_OPTIONS: "halt_on_error=1:print_stacktrace=1" },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("cases passed");
  await fs.promises.rm(build, { recursive: true });
}, 60_000);
