import fs from "node:fs";
import path from "node:path";
import {
  isProposalNativeWorkflow,
} from "../proposals/workflow-kinds.js";
import { WorkflowRunDatabaseReader } from "../persistence/run-database.js";
import type {
  WorkflowRunRecord,
} from "../persistence/run-database-types.js";
import {
  SystemdUserUnitLauncher,
  WorkflowUnitClaimError,
  type SystemdUserUnitLauncherOptions,
  type WorkflowUnitHandle,
  type WorkflowUnitState,
} from "../systemd/launcher.js";
import {
  coordinatorUnitName,
  proposalCoordinatorUnitName,
} from "./coordinator-identity.js";
import { workflowCoordinatorEntryPath } from "./entry-paths.js";
import {
  encodeWorkflowPrivilegedLaunchRequest,
  parseWorkflowPrivilegedLaunchResponse,
  type WorkflowPrivilegedCoordinatorInspector,
  type WorkflowPrivilegedLaunchErrorCode,
  type WorkflowPrivilegedLaunchTransport,
} from "./privileged-launch-contract.js";
import {
  SystemdWorkflowPrivilegedCoordinatorInspector,
  UnixWorkflowPrivilegedLaunchTransport,
} from "./privileged-launch-client.js";

export type WorkflowCoordinatorRoute = "user" | "privileged-proposal";

export interface WorkflowCoordinatorTarget {
  runId: string;
  workflowId: WorkflowRunRecord["workflow"]["id"];
  runDirectory: string;
}

export interface WorkflowCoordinatorLaunchResult {
  runId: string;
  workflowId: WorkflowRunRecord["workflow"]["id"];
  route: WorkflowCoordinatorRoute;
  unit: string;
}

export interface WorkflowUserCoordinatorLaunchResult
extends WorkflowCoordinatorLaunchResult {
  route: "user";
  handle: WorkflowUnitHandle;
}

export interface WorkflowCoordinatorInspection extends WorkflowUnitState {
  runId: string;
  workflowId: WorkflowRunRecord["workflow"]["id"];
  route: WorkflowCoordinatorRoute;
}

