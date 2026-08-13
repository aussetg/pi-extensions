import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { performance } from "node:perf_hooks";
import {
  proposalCoordinatorUnitName,
} from "./coordinator-identity.js";
import {
  parseWorkflowPrivilegedLaunchRequest,
  encodeWorkflowPrivilegedLaunchResponse,
  type WorkflowPrivilegedLaunchResponse,
} from "./privileged-launch-contract.js";
import {
  inspectPrivilegedCoordinatorSystemUnit,
  privilegedSystemCommand,
} from "./privileged-launch-client.js";
import {
  prepareWorkflowPrivilegedStorageRun,
  prepareWorkflowPrivilegedRun,
  WorkflowPrivilegedRunBindingError,
  workflowPrivilegedLaunchPolicyFromEnvironment,
  type WorkflowPrivilegedLaunchPolicy,
} from "./privileged-run-binding.js";
import {
  verifyInstalledWorkflowRelease,
  type VerifiedWorkflowRelease,
} from "./release-manifest.js";
import { stableJson } from "../utils/stable-json.js";
import {
  WorkflowPrivilegedPhysicalBroker,
} from "./privileged-physical-broker.js";
import {
  reconcileWorkflowProposalTerminalCleanupCatalog,
} from "./proposal-terminal-cleanup.js";
import {
  WorkflowRunDatabase,
} from "../persistence/run-database.js";

type PrivilegedLaunchStage =
  | "runtime-custody"
  | "release-authority"
  | "policy-directories"
  | "run-path"
  | "database-snapshot"
  | "database-validation"
  | "proposal-context"
  | "durable-binding"
  | "physical-store"
  | "source-parent"
  | "source-q"
  | "source-paths"
  | "source-receipt"
  | "unit-inspection"
  | "unit-reconciliation"
  | "coordinator-start";

const terminalCleanupMonitors = new Map<string, Promise<void>>();

export async function launchWorkflowPrivilegedProposalCoordinator(
  runId: string,
  options: {
    policy?: WorkflowPrivilegedLaunchPolicy;
    systemdManagerPath?: string;
    nodePath?: string;
    release?: VerifiedWorkflowRelease;
    physical?: WorkflowPrivilegedPhysicalBroker;
  } = {},
): Promise<WorkflowPrivilegedLaunchResponse> {
  const timing = launchTiming(runId);
  const policy = options.policy
    ?? workflowPrivilegedLaunchPolicyFromEnvironment();
  const systemdManagerPath = path.resolve(
    options.systemdManagerPath
      ?? "/usr/lib/pi-workflows/launcher/workflow-systemd-manager-worker",
  );
  const nodePath = path.resolve(options.nodePath ?? "/usr/bin/node");
  await Promise.all([
    assertRootExecutable(systemdManagerPath),
    assertRootExecutable(nodePath),
  ]);
  timing.mark("runtime-custody");
  const prepared = await prepareWorkflowPrivilegedRun(runId, policy, {
    ...(options.release ? { preverifiedRelease: options.release } : {}),
    onStage: timing.mark,
  });
  const physical = options.physical
    ?? new WorkflowPrivilegedPhysicalBroker(prepared.release.root);
  const projectStores = await physical.ensureProjectStores(
    prepared.proposalContext,
    prepared.projectBinding,
  );
  timing.mark("physical-store");
  await physical.snapshotRunSource({
    runId,
    context: prepared.proposalContext,
    bindingRoot: policy.bindingRoot,
    projectStores,
    onStage: timing.mark,
  });
  const unit = proposalCoordinatorUnitName(runId);
  const existing = await inspectPrivilegedCoordinatorSystemUnit(
    runId,
    systemdManagerPath,
  );
  timing.mark("unit-inspection");
  if (active(existing.activeState)) {
    timing.finish("already-active");
    return { status: "already-active" };
  }
  if (existing.loadState !== "not-found") {
    await privilegedSystemCommand(systemdManagerPath, [
      "stop",
      unit,
    ], 5_000);
    await privilegedSystemCommand(systemdManagerPath, [
      "reset-failed",
      unit,
    ], 5_000);
  }
  timing.mark("unit-reconciliation");
  const entryPath = path.join(
    prepared.release.root,
    "src",
    "runtime",
    "coordinator-entry.js",
  );
  const args = [
    "launch-coordinator",
    runId,
    nodePath,
    entryPath,
    prepared.runDirectory,
    policy.userHome,
    policy.agentDir,
    policy.bindingRoot,
    policy.runRoot,
    policy.releaseRoot,
    policy.releaseHash,
    policy.releaseAttestationPath,
    policy.admission,
  ];
  const launched = await privilegedSystemCommand(
    systemdManagerPath,
    args,
    10_000,
  );
  if (launched.code !== 0) {
    throw new WorkflowPrivilegedRunBindingError(
      "launch-failed",
      launched.stderr.trim()
      || `Could not launch privileged proposal coordinator ${unit}`,
    );
  }
  timing.mark("coordinator-start");
  monitorTerminalCleanup({
    runId,
    policy,
    releaseRoot: prepared.release.root,
    systemdManagerPath,
  });
  timing.finish("started");
  return { status: "started" };
}

