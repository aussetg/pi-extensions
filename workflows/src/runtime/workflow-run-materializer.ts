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
} from "../persistence/run-database.js";
import type { WorkflowRunRecord } from "../persistence/run-database-types.js";
import {
  bindWorkflowLaunchOrigin,
  type WorkflowLaunchOriginInput,
} from "../persistence/workflow-launch-origin.js";
import { projectRoot } from "../persistence/paths.js";
import { snapshotProjectIgnores } from "../workspaces/project-ignore.js";
import {
  WORKFLOW_RUN_PROJECT_FILE,
  workflowRunProjectSource,
} from "../persistence/run-project-root.js";
import {
  writePreparedWorkflowInvocationSnapshot,
  writeWorkflowInvocationSnapshot,
} from "../persistence/workflow-invocation.js";
import type { SafetyConfiguration } from "./durable-types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  createWorkflowProjectBindingInput,
  inspectWorkflowBtrfsProject,
} from "../workspaces/btrfs-project-storage.js";
import type { WorkflowLaunchTemplate } from "./workflow-launch-template.js";
import {
  workflowUsesPrivilegedWorkspace,
} from "../proposals/workflow-authority.js";
import {
  inspectWorkflowBtrfsAncestor,
} from "../workspaces/btrfs-ancestor.js";
import {
  BtrfsNativeHelper,
  btrfsPhysicalAuthority,
} from "../workspaces/btrfs-native.js";
import {
  admitWorkflowPrivilegedStorage,
} from "./privileged-launch-client.js";
import {
  agentResourceCapsuleId,
  assertAgentResourceCapsuleBinding,
  makeAgentResourceCapsuleTreeWritable,
  prepareAgentResourceCapsule,
  verifyAgentResourceCapsule,
  readAgentResourceCapsuleManifest,
} from "../agents/resource-capsule.js";

/** `context/replay.json`: the run this one re-runs from scratch. */
export interface WorkflowReplayBinding {
  sourceRunId: string;
  sourceRunDir: string;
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
  admitOrdinaryStorage?: (runId: string) => Promise<void>;
  /** Monotonic completion marks for startup measurement. */
  onStage?: (stage: WorkflowRunMaterializationStage) => void;
}

export type WorkflowRunMaterializationStage =
  | "run-root"
  | "project-paths"
  | "invocation-snapshot"
  | "run-layout"
  | "ancestor-authority"
  | "context-files"
  | "run-database"
  | "database-handoff"
  | "durability-barrier"
  | "catalog-publication"
  | "run-readback";

