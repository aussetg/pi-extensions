import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const FIXED_RELEASE_ROOT = "/usr/lib/pi-workflows/releases";
const FIXED_LAUNCHER_ROOT = "/usr/lib/pi-workflows/launcher";
const FIXED_BINDING_ROOT = "/var/lib/pi-workflows/bindings";
const FIXED_CONFIG_ROOT = "/etc/pi-workflows";
const FIXED_SYSTEMD_ROOT = "/etc/systemd/system";
const FIXED_RELEASE_ATTESTATION = path.join(
  FIXED_CONFIG_ROOT,
  "release-attestation.json",
);

if ((process.geteuid?.() ?? -1) !== 0) {
  throw new Error("Privileged boundary installation requires guest or host root");
}

const options = parseArguments(process.argv.slice(2));
const source = path.resolve(options.release);
const verifier = await import(pathToFileURL(path.join(
  source,
  "src",
  "runtime",
  "release-manifest.js",
)).href);
const verifiedSource = await verifier.verifyWorkflowRelease(
  source,
  undefined,
  {
    dependencyRoot: path.join(path.dirname(source), "node_modules"),
  },
);
const releaseHash = verifiedSource.manifest.releaseHash;
const releaseName = releaseHash.slice("sha256:".length);
const installedRelease = path.join(FIXED_RELEASE_ROOT, releaseName);
const runRoot = path.join(options.agentDir, "workflow-runs");

