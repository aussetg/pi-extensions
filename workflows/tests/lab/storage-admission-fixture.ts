import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { terminalRunFixture } from "../fixtures/terminal-run.js";
import type { WorkflowPrivilegedLaunchPolicy } from "../../src/runtime/privileged-run-binding.js";
import type { VerifiedWorkflowRelease } from "../../src/runtime/release-manifest.js";
import { WORKFLOW_STORAGE_POLICY } from "../../src/workspaces/storage-policy.js";
import type { WorkflowRunDatabase } from "../../src/persistence/run-database.js";

const hash = `sha256:${"a".repeat(64)}`;
const uuid = "11111111-1111-4111-8111-111111111111";

export function storageAdmissionFixture(name: string, existing = false, readAgent = false) {
  const workspace = process.env.PI_CUSTODY_WORKSPACE ?? "";
  const root = process.env.PI_CUSTODY_ROOT ?? "";
  if (process.geteuid?.() !== 0
    || !/^\/lab\/workspaces\/remediation-r03-custody-[a-f0-9]{12}$/u.test(workspace)
    || !/^\/lab\/remediation-r03-custody-[a-f0-9]{12}$/u.test(root)
    || !/^[a-z0-9-]+$/u.test(name)) throw new Error("Requires the isolated custody lab");
  const runId = `flow_${crypto.createHash("sha256").update(name).digest("hex").slice(0, 32)}`;
  const directory = path.join(workspace, name);
  const userHome = path.join(directory, "user");
  const agentDir = path.join(userHome, "agent");
  const runRoot = path.join(agentDir, "workflow", "runs");
  const runDirectory = path.join(runRoot, runId);
  const bindingRoot = path.join(root, name);
  const policy: WorkflowPrivilegedLaunchPolicy = {
    userHome, agentDir, runRoot, bindingRoot,
    releaseRoot: path.join(root, hash.slice(7)), releaseHash: hash,
    releaseAttestationPath: path.join(root, "unused-attestation.json"),
    admission: "guest", storageUid: 1000, storageGid: 1000,
  };
  // Only installed-release verification is supplied, not filesystem metadata
  // or SQLite. No installed release or physical broker is invoked here.
  const release = {
    root: policy.releaseRoot, manifestPath: path.join(policy.releaseRoot, "release.json"),
    manifest: { releaseHash: hash, productionAdmission: false },
  } as VerifiedWorkflowRelease;
  if (!existing) {
    fs.mkdirSync(directory, { mode: 0o755 });
    fs.chmodSync(directory, 0o755);
    fs.mkdirSync(bindingRoot, { mode: 0o711 });
    fs.chmodSync(bindingRoot, 0o711);
    for (const dir of [userHome, agentDir, path.join(agentDir, "workflow"), runRoot, runDirectory]) {
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      fs.chownSync(dir, 1000, 1000);
    }
    const database = terminalRunFixture({
      runDir: runDirectory, runId, projectRoot: userHome,
      sourceObjectId: `obj_${"4".repeat(32)}`,
      status: "queued", bootstrapFormat: "pi-workflow-btrfs-project", readAgent,
      liveAuthority: {
        format: "pi-workflow-btrfs-physical-authority", filesystemUuid: uuid, metadataUuid: uuid,
        subvolumeUuid: uuid, parentUuid: "00000000-0000-0000-0000-000000000000",
        receivedUuid: "00000000-0000-0000-0000-000000000000", readOnly: false,
      },
    });
    database.checkpointForHandoff();
    database.close();
    fs.chownSync(path.join(runDirectory, "run.sqlite"), 1000, 1000);
  }
  return {
    directory, policy, release, runId, runDirectory,
    databasePath: path.join(runDirectory, "run.sqlite"),
    privateDatabasePath: path.join(bindingRoot, `${runId}.storage-admission`, "run.sqlite"),
  };
}

/** Synthetic quota observation, persisted through the real run SQLite API. */
export function recordAdmissionProgress(database: WorkflowRunDatabase) {
  database.recordRunStorageQuota({
    filesystemUuid: uuid, metadataUuid: uuid, qgroupId: "123",
    statusFlags: "1", referencedBytes: "4096", exclusiveBytes: "4096",
    maximumExclusiveBytes: String(WORKFLOW_STORAGE_POLICY.qgroup.maximumExclusiveBytesPerRunAndFilesystem),
    receiptHash: hash, observedAt: "2026-09-08T00:00:00.000Z",
  });
}
