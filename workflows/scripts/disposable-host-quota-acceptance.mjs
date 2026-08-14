import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

if (
  process.env.PI_WORKFLOW_PRIVILEGED_ADMISSION !== "disposable-host"
  || (process.geteuid?.() ?? -1) !== 0
  || process.argv[2] !== "--destroy-filesystem"
) {
  throw new Error(
    "Quota acceptance requires root, disposable-host admission, and --destroy-filesystem",
  );
}

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const releaseRoot = path.resolve(
  process.env.PI_WORKFLOW_QUOTA_RELEASE_ROOT
    ?? path.join(projectRoot, "dist"),
);
const scratchParent = path.resolve(
  process.env.PI_WORKFLOW_QUOTA_SCRATCH_ROOT ?? os.tmpdir(),
);
if (
  releaseRoot !== (
    process.env.PI_WORKFLOW_QUOTA_RELEASE_ROOT
      ? process.env.PI_WORKFLOW_QUOTA_RELEASE_ROOT
      : path.join(projectRoot, "dist")
  )
  || scratchParent !== (
    process.env.PI_WORKFLOW_QUOTA_SCRATCH_ROOT ?? os.tmpdir()
  )
) {
  throw new Error("Quota acceptance paths must be canonical");
}

for (const executable of [
  "/usr/bin/btrfs",
  "/usr/bin/dd",
  "/usr/bin/mkfs.btrfs",
  "/usr/bin/mount",
  "/usr/bin/systemctl",
  "/usr/bin/truncate",
  "/usr/bin/umount",
]) {
  await fs.promises.access(executable, fs.constants.X_OK);
}

const apiPath = path.join(
  releaseRoot,
  "native",
  "privileged-physical-api.json",
);
const api = JSON.parse(await fs.promises.readFile(apiPath, "utf8"));
if (
  api.format !== "pi-workflow-privileged-physical-api"
  || api.formatVersion !== 1
  || api.productionAdmission !== false
) {
  throw new Error("Quota acceptance release lacks closed physical authority");
}
const quotaApi = api.operations.find(operation =>
  operation.operation === "manage-run-quota");
const helperApi = api.operations.find(operation =>
  operation.operation === "replace-workspace");
const deletionApi = api.operations.find(operation =>
  operation.operation === "retire-subvolume");
if (
  !quotaApi
  || !helperApi
  || !deletionApi
  || quotaApi.availability !== "existing-traditional-qgroups-only"
  || quotaApi.maximumExclusiveBytes !== "4294967296"
  || !/^sha256:[a-f0-9]{64}$/u.test(quotaApi.policyHash)
) {
  throw new Error("Quota acceptance release changed storage policy");
}
const binaries = {
  quota: path.join(releaseRoot, "native", quotaApi.clientFile),
  helper: path.join(releaseRoot, "native", helperApi.clientFile),
  deletion: path.join(releaseRoot, "native", deletionApi.clientFile),
};
for (const [kind, binary] of Object.entries(binaries)) {
  const expected = {
    quota: quotaApi.clientSha256,
    helper: helperApi.clientSha256,
    deletion: deletionApi.clientSha256,
  }[kind];
  await assertSha256(binary, expected);
}

await command("/usr/bin/systemctl", [
  "start",
  "pi-workflow-physical-broker.socket",
]);
await command("/usr/bin/systemctl", [
  "start",
  "pi-workflow-physical-broker.service",
]);
const brokerPid = (await command("/usr/bin/systemctl", [
  "show",
  "--property=MainPID",
  "--value",
  "pi-workflow-physical-broker.service",
])).trim();
if (!/^[1-9][0-9]*$/u.test(brokerPid)) {
  throw new Error("Quota acceptance physical broker is inactive");
}
const installedBroker = `/proc/${brokerPid}/exe`;
await assertSha256(installedBroker, api.broker.sha256);
await assertSha256(
  "/usr/lib/pi-workflows/launcher/workflow-btrfs-helper-worker",
  helperApi.workerSha256,
);

