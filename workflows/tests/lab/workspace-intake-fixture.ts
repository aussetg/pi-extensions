import fs from "node:fs";
import path from "node:path";
import { terminalRunFixture } from "../fixtures/terminal-run.js";
import { storageAdmissionFixture } from "./storage-admission-fixture.js";
import { WORKFLOW_RUN_PROJECT_FILE, workflowRunProjectSource } from "../../src/persistence/run-project-root.js";
import { writeWorkflowInvocationSnapshot, type WorkflowInvocationSnapshot } from "../../src/persistence/workflow-invocation.js";

/** Actual reviewed invocation + SQLite + permissions. Physical authority and
 * preverified release remain synthetic; no physical operation or agent launch. */
export async function intakeFixture(name: string, ordinary = false) {
  const f = storageAdmissionFixture(`intake-${name}`, true, true);
  fs.mkdirSync(f.directory, { mode: 0o755 });
  fs.mkdirSync(f.policy.bindingRoot, { mode: 0o711 });
  for (const p of [f.policy.userHome, f.policy.agentDir, path.dirname(f.policy.runRoot),
    f.policy.runRoot, f.runDirectory, path.join(f.policy.userHome, "project")]) {
    fs.mkdirSync(p, { mode: 0o700 }); fs.chownSync(p, 1000, 1000);
  }
  let snapshot!: WorkflowInvocationSnapshot;
  const uuid = "11111111-1111-4111-8111-111111111111";
  const db = terminalRunFixture({
    runDir: f.runDirectory, runId: f.runId, projectRoot: f.policy.userHome,
    cwdRelative: "project", sourceObjectId: `obj_${"4".repeat(32)}`,
    readAgent: !ordinary, status: "queued", onSnapshot: value => { snapshot = value; },
    liveAuthority: { format: "pi-workflow-btrfs-physical-authority",
      filesystemUuid: uuid, metadataUuid: uuid, subvolumeUuid: uuid,
      parentUuid: "00000000-0000-0000-0000-000000000000",
      receivedUuid: "00000000-0000-0000-0000-000000000000", readOnly: false },
  });
  db.checkpointForHandoff(); db.close();
  fs.chownSync(f.databasePath, 1000, 1000);
  const generated = path.join(f.directory, "snapshot");
  await writeWorkflowInvocationSnapshot(generated, snapshot);
  for (const name of ["context", "source.flow.ts"]) fs.renameSync(path.join(generated, name), path.join(f.runDirectory, name));
  fs.writeFileSync(path.join(f.runDirectory, WORKFLOW_RUN_PROJECT_FILE),
    workflowRunProjectSource(path.join(f.policy.userHome, "project")), { mode: 0o600 });
  for (const p of [path.join(f.runDirectory, "source.flow.ts"), path.join(f.runDirectory, "context"),
    ...fs.readdirSync(path.join(f.runDirectory, "context")).map(n => path.join(f.runDirectory, "context", n))]) {
    fs.chownSync(p, 1000, 1000); fs.chmodSync(p, fs.statSync(p).isDirectory() ? 0o700 : 0o600);
  }
  return { ...f, release: { ...f.release, proposalAuthority: {
    format: "pi-workflow-proposal-release-authority" as const, formatVersion: 2 as const,
    workflows: [], authorityHash: f.policy.releaseHash,
  } },
    intake: path.join(f.policy.bindingRoot, `${f.runId}.workspace-intake`) };
}
