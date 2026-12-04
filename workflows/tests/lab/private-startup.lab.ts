import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { expect, test } from "vitest";
import { BtrfsNativeHelper } from "../../src/workspaces/btrfs-native.js";
import { launchWorkflowPrivilegedProposalCoordinator } from "../../src/runtime/privileged-launcher.js";
import { inspectPrivilegedCoordinatorSystemUnit } from "../../src/runtime/privileged-launch-client.js";
import { proposalCoordinatorUnitName } from "../../src/runtime/coordinator-identity.js";

const root = process.env.PI_STARTUP_LAB_ROOT!;
const source = process.env.PI_SEMANTIC_RUNTIME!;
const release = process.env.PI_PRIVATE_RELEASE!;
if (process.geteuid?.() !== 0 || !/^\/lab\/startup-capture-[a-f0-9]{12}\/cases$/u.test(root)) {
  throw new Error("Startup tests require the isolated guest root");
}
const command = (program: string, args: string[], descriptors: number[] = []) => {
  const result = spawnSync(program, args, {
    encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe", ...descriptors],
  });
  if (result.status !== 0) throw new Error(`${program}: ${result.status}: ${result.stderr} ${result.stdout}`);
  return result.stdout;
};
const helper = new BtrfsNativeHelper({ helperPath: path.join(release, "native/workflow-btrfs-helper") });
const runId = () => `flow_${crypto.randomBytes(16).toString("hex")}`;
async function dependencyTree(project: string, groups: number) {
  const bytes = crypto.randomBytes(4096);
  for (let group = 0; group < groups; group++) {
    const directory = path.join(project, "node_modules", `package-${group}`);
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    for (let file = 0; file < 256; file++) {
      await fs.promises.writeFile(path.join(directory, `file-${file}.js`), bytes, { mode: 0o600 });
    }
  }
  command("/usr/bin/chown", ["-R", "1000:1000", project]);
}