await fs.promises.mkdir(scratchParent, { recursive: true });
const root = await fs.promises.mkdtemp(
  path.join(scratchParent, "workflow-quota-acceptance-"),
);
const enabled = filesystemFixture(root, "enabled");
const auxiliary = filesystemFixture(root, "auxiliary");
const disabled = filesystemFixture(root, "disabled");
const observations = [];
let enabledMounted = false;
let auxiliaryMounted = false;
let disabledMounted = false;
try {
  await createFilesystem(enabled, "12G");
  enabledMounted = true;
  await command("/usr/bin/btrfs", ["quota", "enable", enabled.mount]);
  await waitForRescan(enabled.mount);

  const runId = `flow_${crypto.randomBytes(16).toString("hex")}`;
  const expectedQgroupId = workflowRunQgroupId(
    runId,
    await filesystemUuid(enabled.mount),
    quotaApi.policyHash,
  );
  const source = path.join(enabled.mount, "source");
  const trees = path.join(enabled.mount, "trees");
  await command("/usr/bin/btrfs", ["subvolume", "create", source]);
  await fs.promises.mkdir(trees);
  const sourceInspection = await inspect(source);
  const initial = await quota("ensure", {
    root: trees,
    runId,
    inspection: sourceInspection,
  });
  assertQuotaObservation(initial, expectedQgroupId);
  observations.push({
    scenario: "native-quota-admission",
    qgroupId: initial.qgroupId,
    maximumExclusiveBytes: initial.maximumExclusiveBytes,
    status: "active",
  });

  const launch = await snapshot({
    source,
    parent: trees,
    name: objectName("0"),
    sourceInspection,
    readOnly: true,
    runId,
  });
  const launchPath = path.join(trees, objectName("0"));
  const launchQuota = await quota("inspect-member", {
    root: trees,
    runId,
    inspection: launch,
    subvolumeId: launch.subvolumeId,
  });
  assertQuotaObservation(launchQuota, expectedQgroupId, true);
  const workspace = await snapshot({
    source: launchPath,
    parent: trees,
    name: objectName("1"),
    sourceInspection: launch,
    readOnly: false,
    runId,
  });
  const workspacePath = path.join(trees, objectName("1"));
  const workspaceQuota = await quota("inspect-member", {
    root: trees,
    runId,
    inspection: workspace,
    subvolumeId: workspace.subvolumeId,
  });
  assertQuotaObservation(workspaceQuota, expectedQgroupId, true);

  const checkpoint = await snapshot({
    source: workspacePath,
    parent: trees,
    name: objectName("2"),
    sourceInspection: workspace,
    readOnly: true,
    runId,
  });
  const checkpointPath = path.join(trees, objectName("2"));
  const checkpointQuota = await quota("inspect-member", {
    root: trees,
    runId,
    inspection: checkpoint,
    subvolumeId: checkpoint.subvolumeId,
  });
  assertQuotaObservation(checkpointQuota, expectedQgroupId, true);

  const branch = await snapshot({
    source: checkpointPath,
    parent: trees,
    name: objectName("3"),
    sourceInspection: checkpoint,
    readOnly: false,
    runId,
  });
  const branchPath = path.join(trees, objectName("3"));
  const branchQuota = await quota("inspect-member", {
    root: trees,
    runId,
    inspection: branch,
    subvolumeId: branch.subvolumeId,
  });
  assertQuotaObservation(branchQuota, expectedQgroupId, true);
  const proposal = await snapshot({
    source: workspacePath,
    parent: trees,
    name: objectName("6"),
    sourceInspection: workspace,
    readOnly: true,
    runId,
  });
  const proposalPath = path.join(trees, objectName("6"));
  const candidate = await snapshot({
    source: proposalPath,
    parent: trees,
    name: objectName("7"),
    sourceInspection: proposal,
    readOnly: false,
    runId,
  });
  const candidatePath = path.join(trees, objectName("7"));
  const final = await snapshot({
    source: candidatePath,
    parent: trees,
    name: objectName("8"),
    sourceInspection: candidate,
    readOnly: true,
    runId,
  });
  for (const object of [proposal, candidate, final]) {
    const member = await quota("inspect-member", {
      root: trees,
      runId,
      inspection: object,
      subvolumeId: object.subvolumeId,
    });
    assertQuotaObservation(member, expectedQgroupId, true);
  }
  observations.push({
    scenario: "snapshot-inheritance",
    members: [
      launch.subvolumeId,
      workspace.subvolumeId,
      checkpoint.subvolumeId,
      branch.subvolumeId,
      proposal.subvolumeId,
      candidate.subvolumeId,
      final.subvolumeId,
    ],
    roles: ["Q", "W", "S", "R", "P", "C", "F"],
    relation: true,
  });

  await createFilesystem(auxiliary, "2G");
  auxiliaryMounted = true;
  await command("/usr/bin/btrfs", ["quota", "enable", auxiliary.mount]);
  await waitForRescan(auxiliary.mount);
  const auxiliarySource = path.join(auxiliary.mount, "source");
  const auxiliaryTrees = path.join(auxiliary.mount, "trees");
  await command("/usr/bin/btrfs", [
    "subvolume",
    "create",
    auxiliarySource,
  ]);
  await fs.promises.mkdir(auxiliaryTrees);
  const auxiliarySourceInspection = await inspect(auxiliarySource);
  const auxiliaryQgroupId = workflowRunQgroupId(
    runId,
    auxiliarySourceInspection.filesystemUuid,
    quotaApi.policyHash,
  );
  const auxiliaryQuota = await quota("ensure", {
    root: auxiliaryTrees,
    runId,
    inspection: auxiliarySourceInspection,
  });
  assertQuotaObservation(auxiliaryQuota, auxiliaryQgroupId);
  const auxiliaryObject = await snapshot({
    source: auxiliarySource,
    parent: auxiliaryTrees,
    name: objectName("5"),
    sourceInspection: auxiliarySourceInspection,
    readOnly: true,
    runId,
  });
  const auxiliaryMember = await quota("inspect-member", {
    root: auxiliaryTrees,
    runId,
    inspection: auxiliaryObject,
    subvolumeId: auxiliaryObject.subvolumeId,
  });
  assertQuotaObservation(auxiliaryMember, auxiliaryQgroupId, true);
  if (auxiliaryQgroupId === expectedQgroupId) {
    throw new Error("Independent filesystems shared qgroup authority");
  }
  observations.push({
    scenario: "independent-auxiliary-filesystem",
    primaryQgroupId: expectedQgroupId,
    auxiliaryQgroupId,
    relation: true,
  });

  const write = await commandResult("/usr/bin/dd", [
    "if=/dev/urandom",
    `of=${path.join(workspacePath, "incompressible")}`,
    "bs=16M",
    "count=320",
    "status=none",
  ], { maximumOutputBytes: 16 * 1024 });
  if (
    write.code === 0
    || !/(Disk quota exceeded|EDQUOT)/iu.test(write.stderr)
  ) {
    throw new Error("Native run qgroup did not enforce aggregate EDQUOT");
  }
  const afterExhaustion = await quotaResult("inspect", {
    root: trees,
    runId,
    inspection: workspace,
  });
  if (
    afterExhaustion.kind === "error"
    && afterExhaustion.errno !== 122
  ) {
    throw new Error("Native quota exhaustion changed failure class");
  }
  observations.push({
    scenario: "aggregate-exclusive-edquot",
    writeExitCode: write.code,
    errno: 122,
    inspection: afterExhaustion.kind,
  });

  for (const object of [
    { path: workspacePath, inspection: workspace },
    { path: branchPath, inspection: branch },
    { path: candidatePath, inspection: candidate },
    { path: proposalPath, inspection: proposal },
    {
      path: path.join(trees, objectName("8")),
      inspection: final,
    },
    { path: launchPath, inspection: launch },
  ]) {
    await retire(trees, path.basename(object.path), object.inspection);
  }
  const retainedCheckpoint = await quota("inspect-member", {
    root: trees,
    runId,
    inspection: checkpoint,
    subvolumeId: checkpoint.subvolumeId,
  });
  assertQuotaObservation(
    retainedCheckpoint,
    expectedQgroupId,
    true,
  );
  observations.push({
    scenario: "terminal-checkpoint-retention",
    retainedRole: "S",
    qgroup: "active",
    relation: true,
  });
  await command("/usr/bin/systemctl", [
    "restart",
    "pi-workflow-physical-broker.service",
  ]);
  await retire(trees, objectName("2"), checkpoint);
  await quota("remove", {
    root: trees,
    runId,
    inspection: sourceInspection,
  });
  await quota("remove", {
    root: trees,
    runId,
    inspection: sourceInspection,
  });
  const removed = await quotaResult("inspect", {
    root: trees,
    runId,
    inspection: sourceInspection,
  });
  if (removed.kind !== "error" || removed.errno !== 2) {
    throw new Error("Native quota cleanup left run authority");
  }
  observations.push({
    scenario: "recoverable-native-cleanup",
    subvolumes: "absent",
    qgroup: "absent",
    repeatedRemoval: "idempotent",
    brokerRestartBeforeRemoval: "recovered",
  });
  await retire(
    auxiliaryTrees,
    objectName("5"),
    auxiliaryObject,
  );
  await quota("remove", {
    root: auxiliaryTrees,
    runId,
    inspection: auxiliarySourceInspection,
  });
  await command("/usr/bin/btrfs", [
    "subvolume",
    "delete",
    auxiliarySource,
  ]);
  await command("/usr/bin/umount", [auxiliary.mount]);
  auxiliaryMounted = false;

  const hostileRunId = `flow_${crypto.randomBytes(16).toString("hex")}`;
  const hostileQgroupId = workflowRunQgroupId(
    hostileRunId,
    sourceInspection.filesystemUuid,
    quotaApi.policyHash,
  );
  const hostileCliId = qgroupCliId(hostileQgroupId);
  await command("/usr/bin/btrfs", [
    "qgroup",
    "create",
    hostileCliId,
    enabled.mount,
  ]);
  await command("/usr/bin/btrfs", [
    "qgroup",
    "limit",
    "-e",
    "64M",
    hostileCliId,
    enabled.mount,
  ]);
  const hostile = await quotaResult("ensure", {
    root: trees,
    runId: hostileRunId,
    inspection: sourceInspection,
  });
  if (hostile.kind !== "error" || hostile.errno !== 117) {
    throw new Error("Native quota admission repaired hostile authority");
  }
  await command("/usr/bin/btrfs", [
    "qgroup",
    "destroy",
    hostileCliId,
    enabled.mount,
  ]);
  observations.push({
    scenario: "hostile-preexisting-qgroup",
    errno: hostile.errno,
    result: "failed-closed",
  });

  await command("/usr/bin/btrfs", ["subvolume", "delete", source]);
  await command("/usr/bin/umount", [enabled.mount]);
  enabledMounted = false;

  await createFilesystem(disabled, "2G");
  disabledMounted = true;
  const disabledSource = path.join(disabled.mount, "source");
  const disabledTrees = path.join(disabled.mount, "trees");
  await command("/usr/bin/btrfs", [
    "subvolume",
    "create",
    disabledSource,
  ]);
  await fs.promises.mkdir(disabledTrees);
  const disabledInspection = await inspect(disabledSource);
  const unavailable = await quotaResult("ensure", {
    root: disabledTrees,
    runId: `flow_${crypto.randomBytes(16).toString("hex")}`,
    inspection: disabledInspection,
  });
  if (unavailable.kind !== "error" || unavailable.errno !== 107) {
    throw new Error("Quota-disabled filesystem did not remain optional");
  }
  const unbounded = await snapshot({
    source: disabledSource,
    parent: disabledTrees,
    name: objectName("4"),
    sourceInspection: disabledInspection,
    readOnly: false,
  });
  await retire(
    disabledTrees,
    objectName("4"),
    unbounded,
  );
  observations.push({
    scenario: "quota-disabled-source",
    ensureErrno: unavailable.errno,
    runtimeAction: "run-without-limit",
    quotasEnabledByRuntime: false,
  });
  const full = await commandResult("/usr/bin/dd", [
    "if=/dev/urandom",
    `of=${path.join(disabledSource, "filesystem-full")}`,
    "bs=16M",
    "count=192",
    "status=none",
  ], { maximumOutputBytes: 16 * 1024 });
  if (
    full.code === 0
    || !/(No space left on device|ENOSPC)/iu.test(full.stderr)
  ) {
    throw new Error("Quota-disabled filesystem did not report ENOSPC");
  }
  await fs.promises.rm(path.join(
    disabledSource,
    "filesystem-full",
  ), { force: true });
  observations.push({
    scenario: "filesystem-enospc",
    writeExitCode: full.code,
    errno: 28,
    quotasEnabled: false,
  });
  await command("/usr/bin/btrfs", [
    "subvolume",
    "delete",
    disabledSource,
  ]);
  await command("/usr/bin/umount", [disabled.mount]);
  disabledMounted = false;
} finally {
  if (enabledMounted) {
    await commandResult("/usr/bin/umount", [enabled.mount]);
  }
  if (auxiliaryMounted) {
    await commandResult("/usr/bin/umount", [auxiliary.mount]);
  }
  if (disabledMounted) {
    await commandResult("/usr/bin/umount", [disabled.mount]);
  }
  await fs.promises.rm(root, { recursive: true, force: true });
}