export interface WorkflowCoordinatorRuntime {
  launch(runDirectory: string): Promise<WorkflowCoordinatorLaunchResult>;
  inspect(runDirectory: string): Promise<WorkflowCoordinatorInspection>;
  waitForInactive(
    runDirectory: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkflowCoordinatorInspection | undefined>;
}

export interface WorkflowCoordinatorBackend {
  readonly route: WorkflowCoordinatorRoute;
  launch(
    target: WorkflowCoordinatorTarget,
  ): Promise<WorkflowCoordinatorLaunchResult>;
  inspect(
    target: WorkflowCoordinatorTarget,
  ): Promise<WorkflowCoordinatorInspection>;
  waitForInactive(
    target: WorkflowCoordinatorTarget,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkflowCoordinatorInspection | undefined>;
}

export type WorkflowCoordinatorTargetResolver = (
  runDirectory: string,
) => Promise<WorkflowCoordinatorTarget>;

export class WorkflowCoordinatorAlreadyRunningError extends Error {
  constructor(readonly runId: string, readonly unit: string) {
    super(`Coordinator ${unit} is already active`);
    this.name = "WorkflowCoordinatorAlreadyRunningError";
  }
}

export class WorkflowPrivilegedLaunchRejectedError extends Error {
  constructor(
    readonly runId: string,
    readonly code: WorkflowPrivilegedLaunchErrorCode,
  ) {
    super(`Privileged coordinator launch rejected ${runId}: ${code}`);
    this.name = "WorkflowPrivilegedLaunchRejectedError";
  }
}

export class UserWorkflowCoordinatorService
implements WorkflowCoordinatorBackend {
  readonly route = "user" as const;
  readonly launcher: SystemdUserUnitLauncher;
  readonly nodePath: string;
  readonly entryPath: string;

  constructor(options: SystemdUserUnitLauncherOptions & {
    launcher?: SystemdUserUnitLauncher;
    nodePath?: string;
    entryPath?: string;
  } = {}) {
    this.launcher = options.launcher ?? new SystemdUserUnitLauncher(options);
    this.nodePath = path.resolve(options.nodePath ?? "/usr/bin/node");
    this.entryPath = path.resolve(options.entryPath ?? workflowCoordinatorEntryPath());
  }

  async launch(
    target: WorkflowCoordinatorTarget,
  ): Promise<WorkflowUserCoordinatorLaunchResult> {
    assertTargetRoute(target, this.route);
    await Promise.all([
      fs.promises.access(this.nodePath, fs.constants.X_OK),
      fs.promises.access(this.entryPath, fs.constants.R_OK),
    ]);
    const unit = coordinatorUnitName(target.runId);
    const state = await this.launcher.inspect(unit);
    if (active(state.activeState)) {
      throw new WorkflowCoordinatorAlreadyRunningError(target.runId, unit);
    }
    if (state.loadState !== "not-found") {
      const cleanup = await this.launcher.collect(unit);
      if (!cleanup.collected) throw new Error(`Could not collect prior coordinator ${unit}`);
    }
    try {
      const handle = await this.launcher.launch({
        kind: "coordinator",
        id: target.runId,
        argv: [
          this.nodePath,
          "--experimental-transform-types",
          this.entryPath,
          "--run-dir",
          target.runDirectory,
        ],
        workingDirectory: target.runDirectory,
        environment: {
          NODE_NO_WARNINGS: "1",
          PI_WORKFLOW_COORDINATOR_UNIT: unit,
          ...credentials(),
        },
      });
      return {
        ...targetIdentity(target),
        route: this.route,
        unit,
        handle,
      };
    } catch (error) {
      if (error instanceof WorkflowUnitClaimError && active((await this.launcher.inspect(unit)).activeState)) {
        throw new WorkflowCoordinatorAlreadyRunningError(target.runId, unit);
      }
      throw error;
    }
  }

  async inspect(
    target: WorkflowCoordinatorTarget,
  ): Promise<WorkflowCoordinatorInspection> {
    assertTargetRoute(target, this.route);
    const unit = coordinatorUnitName(target.runId);
    return {
      ...await this.launcher.inspect(unit),
      ...targetIdentity(target),
      route: this.route,
      unit,
    };
  }

  async waitForInactive(
    target: WorkflowCoordinatorTarget,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkflowCoordinatorInspection | undefined> {
    assertTargetRoute(target, this.route);
    const unit = coordinatorUnitName(target.runId);
    const before = await this.launcher.inspect(unit);
    const state = active(before.activeState)
      ? await this.launcher.waitForState(
          unit,
          "inactive",
          timeoutMs,
          signal,
        )
      : before;
    return state
      ? {
          ...state,
          ...targetIdentity(target),
          route: this.route,
          unit,
        }
      : undefined;
  }
}

export class PrivilegedProposalCoordinatorService
implements WorkflowCoordinatorBackend {
  readonly route = "privileged-proposal" as const;
  private readonly transport: WorkflowPrivilegedLaunchTransport;
  private readonly inspector: WorkflowPrivilegedCoordinatorInspector;

  constructor(options: {
    transport?: WorkflowPrivilegedLaunchTransport;
    inspector?: WorkflowPrivilegedCoordinatorInspector;
  } = {}) {
    this.transport = options.transport
      ?? new UnixWorkflowPrivilegedLaunchTransport();
    this.inspector = options.inspector
      ?? new SystemdWorkflowPrivilegedCoordinatorInspector();
  }

  async launch(
    target: WorkflowCoordinatorTarget,
  ): Promise<WorkflowCoordinatorLaunchResult> {
    assertTargetRoute(target, this.route);
    const unit = proposalCoordinatorUnitName(target.runId);
    const response = parseWorkflowPrivilegedLaunchResponse(
      await this.transport.exchange(
        encodeWorkflowPrivilegedLaunchRequest(target.runId),
      ),
    );
    if (response.status === "rejected") {
      throw new WorkflowPrivilegedLaunchRejectedError(
        target.runId,
        response.code,
      );
    }
    if (response.status === "already-active") {
      throw new WorkflowCoordinatorAlreadyRunningError(target.runId, unit);
    }
    return {
      ...targetIdentity(target),
      route: this.route,
      unit,
    };
  }

  async inspect(
    target: WorkflowCoordinatorTarget,
  ): Promise<WorkflowCoordinatorInspection> {
    assertTargetRoute(target, this.route);
    const unit = proposalCoordinatorUnitName(target.runId);
    const state = await this.inspector.inspect(target.runId);
    if (state.unit !== unit) {
      throw new Error(
        "Privileged coordinator inspection changed exact run identity",
      );
    }
    return {
      ...state,
      ...targetIdentity(target),
      route: this.route,
      unit,
    };
  }

  async waitForInactive(
    target: WorkflowCoordinatorTarget,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkflowCoordinatorInspection | undefined> {
    assertTargetRoute(target, this.route);
    const unit = proposalCoordinatorUnitName(target.runId);
    const state = await this.inspector.waitForInactive(
      target.runId,
      timeoutMs,
      signal,
    );
    if (!state) return undefined;
    if (state.unit !== unit) {
      throw new Error(
        "Privileged coordinator wait changed exact run identity",
      );
    }
    return {
      ...state,
      ...targetIdentity(target),
      route: this.route,
      unit,
    };
  }
}

export interface WorkflowCoordinatorServiceOptions
extends SystemdUserUnitLauncherOptions {
  user?: WorkflowCoordinatorBackend;
  privileged?: WorkflowCoordinatorBackend;
  targetResolver?: WorkflowCoordinatorTargetResolver;
  launcher?: SystemdUserUnitLauncher;
  nodePath?: string;
  entryPath?: string;
}

export class WorkflowCoordinatorService
implements WorkflowCoordinatorRuntime {
  private readonly user: WorkflowCoordinatorBackend;
  private readonly privileged: WorkflowCoordinatorBackend;
  private readonly targetResolver: WorkflowCoordinatorTargetResolver;

  constructor(options: WorkflowCoordinatorServiceOptions = {}) {
    this.user = options.user
      ?? new UserWorkflowCoordinatorService(options);
    this.privileged = options.privileged
      ?? new PrivilegedProposalCoordinatorService();
    if (this.user.route !== "user"
      || this.privileged.route !== "privileged-proposal") {
      throw new TypeError("Workflow coordinator backends have invalid routes");
    }
    this.targetResolver = options.targetResolver
      ?? resolveWorkflowCoordinatorTarget;
  }

  async launch(
    runDirectory: string,
  ): Promise<WorkflowCoordinatorLaunchResult> {
    const target = await this.resolve(runDirectory);
    return await this.backend(target).launch(target);
  }

  async inspect(
    runDirectory: string,
  ): Promise<WorkflowCoordinatorInspection> {
    const target = await this.resolve(runDirectory);
    return await this.backend(target).inspect(target);
  }

  async waitForInactive(
    runDirectory: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkflowCoordinatorInspection | undefined> {
    const target = await this.resolve(runDirectory);
    return await this.backend(target).waitForInactive(
      target,
      timeoutMs,
      signal,
    );
  }

  private async resolve(
    runDirectory: string,
  ): Promise<WorkflowCoordinatorTarget> {
    const requested = path.resolve(runDirectory);
    const target = await this.targetResolver(requested);
    assertCoordinatorTarget(target, requested);
    return Object.freeze({
      runId: target.runId,
      workflowId: target.workflowId,
      runDirectory: requested,
    });
  }

  private backend(
    target: WorkflowCoordinatorTarget,
  ): WorkflowCoordinatorBackend {
    return workflowCoordinatorRoute(target.workflowId) === "privileged-proposal"
      ? this.privileged
      : this.user;
  }
}

export function workflowCoordinatorRoute(
  workflowId: string,
): WorkflowCoordinatorRoute {
  return isProposalNativeWorkflow(workflowId)
    ? "privileged-proposal"
    : "user";
}

export async function resolveWorkflowCoordinatorTarget(
  runDirectoryInput: string,
): Promise<WorkflowCoordinatorTarget> {
  const runDirectory = path.resolve(runDirectoryInput);
  const databasePath = path.join(runDirectory, "run.sqlite");
  const [root, database, real] = await Promise.all([
    fs.promises.lstat(runDirectory),
    fs.promises.lstat(databasePath),
    fs.promises.realpath(runDirectory),
  ]);
  if (!root.isDirectory()
    || root.isSymbolicLink()
    || real !== runDirectory) {
    throw new Error("Unsafe coordinator run directory");
  }
  if (!database.isFile() || database.isSymbolicLink()) {
    throw new Error("Unsafe coordinator run database");
  }
  const reader = WorkflowRunDatabaseReader.open(databasePath);
  try {
    const run = reader.readRun();
    const target = {
      runId: run.runId,
      workflowId: run.workflow.id,
      runDirectory,
    };
    assertCoordinatorTarget(target, runDirectory);
    return Object.freeze(target);
  } finally {
    reader.close();
  }
}

function active(value: string): boolean {
  return ["active", "activating", "deactivating", "reloading"].includes(value);
}

function assertCoordinatorTarget(
  target: WorkflowCoordinatorTarget,
  requestedDirectory: string,
): void {
  if (!/^flow_[a-f0-9]{32}$/u.test(target.runId)
    || !/^(?:builtin|user|project):[a-z][a-z0-9_-]{0,63}$/u.test(
      target.workflowId,
    )
    || !path.isAbsolute(target.runDirectory)
    || path.resolve(target.runDirectory) !== requestedDirectory
    || path.basename(requestedDirectory) !== target.runId) {
    throw new Error("Coordinator target differs from exact run identity");
  }
}

function assertTargetRoute(
  target: WorkflowCoordinatorTarget,
  expected: WorkflowCoordinatorRoute,
): void {
  if (workflowCoordinatorRoute(target.workflowId) !== expected) {
    throw new Error(
      `Workflow ${target.workflowId} does not use the ${expected} coordinator`,
    );
  }
}

function targetIdentity(
  target: WorkflowCoordinatorTarget,
): Pick<WorkflowCoordinatorLaunchResult, "runId" | "workflowId"> {
  return {
    runId: target.runId,
    workflowId: target.workflowId,
  };
}

function credentials(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of [
    "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "MISTRAL_API_KEY",
    "GROQ_API_KEY", "XAI_API_KEY", "OPENROUTER_API_KEY", "AZURE_OPENAI_API_KEY",
  ]) {
    const value = process.env[name];
    if (value && value.length <= 16_384 && !/[\u0000\r\n]/u.test(value)) result[name] = value;
  }
  const kagi = process.env.PI_WORKFLOW_KAGI_API_KEY ?? process.env.KAGI_API_KEY;
  if (kagi && kagi.length <= 4_096 && !/[\u0000\r\n]/u.test(kagi)) result.PI_WORKFLOW_KAGI_API_KEY = kagi;
  return result;
}
