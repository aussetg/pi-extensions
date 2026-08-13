import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

if (
  process.env.PI_WORKFLOW_PRIVILEGED_ADMISSION !== "disposable-host"
  || (process.geteuid?.() ?? -1) !== 0
  || process.argv[2] !== "--destroy-filesystem"
) {
  throw new Error(
    "Quota acceptance requires root, disposable-host admission, and --destroy-filesystem",
  );
}

for (const executable of ["/usr/bin/mkfs.btrfs", "/usr/bin/mount", "/usr/bin/btrfs"]) {
  await fs.promises.access(executable, fs.constants.X_OK);
}

const root = await fs.promises.mkdtemp(
  path.join(os.tmpdir(), "workflow-quota-acceptance-"),
);
const image = path.join(root, "filesystem.img");
const mount = path.join(root, "mount");
await fs.promises.mkdir(mount);
const observations = [];
try {
  await command("/usr/bin/truncate", ["-s", "2G", image]);
  await command("/usr/bin/mkfs.btrfs", ["-q", "-f", image]);
  await command("/usr/bin/mount", ["-o", "loop", image, mount]);
  await command("/usr/bin/btrfs", ["quota", "enable", mount]);
  await command("/usr/bin/btrfs", ["subvolume", "create", path.join(mount, "W")]);
  const subvolume = await command(
    "/usr/bin/btrfs",
    ["subvolume", "show", path.join(mount, "W")],
  );
  const id = /^\s*Subvolume ID:\s+([0-9]+)\s*$/mu.exec(subvolume)?.[1];
  if (!id) throw new Error("Disposable Btrfs subvolume lacks an ID");
  await command("/usr/bin/btrfs", ["qgroup", "create", "1/1000", mount]);
  await command("/usr/bin/btrfs", ["qgroup", "limit", "-e", "64M", "1/1000", mount]);
  await command("/usr/bin/btrfs", ["qgroup", "assign", "--rescan", `0/${id}`, "1/1000", mount]);
  await waitForRescan(mount);
  const write = await commandResult(
    "/usr/bin/dd",
    [
      "if=/dev/urandom",
      `of=${path.join(mount, "W", "incompressible")}`,
      "bs=1M",
      "count=128",
      "status=none",
    ],
  );
  observations.push({
    scenario: "aggregate-exclusive-edquot",
    exitCode: write.code,
    stderr: write.stderr.slice(0, 4096),
  });
  if (
    write.code === 0
    || !/(Disk quota exceeded|EDQUOT)/iu.test(write.stderr)
  ) {
    throw new Error("Kernel did not enforce the qgroup exclusive limit");
  }
  await command("/usr/bin/rm", ["-f", path.join(mount, "W", "incompressible")]);
  await command("/usr/bin/btrfs", ["subvolume", "delete", path.join(mount, "W")]);
  await destroyQgroupAfterSubvolumeDeletion(mount, "1/1000");
  const remaining = await command("/usr/bin/btrfs", ["qgroup", "show", "--raw", mount]);
  if (remaining.includes("1/1000")) {
    throw new Error("Quota acceptance leaked its run qgroup");
  }
} finally {
  await commandResult("/usr/bin/umount", [mount]);
  await fs.promises.rm(root, { recursive: true, force: true });
}

const body = {
  format: "pi-workflow-disposable-host-quota-acceptance",
  formatVersion: 1,
  productionAdmission: false,
  testAdmission: "disposable-host",
  host: os.release(),
  observations,
  cleanup: { mount: "absent", qgroup: "absent", image: "absent" },
};
process.stdout.write(`${JSON.stringify(body)}\n`);

async function waitForRescan(target) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const result = await commandResult(
      "/usr/bin/btrfs",
      ["quota", "rescan", "-s", target],
    );
    if (
      /no rescan operation in progress/iu.test(
        `${result.stdout}\n${result.stderr}`,
      )
    ) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Btrfs quota rescan did not finish");
}

async function destroyQgroupAfterSubvolumeDeletion(target, qgroupId) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const result = await commandResult(
      "/usr/bin/btrfs",
      ["qgroup", "destroy", qgroupId, target],
    );
    if (result.code === 0) return;
    if (!/(Device or resource busy|EBUSY)/iu.test(result.stderr)) {
      throw new Error(`/usr/bin/btrfs failed: ${result.stderr}`);
    }
    await command("/usr/bin/btrfs", ["filesystem", "sync", target]);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Btrfs qgroup remained busy after subvolume deletion");
}

async function command(file, args) {
  const result = await commandResult(file, args);
  if (result.code !== 0) {
    throw new Error(`${file} failed: ${result.stderr}`);
  }
  return result.stdout;
}

async function commandResult(file, args) {
  const child = spawn(file, args, {
    cwd: "/",
    env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => {
    if (stdout.length < 1024 * 1024) stdout += chunk;
  });
  child.stderr.on("data", chunk => {
    if (stderr.length < 1024 * 1024) stderr += chunk;
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { code, stdout, stderr };
}