await validateStorageIdentity(options.userHome, options.agentDir);
await ensureWriterIdentity();
await Promise.all([
  controlledDirectory(FIXED_RELEASE_ROOT, 0o755),
  controlledDirectory(FIXED_LAUNCHER_ROOT, 0o755),
  controlledDirectory(path.dirname(FIXED_BINDING_ROOT), 0o711),
  controlledDirectory(FIXED_BINDING_ROOT, 0o711),
  controlledDirectory(FIXED_CONFIG_ROOT, 0o700),
]);
await installRelease(source, installedRelease, verifiedSource.manifest);
const nodeCompileCache = await installNodeCompileCache(
  installedRelease,
  releaseName,
  options.userHome,
);
const verifiedInstalled = await verifier.verifyWorkflowRelease(
  installedRelease,
  releaseHash,
  { requireRootOwnership: true },
);
const fsverity = path.join(
  installedRelease,
  "native",
  "workflow-fsverity",
);
const sealSummary = await sealInstalledRelease(
  fsverity,
  verifiedInstalled,
);
await installReleaseAttestation(
  FIXED_RELEASE_ATTESTATION,
  await verifier.createWorkflowInstalledReleaseAttestation(
    verifiedInstalled,
    sealSummary,
  ),
);
await sealRegular(fsverity, FIXED_RELEASE_ATTESTATION);
const installedBoundaryFiles = [];
await installRegular(
  path.join(
    installedRelease,
    "native",
    "workflow-privileged-launcher",
  ),
  path.join(FIXED_LAUNCHER_ROOT, "workflow-privileged-launcher"),
  0o755,
);
installedBoundaryFiles.push(
  path.join(FIXED_LAUNCHER_ROOT, "workflow-privileged-launcher"),
);
for (const worker of [
  "workflow-btrfs-helper-worker",
  "workflow-systemd-manager-worker",
  "workflow-writer-launcher-worker",
  "workflow-proposal-inventory-runner-worker",
  "workflow-proposal-publisher-runner-worker",
]) {
  await installRegular(
    path.join(installedRelease, "native", worker),
    path.join(FIXED_LAUNCHER_ROOT, worker),
    0o755,
  );
  installedBoundaryFiles.push(path.join(FIXED_LAUNCHER_ROOT, worker));
}
await installRegular(
  path.join(
    installedRelease,
    "native",
    "workflow-btrfs-send-broker-worker",
  ),
  path.join(
    FIXED_LAUNCHER_ROOT,
    "workflow-btrfs-send-broker-worker",
  ),
  0o755,
);
installedBoundaryFiles.push(
  path.join(
    FIXED_LAUNCHER_ROOT,
    "workflow-btrfs-send-broker-worker",
  ),
);
await installRegular(
  path.join(
    installedRelease,
    "native",
    "workflow-idmap-mount-worker",
  ),
  path.join(
    FIXED_LAUNCHER_ROOT,
    "workflow-idmap-mount-worker",
  ),
  0o755,
);
installedBoundaryFiles.push(
  path.join(FIXED_LAUNCHER_ROOT, "workflow-idmap-mount-worker"),
);
await installRegular(
  path.join(
    installedRelease,
    "native",
    "workflow-physical-broker",
  ),
  path.join(FIXED_LAUNCHER_ROOT, "workflow-physical-broker"),
  0o755,
);
installedBoundaryFiles.push(
  path.join(FIXED_LAUNCHER_ROOT, "workflow-physical-broker"),
);
for (const name of [
  "pi-workflow-physical-broker.socket",
  "pi-workflow-physical-broker.service",
  "pi-workflow-privileged-launch.socket",
  "pi-workflow-privileged-launch.service",
]) {
  await installRegular(
    path.join(installedRelease, "systemd", name),
    path.join(FIXED_SYSTEMD_ROOT, name),
    0o644,
  );
  installedBoundaryFiles.push(path.join(FIXED_SYSTEMD_ROOT, name));
}
await prepareRunRoot(runRoot);
const environmentPath = await installEnvironment({
  HOME: options.userHome,
  PI_CODING_AGENT_DIR: options.agentDir,
  PI_WORKFLOW_PRIVILEGED_ADMISSION: options.admission,
  PI_WORKFLOW_PRIVILEGED_BINDING_ROOT: FIXED_BINDING_ROOT,
  PI_WORKFLOW_PRIVILEGED_RUN_ROOT: runRoot,
  PI_WORKFLOW_RELEASE_HASH: releaseHash,
  PI_WORKFLOW_RELEASE_ATTESTATION: FIXED_RELEASE_ATTESTATION,
  PI_WORKFLOW_RELEASE_MANIFEST_VERITY:
    sealSummary.releaseManifestFsVerityDigest,
  PI_WORKFLOW_RELEASE_ROOT: installedRelease,
});
installedBoundaryFiles.push(environmentPath);
for (const target of installedBoundaryFiles) {
  await sealRegular(fsverity, target);
}
await command("/usr/bin/systemctl", ["daemon-reload"]);
await command("/usr/bin/systemctl", [
  "stop",
  "pi-workflow-physical-broker.socket",
  "pi-workflow-physical-broker.service",
  "pi-workflow-privileged-launch.socket",
  "pi-workflow-privileged-launch.service",
], true);
await command("/usr/bin/systemctl", [
  "disable",
  "pi-workflow-privileged-launch@.service",
], true);
await fs.promises.rm(
  path.join(
    FIXED_SYSTEMD_ROOT,
    "pi-workflow-privileged-launch@.service",
  ),
  { force: true },
);
await command("/usr/bin/systemctl", ["daemon-reload"]);
await command("/usr/bin/systemctl", [
  "enable",
  "--now",
  "pi-workflow-physical-broker.socket",
  "pi-workflow-privileged-launch.socket",
  "pi-workflow-privileged-launch.service",
]);

process.stdout.write(`${JSON.stringify({
  format: "pi-workflow-privileged-boundary-install",
  formatVersion: 1,
  productionAdmission: false,
  testAdmission: options.admission,
  releaseHash,
  releaseRoot: installedRelease,
  releaseAttestation: FIXED_RELEASE_ATTESTATION,
  runRoot,
  bindingRoot: FIXED_BINDING_ROOT,
  socket: "/run/pi-workflows/launch.sock",
  physicalSocket: "/run/pi-workflows/physical.sock",
  nodeCompileCache,
})}\n`);