test("large imports use one durable tree commit, not one sync per dependency", async () => {
  const base = path.join(root, "import");
  await fs.promises.mkdir(base, { mode: 0o700 });
  const project = path.join(base, "source");
  await dependencyTree(project, 4); // 1024 files; keep the old per-file-sync baseline bounded.
  await helper.sync(project);
  const observations = [];
  for (const [label, program] of [
    ["before", process.env.PI_STARTUP_BASELINE_HELPER!],
    ["after", helper.helperPath],
  ]) {
    const native = new BtrfsNativeHelper({ helperPath: program });
    const started = performance.now();
    const result = await native.bootstrap({ sourcePath: project, parentPath: base,
      name: `obj_${label === "before" ? "a".repeat(32) : "b".repeat(32)}`, storageRunId: runId(), storageQuota: false,
      signal: AbortSignal.timeout(90_000) });
    observations.push({ label, milliseconds: performance.now() - started, construction: result.construction });
    await fs.promises.writeFile(path.join(base, "timing.json"), JSON.stringify({ productionAdmission: false, files: 1024, observations }));
  }
  expect(observations[1]!.construction).toEqual(observations[0]!.construction);
  const traceSource = path.join(base, "trace-source");
  await dependencyTree(traceSource, 1);
  const sourceHandle = await fs.promises.open(traceSource, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  const parent = await fs.promises.open(base, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    const trace = path.join(base, "sync-trace.txt");
    command("/usr/bin/strace", ["-qq", "-e", "trace=fsync,ioctl", "-o", trace, helper.helperPath,
      "bootstrap-storage", `obj_${"c".repeat(32)}`, runId(), "0", "unlimited"], [sourceHandle.fd, parent.fd]);
    const calls = await fs.promises.readFile(trace, "utf8");
    expect(calls).not.toMatch(/\bfsync\(/u);
    expect(calls.match(/BTRFS_IOC_SYNC/gu)).toHaveLength(2);
  } finally { await sourceHandle.close(); await parent.close(); }
}, 180_000);

test("systemd stop interrupts a real baseline import before any agent is issued", async () => {
  const base = path.join(root, "stop"), home = path.join(base, "home");
  await fs.promises.mkdir(base, { mode: 0o755 });
  command("/usr/bin/btrfs", ["subvolume", "create", home]);
  await fs.promises.chown(home, 1000, 1000); await fs.promises.chmod(home, 0o700);
  const project = path.join(home, "project");
  await fs.promises.mkdir(path.join(project, "src/nested"), { recursive: true, mode: 0o700 });
  await fs.promises.writeFile(path.join(project, "src/nested/index.js"), "export const value = 1;\n", { mode: 0o600 });
  await dependencyTree(project, 32);
  const id = runId();
  const ordinary = (entry: string, args: string[]) => command("/usr/bin/setpriv", [
    "--reuid=1000", "--regid=1000", "--clear-groups", "--no-new-privs",
    "--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all",
    "/usr/bin/node", path.join(source, "test-native/tests/lab", entry), ...args,
  ]);
  ordinary("private-launch-materialize.js", [home, id, "9"]);
  const agentDir = path.join(home, "agent"), runRoot = path.join(agentDir, "workflow/runs");
  const bindingRoot = path.join(base, "bindings");
  await fs.promises.mkdir(bindingRoot, { mode: 0o711 });
  const policy = { userHome: home, agentDir, runRoot, bindingRoot, releaseRoot: release,
    releaseHash: `sha256:${path.basename(release)}`, releaseAttestationPath: process.env.PI_PRIVATE_ATTESTATION!,
    admission: "guest" as const, storageUid: 1000 as const, storageGid: 1000 as const };
  const original = await fs.promises.readFile(path.join(runRoot, id, "run.sqlite"));
  const manager = path.join(release, "native/workflow-systemd-manager-worker");
  await launchWorkflowPrivilegedProposalCoordinator(id, { policy, systemdManagerPath: manager });
  const unit = proposalCoordinatorUnitName(id);
  let nativePid: string | undefined;
  const deadline = Date.now() + 20_000;
  while (!nativePid) {
    const owners = await fs.promises.readFile(`/sys/fs/cgroup/system.slice/${unit}/owner/cgroup.procs`, "utf8").catch(() => "");
    for (const owner of owners.trim().split("\n").filter(Boolean)) {
      const children = await fs.promises.readFile(`/proc/${owner}/task/${owner}/children`, "utf8").catch(() => "");
      for (const child of children.trim().split(/\s+/u).filter(Boolean)) {
        const argv = await fs.promises.readFile(`/proc/${child}/cmdline`, "utf8").catch(() => "");
        if (argv.split("\0")[1] === "bootstrap-storage") nativePid = child;
      }
    }
    if (Date.now() > deadline) throw new Error("Did not observe the real baseline import");
    if (!nativePid) await new Promise(resolve => setTimeout(resolve, 5));
  }
  const stoppedAt = performance.now();
  command("/usr/bin/systemctl", ["stop", "--no-block", unit]);
  for (;;) {
    const state = await inspectPrivilegedCoordinatorSystemUnit(id, manager);
    if (!["active", "activating", "deactivating", "reloading"].includes(state.activeState)) break;
    if (performance.now() - stoppedAt > 10_000) throw new Error("Setup stop did not finish promptly");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const stopMilliseconds = performance.now() - stoppedAt;
  const workspace = path.join(bindingRoot, `${id}.workspace-intake/workspace`);
  const terminal = JSON.parse(await fs.promises.readFile(path.join(bindingRoot, `${id}.presentation/terminal.json`), "utf8"));
  expect(terminal.outcome).toMatchObject({ status: "stopped", failure: { code: "stop" } });
  expect(fs.existsSync(`/proc/${nativePid}`)).toBe(false);
  expect(fs.existsSync(path.join(workspace, "scope-storage"))).toBe(false);
  expect(fs.existsSync(path.join(workspace, "execution-complete.json"))).toBe(false);
  expect(await fs.promises.readFile(path.join(runRoot, id, "run.sqlite"))).toEqual(original);
  ordinary("private-result-reader.js", [path.join(runRoot, id), bindingRoot, "stopped", "stop"]);
  await fs.promises.writeFile(path.join(base, "stop.json"), JSON.stringify({
    productionAdmission: false, runId: id, nativePid, milliseconds: stopMilliseconds, terminal,
  }));
}, 60_000);