if (await exists(root)) {
  throw new Error("Quota acceptance leaked its filesystem fixtures");
}
const body = {
  format: "pi-workflow-disposable-host-quota-acceptance",
  formatVersion: 2,
  productionAdmission: false,
  testAdmission: "disposable-host",
  host: {
    hostname: os.hostname(),
    kernel: os.release(),
  },
  release: {
    storagePolicyHash: quotaApi.policyHash,
    brokerSha256: api.broker.sha256,
    quotaClientSha256: quotaApi.clientSha256,
    helperClientSha256: helperApi.clientSha256,
    helperWorkerSha256: helperApi.workerSha256,
    deletionClientSha256: deletionApi.clientSha256,
  },
  observations,
  cleanup: {
    mounts: "absent",
    qgroups: "absent",
    images: "absent",
  },
};
process.stdout.write(`${JSON.stringify(body)}\n`);

function filesystemFixture(parent, name) {
  return {
    image: path.join(parent, `${name}.img`),
    mount: path.join(parent, `${name}-mount`),
  };
}

async function createFilesystem(fixture, size) {
  await fs.promises.mkdir(fixture.mount);
  await command("/usr/bin/truncate", ["-s", size, fixture.image]);
  await command("/usr/bin/mkfs.btrfs", ["-q", "-f", fixture.image]);
  await command("/usr/bin/mount", [
    "-o",
    "loop,compress=no",
    fixture.image,
    fixture.mount,
  ]);
}

