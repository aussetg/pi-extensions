import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  WorkflowRunCatalog,
  type WorkflowRunCatalogEntry,
  type WorkflowRunPaths,
  workflowRunPaths,
} from "../persistence/run-catalog.js";
import {
  WorkflowRunDatabase,
  WorkflowRunDatabaseReader,
  workflowProjectBindingHash,
} from "../persistence/run-database.js";
import type { WorkflowRunRecord } from "../persistence/run-database-types.js";
import {
  bindWorkflowLaunchOrigin,
  type WorkflowLaunchOriginInput,
} from "../persistence/workflow-launch-origin.js";
import { projectRoot } from "../persistence/paths.js";
import { writeWorkflowInvocationSnapshot } from "../persistence/workflow-invocation.js";
import type { SafetyConfiguration } from "./durable-types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  WorkflowBtrfsProjectStorage,
  createWorkflowProjectBindingInput,
  inspectWorkflowBtrfsProject,
} from "../workspaces/btrfs-project-storage.js";
import type { WorkflowLaunchTemplate } from "./workflow-launch-template.js";
import {
  openWorkflowProposalProject,
  type WorkflowProposalProjectContext,
} from "../proposals/project-service.js";
import {
  createWorkflowProposalRunContext,
} from "../proposals/run-context.js";
import {
  isProposalNativeWorkflow,
} from "../proposals/workflow-kinds.js";

export interface WorkflowReplayBinding {
  sourceRunId: string;
  sourceRunDir: string;
  fresh: boolean;
}

export interface MaterializeWorkflowRunOptions {
  catalog: WorkflowRunCatalog;
  template: WorkflowLaunchTemplate;
  cwd: string;
  origin: WorkflowLaunchOriginInput;
  safety: SafetyConfiguration;
  /** Durable callers may allocate and persist the run identity before materialization. */
  runId?: string;
  replay?: WorkflowReplayBinding;
  createdAt?: string;
  signal?: AbortSignal;
  /** Test/standalone callers may bind the machine-local proposal authority. */
  proposalAgentDir?: string;
}

export const DEFAULT_WORKFLOW_SAFETY_CONFIGURATION: Readonly<SafetyConfiguration> =
  Object.freeze({
    concurrency: 4,
    maximumAgentLaunches: 128,
    memoryBytes: 2 * 1024 * 1024 * 1024,
    tasks: 256,
    cpuQuotaPercent: 400,
    cpuWeight: 100,
    outputBytes: 64 * 1024 * 1024,
    commandTimeoutMs: 10 * 60_000,
  });

/**
 * Snapshot one exact admitted project and atomically publish a queued run.
 * This function has no Pi session or UI dependency. Starting the coordinator
 * remains a separate admission step owned by the caller.
 */
