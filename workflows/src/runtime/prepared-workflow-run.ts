import fs from "node:fs";
import path from "node:path";
import { WorkflowArtifactStore } from "../artifacts/store.js";
import { SandboxedCommandExecutor } from "../commands/executor.js";
import { parseWorkflow } from "../definition/workflow-frontend.js";
import { WorkflowRunDatabase } from "../persistence/run-database.js";
import { readWorkflowInvocationSnapshot } from "../persistence/workflow-invocation.js";
import { workflowUsesPrivilegedWorkspace } from "../proposals/workflow-authority.js";
import { stableJson } from "../utils/stable-json.js";
import { WorkflowBtrfsProjectStorage } from "../workspaces/btrfs-project-storage.js";
import { assertWorkflowStorageReserve, WORKFLOW_STORAGE_POLICY_HASH } from "../workspaces/storage-policy.js";
import { WorkflowControlAuthorityRegistry } from "./control-authority.js";
import { assertWorkflowStaticEffectResources, type WorkflowStaticEffectResources } from "./effect-adapters.js";
import { WorkflowExecutableRuntime } from "./executable-runtime.js";
import { WorkflowLaunchAuthority } from "./launch-authority.js";
import { WorkflowProductionAskExecutor, WorkflowProductionCommandExecutor } from "./production-effects.js";
import type { WorkflowReplayBinding } from "./workflow-run-materializer.js";

/** Reconstruct exact snapshotted authority and execute one prepared ordinary
 * run. Agent and proposal workflows run on the private route instead. */
export async function executePreparedWorkflowRun(
  runDirInput: string,
  database: WorkflowRunDatabase,
  signal?: AbortSignal,
) {
  const runDir = path.resolve(runDirInput);
  if (path.resolve(database.databasePath) !== path.join(runDir, "run.sqlite")) {
    throw new Error("Prepared workflow runtime and database directories differ");
  }
  const run = database.readRun();
  if (workflowUsesPrivilegedWorkspace(run.capabilities)) {
    throw new Error(`Run ${run.runId} reads the project; it belongs to the private route, not the ordinary coordinator`);
  }
  const [snapshot, resources, replayBinding] = await Promise.all([
    readWorkflowInvocationSnapshot(runDir),
    readCanonical<WorkflowStaticEffectResources>(path.join(runDir, "context", "static-resources.json")),
    readOptional<WorkflowReplayBinding>(path.join(runDir, "context", "replay.json")),
  ]);
  if (replayBinding) {
    const fields = Object.keys(replayBinding).sort().join(",");
    if (typeof replayBinding.sourceRunId !== "string"
      || typeof replayBinding.sourceRunDir !== "string"
      || fields !== "sourceRunDir,sourceRunId") {
      throw new Error(`Run ${run.runId} has an invalid replay binding: expected {sourceRunId, sourceRunDir}`);
    }
  }
  const workflow = parseWorkflow(snapshot.source, { fileName: `${snapshot.name}.flow.ts` });
  if (stableJson([...workflow.review.capabilities].sort()) !== stableJson(run.capabilities)) {
    throw new Error("Prepared workflow capabilities differ from its run database");
  }
  assertWorkflowStaticEffectResources(workflow, resources);
  const projectBinding = database.readProjectBinding();
  if (
    !projectBinding
    || run.workflow.snapshotHash !== snapshot.snapshotHash
    || run.staticResourcesHash !== resources.hash
    || run.projectBindingHash !== projectBinding.bindingHash
    || run.workflow.definitionHash !== snapshot.definitionHash
    || run.storagePolicyHash !== WORKFLOW_STORAGE_POLICY_HASH
  ) {
    throw new Error("Prepared workflow authority differs from its run database");
  }
  const authority = new WorkflowControlAuthorityRegistry(`${run.runId}:${snapshot.definitionHash}`);
  const artifacts = new WorkflowArtifactStore(runDir, database);
  if (database.readCompletionIntent()) {
    // Control already returned. Do not verify launch storage, quota
    // membership or any execution view after retirement.
    return await new WorkflowExecutableRuntime({
      workflow, invocation: snapshot, database, authority, resources, artifacts,
      launchAuthority: new WorkflowLaunchAuthority(database, authority),
      ...(signal ? { signal } : {}),
    }).run();
  }
  const quotas = database.listRunStorageQuotas();
  const members = database.listRunStorageQuotaMembers();
  if (
    !(
      (quotas.length === 0 && members.length === 0)
      || (
        quotas.length === 1
        && quotas[0]!.filesystemUuid === projectBinding.storageFilesystemUuid
        && quotas[0]!.metadataUuid === projectBinding.storageMetadataUuid
        && quotas[0]!.state === "active"
        && members.length === 1
        && members[0]!.filesystemUuid === quotas[0]!.filesystemUuid
      )
    )
  ) {
    throw new Error("Prepared ordinary workflow has invalid optional quota authority");
  }
  // Root admitted the project, published the launch object and bound its
  // quota. The coordinator holds no physical authority: it re-inspects with
  // the unprivileged helper and never contacts the root-only physical broker.
  const projectStorage = new WorkflowBtrfsProjectStorage(runDir, run.runId, database);
  const launch = await projectStorage.verify(signal);
  if (launch.binding.bindingHash !== projectBinding.bindingHash) {
    throw new Error("Prepared workflow project source changed authority");
  }
  const member = members[0];
  if (member && (
    member.subvolumeId !== launch.launch.inspection.subvolumeId
    || member.subvolumeUuid !== launch.launch.inspection.subvolumeUuid
    || member.objectPath !== launch.root
    || member.state !== "assigned"
  )) {
    throw new Error(`Run ${run.runId} quota member differs from launch object ${launch.launch.objectId}`);
  }
  await assertWorkflowStorageReserve(projectStorage.objects.treesDir, "mutation");
  const command = new WorkflowProductionCommandExecutor(
    runDir,
    new SandboxedCommandExecutor(),
    { root: launch.root, cwd: launch.cwd },
  );
  return await new WorkflowExecutableRuntime({
    workflow,
    invocation: snapshot,
    database,
    authority,
    artifacts,
    launchAuthority: new WorkflowLaunchAuthority(database, authority),
    resources,
    ...(workflow.operations.some(operation => operation.method === "command") ? { command } : {}),
    ...(workflow.operations.some(operation => operation.method === "ask")
      ? { ask: new WorkflowProductionAskExecutor(database) } : {}),
    ...(signal ? { signal } : {}),
  }).run();
}

async function readCanonical<T>(file: string): Promise<T> {
  const stat = await fs.promises.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) {
    throw new Error(`Unsafe prepared workflow context file ${file}`);
  }
  const source = await fs.promises.readFile(file, "utf8");
  const value = JSON.parse(source) as T;
  if (source !== `${stableJson(value)}\n`) throw new Error(`Prepared workflow context is noncanonical: ${file}`);
  return value;
}

async function readOptional<T>(file: string): Promise<T | undefined> {
  try { return await readCanonical<T>(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