async function filesystemUuid(target) {
  const output = await command("/usr/bin/btrfs", [
    "filesystem",
    "show",
    "--raw",
    target,
  ]);
  const value = /uuid:\s+([a-f0-9-]{36})/iu.exec(output)?.[1];
  if (!value) throw new Error("Btrfs filesystem lacks UUID evidence");
  return value.toLowerCase();
}

async function inspect(target) {
  const result = await nativeJson(
    binaries.helper,
    ["inspect"],
    [directoryFd(target)],
  );
  if (
    result.ok !== true
    || result.operation !== "inspect"
    || result.format !== "pi-workflow-btrfs-inspection"
  ) {
    throw new Error("Native Btrfs inspection changed shape");
  }
  return result;
}

async function snapshot(input) {
  const result = await nativeJson(
    binaries.helper,
    [
      "snapshot",
      input.name,
      input.sourceInspection.filesystemUuid,
      input.sourceInspection.metadataUuid,
      input.sourceInspection.subvolumeUuid,
      input.sourceInspection.readOnly ? "1" : "0",
      input.readOnly ? "1" : "0",
      ...(input.runId ? [input.runId] : []),
    ],
    [directoryFd(input.source), directoryFd(input.parent)],
  );
  if (
    result.ok !== true
    || result.operation !== "snapshot"
    || result.parentUuid !== input.sourceInspection.subvolumeUuid
    || result.readOnly !== input.readOnly
    || !Number.isSafeInteger(result.snapshotIoctlErrno)
  ) {
    throw new Error("Native Btrfs snapshot changed authority");
  }
  return result;
}