async function admitWorkflowOrdinaryStorage(
  runId: string,
  options: {
    policy?: WorkflowPrivilegedLaunchPolicy;
    release?: VerifiedWorkflowRelease;
    physical?: WorkflowPrivilegedPhysicalBroker;
  } = {},
): Promise<void> {
  const policy = options.policy
    ?? workflowPrivilegedLaunchPolicyFromEnvironment();
  const prepared = await prepareWorkflowPrivilegedStorageRun(
    runId,
    policy,
    {
      ...(options.release
        ? { preverifiedRelease: options.release }
        : {}),
    },
  );
  const physical = options.physical
    ?? new WorkflowPrivilegedPhysicalBroker(prepared.release.root);
  await fs.promises.chown(prepared.runDirectory, 0, 0);
  await fs.promises.chown(
    path.join(prepared.runDirectory, "run.sqlite"),
    0,
    0,
  );
  const databasePath = path.join(
    prepared.runDirectory,
    ".storage-admission.sqlite",
  );
  try {
    await fs.promises.rm(databasePath, { force: true });
    await fs.promises.copyFile(
      path.join(prepared.runDirectory, "run.sqlite"),
      databasePath,
      fs.constants.COPYFILE_EXCL,
    );
    await fs.promises.chmod(databasePath, 0o600);
    const database = WorkflowRunDatabase.open(databasePath);
    try {
      await physical.admitOrdinaryRunStorage({
        runId,
        runDirectory: prepared.runDirectory,
        projectBinding: prepared.projectBinding,
        database,
      });
      database.validateIntegrity();
      database.checkpointForHandoff();
    } finally {
      database.close();
    }
    await fs.promises.rename(
      databasePath,
      path.join(prepared.runDirectory, "run.sqlite"),
    );
    await fs.promises.chown(
      path.join(prepared.runDirectory, "run.sqlite"),
      prepared.policy.storageUid,
      prepared.policy.storageGid,
    );
    await fs.promises.chmod(
      path.join(prepared.runDirectory, "run.sqlite"),
      0o600,
    );
    const directory = await fs.promises.open(
      prepared.runDirectory,
      "r",
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await fs.promises.rm(databasePath, { force: true });
    await fs.promises.chown(
      path.join(prepared.runDirectory, "run.sqlite"),
      prepared.policy.storageUid,
      prepared.policy.storageGid,
    ).catch(() => undefined);
    await fs.promises.chown(
      prepared.runDirectory,
      prepared.policy.storageUid,
      prepared.policy.storageGid,
    ).catch(() => undefined);
  }
}

function monitorTerminalCleanup(input: {
  runId: string;
  policy: WorkflowPrivilegedLaunchPolicy;
  releaseRoot: string;
  systemdManagerPath: string;
}): void {
  if (terminalCleanupMonitors.has(input.runId)) return;
  const monitor = (async () => {
    const unit = proposalCoordinatorUnitName(input.runId);
    const settled = await privilegedSystemCommand(
      input.systemdManagerPath,
      ["wait", unit, "inactive", "43200000"],
      43_201_000,
    );
    if (settled.code === 0) {
      const results =
        await reconcileWorkflowProposalTerminalCleanupCatalog({
          runRoot: input.policy.runRoot,
          bindingRoot: input.policy.bindingRoot,
          releaseRoot: input.releaseRoot,
        });
      const failed = results.find(result =>
        result.runId === input.runId && result.status === "failed");
      if (failed) {
        process.stderr.write(
          `Privileged terminal cleanup ${input.runId} failed: ${
            failed.error ?? "unknown cleanup failure"
          }\n`,
        );
      }
      return;
    }
    process.stderr.write(
      `Privileged terminal cleanup monitor expired for ${input.runId}: ${
        settled.stderr.trim() || `manager status ${String(settled.code)}`
      }\n`,
    );
  })().catch(error => {
    process.stderr.write(
      `Privileged terminal cleanup monitor ${input.runId} failed: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
  }).finally(() => {
    terminalCleanupMonitors.delete(input.runId);
  });
  terminalCleanupMonitors.set(input.runId, monitor);
}

export async function workflowPrivilegedBrokerMain(): Promise<number> {
  if ((process.geteuid?.() ?? -1) !== 0) return 1;
  const policy = workflowPrivilegedLaunchPolicyFromEnvironment();
  const release = await verifyInstalledWorkflowRelease(
    policy.releaseRoot,
    policy.releaseHash,
    policy.releaseAttestationPath,
    { requireRootOwnership: true },
  );
  const physical = new WorkflowPrivilegedPhysicalBroker(release.root);
  const cleanup = await reconcileWorkflowProposalTerminalCleanupCatalog({
    runRoot: policy.runRoot,
    bindingRoot: policy.bindingRoot,
    releaseRoot: release.root,
  });
  for (const result of cleanup) {
    if (result.status === "failed") {
      process.stderr.write(
        `Privileged terminal cleanup ${result.runId} failed: ${
          result.error ?? "unknown cleanup failure"
        }\n`,
      );
    }
  }
  if (!process.stdout.write("ready-v1\n")) {
    await new Promise<void>(resolve =>
      process.stdout.once("drain", resolve));
  }
  const input = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
    terminal: false,
  });
  for await (const line of input) {
    let response: WorkflowPrivilegedLaunchResponse;
    try {
      const request = parseWorkflowPrivilegedLaunchRequest(
        Buffer.from(`${line}\n`, "ascii"),
      );
      response = request.operation === "launch"
        ? await launchWorkflowPrivilegedProposalCoordinator(
            request.runId,
            { policy, release, physical },
          )
        : await admitWorkflowOrdinaryStorage(
            request.runId,
            { policy, release, physical },
          ).then(() => ({ status: "storage-admitted" as const }));
    } catch (error) {
      process.stderr.write(
        `Privileged workflow launch rejected: ${
          error instanceof Error ? error.message : "unknown launch failure"
        }\n`,
      );
      response = {
        status: "rejected",
        code: error instanceof WorkflowPrivilegedRunBindingError
          ? error.code
          : "launch-failed",
      };
    }
    if (!process.stdout.write(
      encodeWorkflowPrivilegedLaunchResponse(response),
    )) {
      await new Promise<void>(resolve =>
        process.stdout.once("drain", resolve));
    }
  }
  return 0;
}

export async function workflowPrivilegedLauncherMain(
  args: readonly string[],
): Promise<number> {
  let response: WorkflowPrivilegedLaunchResponse;
  try {
    if (
      args.length !== 2
      || args[0] !== "--run-id"
      || !args[1]
    ) {
      response = { status: "rejected", code: "invalid-request" };
    } else {
      response = await launchWorkflowPrivilegedProposalCoordinator(args[1]);
    }
  } catch (error) {
    process.stderr.write(
      `Privileged workflow launch rejected: ${
        error instanceof Error ? error.message : "unknown launch failure"
      }\n`,
    );
    response = {
      status: "rejected",
      code: error instanceof WorkflowPrivilegedRunBindingError
        ? error.code
        : "launch-failed",
    };
  }
  process.stdout.write(
    encodeWorkflowPrivilegedLaunchResponse(response),
  );
  return 0;
}

async function assertRootExecutable(target: string): Promise<void> {
  const status = await fs.promises.lstat(target);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.uid !== 0
    || status.gid !== 0
    || (status.mode & 0o022) !== 0
    || (status.mode & 0o111) === 0
  ) {
    throw new WorkflowPrivilegedRunBindingError(
      "runtime-unavailable",
      `Privileged executable is not root controlled: ${target}`,
    );
  }
}

function active(value: string): boolean {
  return ["active", "activating", "deactivating", "reloading"].includes(
    value,
  );
}

function launchTiming(runId: string): {
  mark(stage: PrivilegedLaunchStage): void;
  finish(status: "started" | "already-active"): void;
} {
  const started = performance.now();
  let previous = started;
  const stages: Array<{
    stage: PrivilegedLaunchStage;
    milliseconds: number;
  }> = [];
  return {
    mark(stage) {
      const now = performance.now();
      stages.push({
        stage,
        milliseconds: milliseconds(now - previous),
      });
      previous = now;
    },
    finish(status) {
      process.stderr.write(`${stableJson({
        format: "pi-workflow-privileged-launch-timing",
        formatVersion: 1,
        runId,
        status,
        stages,
        totalMilliseconds: milliseconds(performance.now() - started),
      })}\n`);
    },
  };
}

function milliseconds(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}
