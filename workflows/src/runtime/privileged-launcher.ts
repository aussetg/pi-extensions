import fs from "node:fs";
import { launchPrivateWorkflow } from "./private-launcher.js";
import { withStorageAdmissionCustody } from "./storage-admission-custody.js";
import { sealOrdinaryStorageAdmission } from "./storage-admission-seal.js";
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
  prepareWorkflowPrivilegedWorkspaceInput,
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
  WorkflowRunDatabase,
} from "../persistence/run-database.js";
import { requestPrivateReconciliation, withPrivateWorkspaceCompletion } from "./private-workspace.js";
import { assessPrivateRunRecovery } from "./private-terminal-recovery.js";

type PrivilegedLaunchStage =
  | "runtime-custody"
  | "unit-inspection"
  | "coordinator-start";

export async function launchWorkflowPrivilegedProposalCoordinator(
  runId: string,
  options: {
    policy?: WorkflowPrivilegedLaunchPolicy;
    systemdManagerPath?: string;
    nodePath?: string;
    release?: VerifiedWorkflowRelease;
  } = {},
): Promise<WorkflowPrivilegedLaunchResponse> {
  const timing = launchTiming(runId);
  if (process.geteuid?.() !== 0) throw new Error("Private service launch requires root");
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
  let prepared: Awaited<ReturnType<typeof prepareWorkflowPrivilegedWorkspaceInput>> | undefined;
  try {
    const existing = await inspectPrivilegedCoordinatorSystemUnit(
      runId,
      systemdManagerPath,
    );
    timing.mark("unit-inspection");
    if (active(existing.activeState)) {
      timing.finish("already-active");
      return { status: "already-active" };
    }
    // A completed private owner needs terminal delivery, not fresh public
    // source admission. Partial/changed intake refuses inside this leased read.
    // Service startup grants no physical continuation; its run-ID entry checks
    // the committed result again under the issued identity lease.
    const completion = await withPrivateWorkspaceCompletion(runId, policy, async (_saved, input) => input.runDirectory, async workspace => {
      await assessPrivateRunRecovery(workspace);
      return workspace.input.runDirectory;
    });
    let release: VerifiedWorkflowRelease, runDirectory: string;
    if (completion) {
      release = options.release ?? await verifyInstalledWorkflowRelease(
        policy.releaseRoot, policy.releaseHash, policy.releaseAttestationPath, { requireRootOwnership: true });
      if (release.root !== policy.releaseRoot || release.manifest.releaseHash !== policy.releaseHash) {
        throw new Error("Private completion service changed its admitted release");
      }
      runDirectory = completion.result;
    } else {
      prepared = await prepareWorkflowPrivilegedWorkspaceInput(runId, policy, {
        ...(options.release ? { preverifiedRelease: options.release } : {}),
      });
      release = prepared.release;
      runDirectory = prepared.runDirectory;
    }
    await startPrivateOwner(runId, { policy, release, runDirectory, systemdManagerPath, nodePath, existing });
    timing.mark("coordinator-start");
    timing.finish("started");
    return { status: "started" };
  } finally { await prepared?.dispose(); }
}

/** Replace any dead unit of this run with a fresh run-ID owner. */
async function startPrivateOwner(runId: string, input: {
  policy: WorkflowPrivilegedLaunchPolicy; release: VerifiedWorkflowRelease; runDirectory: string;
  systemdManagerPath: string; nodePath: string; existing: { loadState: string };
}) {
  const { policy, release, systemdManagerPath } = input;
  const unit = proposalCoordinatorUnitName(runId);
  if (input.existing.loadState !== "not-found") {
    await privilegedSystemCommand(systemdManagerPath, ["stop", unit], 5_000);
    await privilegedSystemCommand(systemdManagerPath, ["reset-failed", unit], 5_000);
  }
  const entryPath = path.join(release.root, "src", "runtime", "privileged-launcher-entry.js");
  const launched = await privilegedSystemCommand(systemdManagerPath, [
    "launch-private", runId, input.nodePath, entryPath, input.runDirectory,
    policy.userHome, policy.agentDir, policy.bindingRoot, policy.runRoot,
    policy.releaseRoot, policy.releaseHash, policy.releaseAttestationPath, policy.admission,
  ], 10_000);
  if (launched.code !== 0) {
    throw new WorkflowPrivilegedRunBindingError("launch-failed",
      launched.stderr.trim() || `Could not launch privileged proposal coordinator ${unit}`);
  }
}

