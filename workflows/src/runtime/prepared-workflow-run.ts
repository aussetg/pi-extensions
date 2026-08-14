import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SdkAgentWorkerExecutor,
  SystemdSdkCycleExecutor,
} from "../agents/sdk-executor.js";
import { WorkflowAgentTelemetrySink } from "../agents/telemetry.js";
import { AgentProtocolServer } from "../agents/sdk-protocol-server.js";
import { HostAgentWebToolExecutor } from "../agents/web-mediator.js";
import { KagiWebMediator } from "../agents/kagi-mediator.js";
import { WorkflowArtifactStore } from "../artifacts/store.js";
import {
  WorkflowLaunchAuthority,
} from "./launch-authority.js";
import { SandboxedCommandExecutor } from "../commands/executor.js";
import { WorkflowRunDatabase } from "../persistence/run-database.js";
import {
  readAdmittedWorkflowInvocationSnapshot,
  reviewedWorkflowFromInvocationSnapshot,
} from "../persistence/admitted-workflow-invocation.js";
import { stableHash } from "../utils/hashes.js";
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
  workflowProposalAuthority,
  workflowSettlesProposal,
  workflowUsesPrivilegedWorkspace,
} from "../proposals/workflow-authority.js";
import {
  readWorkflowPrivilegedSourceSnapshot,
} from "./privileged-physical-broker.js";
import {
  createWorkflowProjectPrefixView,
} from "../workspaces/project-prefix-view.js";
import { BtrfsNativeHelper } from "../workspaces/btrfs-native.js";
import { WorkflowWorkspaceGraph } from "../workspaces/workspace-graph.js";
import {
  createWorkflowWorkspaceCheckpointInspector,
} from "../workspaces/checkpoint-inspector.js";
import {
  openWorkflowOrdinaryRootWorkspace,
  workflowHasAgentOperations,
} from "../workspaces/root-workspace.js";
import {
  verifyAgentResourceCapsule,
} from "../agents/resource-capsule.js";
import type {
  WorkflowReplayBinding,
} from "./workflow-run-materializer.js";
import {
  WORKFLOW_STORAGE_POLICY_HASH,
} from "../workspaces/storage-policy.js";
import {
  WorkflowPrivilegedPhysicalClient,
} from "./privileged-physical-client.js";

const SEALED_PROPOSAL_RUNTIME =
  (globalThis as {
    PI_WORKFLOW_SEALED_PROPOSAL_RUNTIME?: boolean;
  }).PI_WORKFLOW_SEALED_PROPOSAL_RUNTIME === true;