export const DEFAULT_WORKFLOW_SAFETY_CONFIGURATION: Readonly<SafetyConfiguration> =
  Object.freeze({
    concurrency: 4,
    maximumAgentLaunches: 128,
    memoryBytes: 4 * 1024 * 1024 * 1024,
    tasks: 512,
    cpuQuotaPercent: 400,
    cpuWeight: 100,
    outputBytes: 64 * 1024 * 1024,
    commandTimeoutMs: 10 * 60_000,
    runWallClockMs: 6 * 3_600_000,
    agentWallClockMs: 3_600_000,
    inferenceRequestsPerAgent: 200,
    inferenceCostStopCents: 2000,
    inferenceTimeoutMs: 10 * 60_000,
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
  options.onStage?.("run-root");
  const sourceRoot = await fs.promises.realpath(projectRoot(options.cwd));
  const sourceCwd = await fs.promises.realpath(options.cwd);
  assertInside(sourceRoot, sourceCwd);
  const origin = bindWorkflowLaunchOrigin(options.origin, sourceRoot);
  if (origin.authority !== options.template.invocation.launch.authority) {
    throw new TypeError(
      "Workflow launch origin authority differs from its launch template",
    );
  }
  options.onStage?.("project-paths");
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
  let published = false;
  let nativeObjectPresent = false;
  const capsules: Array<{
    capsuleId: string;
    capsuleHash: string;
    bindingHash: string;
    manifest: import("../agents/resource-capsule.js").AgentResourceCapsuleManifest;
  }> = [];
  try {
    const proposalNative = workflowUsesPrivilegedWorkspace(
      options.template.invocation.review.capabilities,
    );
    await (
      proposalNative
        ? writePreparedWorkflowInvocationSnapshot(
            temporary,
            options.template.invocation,
            { deferredDurability: true },
          )
        : writeWorkflowInvocationSnapshot(
            temporary,
            options.template.invocation,
          )
    );
    options.onStage?.("invocation-snapshot");
    const temporaryPaths = temporaryRunPaths(temporary);
    for (const directory of [
      "sessions",
      "trees",
      "artifacts",
      "outputs",
      "resources",
    ]) {
      await fs.promises.mkdir(path.join(temporary, directory), {
        recursive: true,
        mode: 0o700,
      });
    }
    options.onStage?.("run-layout");
    const createdAt = options.createdAt ?? new Date().toISOString();
    const capsuleBindings = new Map<string, ReturnType<
      typeof assertAgentResourceCapsuleBinding
    >>();
    for (const binding of [
      ...Object.values(options.template.staticResources.agents),
    ]) {
      const authority = binding.authority;
      const capsule = assertAgentResourceCapsuleBinding(
        authority.capsule,
      );
      const prior = capsuleBindings.get(capsule.capsuleHash);
      if (prior && prior.hash !== capsule.hash) {
        throw new Error(
          "Agent capsule hash has conflicting launch bindings",
        );
      }
      capsuleBindings.set(capsule.capsuleHash, capsule);
    }
    if (
      capsuleBindings.size !== 0
      && options.template.resourceCapsuleRoot
      && options.origin.kind !== "schedule"
    ) {
      throw new Error("Only schedule authority may supply stored capsules");
    }
    for (const capsule of [...capsuleBindings.values()].sort((left, right) =>
      left.hash.localeCompare(right.hash))) {
      const staging = path.join(
        temporary,
        "resources",
        `.capsule-${capsule.capsuleHash.slice(7, 39)}`,
      );
      const capsuleId = agentResourceCapsuleId(
        capsule.capsuleHash,
      );
      const target = path.join(temporary, "resources", capsuleId);
      let preparedManifest;
      if (
        options.origin.kind === "schedule"
        && options.template.resourceCapsuleRoot
      ) {
        const source = path.join(
          options.template.resourceCapsuleRoot,
          capsuleId,
        );
        await verifyAgentResourceCapsule(source, capsule.capsuleHash);
        await fs.promises.cp(source, target, {
          recursive: true,
          dereference: false,
          errorOnExist: true,
        });
        preparedManifest = await readAgentResourceCapsuleManifest(target);
      } else {
        const prepared = await prepareAgentResourceCapsule({
          stagingRoot: staging,
          extensions: capsule.extensions,
          models: [capsule.model],
        });
        if (prepared.manifest.capsuleHash !== capsule.capsuleHash) {
          throw new Error(
            "Agent resource capsule source changed after launch preparation",
          );
        }
        await fs.promises.rename(staging, target);
        preparedManifest = prepared.manifest;
      }
      await verifyAgentResourceCapsule(target, capsule.capsuleHash);
      capsules.push({
        capsuleId,
        capsuleHash: capsule.capsuleHash,
        bindingHash: capsule.hash,
        manifest: preparedManifest,
      });
    }
    const ancestor = proposalNative
      ? await inspectWorkflowBtrfsAncestor({
        projectRoot: sourceRoot,
        projectCwd: sourceCwd,
        signal: options.signal ?? new AbortController().signal,
      })
      : undefined;
    options.onStage?.("ancestor-authority");
    const admission = ancestor
      ? {
          root: ancestor.root,
          cwd: sourceCwd,
          cwdRelative: path.posix.join(
            ancestor.projectRelative === "."
              ? ""
              : ancestor.projectRelative,
            ancestor.cwdRelative === "." ? "" : ancestor.cwdRelative,
          ) || ".",
          authority: btrfsPhysicalAuthority(ancestor.inspection),
        }
      : await inspectWorkflowBtrfsProject(
          sourceRoot,
          sourceCwd,
          undefined,
          options.signal,
        );
    const projectBinding = createWorkflowProjectBindingInput({
      runId,
      admission,
      admittedAt: createdAt,
      ...(proposalNative
        ? { bootstrapFormat: "pi-workflow-ancestor-source" as const }
        : {}),
    });
    await Promise.all([
      writeCanonical(
        temporaryPaths.staticResources,
        options.template.staticResources,
        !proposalNative,
      ),
      ...(proposalNative
        ? [snapshotProjectIgnores(sourceRoot, options.signal).then(({ ignored, ignorePolicy }) => fs.promises.writeFile(
            path.join(temporary, WORKFLOW_RUN_PROJECT_FILE),
            workflowRunProjectSource(sourceRoot, ignored, ignorePolicy),
            { flag: "wx", mode: 0o600 },
          ))]
        : []),
      ...(options.replay
        ? [writeCanonical(
            path.join(temporaryPaths.context, "replay.json"),
            options.replay,
            !proposalNative,
          )]
        : []),
    ]);
    options.onStage?.("context-files");
    database = WorkflowRunDatabase.create(temporaryPaths.database, {
      runId,
      snapshot: options.template.invocation,
      projectBinding,
      routeSnapshotHash: options.template.routeSnapshotHash,
      staticResourcesHash: options.template.staticResources.hash,
      contextIdentityHash: stableHash({
        prepared: options.template.contextIdentityHash,
        projectId: projectBinding.projectId,
        ...(proposalNative ? { projectRoot: sourceRoot } : {}),
      }),
      origin,
      safety: options.safety,
      createdAt,
      deferredDurability: proposalNative,
      capsules: capsules.map(capsule => ({
        ...capsule,
        manifest: capsule.manifest as unknown as import("../types.js").JsonObject,
      })),
    });
    options.onStage?.("run-database");
    if (!proposalNative) database.validateIntegrity();
    database.checkpointForHandoff();
    database.close();
    database = undefined;
    options.onStage?.("database-handoff");
    if (proposalNative) {
      await new BtrfsNativeHelper().sync(temporary, options.signal);
    } else {
      await syncDirectory(temporaryPaths.context);
      await syncDirectory(temporary);
    }
    options.onStage?.("durability-barrier");
    await fs.promises.rename(temporary, paths.root);
    // The public name is visible now, even if the parent fsync fails.
    // Another component may already hold this run: never roll it back by name.
    published = true;
    await syncDirectory(options.catalog.root);
    options.onStage?.("catalog-publication");
    if (!proposalNative) {
      // A failed or interrupted broker call may already have created native
      // state. Retain the published run for exact retry/reconciliation.
      nativeObjectPresent = true;
      if (!options.admitOrdinaryStorage) {
        await admitWorkflowPrivilegedStorage(runId);
      } else {
        await options.admitOrdinaryStorage(runId);
      }
      await syncDirectory(paths.root);
      const admitted = WorkflowRunDatabaseReader.open(paths.database);
      try {
        const launch = admitted.readSubvolumeObject(
          projectBinding.launchObjectId,
        );
        const quotas = admitted.listRunStorageQuotas();
        const members = admitted.listRunStorageQuotaMembers();
        if (
          !launch
          || launch.objectId !== projectBinding.launchObjectId
          || launch.runId !== runId
          || launch.role !== "launch"
          || launch.lifecycle !== "retained"
          || !(
            (quotas.length === 0 && members.length === 0)
            || (
              quotas.length === 1
              && members.length === (admitted.readRun().capabilities.includes("read-project") ? 2 : 1)
              && members.every(member => member.filesystemUuid === quotas[0]!.filesystemUuid)
            )
          )
        ) {
          throw new Error(
            "Workflow launch storage admission changed authority",
          );
        }
      } finally {
        admitted.close();
      }
    }

    const reader = WorkflowRunDatabaseReader.open(paths.database);
    try {
      const run = reader.readRun();
      const entry: WorkflowRunCatalogEntry & { run: WorkflowRunRecord } = {
        runId,
        paths,
        run,
      };
      options.onStage?.("run-readback");
      return entry;
    } finally {
      reader.close();
    }
  } catch (error) {
    const failures: unknown[] = [error];
    try { database?.close(); } catch (failure) { failures.push(failure); }
    const cause = failures.length === 1 ? error
      : new AggregateError(failures, "Workflow materialization and database cleanup failed", { cause: error });
    if (published) {
      throw new Error(
        `Workflow materialization failed; retained ${paths.root} for reconciliation`,
        { cause },
      );
    }
    const cleanupRoot = temporary;
    nativeObjectPresent ||= await fs.promises.readdir(
      path.join(cleanupRoot, "trees"),
    ).then(entries => entries.length > 0).catch(() => false);
    if (!nativeObjectPresent) {
      await makeAgentResourceCapsuleTreeWritable(
        path.join(cleanupRoot, "resources"),
      ).catch(() => undefined);
      await fs.promises.rm(
        cleanupRoot,
        { recursive: true, force: true },
      ).catch(() => undefined);
    }
    if (nativeObjectPresent) {
      throw new Error(
        `Workflow launch failed after publishing native storage; retained ${cleanupRoot} for reconciliation`,
        { cause },
      );
    }
    throw cause;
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
    artifacts: path.join(root, "artifacts"),
    outputs: path.join(root, "outputs"),
  };
}

async function writeCanonical(
  file: string,
  value: unknown,
  durable = true,
): Promise<void> {
  const handle = await fs.promises.open(file, "wx", 0o600);
  try {
    await handle.writeFile(`${stableJson(value)}\n`, "utf8");
    if (durable) await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(directory, "r");
  try {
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
