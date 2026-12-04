import fs from "node:fs";
import path from "node:path";
import { terminalRunFixture } from "../fixtures/terminal-run.js";
import { writeWorkflowInvocationSnapshot, type WorkflowInvocationSnapshot } from "../../src/persistence/workflow-invocation.js";
if (process.geteuid?.() !== 1000) throw new Error("Publication fixture input requires ordinary identity");
const [root, runId] = process.argv.slice(2);
if (!root || !runId) throw new Error("Missing publication fixture input");
const runDir = path.join(root, "runs", runId), seed = path.join(root, "seed");
await fs.promises.mkdir(seed);
let snapshot!: WorkflowInvocationSnapshot;
const uuid = "11111111-1111-4111-8111-111111111111";
const database = terminalRunFixture({
  runDir: seed, projectRoot: root, runId, sourceObjectId: `obj_${"b".repeat(32)}`,
  status: "queued", readAgent: true, onSnapshot: value => { snapshot = value; },
  liveAuthority: {
    format: "pi-workflow-btrfs-physical-authority", filesystemUuid: uuid, metadataUuid: uuid, subvolumeUuid: uuid,
    parentUuid: "00000000-0000-0000-0000-000000000000",
    receivedUuid: "00000000-0000-0000-0000-000000000000", readOnly: false,
  },
});
const original = database.readRun();
database.checkpointForHandoff(); database.close();
await writeWorkflowInvocationSnapshot(runDir, snapshot);
await fs.promises.rename(path.join(seed, "run.sqlite"), path.join(runDir, "run.sqlite"));
process.stdout.write(JSON.stringify(original) + "\n");
