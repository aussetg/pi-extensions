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
const FIXED_LAUNCHER_FILES = Object.freeze([
  "workflow-btrfs-helper-worker",
  "workflow-btrfs-quota-client",
  "workflow-btrfs-send-broker-worker",
  "workflow-idmap-mount-worker",
  "workflow-physical-broker",
  "workflow-privileged-launcher",
  "workflow-proposal-inventory-runner-worker",
  "workflow-proposal-publisher-runner-worker",
  "workflow-systemd-manager-worker",
]);
const RETIRED_LAUNCHER_FILES = Object.freeze([
  "workflow-writer-launcher",
  "workflow-writer-launcher-worker",
]);
const RETIRED_RELEASE_PATHS = Object.freeze([
  "native/proposal-writer.json",
  "native/workflow-writer-launcher",
  "native/workflow-writer-launcher-worker",
  "src/agents/proposal-curation-tools.js",
  "src/agents/writer-supervisor-entry.js",
  "src/proposals/curation-contract.js",
  "src/proposals/curation.js",
  "src/systemd/proposal-writer-lifecycle.js",
  "src/systemd/proposal-writer-native.js",
  "src/systemd/proposal-writer.js",
]);
const FIXED_SYSTEMD_FILES = Object.freeze([
  "pi-workflow-physical-broker.socket",
  "pi-workflow-physical-broker.service",
  "pi-workflow-privileged-launch.socket",
  "pi-workflow-privileged-launch.service",
]);
const RETIRED_SYSTEMD_FILES = Object.freeze([
  "pi-workflow-privileged-launch@.service",
]);
const FIXED_WORKER_MOUNT_TARGETS = [
  "/workspace",
  "/evidence",
  "/outputs",
  "/runtime",
  "/state",
];
const FIXED_RELEASE_ATTESTATION = path.join(
  FIXED_CONFIG_ROOT,
  "release-attestation.json",
);
const MAXIMUM_RELEASES_RETAINED = 16;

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
await Promise.all([
  controlledDirectory(FIXED_RELEASE_ROOT, 0o755),
  controlledDirectory(FIXED_LAUNCHER_ROOT, 0o755),
  controlledDirectory(path.dirname(FIXED_BINDING_ROOT), 0o711),
  controlledDirectory(FIXED_BINDING_ROOT, 0o711),
  controlledDirectory(FIXED_CONFIG_ROOT, 0o700),
  ...FIXED_WORKER_MOUNT_TARGETS.map(target =>
    controlledDirectory(target, 0o755)
  ),
]);
assertReleaseOmitsRetiredArchitecture(verifiedSource.manifest);
await removeStaleReleaseInstallTrees();
await removeStaleRegularInstallFiles(
  FIXED_CONFIG_ROOT,
  ["launch.env", "release-attestation.json"],
  "configuration",
);
await prepareExactFileProjection({
  root: FIXED_LAUNCHER_ROOT,
  expected: FIXED_LAUNCHER_FILES,
  retired: RETIRED_LAUNCHER_FILES,
  managed: name => name.startsWith("workflow-"),
  label: "launcher",
});
await prepareExactFileProjection({
  root: FIXED_SYSTEMD_ROOT,
  expected: FIXED_SYSTEMD_FILES,
  retired: RETIRED_SYSTEMD_FILES,
  managed: name => name.startsWith("pi-workflow-"),
  label: "systemd",
});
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
await ensureHelperIdentity();
const installedBoundaryFiles = [];
for (const name of FIXED_LAUNCHER_FILES) {
  await installRegular(
    path.join(installedRelease, "native", name),
    path.join(FIXED_LAUNCHER_ROOT, name),
    0o755,
  );
  installedBoundaryFiles.push(path.join(FIXED_LAUNCHER_ROOT, name));
}
for (const name of FIXED_SYSTEMD_FILES) {
  await installRegular(
    path.join(installedRelease, "systemd", name),
    path.join(FIXED_SYSTEMD_ROOT, name),
    0o644,
  );
  installedBoundaryFiles.push(path.join(FIXED_SYSTEMD_ROOT, name));
}
await assertExactFileProjection({
  root: FIXED_LAUNCHER_ROOT,
  expected: FIXED_LAUNCHER_FILES,
  mode: 0o755,
  managed: name => name.startsWith("workflow-"),
  label: "launcher",
});
await assertExactFileProjection({
  root: FIXED_SYSTEMD_ROOT,
  expected: FIXED_SYSTEMD_FILES,
  mode: 0o644,
  managed: name => name.startsWith("pi-workflow-"),
  label: "systemd",
});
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
  "reset-failed",
  "pi-workflow-physical-broker.service",
  "pi-workflow-privileged-launch.socket",
  "pi-workflow-privileged-launch.service",
], true);
await command("/usr/bin/systemctl", [
  "enable",
  "--now",
  "pi-workflow-physical-broker.socket",
  "pi-workflow-privileged-launch.socket",
  "pi-workflow-privileged-launch.service",
]);
await retireObsoleteReleases(installedRelease);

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

