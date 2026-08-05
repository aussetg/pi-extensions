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
    systemdRunPath?: string;
    systemctlPath?: string;
    nodePath?: string;
    release?: VerifiedWorkflowRelease;
    physical?: WorkflowPrivilegedPhysicalBroker;
  } = {},
): Promise<WorkflowPrivilegedLaunchResponse> {
  const timing = launchTiming(runId);
  const policy = options.policy
    ?? workflowPrivilegedLaunchPolicyFromEnvironment();
  const systemdRunPath = path.resolve(
    options.systemdRunPath ?? "/usr/bin/systemd-run",
  );
  const systemctlPath = path.resolve(
    options.systemctlPath ?? "/usr/bin/systemctl",
  );
  const nodePath = path.resolve(options.nodePath ?? "/usr/bin/node");
  await Promise.all([
    assertRootExecutable(systemdRunPath),
    assertRootExecutable(systemctlPath),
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
    systemctlPath,
  );
  timing.mark("unit-inspection");
  if (active(existing.activeState)) {
    timing.finish("already-active");
    return { status: "already-active" };
  }
  if (existing.loadState !== "not-found") {
    await privilegedSystemCommand(systemctlPath, [
      "stop",
      unit,
    ], 5_000);
    await privilegedSystemCommand(systemctlPath, [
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
  const environment: Record<string, string> = {
    HOME: policy.userHome,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NODE_NO_WARNINGS: "1",
    PATH: "/usr/bin",
    PI_CODING_AGENT_DIR: policy.agentDir,
    PI_WORKFLOW_COORDINATOR_UNIT: unit,
    PI_WORKFLOW_PRIVILEGED_ADMISSION: policy.admission,
    PI_WORKFLOW_PRIVILEGED_BINDING_ROOT: policy.bindingRoot,
    PI_WORKFLOW_PRIVILEGED_RUN_ROOT: policy.runRoot,
    PI_WORKFLOW_RELEASE_HASH: policy.releaseHash,
    PI_WORKFLOW_RELEASE_ATTESTATION: policy.releaseAttestationPath,
    PI_WORKFLOW_RELEASE_ROOT: policy.releaseRoot,
    XDG_RUNTIME_DIR: `/run/user/${policy.storageUid}`,
    DBUS_SESSION_BUS_ADDRESS:
      `unix:path=/run/user/${policy.storageUid}/bus`,
  };
  const args = [
    "--system",
    "--quiet",
    "--no-block",
    "--collect",
    "--service-type=exec",
    "--expand-environment=no",
    `--unit=${unit}`,
    `--description=pi workflow privileged proposal coordinator ${runId}`,
    "--property=Type=exec",
    "--property=ExitType=cgroup",
    "--property=CollectMode=inactive-or-failed",
    `--property=User=${policy.storageUid}`,
    `--property=Group=${policy.storageGid}`,
    "--property=SupplementaryGroups=",
    "--property=KillMode=control-group",
    "--property=TimeoutStopSec=10s",
    "--property=UMask=0027",
    "--property=NoNewPrivileges=yes",
    "--property=CapabilityBoundingSet=",
    "--property=AmbientCapabilities=",
    // Mount-namespace properties are intentionally absent. The coordinator
    // requests fixed idmapped views under /run/user/1000 which PID 1 must see
    // before it binds them into the UID-2000 writer service.
    "--property=ProtectClock=yes",
    "--property=ProtectHostname=yes",
    "--property=LockPersonality=yes",
    // RestrictSUIDSGID is intentionally absent. systemd 261 implements it
    // with a BPF restriction that makes descriptor-safe openat2 return ENOSYS.
    // NoNewPrivileges still makes set-ID execution inert.
    "--property=TasksMax=2048",
    "--property=MemoryMax=8G",
    "--property=MemorySwapMax=0",
    "--property=MemoryZSwapMax=0",
    "--property=CPUQuota=800%",
    ...Object.entries(environment)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => `--setenv=${name}=${value}`),
    "--working-directory=/",
    "--",
    nodePath,
    entryPath,
    "--run-dir",
    prepared.runDirectory,
  ];
  const launched = await privilegedSystemCommand(
    systemdRunPath,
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
    systemctlPath,
  });
  timing.finish("started");
  return { status: "started" };
}

function monitorTerminalCleanup(input: {
  runId: string;
  policy: WorkflowPrivilegedLaunchPolicy;
  releaseRoot: string;
  systemctlPath: string;
}): void {
  if (terminalCleanupMonitors.has(input.runId)) return;
  const monitor = (async () => {
    for (let attempt = 0; attempt < 172_800; attempt++) {
      await delay(250);
      const state = await inspectPrivilegedCoordinatorSystemUnit(
        input.runId,
        input.systemctlPath,
      );
      if (active(state.activeState)) continue;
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
      `Privileged terminal cleanup monitor expired for ${input.runId}\n`,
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
      response = await launchWorkflowPrivilegedProposalCoordinator(
        request.runId,
        { policy, release, physical },
      );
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

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}
