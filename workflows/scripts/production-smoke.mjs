import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { workflowCoordinatorEntryPath } from "../dist/src/runtime/entry-paths.js";

const manifest = JSON.parse(
  await fs.promises.readFile(
    new URL("../dist/runtime.json", import.meta.url),
    "utf8",
  ),
);
if (typeof manifest.version !== "string"
  || !/^[a-f0-9]{32}$/u.test(manifest.version)) {
  throw new Error("Compiled workflow runtime manifest is invalid");
}

const [extension, agentWorker, coordinator, inboxRuntime] = await Promise.all([
  import(`../dist/src/extension.js?v=${manifest.version}`),
  import("../dist/src/agents/sdk-worker.js"),
  import("../dist/src/runtime/run-coordinator.js"),
  import("../dist/src/inbox/database.js"),
]);
if (typeof extension.createWorkflowExtension !== "function"
  || typeof agentWorker.runSdkAgentWorker !== "function"
  || typeof coordinator.workflowCoordinatorMain !== "function"
  || typeof inboxRuntime.WorkflowScheduleInboxDatabase?.open !== "function") {
  throw new Error("Compiled workflow runtime exports are incomplete");
}
// The bundled ordinary coordinator must load its runtime and refuse a
// missing run directory before touching any state.
const coordinatorProbe = await run("/usr/bin/node", [workflowCoordinatorEntryPath()]);
if (coordinatorProbe.code !== 1
  || !coordinatorProbe.stderr.includes("Usage: coordinator-entry.js --run-dir ABSOLUTE_RUN_DIRECTORY")) {
  throw new Error(`Compiled coordinator startup probe failed: ${JSON.stringify(coordinatorProbe)}`);
}

const smokeRoot = await fs.promises.mkdtemp(
  path.join(os.tmpdir(), "pi-workflow-production-smoke-"),
);
try {
  const inbox = await inboxRuntime.WorkflowScheduleInboxDatabase.open(
    path.join(smokeRoot, "inbox"),
  );
  try {
    inbox.validateIntegrity();
  } finally {
    inbox.close();
  }
} finally {
  await fs.promises.rm(smokeRoot, { recursive: true, force: true });
}

for (const entryPath of [
  fileURLToPath(new URL("../dist/src/agents/private-scoped-sdk-entry.js", import.meta.url)),
  workflowCoordinatorEntryPath(),
]) {
  if (!entryPath.includes("/dist/src/") || !fs.statSync(entryPath).isFile()) {
    throw new Error(`Compiled physical entry is unavailable: ${entryPath}`);
  }
}

const btrfsHelper = fileURLToPath(
  new URL("../dist/native/workflow-btrfs-helper", import.meta.url),
);
const helperStat = fs.statSync(btrfsHelper);
if (!helperStat.isFile() || !(helperStat.mode & 0o100)) {
  throw new Error(`Compiled native Btrfs helper is unavailable: ${btrfsHelper}`);
}

const privilegedLauncher = fileURLToPath(
  new URL(
    "../dist/src/runtime/privileged-launcher-entry.js",
    import.meta.url,
  ),
);
const launcherProbe = await run(
  "/usr/bin/node",
  [privilegedLauncher, "--run-id", "invalid"],
);
if (
  launcherProbe.code !== 1
  || launcherProbe.stdout !== "error-v1 launch-failed\n"
  || !launcherProbe.stderr.includes(
    process.geteuid?.() === 0
      ? "Invalid private launch run ID"
      : "Private launcher requires root",
  )
) {
  throw new Error(
    `Compiled privileged launcher startup probe failed: ${
      JSON.stringify(launcherProbe)
    }`,
  );
}

await import("./extension-smoke.mjs");
await import("./tool-resume-smoke.mjs");

async function run(executable, args) {
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: os.tmpdir(),
      env: {
        HOME: os.tmpdir(),
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        NODE_NO_WARNINGS: "1",
        PATH: "/usr/bin",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      stdout += chunk;
    });
    child.stderr.on("data", chunk => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal) {
        reject(new Error(`Privileged launcher probe received ${signal}`));
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });
}