async function ensureHelperIdentity() {
  const expectedName = "pi-workflow-helper";
  const allowedNames = new Set([expectedName, "pi-workflow-writer"]);
  const group = await command("/usr/bin/getent", ["group", "2000"], true);
  if (group.code === 0) {
    const fields = group.stdout.trim().split(":");
    if (
      !allowedNames.has(fields[0])
      || fields[2] !== "2000"
      || (fields[3] ?? "") !== ""
    ) {
      throw new Error("Dedicated collector/publisher group 2000 is invalid");
    }
    if (fields[0] !== expectedName) {
      await command("/usr/bin/groupmod", [
        "--new-name",
        expectedName,
        fields[0],
      ]);
    }
  } else {
    await command("/usr/bin/groupadd", [
      "--system",
      "--gid",
      "2000",
      expectedName,
    ]);
  }
  const passwd = await command("/usr/bin/getent", ["passwd", "2000"], true);
  if (passwd.code === 0) {
    const fields = passwd.stdout.trim().split(":");
    if (
      !allowedNames.has(fields[0])
      || fields[2] !== "2000"
      || fields[3] !== "2000"
      || fields[5] !== "/nonexistent"
      || fields[6] !== "/usr/bin/nologin"
    ) {
      throw new Error("Dedicated collector/publisher user 2000 is invalid");
    }
    if (fields[0] !== expectedName) {
      await command("/usr/bin/usermod", [
        "--login",
        expectedName,
        fields[0],
      ]);
    }
  } else {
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
      expectedName,
    ]);
  }
  const [verifiedPasswd, verifiedGroup] = await Promise.all([
    command("/usr/bin/getent", ["passwd", "2000"]),
    command("/usr/bin/getent", ["group", "2000"]),
  ]);
  const verifiedPasswdFields = verifiedPasswd.stdout.trim().split(":");
  const verifiedGroupFields = verifiedGroup.stdout.trim().split(":");
  if (
    verifiedPasswdFields[0] !== expectedName
    || verifiedPasswdFields[2] !== "2000"
    || verifiedPasswdFields[3] !== "2000"
    || verifiedPasswdFields[5] !== "/nonexistent"
    || verifiedPasswdFields[6] !== "/usr/bin/nologin"
    || verifiedGroupFields[0] !== expectedName
    || verifiedGroupFields[2] !== "2000"
    || (verifiedGroupFields[3] ?? "") !== ""
  ) {
    throw new Error("Dedicated collector/publisher identity changed");
  }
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

function assertReleaseOmitsRetiredArchitecture(manifest) {
  if (!Array.isArray(manifest?.files)) {
    throw new Error("Release manifest lacks its exact file inventory");
  }
  const retired = new Set(RETIRED_RELEASE_PATHS);
  for (const entry of manifest.files) {
    if (
      typeof entry?.path !== "string"
      || entry.path.split("/").includes("node_modules")
      || retired.has(entry.path)
      || /(?:^|[/_.-])(?:writer|receiver|curation)(?:$|[/_.-])/u.test(
        entry.path,
      )
    ) {
      throw new Error(
        `Release contains a retired or packaged path: ${String(entry?.path)}`,
      );
    }
  }
}

