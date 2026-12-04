// Narrow guest-root experiment, never part of the ordinary test command.
// The caller creates a fresh Btrfs subvolume. Recovery results remain there;
// this driver neither deletes the subvolume nor installs any runtime authority.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  publishTerminalEvidenceFile,
  verifyTerminalEvidenceFile,
} from "../../src/runtime/terminal-evidence-files.ts";

const [root, childBoundary] = process.argv.slice(2);
assert.equal(process.geteuid(), 0, "This experiment requires isolated guest root");
assert.match(root, /^\/lab\/workspaces\/remediation-r02-evidence-[a-f0-9]{12}$/u);
const content = Buffer.from("Selected recovery bytes\0\xff", "utf8");
const hash = `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`;

if (childBoundary) {
  assert.ok(["written", "synced", "linked"].includes(childBoundary));
  await publishTerminalEvidenceFile({
    target: path.join(root, childBoundary, "selected.body"),
    content, bytes: content.length, hash,
    onStage: boundary => {
      // SIGKILL deliberately bypasses finally blocks. This is a process-crash
      // check on a mounted filesystem, not a power-loss or storage-failure test.
      if (boundary === childBoundary) process.kill(process.pid, "SIGKILL");
    },
  });
  throw new Error("Crash boundary was not reached");
}

assert.deepEqual(await fs.promises.readdir(root), []);
const results = [];
for (const boundary of ["written", "synced", "linked"]) {
  const directory = path.join(root, boundary);
  await fs.promises.mkdir(directory, { mode: 0o700 });
  await fs.promises.chmod(directory, 0o700);
  const target = path.join(directory, "selected.body");
  const child = spawnSync("/usr/bin/node", [
    "--experimental-strip-types", fileURLToPath(import.meta.url), root, boundary,
  ], { timeout: 10_000, encoding: "utf8" });
  assert.equal(child.signal, "SIGKILL", child.stderr);
  const before = await fs.promises.readdir(directory);
  const pending = before.filter(name => name.startsWith(".pending-"));
  assert.equal(pending.length, 1);
  assert.equal(fs.existsSync(target), boundary === "linked");
  if (boundary === "linked") {
    assert.deepEqual(await fs.promises.readFile(target), content);
    assert.equal((await fs.promises.stat(target)).nlink, 2);
  }
  await publishTerminalEvidenceFile({ target, content, bytes: content.length, hash });
  await verifyTerminalEvidenceFile(target, content.length, hash);
  const status = await fs.promises.stat(target);
  assert.deepEqual([status.uid, status.gid, status.mode & 0o7777, status.nlink], [0, 0, 0o600, 1]);
  assert.deepEqual(await fs.promises.readdir(directory), ["selected.body"]);
  results.push({ boundary, childSignal: child.signal, before, recoveredHash: hash, bytes: status.size });
}
console.log(JSON.stringify({
  productionAdmission: false, root, uid: process.geteuid(),
  scope: "actual root custody and process-crash recovery; no kernel broker or power-loss claim",
  results,
}, null, 2));