async function installNodeCompileCache(releaseRoot, releaseName, userHome) {
  const parent = "/var/cache/pi-workflows/node";
  const target = path.join(parent, releaseName);
  await controlledDirectory("/var/cache/pi-workflows", 0o755);
  await controlledDirectory(parent, 0o755);
  await fs.promises.rm(target, { recursive: true, force: true });
  await fs.promises.mkdir(target, { mode: 0o700 });
  await fs.promises.chown(target, 1_000, 1_000);
  const entry = path.join(
    releaseRoot,
    "src",
    "agents",
    "agent-worker-entry.js",
  );
  await new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/node", [
      "--experimental-transform-types",
      entry,
      "--config",
      "/nonexistent/pi-workflow-worker-config.json",
    ], {
      cwd: "/",
      uid: 1_000,
      gid: 1_000,
      stdio: "ignore",
      env: {
        HOME: userHome,
        PATH: "/usr/bin",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        NODE_COMPILE_CACHE: target,
        NODE_NO_WARNINGS: "1",
      },
    });
    child.once("error", reject);
    child.once("close", () => resolve());
  });
  const cache = await rootOwnReadOnlyTree(target);
  if (
    cache.files < 1
    || cache.files > 16
    || cache.bytes < 1
    || cache.bytes > 64 * 1024 * 1024
  ) {
    throw new Error("Node compile cache changed its bounded shape");
  }
  return target;
}

async function rootOwnReadOnlyTree(root) {
  let files = 0;
  let bytes = 0;
  const entries = await fs.promises.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const child = await rootOwnReadOnlyTree(target);
      files += child.files;
      bytes += child.bytes;
    } else if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error("Node compile cache produced an unsafe entry");
    } else {
      const status = await fs.promises.lstat(target);
      files++;
      bytes += status.size;
      await fs.promises.chown(target, 0, 0);
      await fs.promises.chmod(target, 0o444);
    }
  }
  await fs.promises.chown(root, 0, 0);
  await fs.promises.chmod(root, 0o555);
  return { files, bytes };
}

function parseArguments(args) {
  const values = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key?.startsWith("--") || !value || values.has(key)) {
      throw usage();
    }
    values.set(key, value);
  }
  const expected = [
    "--admission",
    "--agent-dir",
    "--release",
    "--user-home",
  ];
  if (
    values.size !== expected.length
    || expected.some(key => !values.has(key))
  ) {
    throw usage();
  }
  const admission = values.get("--admission");
  if (admission !== "guest" && admission !== "disposable-host") {
    throw new Error("Admission must be guest or disposable-host");
  }
  return {
    admission,
    agentDir: exactAbsolute(values.get("--agent-dir"), "agent directory"),
    release: exactAbsolute(values.get("--release"), "release"),
    userHome: exactAbsolute(values.get("--user-home"), "user home"),
  };
}

function usage() {
  return new Error(
    "Usage: install-privileged-boundary.mjs --release ABSOLUTE_DIST --agent-dir ABSOLUTE_AGENT_DIR --user-home ABSOLUTE_HOME --admission guest|disposable-host",
  );
}

async function validateStorageIdentity(userHome, agentDir) {
  const [homeStatus, agentStatus, homeReal, agentReal] = await Promise.all([
    fs.promises.lstat(userHome),
    fs.promises.lstat(agentDir),
    fs.promises.realpath(userHome),
    fs.promises.realpath(agentDir),
  ]);
  if (
    !homeStatus.isDirectory()
    || homeStatus.isSymbolicLink()
    || !agentStatus.isDirectory()
    || agentStatus.isSymbolicLink()
    || homeReal !== userHome
    || agentReal !== agentDir
    || homeStatus.uid !== 1000
    || homeStatus.gid !== 1000
    || agentStatus.uid !== 1000
    || agentStatus.gid !== 1000
    || !contained(userHome, agentDir)
  ) {
    throw new Error("Storage user home and agent directory must belong to UID/GID 1000");
  }
  await fs.promises.chmod(agentDir, 0o700);
}

