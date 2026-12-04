import fs from "node:fs";
import path from "node:path";
import { WorkflowRunDatabase, WorkflowRunDatabaseReader } from "../../src/persistence/run-database.js";
import { prepareWorkflowPrivilegedStorageRun } from "../../src/runtime/privileged-run-binding.js";
import { withStorageAdmissionCustody } from "../../src/runtime/storage-admission-custody.js";
import { recordAdmissionProgress, storageAdmissionFixture } from "./storage-admission-fixture.js";

const boundary = process.argv[2];
const retry = process.argv[3] === "retry";
if (!["intent", "claimed", "imported", "operated", "output-synced", "published", "released"].includes(boundary)) {
  throw new Error("Unknown bounded crash stage");
}
const f = storageAdmissionFixture(`kill-${boundary}`, retry);
const prepared = await prepareWorkflowPrivilegedStorageRun(f.runId, f.policy, { preverifiedRelease: f.release });
try {
  await withStorageAdmissionCustody(prepared, async target => {
    const database = WorkflowRunDatabase.open(target);
    try { recordAdmissionProgress(database); database.checkpointForHandoff(); } finally { database.close(); }
  }, stage => {
    if (!retry && stage === boundary) {
      fs.writeFileSync(path.join(f.directory, "kill.json"), JSON.stringify({ stage, pid: process.pid, productionAdmission: false }));
      process.kill(process.pid, "SIGKILL");
    }
  });
  if (!retry) throw new Error("Requested crash stage was not reached");
  const reader = WorkflowRunDatabaseReader.open(f.databasePath);
  try {
    reader.validateIntegrity();
    if (reader.listRunStorageQuotas().length !== 1) throw new Error("Missing recovered accounting");
  } finally { reader.close(); }
  const stat = fs.statSync(f.runDirectory);
  if (stat.uid !== 1000 || stat.gid !== 1000 || (stat.mode & 0o7777) !== 0o700) throw new Error("Custody was not restored");
  fs.writeFileSync(path.join(f.directory, "retry.json"), JSON.stringify({ boundary, recovered: true, productionAdmission: false }));
} finally { await prepared.dispose(); }
