import fs from "node:fs";
import path from "node:path";
import {
  SdkAgentWorkerExecutor,
  SystemdSdkCycleExecutor,
} from "../agents/sdk-executor.js";
import { WorkflowAgentTelemetrySink } from "../agents/telemetry.js";
import { AgentProtocolServer } from "../agents/sdk-protocol-server.js";
import { HostAgentWebToolExecutor } from "../agents/web-mediator.js";
import { KagiWebMediator } from "../agents/kagi-mediator.js";
import { WorkflowArtifactStore } from "../artifacts/store.js";
import { WorkflowEffectProductFactory } from "../artifacts/products.js";
import {
  WorkflowLaunchAuthority,
} from "./launch-authority.js";
import { SandboxedCommandExecutor } from "../commands/executor.js";
import { WorkflowRunDatabase } from "../persistence/run-database.js";
import {
  readAdmittedWorkflowInvocationSnapshot,
  reviewedWorkflowFromInvocationSnapshot,
} from "../persistence/admitted-workflow-invocation.js";
import { stableJson } from "../utils/stable-json.js";
import { WorkflowBtrfsProjectStorage } from "../workspaces/btrfs-project-storage.js";
import { WorkflowCausalReplay } from "./causal-replay.js";
import { WorkflowControlAuthorityRegistry } from "./control-authority.js";
import { assertWorkflowStaticEffectResources, type WorkflowStaticEffectResources } from "./effect-adapters.js";
import { WorkflowExecutableRuntime } from "./executable-runtime.js";
import {
  WorkflowProductionAgentExecutor,
  WorkflowProductionAskExecutor,
  WorkflowProductionCommandExecutor,
} from "./production-effects.js";
import {
  normalizeWorkflowProposalRunContext,
  type WorkflowProposalRunContext,
} from "../proposals/run-context.js";
import {
  openWorkflowAncestorProposalProject,
  type WorkflowProposalProjectContext,
} from "../proposals/project-service.js";
import {
  WorkflowProposalCodingLifecycle,
} from "../proposals/coding-lifecycle.js";
import {
  WorkflowProposalCodingPhysicalBoundary,
} from "../proposals/coding-physical.js";
import {
  WorkflowProposalExperimentEffectAdapter,
  WorkflowProposalMeasurementEffectAdapter,
} from "../proposals/experiment-effects.js";
import {
  isProposalNativeWorkflow,
} from "../proposals/workflow-kinds.js";
import {
  readWorkflowPrivilegedSourceSnapshot,
} from "./privileged-physical-broker.js";
import {
  createWorkflowProjectPrefixView,
} from "../workspaces/project-prefix-view.js";
import { BtrfsNativeHelper } from "../workspaces/btrfs-native.js";

const SEALED_PROPOSAL_RUNTIME =
  (globalThis as {
    PI_WORKFLOW_SEALED_PROPOSAL_RUNTIME?: boolean;
  }).PI_WORKFLOW_SEALED_PROPOSAL_RUNTIME === true;
