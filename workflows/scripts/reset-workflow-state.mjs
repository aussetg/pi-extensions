import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

if ((process.geteuid?.() ?? -1) !== 0) {
  throw new Error("Workflow state reset requires root");
}

const units = [
  "pi-workflow-privileged-launch.service",
  "pi-workflow-privileged-launch.socket",
  "pi-workflow-physical-broker.service",
  "pi-workflow-physical-broker.socket",
];

systemctl(["stop", ...units], true);
systemctl([
  "disable",
  "pi-workflow-privileged-launch.service",
  "pi-workflow-privileged-launch.socket",
  "pi-workflow-physical-broker.socket",
], true);

await removeManagedSystemdEntries();
for (const target of [
  "/var/lib/pi-workflows",
  "/var/cache/pi-workflows",
  "/run/pi-workflows",
  "/usr/lib/pi-workflows",
  "/etc/pi-workflows",
  "/home/aussetg/.pi/agent/workflow-runs",
  "/home/aussetg/.pi/agent/workflow-inbox",
  "/home/aussetg/.pi/agent/workflow-locks",
  "/home/aussetg/.pi/agent/workflow-projects",
]) {
  await fs.promises.rm(target, { recursive: true, force: true });
}
for (const target of [
  "/workspace",
  "/evidence",
  "/outputs",
  "/runtime",
  "/state",
]) {
  try {
    await fs.promises.rmdir(target);
  } catch (error) {
    if (
      error?.code !== "ENOENT"
      && error?.code !== "ENOTEMPTY"
    ) {
      throw error;
    }
  }
}
systemctl(["daemon-reload"]);
process.stdout.write("Workflow state reset complete.\n");

async function removeManagedSystemdEntries() {
  const root = "/etc/systemd/system";
  for (const entry of await fs.promises.readdir(root, {
    withFileTypes: true,
  })) {
    const target = path.join(root, entry.name);
    if (entry.name.startsWith("pi-workflow-")) {
      await fs.promises.rm(target, { recursive: true, force: true });
      continue;
    }
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    for (const child of await fs.promises.readdir(target)) {
      if (!child.startsWith("pi-workflow-")) continue;
      await fs.promises.rm(path.join(target, child), {
        recursive: true,
        force: true,
      });
    }
  }
}

function systemctl(args, allowFailure = false) {
  const result = spawnSync("/usr/bin/systemctl", args, {
    cwd: "/",
    stdio: "inherit",
    env: {
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    },
  });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) {
    throw new Error(`systemctl ${args.join(" ")} failed`);
  }
}