async function removeStaleReleaseInstallTrees() {
  for (const entry of await fs.promises.readdir(FIXED_RELEASE_ROOT, {
    withFileTypes: true,
  })) {
    if (!/^[a-f0-9]{64}\.install-[0-9]+$/u.test(entry.name)) continue;
    const target = path.join(FIXED_RELEASE_ROOT, entry.name);
    const status = await fs.promises.lstat(target);
    if (
      !status.isDirectory()
      || status.isSymbolicLink()
      || status.uid !== 0
      || status.gid !== 0
    ) {
      throw new Error(`Release installation staging is unsafe: ${target}`);
    }
    await fs.promises.rm(target, { recursive: true });
  }
}

async function retireObsoleteReleases(current) {
  const active = new Set([path.basename(current)]);
  for (const entry of await fs.promises.readdir(FIXED_BINDING_ROOT)) {
    if (!/^flow_[a-f0-9]{32}\.json$/u.test(entry)) continue;
    const target = path.join(FIXED_BINDING_ROOT, entry);
    const status = await fs.promises.lstat(target);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.uid !== 0
      || status.gid !== 0
      || status.nlink !== 1
      || status.size < 2
      || status.size > 64 * 1024
    ) {
      throw new Error(`Privileged run binding is unsafe: ${target}`);
    }
    const binding = JSON.parse(await fs.promises.readFile(target, "utf8"));
    if (
      binding?.format !== "pi-workflow-privileged-run-binding"
      || binding.formatVersion !== 1
      || binding.productionAdmission !== false
      || (binding.testAdmission !== "guest"
        && binding.testAdmission !== "disposable-host")
      || !/^flow_[a-f0-9]{32}$/u.test(binding.runId)
      || binding.runId !== entry.slice(0, -".json".length)
      || typeof binding.workflowId !== "string"
      || ![
        "builtin:coding",
        "builtin:execute-plan",
        "builtin:goal",
        "builtin:optimize",
        "builtin:package-audit",
        "builtin:research",
      ].includes(binding.workflowId)
      || !path.isAbsolute(binding.runDirectory)
      || path.resolve(binding.runDirectory) !== binding.runDirectory
      || path.basename(binding.runDirectory) !== binding.runId
      || !/^(?:0|[1-9][0-9]*)$/u.test(binding.databaseDevice)
      || !/^[1-9][0-9]*$/u.test(binding.databaseInode)
      || ![
        binding.invocationSnapshotHash,
        binding.projectBindingHash,
        binding.proposalContextHash,
      ].every(value =>
        typeof value === "string"
        && /^sha256:[a-f0-9]{64}$/u.test(value))
      || typeof binding.releaseHash !== "string"
      || !/^sha256:[a-f0-9]{64}$/u.test(binding.releaseHash)
      || typeof binding.boundAt !== "string"
      || new Date(binding.boundAt).toISOString() !== binding.boundAt
      || typeof binding.bindingHash !== "string"
      || binding.bindingHash !== `sha256:${
        crypto.createHash("sha256")
          .update(stableJson({
            format: binding.format,
            formatVersion: binding.formatVersion,
            productionAdmission: binding.productionAdmission,
            testAdmission: binding.testAdmission,
            runId: binding.runId,
            workflowId: binding.workflowId,
            runDirectory: binding.runDirectory,
            databaseDevice: binding.databaseDevice,
            databaseInode: binding.databaseInode,
            invocationSnapshotHash: binding.invocationSnapshotHash,
            projectBindingHash: binding.projectBindingHash,
            proposalContextHash: binding.proposalContextHash,
            releaseHash: binding.releaseHash,
            boundAt: binding.boundAt,
          }))
          .digest("hex")
      }`
    ) {
      throw new Error(`Privileged run binding is invalid: ${target}`);
    }
    active.add(binding.releaseHash.slice("sha256:".length));
  }
  const processTable = await command("/usr/bin/ps", [
    "-eo",
    "args=",
  ]);
  for (const match of processTable.stdout.matchAll(
    /\/usr\/lib\/pi-workflows\/releases\/([a-f0-9]{64})(?:\/|\s|$)/gu,
  )) {
    active.add(match[1]);
  }
  const releases = [];
  for (const entry of await fs.promises.readdir(FIXED_RELEASE_ROOT, {
    withFileTypes: true,
  })) {
    if (!/^[a-f0-9]{64}$/u.test(entry.name)) continue;
    const target = path.join(FIXED_RELEASE_ROOT, entry.name);
    const status = await fs.promises.lstat(target);
    if (
      !status.isDirectory()
      || status.isSymbolicLink()
      || status.uid !== 0
      || status.gid !== 0
    ) {
      throw new Error(`Installed release is unsafe: ${target}`);
    }
    releases.push({ name: entry.name, target, modified: status.mtimeMs });
  }
  releases.sort((left, right) =>
    right.modified - left.modified || left.name.localeCompare(right.name)
  );
  for (const release of releases) {
    if (
      active.has(release.name)
      || releases.indexOf(release) < MAXIMUM_RELEASES_RETAINED
    ) {
      continue;
    }
    await fs.promises.rm(release.target, { recursive: true });
    await fs.promises.rm(
      path.join("/var/cache/pi-workflows/node", release.name),
      { recursive: true, force: true },
    );
  }
}

