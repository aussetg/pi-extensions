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
import { writeWorkflowInvocationSnapshot } from "../persistence/workflow-invocation.js";
import type { SafetyConfiguration } from "./durable-types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { captureProjectSnapshot } from "../workspaces/project-snapshot.js";
import type { WorkflowLaunchTemplate } from "./workflow-launch-template.js";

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
}

export const DEFAULT_WORKFLOW_SAFETY_CONFIGURATION: Readonly<SafetyConfiguration> =
  Object.freeze({
    concurrency: 4,
    maximumAgentLaunches: 1_000,
    memoryBytes: 2 * 1024 * 1024 * 1024,
    tasks: 256,
    cpuQuotaPercent: 400,
    cpuWeight: 100,
    outputBytes: 64 * 1024 * 1024,
    commandTimeoutMs: 10 * 60_000,
  });

/**
 * Capture a fresh project and atomically publish one ordinary queued run.
 * This function has no Pi session or UI dependency. Starting the coordinator
 * remains a separate admission step owned by the caller.
 */
export async function materializeWorkflowRun(
  options: MaterializeWorkflowRunOptions,
): Promise<WorkflowRunCatalogEntry & { run: WorkflowRunRecord }> {
  await options.catalog.ensureRoot();
  const [sourceRoot, sourceCwd] = await Promise.all([
    fs.promises.realpath(projectRoot(options.cwd)),
    fs.promises.realpath(options.cwd),
  ]);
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
  let published = false;
  try {
    await writeWorkflowInvocationSnapshot(temporary, options.template.invocation);
    const temporaryPaths = temporaryRunPaths(temporary);
    for (const directory of [
      "sessions",
      "workspaces/candidates",
      "workspaces/checkpoints",
      "artifacts",
      "outputs",
    ]) {
      await fs.promises.mkdir(path.join(temporary, directory), {
        recursive: true,
        mode: 0o700,
      });
    }
    const project = await captureProjectSnapshot(
      sourceRoot,
      sourceCwd,
      temporaryPaths.projectSnapshot,
    );
    await Promise.all([
      writeCanonical(temporaryPaths.projectManifest, project),
      writeCanonical(temporaryPaths.staticResources, options.template.staticResources),
      ...(options.replay
        ? [writeCanonical(path.join(temporaryPaths.context, "replay.json"), options.replay)]
        : []),
    ]);
    database = WorkflowRunDatabase.create(temporaryPaths.database, {
      runId,
      snapshot: options.template.invocation,
      projectSnapshotHash: project.treeHash,
      routeSnapshotHash: options.template.routeSnapshotHash,
      staticResourcesHash: options.template.staticResources.hash,
      contextIdentityHash: stableHash({
        prepared: options.template.contextIdentityHash,
        project: project.manifestHash,
      }),
      origin,
      safety: options.safety,
      createdAt: options.createdAt ?? new Date().toISOString(),
    });
    database.close();
    database = undefined;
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
    await fs.promises.rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    if (published) {
      await fs.promises.rm(paths.root, { recursive: true, force: true }).catch(() => undefined);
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
    projectSnapshot: path.join(context, "project"),
    projectManifest: path.join(context, "project-manifest.json"),
    staticResources: path.join(context, "static-resources.json"),
    sessions: path.join(root, "sessions"),
    workspaces: path.join(root, "workspaces"),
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
