import fs from "node:fs";
import path from "node:path";
import { SdkAgentWorkerExecutor } from "../agents/sdk-executor.js";
import { WorkflowAgentTelemetrySink } from "../agents/telemetry.js";
import { AgentProtocolServer } from "../agents/sdk-protocol-server.js";
import { HostAgentMediatedToolExecutor } from "../agents/host-mediator.js";
import { KagiWebMediator } from "../agents/kagi-mediator.js";
import { WorkflowArtifactStore } from "../artifacts/store.js";
import { WorkflowEffectProductFactory } from "../artifacts/products.js";
import {
  EMPTY_WORKSPACE_MUTATION_HEAD,
  WorkflowBtrfsCandidateDriver,
  WorkflowCandidateRuntime,
} from "../candidates/runtime.js";
import { SandboxedCommandExecutor } from "../commands/executor.js";
import { parseWorkflow } from "../definition/workflow-frontend.js";
import { HostMeasurementEnvironmentProvider } from "../measurements/environment.js";
import { WorkflowMetricSetRuntime } from "../measurements/metric-set.js";
import { WorkflowRunDatabase } from "../persistence/run-database.js";
import { readWorkflowInvocationSnapshot } from "../persistence/workflow-invocation.js";
import { stableJson } from "../utils/stable-json.js";
import { WorkflowBtrfsProjectStorage } from "../workspaces/btrfs-project-storage.js";
import { WorkflowWorkspaceMutationStore } from "../workspaces/mutations.js";
import { WorkflowCausalReplay } from "./causal-replay.js";
import { WorkflowControlAuthorityRegistry } from "./control-authority.js";
import { assertWorkflowStaticEffectResources, type WorkflowStaticEffectResources } from "./effect-adapters.js";
import { WorkflowExecutableRuntime } from "./executable-runtime.js";
import {
  WorkflowProductionAgentExecutor,
  WorkflowProductionApplyExecutor,
  WorkflowProductionAskExecutor,
  WorkflowProductionCommandExecutor,
  WorkflowProductionVerificationExecutor,
} from "./production-effects.js";

export interface WorkflowReplayBinding {
  sourceRunId: string;
  sourceRunDir: string;
  fresh: boolean;
}

