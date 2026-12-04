import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SANDBOX = "WORKFLOW_SCHEDULE_SYSTEMD_SANDBOX";
const ROOT = "WORKFLOW_SCHEDULE_SYSTEMD_SANDBOX_ROOT";
const SYSTEMD = "/usr/lib/systemd/systemd";
const SYSTEMCTL = "/usr/bin/systemctl";
const UNSHARE = "/usr/bin/unshare";
const scriptPath = fileURLToPath(import.meta.url);
const repositoryRoot = path.resolve(path.dirname(scriptPath), "..");

if (process.env[SANDBOX] === "1") {
  await runInsideSandbox();
} else {
  await runOuterSandbox();
}

async function runOuterSandbox() {
  for (const executable of [SYSTEMD, SYSTEMCTL, UNSHARE]) {
    await fs.promises.access(executable, fs.constants.X_OK);
  }
  const root = await fs.promises.mkdtemp(
    path.join(os.homedir(), ".pi-wsi-"),
  );
  try {
    const home = path.join(root, "h path %");
    const runtime = path.join(root, "r1");
    await Promise.all([
      fs.promises.mkdir(home, { recursive: true, mode: 0o700 }),
      fs.promises.mkdir(runtime, { recursive: true, mode: 0o700 }),
    ]);
    const environment = {
      ...process.env,
      [SANDBOX]: "1",
      [ROOT]: root,
      HOME: home,
      XDG_RUNTIME_DIR: runtime,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/absent-session-bus`,
    };
    for (const name of [
      "INVOCATION_ID",
      "LISTEN_FDS",
      "LISTEN_PID",
      "NOTIFY_SOCKET",
      "TRIGGER_PATH",
      "TRIGGER_TIMER_MONOTONIC_USEC",
      "TRIGGER_TIMER_REALTIME_USEC",
      "TRIGGER_UNIT",
    ]) {
      delete environment[name];
    }
    const result = await child(UNSHARE, [
      "--user",
      "--map-current-user",
      "--mount",
      "--propagation",
      "private",
      "--fork",
      "--kill-child",
      process.execPath,
      scriptPath,
    ], {
      env: environment,
      stdio: "inherit",
      timeoutMs: 90_000,
    });
    assert.equal(
      result.code,
      0,
      `isolated systemd schedule integration exited ${result.code}`,
    );
  } finally {
    await makeRemovable(root);
    await fs.promises.rm(root, { recursive: true, force: true });
  }
}

async function runInsideSandbox() {
  const root = requiredAbsoluteEnvironment(ROOT);
  const home = requiredAbsoluteEnvironment("HOME");
  const initialRuntime = requiredAbsoluteEnvironment("XDG_RUNTIME_DIR");
  assert.equal(path.dirname(home), root);
  assert.equal(path.dirname(initialRuntime), root);
  assert.ok(
    path.basename(root).startsWith(
      ".pi-wsi-",
    ),
    "systemd integration root escaped its reserved directory",
  );

  const [
    {
      WORKFLOW_RUNTIME_API_HASH,
    },
    {
      WORKFLOW_SCHEDULE_FORMAT_VERSION,
      WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
      WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
      WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
      createWorkflowScheduleDefinition,
    },
    {
      WorkflowScheduleUnitManager,
    },
    {
      stableHash,
    },
  ] = await Promise.all([
    import("../dist/src/definition/workflow-language.js"),
    import("../dist/src/schedules/contracts.js"),
    import("../dist/src/systemd/schedule-units.js"),
    import("../dist/src/utils/hashes.js"),
  ]);

  const agentDir = path.join(home, "agent");
  const scheduleRoot = path.join(agentDir, "workflow", "schedules");
  const projectRoot = path.join(home, "project");
  const unitDirectory = path.join(home, ".config", "systemd", "user");
  const workerEntryPath = path.join(agentDir, "integration-worker.mjs");
  const reconcileEntryPath = path.join(
    agentDir,
    "integration-reconciler.mjs",
  );
  const workerLog = path.join(agentDir, "worker-events.jsonl");
  const reconcileLog = path.join(agentDir, "reconcile-events.jsonl");
  const managerLog = path.join(root, "manager.log");
  await Promise.all([
    fs.promises.mkdir(scheduleRoot, { recursive: true, mode: 0o700 }),
    fs.promises.mkdir(projectRoot, { recursive: true, mode: 0o700 }),
    fs.promises.mkdir(unitDirectory, { recursive: true, mode: 0o700 }),
  ]);
  await fs.promises.writeFile(
    path.join(unitDirectory, "default.target"),
    [
      "[Unit]",
      "Description=Isolated workflow schedule integration target",
      "Requires=basic.target",
      "After=basic.target",
      "Wants=timers.target",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );

  const workerIdentityUrl = pathToFileURL(path.join(
    repositoryRoot,
    "dist",
    "src",
    "schedules",
    "worker-identity.js",
  )).href;
  const reconcilerIdentityUrl = pathToFileURL(path.join(
    repositoryRoot,
    "dist",
    "src",
    "schedules",
    "reconciler-identity.js",
  )).href;
  await Promise.all([
    fs.promises.writeFile(workerEntryPath, `
import fs from "node:fs";
import path from "node:path";
import { assertCurrentWorkflowScheduleWorkerProcessIdentity } from ${
  JSON.stringify(workerIdentityUrl)
};
const index = process.argv.indexOf("--schedule-id");
if (index < 0 || !process.argv[index + 1]) throw new Error("missing schedule");
const scheduleId = process.argv[index + 1];
const activation =
  await assertCurrentWorkflowScheduleWorkerProcessIdentity(scheduleId);
fs.appendFileSync(
  path.join(process.env.PI_CODING_AGENT_DIR, "worker-events.jsonl"),
  JSON.stringify({ scheduleId, activation }) + "\\n",
  { mode: 0o600 },
);
`, { mode: 0o600 }),
    fs.promises.writeFile(reconcileEntryPath, `
import fs from "node:fs";
import path from "node:path";
import { assertCurrentWorkflowScheduleReconcilerProcessIdentity } from ${
  JSON.stringify(reconcilerIdentityUrl)
};
const invocationId =
  await assertCurrentWorkflowScheduleReconcilerProcessIdentity();
fs.appendFileSync(
  path.join(process.env.PI_CODING_AGENT_DIR, "reconcile-events.jsonl"),
  JSON.stringify({ invocationId }) + "\\n",
  { mode: 0o600 },
);
`, { mode: 0o600 }),
  ]);

  const due = new Date(Date.now() + 20_000);
  const onceId = `schedule_${"1".repeat(32)}`;
  const noneId = `schedule_${"2".repeat(32)}`;
  const definition = (scheduleId, catchUp) => {
    const template = {
      workflowId: "builtin:package-audit",
      workflowName: "package-audit",
      sourceHash: hash("1"),
      executableSourceHash: hash("2"),
      definitionHash: hash("3"),
      invocationSnapshotHash: hash("4"),
      inputHash: hash("5"),
      resourcesHash: hash("6"),
      workflowRuntimeApiHash: WORKFLOW_RUNTIME_API_HASH,
      routeSnapshotHash: hash("8"),
      staticResourcesHash: hash("9"),
    };
    const createdAt = new Date(Date.now() - 1_000).toISOString();
    return createWorkflowScheduleDefinition({
      formatVersion: WORKFLOW_SCHEDULE_FORMAT_VERSION,
      scheduleRuntimeApiHash: WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
      scheduleId,
      name: catchUp === "once" ? "catch-up-once" : "catch-up-none",
      createdAt,
      creator: { authority: "user", actor: "systemd-integration" },
      template: { ...template, templateHash: stableHash(template) },
      project: {
        root: projectRoot,
        cwd: ".",
        device: "1",
        inode: "1",
        projectTrusted: true,
      },
      calendar: {
        onCalendar: systemdUtc(due),
        timezone: "UTC",
        catchUp,
      },
      execution: {
        overlap: "skip",
        minimumSpacingMs: WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
        maximumConsecutiveFailures:
          WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
        lease: {
          maximumRuns: 1,
          validUntil: new Date(Date.now() + 86_400_000).toISOString(),
        },
      },
      safety: {
        concurrency: 1,
        maximumAgentLaunches: 1,
        memoryBytes: 512 * 1024 ** 2,
        tasks: 64,
        cpuQuotaPercent: 100,
        cpuWeight: 100,
        outputBytes: 1024 * 1024,
        commandTimeoutMs: 60_000,
        runWallClockMs: 600_000,
        agentWallClockMs: 600_000,
        inferenceRequestsPerAgent: 50,
        inferenceCostStopCents: 5,
        inferenceTimeoutMs: 120_000,
      },
    });
  };
  const once = definition(onceId, "once");
  const none = definition(noneId, "none");
  const manager = new WorkflowScheduleUnitManager({
    nodePath: process.execPath,
    workerEntryPath,
    reconcileEntryPath,
    agentDir,
    scheduleRoot,
    unitDirectory,
  });

  let userManager;
  try {
    userManager = await startUserManager(managerLog);
    for (const candidate of [once, none]) {
      const projection = manager.projection(candidate);
      await fs.promises.mkdir(path.dirname(projection.definitionPath), {
        recursive: true,
        mode: 0o700,
      });
      await fs.promises.writeFile(
        projection.definitionPath,
        `${JSON.stringify(candidate)}\n`,
        { mode: 0o600 },
      );
      const installed = await manager.install(candidate);
      assert.equal(installed.exact, true);
      assert.equal(installed.reconcilerEnabled, true);
      assert.equal(installed.enabled, false);
      const sourcePath = await systemctl([
        "show",
        projection.timerUnit,
        "--property=SourcePath",
        "--value",
      ]);
      assert.equal(sourcePath.stdout.trim(), projection.definitionPath);
      const enabled = await manager.enable(candidate);
      assert.equal(enabled.enabled, true);
      assert.equal(enabled.active, true);
    }
    assert.ok(
      Date.now() < due.getTime() - 2_000,
      "systemd integration setup did not finish before its test elapse",
    );
    assert.equal(await exists(workerLog), false);
    await stopUserManager(userManager);
    userManager = undefined;

    await delay(Math.max(0, due.getTime() + 1_000 - Date.now()));
    const restartRuntime = path.join(root, "r2");
    await fs.promises.mkdir(restartRuntime, { mode: 0o700 });
    process.env.XDG_RUNTIME_DIR = restartRuntime;
    process.env.DBUS_SESSION_BUS_ADDRESS =
      `unix:path=${restartRuntime}/absent-session-bus`;
    userManager = await startUserManager(managerLog);

    await waitFor(async () => {
      const events = await jsonLines(reconcileLog);
      return events.length >= 1;
    }, 10_000, "startup reconciliation service");
    await waitFor(async () => {
      const events = await jsonLines(workerLog);
      return events.some(event => event.scheduleId === onceId);
    }, 15_000, "persistent timer catch-up");
    await delay(1_500);

    const workerEvents = await jsonLines(workerLog);
    assert.equal(
      workerEvents.filter(event => event.scheduleId === onceId).length,
      1,
      "persistent timer did not coalesce to exactly one catch-up",
    );
    assert.equal(
      workerEvents.some(event => event.scheduleId === noneId),
      false,
      "non-persistent timer unexpectedly caught up",
    );
    assert.match(
      workerEvents.find(event => event.scheduleId === onceId)
        .activation.systemdInvocationId,
      /^[a-f0-9]{32}$/u,
    );
    assert.ok(Number.isFinite(Date.parse(
      workerEvents.find(event => event.scheduleId === onceId).activation.nominalAt,
    )), "actual timer delivery did not carry its required realtime elapse");
    const reconcilerEvents = await jsonLines(reconcileLog);
    assert.match(reconcilerEvents[0].invocationId, /^[a-f0-9]{32}$/u);

    const driftedProjection = manager.projection(none);
    await fs.promises.appendFile(
      driftedProjection.timerPath,
      "# integration drift\n",
    );
    assert.equal((await manager.inspect(none)).timerFile, "drifted");
    assert.equal((await manager.install(none)).timerFile, "exact");

    // Byte-identical fragments are not exact when systemd merges drop-ins.
    // Exercise instance, template and type-wide inheritance without deleting
    // any user configuration: every file is in this isolated test root.
    for (const [directory, contents] of [
      [`${driftedProjection.timerUnit}.d`, "[Timer]\nOnCalendar=\nOnCalendar=2099-01-01 00:00:00 UTC\n"],
      [`${driftedProjection.serviceUnit}.d`, "[Service]\nTimeoutStartSec=7s\n"],
      [`${driftedProjection.serviceTemplateUnit}.d`, "[Service]\nTimeoutStartSec=8s\n"],
      ["service.d", "[Service]\nTimeoutStartSec=9s\n"],
      ["timer.d", "[Timer]\nAccuracySec=2s\n"],
    ]) {
      const dropIn = path.join(unitDirectory, directory);
      await fs.promises.mkdir(dropIn);
      await fs.promises.writeFile(path.join(dropIn, "review.conf"), contents);
      await systemctl(["daemon-reload"]);
      const changed = await manager.inspect(none);
      assert.equal(changed.timerFile, "exact");
      assert.equal(changed.serviceFile, "exact");
      assert.equal(changed.exact, false, `missed ${directory}`);
      await assert.rejects(manager.install(none), /drifted|bootstrap is incomplete/);
      assert.equal(await exists(path.join(dropIn, "review.conf")), true);
      await fs.promises.rm(dropIn, { recursive: true });
      await systemctl(["daemon-reload"]);
      assert.equal((await manager.inspect(none)).exact, true);
    }

    await systemctl([
      "disable",
      "--now",
      manager.projection(once).timerUnit,
      manager.projection(none).timerUnit,
    ]);
    await Promise.all([
      fs.promises.rm(manager.projection(once).timerPath),
      fs.promises.rm(manager.projection(none).timerPath),
    ]);
    await systemctl(["daemon-reload"]);
    assert.equal(await exists(manager.projection(once).timerPath), false);
    assert.equal(await exists(manager.projection(none).timerPath), false);
    process.stdout.write(
      "isolated systemd schedule integration: passed\n",
    );
  } catch (error) {
    const log = await fs.promises.readFile(managerLog, "utf8")
      .catch(() => "");
    if (log) process.stderr.write(`\n--- isolated user manager ---\n${log}`);
    throw error;
  } finally {
    if (userManager) await stopUserManager(userManager).catch(() => undefined);
  }
}

async function startUserManager(logPath) {
  const output = fs.openSync(logPath, "a", 0o600);
  const manager = spawn(SYSTEMD, ["--user", "--unit=default.target"], {
    env: process.env,
    stdio: ["ignore", output, output],
  });
  fs.closeSync(output);
  await waitFor(async () => {
    if (manager.exitCode !== null) {
      throw new Error(`isolated user manager exited ${manager.exitCode}`);
    }
    const result = await child(SYSTEMCTL, [
      "--user",
      "is-system-running",
    ], { env: process.env, timeoutMs: 1_000 });
    return result.code === 0;
  }, 10_000, "isolated user manager startup");
  const fragment = await systemctl([
    "show",
    "default.target",
    "--property=FragmentPath",
    "--value",
  ]);
  assert.equal(
    fragment.stdout.trim(),
    path.join(process.env.HOME, ".config", "systemd", "user", "default.target"),
    "systemctl connected to a user manager outside the sandbox",
  );
  return manager;
}

async function stopUserManager(manager) {
  if (manager.exitCode !== null) return;
  await systemctl(["exit"]);
  if (manager.exitCode !== null) return;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      manager.kill("SIGKILL");
      reject(new Error("isolated user manager did not exit"));
    }, 10_000);
    manager.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

async function systemctl(args) {
  const result = await child(SYSTEMCTL, ["--user", ...args], {
    env: process.env,
    timeoutMs: 15_000,
  });
  assert.equal(
    result.code,
    0,
    `systemctl ${args[0]} failed: ${result.stderr.trim()}`,
  );
  return result;
}

async function child(executable, args, options = {}) {
  return await new Promise((resolve, reject) => {
    const childProcess = spawn(executable, args, {
      env: options.env,
      stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    if (childProcess.stdout) {
      childProcess.stdout.setEncoding("utf8");
      childProcess.stdout.on("data", chunk => { stdout += chunk; });
    }
    if (childProcess.stderr) {
      childProcess.stderr.setEncoding("utf8");
      childProcess.stderr.on("data", chunk => { stderr += chunk; });
    }
    const timeout = options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          childProcess.kill("SIGKILL");
          reject(new Error(`${executable} timed out`));
        }, options.timeoutMs);
    childProcess.once("error", reject);
    childProcess.once("exit", (code, signal) => {
      if (timeout) clearTimeout(timeout);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function waitFor(condition, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await delay(50);
  }
}

async function jsonLines(filePath) {
  const source = await fs.promises.readFile(filePath, "utf8")
    .catch(error => {
      if (error?.code === "ENOENT") return "";
      throw error;
    });
  return source.split("\n").filter(Boolean).map(line => JSON.parse(line));
}

async function makeRemovable(root) {
  for (const runtime of ["r1", "r2"]) {
    await fs.promises.chmod(
      path.join(root, runtime, "systemd", "inaccessible"),
      0o700,
    ).catch(() => undefined);
  }
  await fs.promises.chmod(root, 0o700).catch(() => undefined);
}

function systemdUtc(date) {
  return `${date.toISOString().slice(0, 10)} ${
    date.toISOString().slice(11, 19)
  } UTC`;
}

function hash(scalar) {
  return `sha256:${scalar.repeat(64)}`;
}

function requiredAbsoluteEnvironment(name) {
  const value = process.env[name];
  if (!value || !path.isAbsolute(value)) {
    throw new Error(`${name} must be an absolute path`);
  }
  return path.resolve(value);
}

async function exists(filePath) {
  try {
    await fs.promises.lstat(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}