const WORKFLOW_AGENT_UID = 1_000;
const WORKFLOW_AGENT_GID = 1_000;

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
  const proposalNative = workflowUsesPrivilegedWorkspace(run.capabilities);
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
  if (replayBinding) {
    const fields = Object.keys(replayBinding).sort().join(",");
    if (
      typeof replayBinding.fresh !== "boolean"
      || typeof replayBinding.sourceRunId !== "string"
      || typeof replayBinding.sourceRunDir !== "string"
      || (
        replayBinding.fresh
          ? fields !== "fresh,sourceRunDir,sourceRunId"
          : fields !== "boundaryHash,checkpointHash,checkpointId,fresh,sourceRunDir,sourceRunId"
            || typeof replayBinding.checkpointId !== "string"
            || typeof replayBinding.checkpointHash !== "string"
            || typeof replayBinding.boundaryHash !== "string"
      )
    ) {
      throw new Error("Prepared workflow replay binding has unexpected fields");
    }
  }
  const workflow = proposalNative || SEALED_PROPOSAL_RUNTIME
    ? reviewedWorkflowFromInvocationSnapshot(snapshot)
    : await parseOrdinaryWorkflow(snapshot);
  if (
    stableJson([...workflow.review.capabilities].sort())
      !== stableJson(run.capabilities)
    || workflowProposalAuthority(workflow.review.capabilities)
      !== workflowProposalAuthority(run.capabilities)
  ) {
    throw new Error(
      "Prepared workflow proposal authority differs from its run database",
    );
  }
  const usesAgents = workflowHasAgentOperations(workflow);
  assertWorkflowStaticEffectResources(workflow, resources);
  await verifyPreparedAgentCapsules(runDir, database);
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
  const proposalSource = proposalRunContext
    ? await readWorkflowPrivilegedSourceSnapshot(
        exactBindingRoot(),
        run.runId,
      )
    : undefined;
  if (
    proposalSource
    && proposalSource.storagePolicyHash !== run.storagePolicyHash
  ) {
    throw new Error("Prepared workflow quota policy changed authority");
  }
  if (!proposalSource) {
    const quotas = database.listRunStorageQuotas();
    const members = database.listRunStorageQuotaMembers();
    if (
      !(
        (quotas.length === 0 && members.length === 0)
        || (
          quotas.length === 1
          && quotas[0]!.filesystemUuid
            === projectBinding.storageFilesystemUuid
          && quotas[0]!.metadataUuid
            === projectBinding.storageMetadataUuid
          && quotas[0]!.state === "active"
          && members.length === 1
          && members[0]!.filesystemUuid
            === quotas[0]!.filesystemUuid
        )
      )
    ) {
      throw new Error(
        "Prepared ordinary workflow has invalid optional quota authority",
      );
    }
  }
  if (proposalSource) {
    const quotaPhysical = proposalSource.quotas.length
      ? await WorkflowPrivilegedPhysicalClient.open(exactReleaseRoot())
      : undefined;
    const persistedQuotas = database.listRunStorageQuotas();
    const persistedMembers = database.listRunStorageQuotaMembers();
    if (
      persistedQuotas.length > 0
      && (
        persistedQuotas.length !== proposalSource.quotas.length
        || persistedQuotas.some(quota => {
          const sourceQuota = proposalSource.quotas.find(candidate =>
            candidate.filesystemUuid === quota.filesystemUuid);
          return !sourceQuota
            || sourceQuota.metadataUuid !== quota.metadataUuid
            || sourceQuota.qgroupId !== quota.qgroupId
            || sourceQuota.maximumExclusiveBytes
              !== quota.maximumExclusiveBytes;
        })
      )
    ) {
      throw new Error("Prepared workflow quota changed durable authority");
    }
    for (const quota of proposalSource.quotas) {
      const current = await quotaPhysical!.inspectRunQuota({
        root: quota.storeRoot,
        runId: run.runId,
        filesystemUuid: quota.filesystemUuid,
        metadataUuid: quota.metadataUuid,
        ...(signal ? { signal } : {}),
      });
      if (
        current.qgroupId !== quota.qgroupId
        || current.statusFlags !== quota.statusFlags
        || current.maximumExclusiveBytes !== quota.maximumExclusiveBytes
      ) {
        throw new Error("Prepared workflow quota changed physical authority");
      }
      database.recordRunStorageQuota({
        filesystemUuid: quota.filesystemUuid,
        metadataUuid: quota.metadataUuid,
        qgroupId: quota.qgroupId,
        statusFlags: quota.statusFlags,
        referencedBytes: quota.referencedBytes,
        exclusiveBytes: quota.exclusiveBytes,
        maximumExclusiveBytes: quota.maximumExclusiveBytes,
        receiptHash: quota.receiptHash,
        observedAt: proposalSource.createdAt,
      });
      database.recordRunStorageObservation({
        filesystemUuid: quota.filesystemUuid,
        kind: "admission",
        capacityBytes: quota.reserve.capacityBytes,
        availableBytes: quota.reserve.availableBytes,
        requiredReserveBytes: quota.reserve.requiredBytes,
        referencedBytes: quota.referencedBytes,
        exclusiveBytes: quota.exclusiveBytes,
        observedAt: proposalSource.createdAt,
      });
    }
    for (const root of [
      {
        path: proposalSource.objectRoot,
        inspection: proposalSource.snapshot,
        authorityHash: proposalSource.receiptHash,
      },
      ...proposalSource.auxiliaryRoots.map(root => ({
        path: root.objectRoot,
        inspection: root.snapshot,
        authorityHash: root.rootHash,
      })),
    ]) {
      const quota = proposalSource.quotas.find(candidate =>
        candidate.filesystemUuid === root.inspection.filesystemUuid);
      if (!quota) continue;
      const durableMember = persistedMembers.find(member =>
        member.filesystemUuid === root.inspection.filesystemUuid
        && member.subvolumeId === root.inspection.subvolumeId);
      if (
        durableMember
        && (
          durableMember.subvolumeUuid !== root.inspection.subvolumeUuid
          || durableMember.objectPath !== root.path
          || durableMember.authorityHash !== root.authorityHash
          || durableMember.state !== "assigned"
        )
      ) {
        throw new Error(
          "Prepared workflow quota membership changed durable authority",
        );
      }
      await quotaPhysical!.inspectRunQuotaMember({
        root: quota.storeRoot,
        runId: run.runId,
        filesystemUuid: quota.filesystemUuid,
        metadataUuid: quota.metadataUuid,
        subvolumeId: root.inspection.subvolumeId,
        ...(signal ? { signal } : {}),
      });
      database.recordRunStorageQuotaMember({
        filesystemUuid: root.inspection.filesystemUuid,
        subvolumeId: root.inspection.subvolumeId,
        subvolumeUuid: root.inspection.subvolumeUuid,
        objectPath: root.path,
        authorityHash: root.authorityHash,
        assignedAt: proposalSource.createdAt,
      });
    }
  }
  const projectStorage = proposalSource
    ? undefined
    : new WorkflowBtrfsProjectStorage(
        runDir,
        run.runId,
        database,
        new BtrfsNativeHelper({
          helperPath: path.join(
            ordinaryPhysicalReleaseRoot(),
            "native",
            "workflow-btrfs-helper-client",
          ),
          ...(database.listRunStorageQuotas().length
            ? {
                runId: run.runId,
                quotaFilesystemUuids: database.listRunStorageQuotas()
                  .map(quota => quota.filesystemUuid),
              }
            : {}),
        }),
      );
  const launch = projectStorage
    ? await projectStorage.reconcile(signal)
    : undefined;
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
  if (!proposalSource) {
    const reserve = await import(
      "../workspaces/storage-policy.js"
    ).then(({ assertWorkflowStorageReserve }) =>
      assertWorkflowStorageReserve(
        projectStorage!.objects.treesDir,
        "mutation",
      ));
    const quota = database.listRunStorageQuotas()[0];
    const member = database.listRunStorageQuotaMembers()[0];
    if (quota && member) {
      const physical = await WorkflowPrivilegedPhysicalClient.open(
        ordinaryPhysicalReleaseRoot(),
        ordinaryPhysicalClientOptions(),
      );
      const current = await physical.inspectRunQuotaMember({
        root: projectStorage!.objects.treesDir,
        runId: run.runId,
        filesystemUuid: launch!.launch.inspection.filesystemUuid,
        metadataUuid: launch!.launch.inspection.metadataUuid,
        subvolumeId: launch!.launch.inspection.subvolumeId,
        ...(signal ? { signal } : {}),
      });
      const observedAt = new Date().toISOString();
      database.recordRunStorageQuota({
        filesystemUuid: quota.filesystemUuid,
        metadataUuid: quota.metadataUuid,
        qgroupId: current.qgroupId,
        statusFlags: current.statusFlags,
        referencedBytes: current.referencedBytes,
        exclusiveBytes: current.exclusiveBytes,
        maximumExclusiveBytes: current.maximumExclusiveBytes,
        receiptHash: stableHash({
          format: "pi-workflow-run-quota-observation",
          runId: run.runId,
          ...current,
          observedAt,
        }),
        observedAt,
      });
      database.recordRunStorageObservation({
        filesystemUuid: quota.filesystemUuid,
        kind: "mutation",
        capacityBytes: reserve.capacityBytes,
        availableBytes: reserve.availableBytes,
        requiredReserveBytes: reserve.requiredBytes,
        referencedBytes: current.referencedBytes,
        exclusiveBytes: current.exclusiveBytes,
        observedAt,
      });
      if (
        quota.qgroupId !== current.qgroupId
        || quota.statusFlags !== current.statusFlags
        || quota.maximumExclusiveBytes
          !== current.maximumExclusiveBytes
        || member.subvolumeId
          !== launch!.launch.inspection.subvolumeId
        || member.subvolumeUuid
          !== launch!.launch.inspection.subvolumeUuid
        || member.objectPath
          !== projectStorage!.objects.objectPath(launch!.launch)
        || member.state !== "assigned"
      ) {
        throw new Error(
          "Prepared ordinary workflow quota changed physical authority",
        );
      }
    }
  }
  const sourceHelper = proposalSource
    ? new BtrfsNativeHelper({
        helperPath: path.join(
          exactReleaseRoot(),
          "native",
          "workflow-btrfs-helper-client",
        ),
        runId: run.runId,
        quotaFilesystemUuids: proposalSource.quotas.map(
          quota => quota.filesystemUuid,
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
  let proposalProject: WorkflowProposalProjectContext | undefined;
  let proposalLifecycle: WorkflowProposalCodingLifecycle | undefined;
  let proposalPhysical: WorkflowProposalCodingPhysicalBoundary | undefined;
  let workspaceGraph: WorkflowWorkspaceGraph | undefined;
  if (proposalRunContext) {
    if (!proposalNative) {
      throw new Error(
        "Only workflows with reviewed workspace authority may carry a proposal context",
      );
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
    const proposalSourceRoots = [{
      semanticPath: ".",
      objectParent: path.dirname(proposalSource.objectRoot),
      projectRelative: proposalSource.projectRelative,
      path: proposalSource.objectRoot,
      inspection: proposalSource.snapshot,
      authorityHash: proposalSource.receiptHash,
      receiptHash: proposalSource.receiptHash,
    }, ...proposalSource.auxiliaryRoots.map(root => ({
      semanticPath: root.semanticPath,
      objectParent: path.dirname(root.objectRoot),
      projectRelative: root.projectRelative,
      path: root.objectRoot,
      inspection: root.snapshot,
      authorityHash: root.rootHash,
      receiptHash: root.rootHash,
    }))];
    workspaceGraph = new WorkflowWorkspaceGraph({
      database,
      helper: sourceHelper!,
      nativeRoot: exactReleaseRoot(),
      cwdRelative: proposalProject.cwdRelative,
      inspect: createWorkflowWorkspaceCheckpointInspector({
        sourceRoots: proposalSourceRoots,
      }),
    });
    proposalPhysical = new WorkflowProposalCodingPhysicalBoundary({
      runDir,
      runDatabase: database,
      resources,
      safety: run.safety,
      project: proposalProject,
      workspaceGraph,
    });
    proposalLifecycle = new WorkflowProposalCodingLifecycle({
      runId: run.runId,
      project: proposalProject,
      physical: proposalPhysical,
    });
    if (usesAgents) {
      // Proposal authority supplies W, but the runtime opens it before the
      // first possible agent boundary instead of waiting for a write agent.
      const workspaceSignal = signal ?? new AbortController().signal;
      const state = await proposalLifecycle.initialize(workspaceSignal);
      if (state.status !== "accepted" && state.status !== "rejected") {
        await proposalPhysical.openRootWorkspace(
          await proposalLifecycle.writableObject(workspaceSignal),
          workspaceSignal,
        );
      }
    }
  } else if (proposalNative) {
    throw new Error(
      "Workflow with reviewed workspace authority lacks a proposal context",
    );
  }
  if (!proposalRunContext && usesAgents) {
    if (!projectStorage || !launch) {
      throw new Error("Ordinary agent workflow lacks immutable Q");
    }
    // W becomes the only ordinary agent workspace authority here.
    workspaceGraph = new WorkflowWorkspaceGraph({
      database,
      helper: projectStorage.helper,
      nativeRoot: ordinaryPhysicalReleaseRoot(),
      cwdRelative: launch.binding.cwdRelative,
      inspect: createWorkflowWorkspaceCheckpointInspector({
        sourceRoots: [{
          semanticPath: ".",
          objectParent: projectStorage.objects.treesDir,
          projectRelative: ".",
          path: projectStorage.objects.objectPath(launch.launch),
          inspection: launch.launch.inspection,
          authorityHash: launch.launch.authorityHash,
          receiptHash: launch.launch.bindingHash,
        }],
      }),
    });
    await openWorkflowOrdinaryRootWorkspace({
      storage: projectStorage,
      launch,
      rootScopeId: run.rootScopeId,
      graph: workspaceGraph,
      signal: signal ?? new AbortController().signal,
    });
  }
  if (workspaceGraph) {
    await workspaceGraph.recover({
      signal: signal ?? new AbortController().signal,
    });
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
        cycleExecutor: new SystemdSdkCycleExecutor(),
      })
    : new SdkAgentWorkerExecutor();
  const agent = new WorkflowProductionAgentExecutor(
    sdkExecutor,
    protocol,
    telemetry,
    {
      resolveWorkspace: async request => {
        if (
          request.descriptor.access === "write"
          && !proposalLifecycle
        ) {
          throw new Error(
            "Write agent lacks reviewed proposal settlement authority",
          );
        }
        return request.descriptor.access === "write"
          ? await workspaceGraph!.workspaceForScope({
              scopeId: request.operation.scopeId,
              access: "write",
              signal: request.signal,
            })
          : await workspaceGraph!.workspaceForScope({
              scopeId: request.operation.scopeId,
              access: "read",
              signal: request.signal,
            });
      },
      resolveEvidenceWorkspace: async (
        request,
        operation,
      ) => {
        const checkpointId = operation.checkpointId;
        if (!checkpointId) return undefined;
        const view = await workspaceGraph!.checkpointViewById(
          checkpointId,
          request.signal,
        );
        return {
          checkpointId,
          root: view.root,
        };
      },
      resolveEvidenceCheckpoint: async (
        request,
        checkpointId,
      ) => {
        const view = await workspaceGraph!.checkpointViewById(
          checkpointId,
          request.signal,
        );
        return { root: view.root };
      },
      afterFinish: async request => {
        const checkpoint = await workspaceGraph!.checkpoint({
          operationId: request.operation.operationId,
          scopeId: request.operation.scopeId,
          signal: request.signal,
        });
        return structuredClone(checkpoint) as unknown as
          import("../types.js").JsonObject;
      },
    },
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
      if (!workspaceGraph) {
        throw new Error(
          "Checkpoint replay requires a physical workspace graph",
        );
      }
      replay = await WorkflowCausalReplay.open({
        targetRunDir: runDir,
        target: database,
        sourceRunDir: replayBinding.sourceRunDir,
        sourceCheckpointId: replayBinding.checkpointId,
        sourceCheckpointHash: replayBinding.checkpointHash,
        sourceBoundaryHash: replayBinding.boundaryHash,
        workspaces: workspaceGraph,
      });
    }
    return await new WorkflowExecutableRuntime({
      workflow,
      invocation: snapshot,
      database,
      authority,
      artifacts,
      launchAuthority,
      resources,
      ...(usesAgents ? { agent } : {}),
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
              if (workflowSettlesProposal(
                workflow.review.capabilities,
              )) {
                await proposalLifecycle.settleAutomatically(completionSignal);
              } else {
                await proposalLifecycle.discardAutomatically(completionSignal);
              }
            },
          }
        : {}),
      ...(workspaceGraph
        ? {
            workspaceStructure: {
              fork: async ({
                operation,
                parentScope,
                childScopes,
                signal: structureSignal,
              }: {
                operation: import("../persistence/run-database-types.js").WorkflowOperationRecord;
                parentScope: import("../persistence/run-database-types.js").WorkflowScopeRecord;
                childScopes: import("../persistence/run-database-types.js").WorkflowScopeRecord[];
                kind: "parallel" | "map";
                signal: AbortSignal;
              }) => {
                await replay?.prepareStructure({
                  operation,
                  signal: structureSignal,
                });
                await workspaceGraph!.fork({
                  operationId: operation.operationId,
                  parentScopeId: parentScope.scopeId,
                  childScopes: childScopes.map(scope => ({
                    scopeId: scope.scopeId,
                    ...(scope.laneKey ? { laneKey: scope.laneKey } : {}),
                  })),
                  signal: structureSignal,
                });
              },
              join: async ({
                operation,
                lanes,
                signal: structureSignal,
              }: {
                operation: import("../persistence/run-database-types.js").WorkflowOperationRecord;
                parentScope: import("../persistence/run-database-types.js").WorkflowScopeRecord;
                lanes: Array<{
                  scope: import("../persistence/run-database-types.js").WorkflowScopeRecord;
                  outcome: "success" | "failure" | "cancelled";
                  terminalKey: string;
                }>;
                kind: "parallel" | "map";
                signal: AbortSignal;
              }) => {
                await workspaceGraph!.join({
                  operationId: operation.operationId,
                  lanes: lanes.map(lane => ({
                    scopeId: lane.scope.scopeId,
                    outcome: lane.outcome,
                    terminalKey: lane.terminalKey,
                  })),
                  signal: structureSignal,
                });
              },
              completeLane: async ({
                operation,
                scope,
                outcome,
                terminalKey,
                signal: structureSignal,
              }: {
                operation: import("../persistence/run-database-types.js").WorkflowOperationRecord;
                scope: import("../persistence/run-database-types.js").WorkflowScopeRecord;
                outcome: "success" | "failure" | "cancelled";
                terminalKey: string;
                signal: AbortSignal;
              }) => {
                await replay?.prepareLaneTerminal({
                  operation,
                  scope,
                  outcome,
                  terminalKey,
                  signal: structureSignal,
                });
                await workspaceGraph!.checkpoint({
                  operationId: `${operation.operationId}:lane-${
                    scope.scopeId.slice("scope_".length)
                  }`,
                  scopeId: scope.scopeId,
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
    await workspaceGraph?.close();
    proposalProject?.database.close();
  }
  } finally {
    await sourceView?.close();
  }
}

async function verifyPreparedAgentCapsules(
  runDir: string,
  database: WorkflowRunDatabase,
): Promise<void> {
  for (const resource of database.listInvocationResources()) {
    if (resource.kind !== "agent-capsule") continue;
    await verifyAgentResourceCapsule(
      path.join(runDir, resource.inputPath),
      resource.snapshotHash,
    );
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

function ordinaryPhysicalReleaseRoot(): string {
  const value = process.env.PI_WORKFLOW_RELEASE_ROOT;
  if (
    value
    && path.isAbsolute(value)
    && path.resolve(value) === value
  ) {
    return value;
  }
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../..",
  );
}

function ordinaryPhysicalClientOptions(): {
  requireRootOwnership: boolean;
} {
  return {
    requireRootOwnership: Boolean(
      process.env.PI_WORKFLOW_RELEASE_ROOT,
    ),
  };
}