/** `/flow reconcile`: conclude a private run whose owner is gone. A fresh
 * run-ID owner delivers a committed result, finishes a bundle-backed
 * settlement, or, on the recorded request, fails an interrupted execution and
 * seals its scratch. Nothing is ever relaunched, and retained state stays. */
export async function reconcileWorkflowPrivilegedRun(
  runId: string,
  options: {
    policy?: WorkflowPrivilegedLaunchPolicy;
    release?: VerifiedWorkflowRelease;
    systemdManagerPath?: string;
    nodePath?: string;
  } = {},
): Promise<WorkflowPrivilegedLaunchResponse> {
  if (process.geteuid?.() !== 0) throw new Error("Private reconciliation requires root");
  const policy = options.policy ?? workflowPrivilegedLaunchPolicyFromEnvironment();
  const systemdManagerPath = path.resolve(
    options.systemdManagerPath ?? "/usr/lib/pi-workflows/launcher/workflow-systemd-manager-worker");
  const nodePath = path.resolve(options.nodePath ?? "/usr/bin/node");
  await Promise.all([assertRootExecutable(systemdManagerPath), assertRootExecutable(nodePath)]);
  const existing = await inspectPrivilegedCoordinatorSystemUnit(runId, systemdManagerPath);
  if (active(existing.activeState)) return { status: "already-active" };
  try {
    await fs.promises.lstat(path.join(policy.bindingRoot, `${runId}.presentation`, "terminal.json"));
    return { status: "already-terminal" };
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const runDirectory = await requestPrivateReconciliation(runId, policy);
  if (!runDirectory) throw new WorkflowPrivilegedRunBindingError("run-not-admitted", `Private run ${runId} was never admitted`);
  const release = options.release ?? await verifyInstalledWorkflowRelease(
    policy.releaseRoot, policy.releaseHash, policy.releaseAttestationPath, { requireRootOwnership: true });
  if (release.root !== policy.releaseRoot || release.manifest.releaseHash !== policy.releaseHash) {
    throw new Error("Private reconciliation changed its admitted release");
  }
  await startPrivateOwner(runId, { policy, release, runDirectory, systemdManagerPath, nodePath, existing });
  return { status: "reconcile-started" };
}

/** `/flow stop` for a private run. The unit uses KillMode=mixed, so StopUnit
 * delivers SIGTERM to the root owner only; the owner forwards it to authored
 * control, which commits `stopped`. Only an exact live unit is addressed. */
export async function stopWorkflowPrivilegedRun(
  runId: string,
  options: { systemdManagerPath?: string } = {},
): Promise<WorkflowPrivilegedLaunchResponse> {
  if (process.geteuid?.() !== 0) throw new Error("Private run stop requires root");
  const systemdManagerPath = path.resolve(
    options.systemdManagerPath
      ?? "/usr/lib/pi-workflows/launcher/workflow-systemd-manager-worker",
  );
  await assertRootExecutable(systemdManagerPath);
  const unit = proposalCoordinatorUnitName(runId);
  const existing = await inspectPrivilegedCoordinatorSystemUnit(runId, systemdManagerPath);
  if (!active(existing.activeState)) return { status: "not-active" };
  const stopped = await privilegedSystemCommand(systemdManagerPath, ["stop", unit], 5_000);
  if (stopped.code !== 0) {
    throw new WorkflowPrivilegedRunBindingError("launch-failed",
      stopped.stderr.trim() || `Could not stop private run ${unit}`);
  }
  return { status: "stop-requested" };
}

export async function admitWorkflowOrdinaryStorage(
  runId: string,
  options: {
    policy?: WorkflowPrivilegedLaunchPolicy;
    release?: VerifiedWorkflowRelease;
    physical?: Pick<WorkflowPrivilegedPhysicalBroker, "admitOrdinaryRunStorage">;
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
  try {
    await withStorageAdmissionCustody(prepared, async (databasePath, staging) => {
      const database = WorkflowRunDatabase.open(databasePath);
      try {
        database.validateIntegrity();
        if (stableJson(database.readRun()) !== stableJson(prepared.run)
          || stableJson(database.readProjectBinding()) !== stableJson(prepared.projectBinding)) {
          throw new Error("Retained storage admission changed durable run authority");
        }
        await physical.admitOrdinaryRunStorage({
          runId,
          runDirectory: prepared.runDirectory,
          runDirectoryHandle: prepared.directoryHandle,
          admissionDirectoryHandle: staging,
          projectBinding: prepared.projectBinding,
          database,
        });
        database.validateIntegrity();
        database.checkpointForHandoff();
      } finally { database.close(); }
    }, undefined, staging => sealOrdinaryStorageAdmission(staging, runId, prepared.policy.releaseHash));
  } finally {
    await prepared.dispose();
  }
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
            { policy, release },
          )
        : request.operation === "stop"
        ? await stopWorkflowPrivilegedRun(request.runId)
        : request.operation === "reconcile"
        ? await reconcileWorkflowPrivilegedRun(request.runId, { policy, release })
        : await admitWorkflowOrdinaryStorage(
            request.runId,
            { policy, release, physical },
          ).then(() => ({ status: "storage-admitted" as const }));
    } catch (error) {
      process.stderr.write(
        `Privileged workflow launch rejected: ${launchFailure(error)}\n`,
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
  options: Parameters<typeof launchPrivateWorkflow>[1] = {},
): Promise<number> {
  // systemd stop (KillMode=mixed) sends SIGTERM here only. The first one asks
  // authored control to commit `stopped`; a second one, or SIGINT, aborts and
  // leaves the run for reconciliation.
  const cancellation = new AbortController(), graceful = new AbortController();
  const abort = () => cancellation.abort(new Error("Private launcher interrupted"));
  const term = () => {
    if (graceful.signal.aborted) abort();
    else graceful.abort(new Error("Private run stop requested"));
  };
  process.on("SIGTERM", term); process.once("SIGINT", abort);
  try {
    if (args.length !== 2 || args[0] !== "--run-id" || !args[1]) throw new Error("Invalid private run-ID command");
    const outcome = await launchPrivateWorkflow(args[1], {
      ...options, stop: options.stop ? AbortSignal.any([options.stop, graceful.signal]) : graceful.signal,
      signal: options.signal
        ? AbortSignal.any([options.signal, cancellation.signal]) : cancellation.signal,
    });
    process.stdout.write(JSON.stringify({ runId: args[1], outcome, productionAdmission: false }) + "\n");
    return outcome.status === "completed" ? 0 : 1;
  } catch (error) {
    process.stderr.write(
      `Privileged workflow launch rejected: ${launchFailure(error)}\n`,
    );
    process.stdout.write(encodeWorkflowPrivilegedLaunchResponse({ status: "rejected",
      code: error instanceof WorkflowPrivilegedRunBindingError ? error.code : "launch-failed" }));
    return 1;
  } finally {
    process.removeListener("SIGTERM", term); process.removeListener("SIGINT", abort);
  }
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

/** The message and every nested cause, one per line, so the journal says
 * why a run needs reconciliation instead of only that it does. */
function launchFailure(error: unknown, depth = 0, seen = new Set<unknown>()): string {
  if (!(error instanceof Error)) return "unknown launch failure";
  if (seen.has(error) || depth > 4) return error.message.slice(0, 512);
  seen.add(error);
  const nested = [
    ...(error instanceof AggregateError ? error.errors : []),
    ...(error.cause !== undefined ? [error.cause] : []),
  ].slice(0, 16);
  const indent = "  ".repeat(depth + 1);
  return [error.message.slice(0, 1_024),
    ...nested.map(inner => `${indent}- ${launchFailure(inner, depth + 1, seen)}`)].join("\n");
}