async function ensureWriterIdentity() {
  const passwd = await command("/usr/bin/getent", ["passwd", "2000"], true);
  const group = await command("/usr/bin/getent", ["group", "2000"], true);
  if (group.code !== 0) {
    await command("/usr/bin/groupadd", [
      "--system",
      "--gid",
      "2000",
      "pi-workflow-writer",
    ]);
  }
  if (passwd.code !== 0) {
    await command("/usr/bin/useradd", [
      "--system",
      "--uid",
      "2000",
      "--gid",
      "2000",
      "--home-dir",
      "/nonexistent",
      "--shell",
      "/usr/bin/nologin",
      "pi-workflow-writer",
    ]);
  }
  const verifiedPasswd = await command(
    "/usr/bin/getent",
    ["passwd", "2000"],
  );
  const verifiedGroup = await command(
    "/usr/bin/getent",
    ["group", "2000"],
  );
  if (
    !verifiedPasswd.stdout.split(":")[2]?.startsWith("2000")
    || verifiedPasswd.stdout.split(":")[3] !== "2000"
    || verifiedGroup.stdout.split(":")[2] !== "2000"
  ) {
    throw new Error("Dedicated writer UID/GID 2000 is invalid");
  }
}

async function installRelease(source, target, manifest) {
  try {
    const status = await fs.promises.lstat(target);
    if (!status.isDirectory() || status.isSymbolicLink()) {
      throw new Error("Installed release target is unsafe");
    }
    return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = `${target}.install-${process.pid}`;
  await fs.promises.rm(temporary, { recursive: true, force: true });
  await fs.promises.mkdir(temporary, { mode: 0o755 });
  try {
    for (const entry of manifest.files) {
      const from = path.join(source, entry.path);
      const to = path.join(temporary, entry.path);
      await fs.promises.mkdir(path.dirname(to), {
        recursive: true,
        mode: 0o755,
      });
      await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
      await fs.promises.chown(to, 0, 0);
      await fs.promises.chmod(to, entry.mode);
    }
    const releaseManifest = path.join(temporary, "release.json");
    await fs.promises.copyFile(
      path.join(source, "release.json"),
      releaseManifest,
      fs.constants.COPYFILE_EXCL,
    );
    await fs.promises.chown(releaseManifest, 0, 0);
    await fs.promises.chmod(releaseManifest, 0o600);
    await chownDirectories(temporary);
    await fs.promises.rename(temporary, target);
  } catch (error) {
    await fs.promises.rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

async function chownDirectories(root) {
  const directories = [root];
  for (let index = 0; index < directories.length; index++) {
    const directory = directories[index];
    for (const entry of await fs.promises.readdir(directory, {
      withFileTypes: true,
    })) {
      if (entry.isDirectory()) {
        directories.push(path.join(directory, entry.name));
      }
    }
  }
  for (const directory of directories.reverse()) {
    await fs.promises.chown(directory, 0, 0);
    await fs.promises.chmod(directory, 0o755);
  }
}

async function installRegular(source, target, mode) {
  const temporary = `${target}.install-${process.pid}`;
  await fs.promises.rm(temporary, { force: true });
  await fs.promises.copyFile(source, temporary);
  await fs.promises.chown(temporary, 0, 0);
  await fs.promises.chmod(temporary, mode);
  await fs.promises.rename(temporary, target);
}

async function installEnvironment(values) {
  const target = path.join(FIXED_CONFIG_ROOT, "launch.env");
  const body = `${Object.entries(values)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => {
      if (
        !/^[A-Z][A-Z0-9_]*$/.test(name)
        || !/^[A-Za-z0-9_+./:@-]+$/.test(value)
      ) {
        throw new Error(`Unsafe privileged environment value ${name}`);
      }
      return `${name}=${value}`;
    })
    .join("\n")}\n`;
  const temporary = `${target}.install-${process.pid}`;
  await fs.promises.writeFile(temporary, body, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  await fs.promises.chown(temporary, 0, 0);
  await fs.promises.rename(temporary, target);
  return target;
}

async function installReleaseAttestation(target, attestation) {
  const temporary = `${target}.install-${process.pid}`;
  await fs.promises.rm(temporary, { force: true });
  await fs.promises.writeFile(
    temporary,
    `${stableJson(attestation)}\n`,
    { encoding: "utf8", mode: 0o600, flag: "wx" },
  );
  await fs.promises.chown(temporary, 0, 0);
  await fs.promises.rename(temporary, target);
}

async function prepareRunRoot(runRoot) {
  await fs.promises.mkdir(runRoot, { recursive: true, mode: 0o700 });
  const status = await fs.promises.lstat(runRoot);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || (status.uid !== 0 && status.uid !== 1000)
    || (status.gid !== 0 && status.gid !== 1000)
  ) {
    throw new Error("Workflow run root is unsafe");
  }
  await fs.promises.chown(runRoot, 0, 1000);
  await fs.promises.chmod(runRoot, 0o1770);
}

async function sealInstalledRelease(executable, release) {
  const catalog = [];
  for (const entry of [
    ...release.manifest.files,
    {
      path: "release.json",
      bytes: (await fs.promises.lstat(release.manifestPath)).size,
    },
  ].sort((left, right) => left.path.localeCompare(right.path))) {
    const target = path.join(release.root, entry.path);
    const measured = await sealRegular(executable, target);
    if (measured.bytes !== entry.bytes) {
      throw new Error(`fs-verity changed release size: ${entry.path}`);
    }
    catalog.push({
      path: entry.path,
      digest: measured.digest,
      bytes: measured.bytes,
    });
  }
  const manifest = catalog.find(entry => entry.path === "release.json");
  if (!manifest) {
    throw new Error("fs-verity omitted the release manifest");
  }
  return {
    releaseManifestFsVerityDigest: manifest.digest,
    sealedFileCount: catalog.length,
    sealedBytes: catalog.reduce((total, entry) => total + entry.bytes, 0),
    sealCatalogHash: `sha256:${crypto.createHash("sha256")
      .update(stableJson({
        format: "pi-workflow-fsverity-catalog",
        formatVersion: 1,
        files: catalog,
      }))
      .digest("hex")}`,
  };
}

async function sealRegular(executable, target) {
  const result = await command(executable, ["seal", target]);
  const match = result.stdout.match(
    /^fsverity-v1 (sha256:[a-f0-9]{64}) (0|[1-9][0-9]*)$/u,
  );
  const bytes = Number(match?.[2]);
  if (
    !match
    || !Number.isSafeInteger(bytes)
    || bytes < 0
    || bytes > 1024 * 1024 * 1024
  ) {
    throw new Error(`Invalid fs-verity result for ${target}`);
  }
  return { digest: match[1], bytes };
}

async function controlledDirectory(target, mode) {
  await fs.promises.mkdir(target, { recursive: true, mode });
  const status = await fs.promises.lstat(target);
  if (!status.isDirectory() || status.isSymbolicLink()) {
    throw new Error(`Controlled directory is unsafe: ${target}`);
  }
  await fs.promises.chown(target, 0, 0);
  await fs.promises.chmod(target, mode);
}

function exactAbsolute(value, label) {
  if (
    typeof value !== "string"
    || !path.isAbsolute(value)
    || path.resolve(value) !== value
    || !/^[A-Za-z0-9_+./:@-]+$/.test(value)
  ) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function contained(root, child) {
  const relative = path.relative(root, child);
  return relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

async function command(executable, args, allowFailure = false) {
  const child = spawn(executable, args, {
    cwd: "/",
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    stdout = `${stdout}${chunk}`.slice(-64 * 1024);
  });
  child.stderr.on("data", chunk => {
    stderr = `${stderr}${chunk}`.slice(-64 * 1024);
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const result = { code, stdout: stdout.trim(), stderr: stderr.trim() };
  if (!allowFailure && code !== 0) {
    throw new Error(stderr.trim() || `${executable} exited ${code}`);
  }
  return result;
}

function stableJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  return `{${Object.keys(value)
    .sort()
    .map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`)
    .join(",")}}`;
}
