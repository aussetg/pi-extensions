import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { agentWorkerEntryPath } from "../dist/src/agents/entry-paths.js";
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

const [extension, agentWorker, coordinator] = await Promise.all([
  import(`../dist/src/extension.js?v=${manifest.version}`),
  import("../dist/src/agents/sdk-worker.js"),
  import("../dist/src/runtime/run-coordinator.js"),
]);
if (typeof extension.createWorkflowExtension !== "function"
  || typeof agentWorker.agentWorkerMain !== "function"
  || typeof coordinator.workflowCoordinatorMain !== "function") {
  throw new Error("Compiled workflow runtime exports are incomplete");
}

for (const entryPath of [agentWorkerEntryPath(), workflowCoordinatorEntryPath()]) {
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
