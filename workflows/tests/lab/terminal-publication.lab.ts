import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { publishTerminalEvidenceFile, verifyTerminalEvidenceFile, type TerminalEvidenceVisibility } from "../../src/runtime/terminal-evidence-files.js";
import { sha256 } from "../../src/utils/hashes.js";
const { readOfflineWorkflowUnits, withOfflineAdmission } =
  await import(pathToFileURL(path.resolve("scripts/offline-authority.mjs")).href);

// Guest root only. Real SIGKILL, DAC, tmpfs ENOSPC, RLIMIT_FSIZE and manager
// observations; no workflow authority is created, adopted or retired.
const root = process.env.PI_PUBLICATION_LAB_ROOT!;
const child = path.join(process.env.PI_PUBLICATION_RUNTIME!, "test-native/tests/lab/terminal-publication-child.js");
const content = Buffer.alloc(2 * 1024 * 1024, 0x5a);
const stages = ["created", "chunk-written", "written", "owned", "mode-set", "synced", "linked", "directory-synced"];
const visibility: TerminalEvidenceVisibility[] = ["private", "source", "presentation"];
const custody = { private: [0, 0o600], source: [0, 0o644], presentation: [1000, 0o440] };
function requireRoot() { if (process.geteuid?.() !== 0 || !root) throw new Error("Isolated guest root required"); }

test.each(visibility.flatMap(v => stages.map(stage => [v, stage] as const)))(
  "fresh-process recovery after actual SIGKILL: %s / %s", async (v, stage) => {
    requireRoot();
    const directory = path.join(root, `${v}-${stage}`);
    await fs.promises.mkdir(directory, { mode: 0o700 });
    const target = path.join(directory, "record");
    const killed = spawnSync("/usr/bin/node", [child, target, v, stage], { encoding: "utf8", timeout: 15_000 });
    expect(killed.stdout).toBe(`${stage}\n`);
    expect(killed.signal, killed.stderr).toBe("SIGKILL");
    if (stage === "linked" || stage === "directory-synced") {
      expect(await fs.promises.readFile(target)).toEqual(content);
    } else expect(fs.existsSync(target)).toBe(false);
    const retry = spawnSync("/usr/bin/node", [child, target, v, "none"], { encoding: "utf8", timeout: 15_000 });
    expect(retry.status, retry.stderr).toBe(0);
    await verifyTerminalEvidenceFile(target, content.length, sha256(content), v);
    expect(await fs.promises.readdir(directory)).toEqual(["record"]);
    expect(await fs.promises.stat(target)).toMatchObject({ uid: 0, gid: custody[v][0], nlink: 1 });
    expect((await fs.promises.stat(target)).mode & 0o7777).toBe(custody[v][1]);
  },
);

test.each(visibility)("real tmpfs ENOSPC leaves no authoritative %s record and retries exactly", async v => {
  requireRoot();
  const directory = path.join(root, `${v}-enospc`);
  await fs.promises.mkdir(directory, { mode: 0o700 });
  const mount = spawnSync("/usr/bin/mount", ["-t", "tmpfs", "-o", "size=1M,mode=0700,nosuid,nodev,noexec", "tmpfs", directory], { encoding: "utf8" });
  expect(mount.status, mount.stderr).toBe(0);
  try {
    const target = path.join(directory, "record");
    const failed = spawnSync("/usr/bin/node", [child, target, v, "none"], { encoding: "utf8", timeout: 15_000 });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("ENOSPC");
    expect(await fs.promises.readdir(directory)).toEqual([]);
    const remount = spawnSync("/usr/bin/mount", ["-o", "remount,size=8M", directory], { encoding: "utf8" });
    expect(remount.status, remount.stderr).toBe(0);
    await publishTerminalEvidenceFile({ target, content, visibility: v, bytes: content.length, hash: sha256(content) });
    await verifyTerminalEvidenceFile(target, content.length, sha256(content), v);
  } finally {
    const unmount = spawnSync("/usr/bin/umount", [directory], { encoding: "utf8" });
    expect(unmount.status, unmount.stderr).toBe(0);
  }
});

test.each(visibility)("real file-size failure leaves no authoritative %s record", async v => {
  requireRoot();
  const directory = path.join(root, `${v}-file-limit`);
  await fs.promises.mkdir(directory, { mode: 0o700 });
  const target = path.join(directory, "record");
  const failed = spawnSync("/usr/bin/prlimit", ["--fsize=8192:8192", "--", "/usr/bin/node", child, target, v, "file-limit"],
    { encoding: "utf8", timeout: 15_000 });
  expect(failed.status, failed.stderr).toBe(1);
  expect(failed.stderr).toContain("EFBIG");
  expect(await fs.promises.readdir(directory)).toEqual([]);
  await publishTerminalEvidenceFile({ target, content, visibility: v, bytes: content.length, hash: sha256(content) });
  await verifyTerminalEvidenceFile(target, content.length, sha256(content), v);
});

test("actual existing user manager blocks offline replacement for a loaded schedule", async () => {
  requireRoot();
  const unit = `pi-workflow-schedule-publication-review-${process.pid}`;
  const execute = (program: string, args: string[]) => spawnSync(program, args, {
    encoding: "utf8", timeout: 15_000,
    env: { PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
  });
  const asUser = ["/usr/bin/setpriv", ["--reuid=1000", "--regid=1000", "--clear-groups", "--no-new-privs"]] as const;
  const launch = execute(asUser[0], [...asUser[1], "/usr/bin/systemd-run", "--user", "--unit", unit, "--on-active=1h", "/usr/bin/true"]);
  expect(launch.status, launch.stderr).toBe(0);
  try {
    await expect(readOfflineWorkflowUnits()).rejects.toThrow("loaded user workflow owner");
  } finally {
    // The hour-delayed service has never loaded. Stop its actual timer; a
    // multi-unit stop would fail merely because that unused service is absent.
    const stop = execute(asUser[0], [...asUser[1], "/usr/bin/systemctl", "--user", "stop", `${unit}.timer`]);
    expect(stop.status, stop.stderr).toBe(0);
  }
});

test("handled partial activation drains the actual already-started system service", async () => {
  requireRoot();
  const unit = `publication-review-activation-${process.pid}.service`;
  const command = (program: string, args: string[]) => {
    const result = spawnSync(program, args, { encoding: "utf8", timeout: 15_000 });
    if (result.status !== 0) throw new Error(result.stderr || `Command failed: ${result.status}`);
    return result.stdout;
  };
  let started = false;
  const failure = new Error("Injected second activation failure");
  const stop = async () => { if (started) command("/usr/bin/systemctl", ["stop", unit]); };
  await expect(withOfflineAdmission(async () => {
    command("/usr/bin/systemd-run", ["--unit", unit, "--property=Type=exec", "/usr/bin/sleep", "300"]);
    started = true;
    throw failure;
  }, stop)).rejects.toBe(failure);
  expect(command("/usr/bin/systemctl", ["show", unit, "--property=ActiveState", "--value"]).trim()).toBe("inactive");
});