async function removeStaleRegularInstallFiles(root, names, label) {
  const admitted = new Set(names);
  for (const entry of await fs.promises.readdir(root, {
    withFileTypes: true,
  })) {
    const staging = /^(.*)\.install-[0-9]+$/u.exec(entry.name);
    if (!staging || !admitted.has(staging[1])) continue;
    const target = path.join(root, entry.name);
    const status = await fs.promises.lstat(target);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.uid !== 0
      || status.gid !== 0
      || status.nlink !== 1
    ) {
      throw new Error(`Stale ${label} staging is unsafe: ${target}`);
    }
    await fs.promises.rm(target);
  }
}

async function prepareExactFileProjection(input) {
  const expected = new Set(input.expected);
  const retired = new Set(input.retired);
  for (const entry of await fs.promises.readdir(input.root, {
    withFileTypes: true,
  })) {
    if (!input.managed(entry.name)) continue;
    const target = path.join(input.root, entry.name);
    const status = await fs.promises.lstat(target);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.uid !== 0
      || status.gid !== 0
      || status.nlink !== 1
    ) {
      throw new Error(
        `Managed ${input.label} entry is unsafe: ${target}`,
      );
    }
    const staging = /^(.*)\.install-[0-9]+$/u.exec(entry.name);
    if (
      retired.has(entry.name)
      || (
        staging
        && (expected.has(staging[1]) || retired.has(staging[1]))
      )
    ) {
      await fs.promises.rm(target);
      continue;
    }
    if (!expected.has(entry.name)) {
      throw new Error(
        `Unexpected managed ${input.label} entry: ${target}`,
      );
    }
  }
}

async function assertExactFileProjection(input) {
  const expected = [...input.expected].sort();
  const observed = (await fs.promises.readdir(input.root))
    .filter(input.managed)
    .sort();
  if (
    observed.length !== expected.length
    || observed.some((name, index) => name !== expected[index])
  ) {
    throw new Error(
      `Installed ${input.label} files differ from the exact release projection`,
    );
  }
  for (const name of observed) {
    const target = path.join(input.root, name);
    const status = await fs.promises.lstat(target);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.uid !== 0
      || status.gid !== 0
      || status.nlink !== 1
      || (status.mode & 0o7777) !== input.mode
    ) {
      throw new Error(
        `Installed ${input.label} file changed exact custody: ${target}`,
      );
    }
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
  try {
    await fs.promises.copyFile(source, temporary);
    await fs.promises.chown(temporary, 0, 0);
    await fs.promises.chmod(temporary, mode);
    await fs.promises.rename(temporary, target);
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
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
  await fs.promises.rm(temporary, { force: true });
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
