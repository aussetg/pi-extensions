import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { BtrfsNativeHelper } from "../src/workspaces/btrfs-native.js";

// Real Btrfs and the built helper; skipped where either is missing.
const BTRFS_SUPER_MAGIC = 0x9123683e;
const parent = fileURLToPath(new URL("../node_modules/.cache/workflow-native-tests/", import.meta.url));
fs.mkdirSync(parent, { recursive: true });
const built = process.env.WORKFLOW_TEST_BTRFS_HELPER
  ?? fileURLToPath(new URL("../dist/native/workflow-btrfs-helper", import.meta.url));
const helperPath = fs.existsSync(built) ? fs.realpathSync(built) : built;
const available = fs.statfsSync(parent).type === BTRFS_SUPER_MAGIC && fs.existsSync(helperPath)
  && process.geteuid?.() !== 0;

const cleanup: string[] = [], roots: string[] = [];
afterEach(() => {
  for (const subvolume of cleanup.splice(0).reverse()) {
    try { execFileSync("btrfs", ["property", "set", subvolume, "ro", "false"], { stdio: "ignore" }); } catch { /* writable */ }
    try { execFileSync("btrfs", ["subvolume", "delete", subvolume], { stdio: "ignore" }); } catch { /* best effort */ }
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it.skipIf(!available)("imports entries created after its source descriptor was opened", async () => {
  // The private owner holds C's root from creation, the publisher then adds
  // top-level paths, and F is imported through that held descriptor. A dup of
  // it lists the directory as of open time on Btrfs, dropping the new paths.
  const root = fs.mkdtempSync(path.join(parent, "bootstrap-listing-"));
  roots.push(root);
  fs.chmodSync(root, 0o700);
  const source = path.join(root, "source");
  execFileSync("btrfs", ["subvolume", "create", source], { stdio: "ignore" });
  cleanup.push(source);
  fs.writeFileSync(path.join(source, "kept.txt"), "kept");
  const held = await fs.promises.open(source, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  const target = await fs.promises.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.readdirSync(`/proc/self/fd/${held.fd}`);
    fs.mkdirSync(path.join(source, "notes"));
    fs.writeFileSync(path.join(source, "notes/a.txt"), "alpha");
    fs.writeFileSync(path.join(source, "added.txt"), "added");
    const name = `obj_${"3".repeat(32)}`;
    const result = await new BtrfsNativeHelper({ helperPath }).bootstrap({ sourcePath: held, parentPath: target, name });
    cleanup.push(path.join(root, name));
    expect(result.readOnly).toBe(true);
    expect(fs.readFileSync(path.join(root, name, "notes/a.txt"), "utf8")).toBe("alpha");
    expect(fs.readFileSync(path.join(root, name, "added.txt"), "utf8")).toBe("added");
  } finally {
    await held.close();
    await target.close();
  }
}, 30_000);