async function quota(operation, input) {
  const result = await quotaResult(operation, input);
  if (result.kind === "error") {
    throw Object.assign(new Error(
      `Native quota ${operation} failed with errno ${result.errno}`,
    ), { errno: result.errno });
  }
  return result.value;
}

async function quotaResult(operation, input) {
  const output = await native(
    binaries.quota,
    [
      "quota",
      operation,
      input.runId,
      input.inspection.filesystemUuid,
      input.inspection.metadataUuid,
      ...(input.subvolumeId ? [input.subvolumeId] : []),
    ],
    [directoryFd(input.root)],
  );
  const error = /^error-v1 ([1-9][0-9]*)\n$/u.exec(output.stdout);
  if (error) return { kind: "error", errno: Number(error[1]) };
  let value;
  try {
    value = JSON.parse(output.stdout);
  } catch {
    throw new Error(`Native quota ${operation} emitted invalid evidence`);
  }
  if (
    output.code !== 0
    || value.ok !== true
    || value.qgroupId === undefined
    || value.synced !== true
  ) {
    throw new Error(`Native quota ${operation} changed response`);
  }
  return { kind: "ok", value };
}

async function retire(parent, name, inspection) {
  const status = await fs.promises.stat(parent);
  const result = await nativeJson(
    binaries.deletion,
    [
      "delete-subvolume",
      name,
      inspection.filesystemUuid,
      inspection.metadataUuid,
      inspection.subvolumeUuid,
      inspection.parentUuid,
      inspection.readOnly ? "1" : "0",
      String(status.dev),
      String(status.ino),
      "5000",
    ],
    [directoryFd(parent)],
  );
  if (
    result.ok !== true
    || result.operation !== "delete-subvolume"
    || result.name !== name
    || result.subvolumeId !== inspection.subvolumeId
    || result.synced !== true
  ) {
    throw new Error("Native subvolume cleanup changed response");
  }
}

