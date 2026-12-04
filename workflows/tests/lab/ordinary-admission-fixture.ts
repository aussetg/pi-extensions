import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { WorkflowRunDatabase } from "../../src/persistence/run-database.js";
import { WorkflowPrivilegedPhysicalBroker } from "../../src/runtime/privileged-physical-broker.js";
import { WorkflowPrivilegedPhysicalClient } from "../../src/runtime/privileged-physical-client.js";
import { BtrfsNativeHelper, btrfsPhysicalAuthority } from "../../src/workspaces/btrfs-native.js";
import { terminalRunFixture } from "../fixtures/terminal-run.js";
import type { OrdinaryAdmissionStage } from "../../src/runtime/ordinary-admission-objects.js";

export const root = process.env.PI_OBJECT_ROOT ?? "";
if (process.geteuid?.() !== 0 || !/^\/lab\/workspaces\/remediation-r05-objects-[a-f0-9]{12}$/u.test(root)) {
  throw new Error("Ordinary admission requires the isolated root lab");
}
export const release = path.join(root, "release");
export const helper = new BtrfsNativeHelper({ helperPath: path.join(release, "native/workflow-btrfs-helper-client") });
const DIRECTORY = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;

export async function fixture(name: string, existing = false, quota = false, readAgent = false) {
  if (!/^[a-z0-9-]+$/u.test(name)) throw new Error("Unsafe fixture name");
  const directory = path.join(root, quota ? "quota" : "", name);
  const runId = `flow_${crypto.createHash("sha256").update(name).digest("hex").slice(0, 32)}`;
  const runDirectory = path.join(directory, runId);
  const staging = path.join(root, `private-${name}`);
  const project = path.join(directory, "project");
  if (!existing) {
    fs.mkdirSync(directory, { mode: 0o755 });
    fs.chmodSync(directory, 0o755);
    fs.chownSync(directory, 1000, 1000);
    execFileSync("btrfs", ["subvolume", "create", project]);
    fs.chmodSync(project, 0o700); fs.chownSync(project, 1000, 1000);
    fs.writeFileSync(path.join(project, "body"), `body:${name}`, { mode: 0o600 });
    fs.chownSync(path.join(project, "body"), 1000, 1000);
    fs.mkdirSync(runDirectory, { mode: 0o700 }); fs.chmodSync(runDirectory, 0o700);
    fs.mkdirSync(path.join(runDirectory, "trees"), { mode: 0o700 });
    fs.chmodSync(path.join(runDirectory, "trees"), 0o700);
    fs.chownSync(path.join(runDirectory, "trees"), 1000, 1000);
    fs.mkdirSync(staging, { mode: 0o700 }); fs.chmodSync(staging, 0o700);
    const database = terminalRunFixture({
      runDir: staging, runId, projectRoot: project, sourceObjectId: `obj_${"4".repeat(32)}`,
      liveAuthority: btrfsPhysicalAuthority(await helper.inspect(project)),
      status: "queued", bootstrapFormat: "pi-workflow-btrfs-project",
      readAgent,
    });
    database.checkpointForHandoff(); database.close();
  }
  const database = WorkflowRunDatabase.open(path.join(staging, "run.sqlite"));
  const runHandle = await fs.promises.open(runDirectory, DIRECTORY);
  const stagingHandle = await fs.promises.open(staging, DIRECTORY);
  const broker = new WorkflowPrivilegedPhysicalBroker(release);
  // Real production client, parser and quota effect; only installation
  // verification and response socket transport are replaced by this fixture.
  const physical = Reflect.construct(WorkflowPrivilegedPhysicalClient, [
    release, path.join(release, "native/quota"), path.join(release, "native/quota"),
  ]) as WorkflowPrivilegedPhysicalClient;
  Reflect.set(broker, "physical", Promise.resolve(physical));
  const input = {
    runId, runDirectory, runDirectoryHandle: runHandle, admissionDirectoryHandle: stagingHandle,
    database, projectBinding: database.readProjectBinding()!,
  };
  return {
    directory, staging, project, runDirectory, runId, database, broker, input, runHandle, stagingHandle,
    target: path.join(runDirectory, "trees", input.projectBinding.launchObjectId),
    admit: (onStage?: (stage: OrdinaryAdmissionStage) => void) =>
      broker.admitOrdinaryRunStorage({ ...input, ...(onStage ? { onStage } : {}) }),
    async close() { database.close(); await Promise.all([runHandle.close(), stagingHandle.close()]); },
  };
}