export async function materializeWorkflowRun(
  options: MaterializeWorkflowRunOptions,
): Promise<WorkflowRunCatalogEntry & { run: WorkflowRunRecord }> {
  await options.catalog.ensureRoot();
  const sourceRoot = await fs.promises.realpath(projectRoot(options.cwd));
  const sourceCwd = await fs.promises.realpath(options.cwd);
  assertInside(sourceRoot, sourceCwd);
  const origin = bindWorkflowLaunchOrigin(options.origin, sourceRoot);
  if (origin.authority !== options.template.invocation.launch.authority) {
    throw new TypeError(
      "Workflow launch origin authority differs from its launch template",
    );
  }
  const { runId, paths } = options.runId
    ? {
        runId: options.runId,
        paths: workflowRunPaths(options.catalog.root, options.runId),
      }
    : options.catalog.allocate();
  const temporary = path.join(
    options.catalog.root,
    `.launch-${runId}-${crypto.randomUUID()}`,
  );
  let database: WorkflowRunDatabase | undefined;
  let proposalProject: WorkflowProposalProjectContext | undefined;
  let published = false;
  let nativeObjectPresent = false;
  try {
    await writeWorkflowInvocationSnapshot(temporary, options.template.invocation);
    const temporaryPaths = temporaryRunPaths(temporary);
    for (const directory of [
      "sessions",
      "trees",
      "mutation-blobs",
      "artifacts",
      "outputs",
    ]) {
      await fs.promises.mkdir(path.join(temporary, directory), {
        recursive: true,
        mode: 0o700,
      });
    }
    const createdAt = options.createdAt ?? new Date().toISOString();
    const proposalNative = isProposalNativeWorkflow(
      options.template.invocation.workflowId,
    );
    if (proposalNative) {
      proposalProject = await openWorkflowProposalProject({
        projectRoot: sourceRoot,
        projectCwd: sourceCwd,
        ...(options.proposalAgentDir
          ? { agentDir: options.proposalAgentDir }
          : {}),
        signal: options.signal ?? new AbortController().signal,
      });
    }
    const admittedRoot = proposalProject?.accepted.path ?? sourceRoot;
    const admittedCwd = proposalProject?.accepted.cwd ?? sourceCwd;
    const admission = await inspectWorkflowBtrfsProject(
      admittedRoot,
      admittedCwd,
      undefined,
      options.signal,
      Boolean(proposalProject),
    );
    const projectBinding = createWorkflowProjectBindingInput({
      runId,
      admission,
      admittedAt: createdAt,
      ...(proposalProject
        ? { bootstrapFormat: "pi-workflow-proposal-source" as const }
        : {}),
    });
    const projectBindingHash = workflowProjectBindingHash({
      runId: projectBinding.runId,
      projectId: projectBinding.projectId,
      canonicalRoot: projectBinding.canonicalRoot,
      cwdRelative: projectBinding.cwdRelative,
      liveAuthorityHash: stableHash(projectBinding.liveAuthority),
      ...(projectBinding.gitPointer
        ? { gitPointer: projectBinding.gitPointer }
        : {}),
      storageFilesystemUuid: projectBinding.storageFilesystemUuid,
      storageMetadataUuid: projectBinding.storageMetadataUuid,
      bootstrapFormat: projectBinding.bootstrapFormat,
      launchActionId: projectBinding.launchActionId,
      launchObjectId: projectBinding.launchObjectId,
    });
    await Promise.all([
      writeCanonical(temporaryPaths.staticResources, options.template.staticResources),
      ...(proposalProject
        ? [writeCanonical(
            path.join(temporaryPaths.context, "proposal-project.json"),
            createWorkflowProposalRunContext(proposalProject, createdAt),
          )]
        : []),
      ...(options.replay
        ? [writeCanonical(path.join(temporaryPaths.context, "replay.json"), options.replay)]
        : []),
    ]);
    database = WorkflowRunDatabase.create(temporaryPaths.database, {
      runId,
      snapshot: options.template.invocation,
      projectBinding,
      routeSnapshotHash: options.template.routeSnapshotHash,
      staticResourcesHash: options.template.staticResources.hash,
      contextIdentityHash: stableHash({
        prepared: options.template.contextIdentityHash,
        projectId: projectBinding.projectId,
        ...(proposalProject
          ? { proposalProjectId: proposalProject.projectId }
          : {}),
      }),
      origin,
      safety: options.safety,
      createdAt,
    });
    const launch = await new WorkflowBtrfsProjectStorage(
      temporary,
      runId,
      database,
    ).publishLaunch({
      projectRoot: admittedRoot,
      projectCwd: admittedCwd,
      actionId: projectBinding.launchActionId,
      objectId: projectBinding.launchObjectId,
    });
    nativeObjectPresent = true;
    if (launch.binding.bindingHash !== projectBindingHash
      || launch.launch.objectId !== projectBinding.launchObjectId) {
      throw new Error("Workflow launch publication changed project authority");
    }
    database.validateIntegrity();
    database.checkpointForHandoff();
    database.close();
    database = undefined;
    proposalProject?.database.close();
    proposalProject = undefined;
    await fs.promises.rename(temporary, paths.root);
    published = true;

    const reader = WorkflowRunDatabaseReader.open(paths.database);
    try {
      const run = reader.readRun();
      const entry: WorkflowRunCatalogEntry & { run: WorkflowRunRecord } = {
        runId,
        paths,
        run,
      };
      return entry;
    } finally {
      reader.close();
    }
  } catch (error) {
    database?.close();
    proposalProject?.database.close();
    const cleanupRoot = published ? paths.root : temporary;
    nativeObjectPresent ||= await fs.promises.readdir(
      path.join(cleanupRoot, "trees"),
    ).then(entries => entries.length > 0).catch(() => false);
    if (!nativeObjectPresent) {
      await fs.promises.rm(
        cleanupRoot,
        { recursive: true, force: true },
      ).catch(() => undefined);
    }
    if (nativeObjectPresent) {
      throw new Error(
        `Workflow launch failed after publishing native storage; retained ${cleanupRoot} for reconciliation`,
        { cause: error },
      );
    }
    throw error;
  }
}

function temporaryRunPaths(root: string): WorkflowRunPaths {
  const context = path.join(root, "context");
  return {
    root,
    database: path.join(root, "run.sqlite"),
    source: path.join(root, "source.flow.ts"),
    context,
    invocation: path.join(context, "invocation.json"),
    staticResources: path.join(context, "static-resources.json"),
    sessions: path.join(root, "sessions"),
    trees: path.join(root, "trees"),
    mutationBlobs: path.join(root, "mutation-blobs"),
    artifacts: path.join(root, "artifacts"),
    outputs: path.join(root, "outputs"),
  };
}

async function writeCanonical(file: string, value: unknown): Promise<void> {
  const handle = await fs.promises.open(file, "wx", 0o600);
  try {
    await handle.writeFile(`${stableJson(value)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function assertInside(root: string, child: string): void {
  const relative = path.relative(root, child);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Workflow project cwd must be inside the project root");
  }
}