function assertQuotaObservation(value, qgroupId, relation = false) {
  if (
    value.qgroupId !== qgroupId
    || value.maximumExclusiveBytes !== "4294967296"
    || value.relation !== relation
    || value.synced !== true
  ) {
    throw new Error("Native qgroup observation changed authority");
  }
}

function workflowRunQgroupId(runId, filesystemUuid, policyHash) {
  const digest = crypto.createHash("sha256")
    .update("pi-workflow-run-qgroup-v1\0")
    .update(runId)
    .update("\0")
    .update(filesystemUuid)
    .update("\0")
    .update(policyHash)
    .digest();
  const low = digest.readUIntBE(0, 6) || 1;
  return ((1n << 48n) | BigInt(low)).toString();
}

function qgroupCliId(value) {
  const qgroup = BigInt(value);
  if (qgroup >> 48n !== 1n) {
    throw new Error("Native qgroup is not level 1");
  }
  return `1/${qgroup & ((1n << 48n) - 1n)}`;
}

function objectName(digit) {
  return `obj_${digit.repeat(32)}`;
}

function directoryFd(target) {
  return fs.openSync(
    target,
    fs.constants.O_RDONLY
      | fs.constants.O_DIRECTORY
      | fs.constants.O_NOFOLLOW,
  );
}

async function nativeJson(file, args, descriptors) {
  const result = await native(file, args, descriptors);
  let value;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    throw new Error(
      `${file} emitted invalid JSON: ${result.stderr || result.stdout}`,
    );
  }
  if (result.code !== 0 || value.ok !== true) {
    throw new Error(
      `${file} failed: ${result.stderr || result.stdout}`,
    );
  }
  return value;
}

async function native(file, args, descriptors) {
  try {
    return await commandResult(file, args, {
      descriptors,
      maximumOutputBytes: 1024 * 1024,
    });
  } finally {
    for (const descriptor of descriptors) fs.closeSync(descriptor);
  }
}

async function waitForRescan(target) {
  for (let attempt = 0; attempt < 600; attempt++) {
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

async function assertSha256(target, expected) {
  if (
    !/^sha256:[a-f0-9]{64}$/u.test(expected)
    || `sha256:${await sha256File(target)}` !== expected
  ) {
    throw new Error(`Quota acceptance binary changed: ${target}`);
  }
}

async function sha256File(target) {
  const hash = crypto.createHash("sha256");
  const stream = fs.createReadStream(target);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

async function exists(target) {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function command(file, args) {
  const result = await commandResult(file, args);
  if (result.code !== 0) {
    throw new Error(`${file} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

async function commandResult(file, args, options = {}) {
  const child = spawn(file, args, {
    cwd: "/",
    env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
    stdio: [
      "ignore",
      "pipe",
      "pipe",
      ...(options.descriptors ?? []),
    ],
  });
  const maximum = options.maximumOutputBytes ?? 1024 * 1024;
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => {
    if (stdout.length < maximum) stdout += chunk;
  });
  child.stderr.on("data", chunk => {
    if (stderr.length < maximum) stderr += chunk;
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { code, stdout, stderr };
}