/** Reconstruct exact snapshotted authority and execute one prepared run. */
export async function executePreparedWorkflowRun(
  runDirInput: string,
  database: WorkflowRunDatabase,
  signal?: AbortSignal,
) {
  const runDir = path.resolve(runDirInput);
  if (path.resolve(database.databasePath) !== path.join(runDir, "run.sqlite")) {
    throw new Error("Prepared workflow runtime and database directories differ");
  }
  const [snapshot, resources, replayBinding] = await Promise.all([
    readWorkflowInvocationSnapshot(runDir),
    readCanonical<WorkflowStaticEffectResources>(path.join(runDir, "context", "static-resources.json")),
    readOptional<WorkflowReplayBinding>(path.join(runDir, "context", "replay.json")),
  ]);
  if (replayBinding && Object.keys(replayBinding).sort().join(",") !== "fresh,sourceRunDir,sourceRunId") {
    throw new Error("Prepared workflow replay binding has unexpected fields");
  }
  const workflow = parseWorkflow(snapshot.source, { fileName: `${snapshot.name}.flow.ts` });
  assertWorkflowStaticEffectResources(workflow, resources);
  const run = database.readRun();
  const projectStorage = new WorkflowBtrfsProjectStorage(
    runDir,
    run.runId,
    database,
  );
  const launch = await projectStorage.reconcile(signal);
  if (run.workflow.snapshotHash !== snapshot.snapshotHash || run.staticResourcesHash !== resources.hash
    || run.projectBindingHash !== launch.binding.bindingHash
    || run.workflow.definitionHash !== snapshot.definitionHash) {
    throw new Error("Prepared workflow authority differs from its run database");
  }
  const projectRoot = launch.root;
  const projectCwd = launch.cwd;
  const authority = new WorkflowControlAuthorityRegistry(`${run.runId}:${snapshot.definitionHash}`);
  const artifacts = new WorkflowArtifactStore(runDir, database);
  const products = new WorkflowEffectProductFactory(authority, artifacts);
  const mutations = new WorkflowWorkspaceMutationStore(
    runDir,
    database,
    projectStorage.objects,
  );
  await mutations.reconcile(signal);
  const candidateDriver = new WorkflowBtrfsCandidateDriver(
    runDir,
    database,
    artifacts,
    mutations,
    projectStorage.objects,
  );
  const candidates = new WorkflowCandidateRuntime(database, authority, candidateDriver);
  const commandExecutor = new SandboxedCommandExecutor();
  const environment = new HostMeasurementEnvironmentProvider();
  const metrics = workflow.operations.some(operation => operation.method === "metrics")
    ? new WorkflowMetricSetRuntime(database, products, workflow)
    : undefined;
  const webKey = process.env.PI_WORKFLOW_KAGI_API_KEY ?? process.env.KAGI_API_KEY;
  const mediated = new HostAgentMediatedToolExecutor({
    ...(webKey ? { web: new KagiWebMediator({ apiKey: webKey }) } : {}),
    maximumCommandOutputBytes: 8 * 1024 * 1024,
    mutations,
  });
  const telemetry = new WorkflowAgentTelemetrySink(database);
  const protocol = new AgentProtocolServer(runDir, database, artifacts, {
    mediatedTools: mediated,
    eventSink: telemetry,
  });
  await protocol.start();
  const agent = new WorkflowProductionAgentExecutor(
    new SdkAgentWorkerExecutor(),
    protocol,
    {
      root: projectRoot,
      cwd: projectCwd,
      objectId: launch.launch.objectId,
      authorityHash: launch.launch.bindingHash,
      mutationHead: EMPTY_WORKSPACE_MUTATION_HEAD,
    },
    telemetry,
  );
  const command = new WorkflowProductionCommandExecutor(
    runDir,
    commandExecutor,
    { root: projectRoot, cwd: projectCwd },
  );
  const verification = new WorkflowProductionVerificationExecutor(
    runDir,
    commandExecutor,
    agent,
    products,
    snapshot,
  );
  const ask = new WorkflowProductionAskExecutor(database);
  const apply = new WorkflowProductionApplyExecutor(
    database,
    runDir,
    launch.binding.canonicalRoot,
  );
  let replay: WorkflowCausalReplay | undefined;
  try {
    if (replayBinding && !replayBinding.fresh) {
      if (replayBinding.sourceRunId !== path.basename(replayBinding.sourceRunDir)) {
        throw new Error("Prepared workflow replay binding is invalid");
      }
      replay = await WorkflowCausalReplay.open({
        targetRunDir: runDir,
        target: database,
        sourceRunDir: replayBinding.sourceRunDir,
      });
    }
    return await new WorkflowExecutableRuntime({
      workflow,
      invocation: snapshot,
      database,
      authority,
      products,
      candidates,
      resources,
      ...(workflow.operations.some(operation => operation.method === "agent") ? { agent } : {}),
      ...(workflow.operations.some(operation => operation.method === "command") ? { command } : {}),
      ...(workflow.operations.some(operation => operation.method === "ask") ? { ask } : {}),
      ...(workflow.operations.some(operation => operation.method === "verify") ? { verification } : {}),
      ...(workflow.operations.some(operation => operation.method === "apply") ? { apply } : {}),
      ...(metrics ? { metrics } : {}),
      ...(workflow.operations.some(operation => operation.method === "measure") && metrics ? {
        measurement: {
          executor: commandExecutor,
          environment,
          launchWorkspace: {
            root: projectRoot,
            cwd: projectCwd,
            objectId: launch.launch.objectId,
            authorityHash: launch.launch.bindingHash,
          },
        },
      } : {}),
      ...(replay ? { replay } : {}),
      ...(signal ? { signal } : {}),
    }).run();
  } finally {
    replay?.close();
    await protocol.close();
  }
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