const WORKFLOW_AGENT_UID = 1_000;
const WORKFLOW_AGENT_GID = 1_000;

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
  const run = database.readRun();
  const proposalNative = isProposalNativeWorkflow(run.workflow.id);
  if (SEALED_PROPOSAL_RUNTIME && !proposalNative) {
    throw new Error(
      "Sealed proposal coordinator received a non-proposal workflow",
    );
  }
  const [snapshot, resources, replayBinding, proposalRunContext] = await Promise.all([
    proposalNative || SEALED_PROPOSAL_RUNTIME
      ? readAdmittedWorkflowInvocationSnapshot(runDir)
      : readOrdinaryWorkflowInvocationSnapshot(runDir),
    readCanonical<WorkflowStaticEffectResources>(path.join(runDir, "context", "static-resources.json")),
    readOptional<WorkflowReplayBinding>(path.join(runDir, "context", "replay.json")),
    readOptional<WorkflowProposalRunContext>(
      path.join(runDir, "context", "proposal-project.json"),
    ).then(value => value
      ? normalizeWorkflowProposalRunContext(value)
      : undefined),
  ]);
  if (replayBinding && Object.keys(replayBinding).sort().join(",") !== "fresh,sourceRunDir,sourceRunId") {
    throw new Error("Prepared workflow replay binding has unexpected fields");
  }
  const workflow = proposalNative || SEALED_PROPOSAL_RUNTIME
    ? reviewedWorkflowFromInvocationSnapshot(snapshot)
    : await parseOrdinaryWorkflow(snapshot);
  assertWorkflowStaticEffectResources(workflow, resources);
  const projectBinding = database.readProjectBinding();
  if (
    !projectBinding
    || run.workflow.snapshotHash !== snapshot.snapshotHash
    || run.staticResourcesHash !== resources.hash
    || run.projectBindingHash !== projectBinding.bindingHash
    || run.workflow.definitionHash !== snapshot.definitionHash
  ) {
    throw new Error("Prepared workflow authority differs from its run database");
  }
  const proposalSource = proposalRunContext
    ? await readWorkflowPrivilegedSourceSnapshot(
        exactBindingRoot(),
        run.runId,
      )
    : undefined;
  const launch = proposalSource
    ? undefined
    : await new WorkflowBtrfsProjectStorage(
        runDir,
        run.runId,
        database,
      ).reconcile(signal);
  if (
    proposalSource
      ? projectBinding.bootstrapFormat !== "pi-workflow-ancestor-source"
      : (
          !launch
          || launch.binding.bindingHash !== projectBinding.bindingHash
        )
  ) {
    throw new Error("Prepared workflow project source changed authority");
  }
  const sourceHelper = proposalSource
    ? new BtrfsNativeHelper({
        helperPath: path.join(
          exactReleaseRoot(),
          "native",
          "workflow-btrfs-helper-client",
        ),
      })
    : undefined;
  const sourceView = proposalSource
    ? await createWorkflowProjectPrefixView({
        runId: run.runId,
        objectParent: path.dirname(proposalSource.objectRoot),
        objectId: proposalSource.objectId,
        projectRelative: proposalSource.projectRelative,
        cwdRelative: proposalSource.cwdRelative,
        inspection: proposalSource.snapshot,
        auxiliaryRoots: proposalSource.auxiliaryRoots.map(root => ({
          semanticPath: root.semanticPath,
          objectParent: path.dirname(root.objectRoot),
          objectId: root.objectId,
          projectRelative: root.projectRelative,
          inspection: root.snapshot,
        })),
        helperPath: path.join(
          path.dirname(sourceHelper!.helperPath),
          "workflow-idmap-mount",
        ),
        ...(signal ? { signal } : {}),
      })
    : undefined;
  try {
  const projectRoot = sourceView?.root ?? launch!.root;
  const projectCwd = sourceView?.cwd ?? launch!.cwd;
  const authority = new WorkflowControlAuthorityRegistry(`${run.runId}:${snapshot.definitionHash}`);
  const artifacts = new WorkflowArtifactStore(runDir, database);
  const products = new WorkflowEffectProductFactory(authority, artifacts);
  let proposalProject: WorkflowProposalProjectContext | undefined;
  let proposalLifecycle: WorkflowProposalCodingLifecycle | undefined;
  let proposalPhysical: WorkflowProposalCodingPhysicalBoundary | undefined;
  if (proposalRunContext) {
    if (!isProposalNativeWorkflow(snapshot.workflowId)) {
      throw new Error("Only proposal-native workflows may carry proposal run authority");
    }
    if (!proposalSource) {
      throw new Error("Proposal-native workflow lacks privileged source Q");
    }
    proposalProject = await openWorkflowAncestorProposalProject({
      context: proposalRunContext,
      source: proposalSource,
      projectView: sourceView,
      helper: sourceHelper,
      signal: signal ?? new AbortController().signal,
    });
    const lineage = proposalProject.database.readAcceptedLineage(
      proposalProject.projectId,
    );
    if (
      proposalProject.projectId !== proposalRunContext.projectId
      || proposalProject.database.databasePath
        !== proposalRunContext.databasePath
      || !lineage
      || lineage.acceptedObjectId !== proposalSource.objectId
      || lineage.acceptedObjectReceiptHash !== proposalSource.receiptHash
    ) {
      proposalProject.database.close();
      proposalProject = undefined;
      throw new Error("Prepared proposal run source is no longer current");
    }
    const objective = snapshot.input.objective;
    if (typeof objective !== "string" || !objective) {
      throw new Error("Proposal workflow objective is invalid");
    }
    proposalPhysical = new WorkflowProposalCodingPhysicalBoundary({
      runDir,
      runDatabase: database,
      artifacts,
      resources,
      safety: run.safety,
      project: proposalProject,
    });
    proposalLifecycle = new WorkflowProposalCodingLifecycle({
      runId: run.runId,
      objective,
      project: proposalProject,
      physical: proposalPhysical,
    });
  } else if (isProposalNativeWorkflow(snapshot.workflowId)) {
    throw new Error("Proposal-native workflow lacks prepared proposal authority");
  }
  const launchAuthority = new WorkflowLaunchAuthority(
    database,
    authority,
    proposalSource
      ? {
          objectId: proposalSource.objectId,
          authorityHash: proposalSource.receiptHash,
        }
      : undefined,
  );
  const commandExecutor = new SandboxedCommandExecutor();
  const webKey = process.env.PI_WORKFLOW_KAGI_API_KEY ?? process.env.KAGI_API_KEY;
  const mediated = new HostAgentWebToolExecutor(
    webKey ? new KagiWebMediator({ apiKey: webKey }) : undefined,
  );
  const telemetry = new WorkflowAgentTelemetrySink(database);
  const protocol = new AgentProtocolServer(runDir, database, artifacts, {
    mediatedTools: mediated,
    eventSink: telemetry,
  });
  await protocol.start();
  if (
    proposalPhysical
    && (process.geteuid?.() ?? -1) === 0
  ) {
    await fs.promises.chown(
      protocol.socketPath,
      WORKFLOW_AGENT_UID,
      WORKFLOW_AGENT_GID,
    );
  }
  const sdkExecutor = proposalPhysical
    ? new SdkAgentWorkerExecutor({
        agentDir: proposalProject!.agentDir,
        cycleExecutor: new SystemdSdkCycleExecutor({
          agentDir: proposalProject!.agentDir,
        }),
      })
    : new SdkAgentWorkerExecutor();
  const agent = new WorkflowProductionAgentExecutor(
    sdkExecutor,
    protocol,
    {
      root: projectRoot,
      cwd: projectCwd,
      objectId: proposalSource?.objectId ?? launch!.launch.objectId,
      authorityHash:
        proposalSource?.receiptHash ?? launch!.launch.bindingHash,
      mutationHead:
        proposalSource?.receiptHash ?? launch!.launch.bindingHash,
    },
    telemetry,
    proposalLifecycle
      ? {
          resolveWorkspace: async (request, fallback) => {
            if (request.descriptor.access !== "write") return fallback;
            const state = await proposalLifecycle!.initialize(
              request.signal,
            );
            return (await proposalPhysical!.workspaceForScope({
              state,
              writable: await proposalLifecycle!.writableObject(
                request.signal,
              ),
              scopeId: request.operation.scopeId,
              signal: request.signal,
            })).workspace;
          },
          resolveEvidenceWorkspace: async (
            request,
            operation,
          ) => {
            const result = operation.result;
            if (
              !result
              || typeof result !== "object"
              || Array.isArray(result)
              || !("checkpoint" in result)
            ) {
              return undefined;
            }
            const checkpoint = (
              result as Record<string, unknown>
            ).checkpoint;
            if (!checkpoint) return undefined;
            const view = await proposalPhysical!
              .experimentCheckpointView(
                checkpoint as import("../proposals/coding-physical.js")
                  .ProposalExperimentCheckpoint,
                proposalLifecycle!.state(),
                request.signal,
              );
            const checkpointId = (
              checkpoint as { checkpointId?: unknown }
            ).checkpointId;
            if (typeof checkpointId !== "string") {
              throw new Error(
                "Agent evidence checkpoint lacks an identity",
              );
            }
            return {
              checkpointId,
              root: view.root,
            };
          },
          afterFinish: async request => {
            const checkpoint = request.descriptor.access === "write"
              ? await proposalPhysical!.checkpointAgent({
                  state: proposalLifecycle!.state(),
                  operationId: request.operation.operationId,
                  scopeId: request.operation.scopeId,
                  signal: request.signal,
                })
              : undefined;
            return checkpoint
              ? structuredClone(checkpoint) as unknown as import("../types.js").JsonObject
              : undefined;
          },
        }
      : {},
  );
  const command = new WorkflowProductionCommandExecutor(
    runDir,
    commandExecutor,
    { root: projectRoot, cwd: projectCwd },
  );
  const ask = new WorkflowProductionAskExecutor(database);
  const experimentAdapters =
    proposalPhysical
    && proposalLifecycle
    && workflow.operations.some(operation =>
      operation.method === "measureProposal"
      || operation.method === "settleExperiment")
      ? [
          new WorkflowProposalMeasurementEffectAdapter({
            database,
            artifacts,
            physical: proposalPhysical,
            lifecycle: proposalLifecycle,
            command: commandExecutor,
            resources,
            invocation: snapshot,
          }),
          new WorkflowProposalExperimentEffectAdapter({
            database,
            artifacts,
            physical: proposalPhysical,
            lifecycle: proposalLifecycle,
            command: commandExecutor,
            resources,
            invocation: snapshot,
          }),
        ]
      : undefined;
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
      launchAuthority,
      resources,
      ...(workflow.operations.some(operation => operation.method === "agent") ? { agent } : {}),
      ...(workflow.operations.some(operation => operation.method === "command") ? { command } : {}),
      ...(workflow.operations.some(operation => operation.method === "ask") ? { ask } : {}),
      ...(experimentAdapters ? { experimentAdapters } : {}),
      ...(proposalPhysical && proposalLifecycle
        ? {
            beforeComplete: async ({
              signal: completionSignal,
            }: {
              result: import("../types.js").JsonValue;
              terminalKey: string;
              signal: AbortSignal;
            }) => {
              await proposalLifecycle.settleAutomatically(
                completionSignal,
              );
            },
            workspaceStructure: {
              fork: async ({
                operation,
                parentScope,
                childScopes,
                signal: structureSignal,
              }) => {
                const state = await proposalLifecycle!.initialize(
                  structureSignal,
                );
                await proposalPhysical!.forkScopes({
                  state,
                  writable: await proposalLifecycle!.writableObject(
                    structureSignal,
                  ),
                  operationId: operation.operationId,
                  parentScopeId: parentScope.scopeId,
                  childScopes: childScopes.map(scope => ({
                    scopeId: scope.scopeId,
                    ...(scope.laneKey
                      ? { laneKey: scope.laneKey }
                      : {}),
                  })),
                  signal: structureSignal,
                });
              },
              join: async ({
                operation,
                lanes,
                signal: structureSignal,
              }) => {
                await proposalPhysical!.joinScopes({
                  operationId: operation.operationId,
                  childScopeIds: lanes.map(lane =>
                    lane.scope.scopeId),
                  signal: structureSignal,
                });
              },
            },
          }
        : {}),
      ...(replay ? { replay } : {}),
      ...(signal ? { signal } : {}),
    }).run();
  } finally {
    replay?.close();
    await protocol.close();
    await proposalPhysical?.close();
    proposalProject?.database.close();
  }
  } finally {
    await sourceView?.close();
  }
}

async function readOrdinaryWorkflowInvocationSnapshot(
  runDir: string,
) {
  const { readWorkflowInvocationSnapshot } = await import(
    "../persistence/workflow-invocation.js"
  );
  return await readWorkflowInvocationSnapshot(runDir);
}

async function parseOrdinaryWorkflow(
  snapshot: import("../persistence/workflow-invocation.js")
    .WorkflowInvocationSnapshot,
) {
  const { parseWorkflow } = await import(
    "../definition/workflow-frontend.js"
  );
  return parseWorkflow(snapshot.source, {
    fileName: `${snapshot.name}.flow.ts`,
  });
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

function exactBindingRoot(): string {
  const value = process.env.PI_WORKFLOW_PRIVILEGED_BINDING_ROOT;
  if (
    !value
    || !path.isAbsolute(value)
    || path.resolve(value) !== value
  ) {
    throw new Error("Prepared proposal runtime lacks its binding root");
  }
  return value;
}

function exactReleaseRoot(): string {
  const value = process.env.PI_WORKFLOW_RELEASE_ROOT;
  if (
    !value
    || !path.isAbsolute(value)
    || path.resolve(value) !== value
  ) {
    throw new Error("Prepared proposal runtime lacks its release root");
  }
  return value;
}
