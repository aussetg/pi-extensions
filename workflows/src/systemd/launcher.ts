import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readCgroupMetrics, type CgroupMetrics } from "./cgroup-metrics.js";
import { stableHash } from "../utils/hashes.js";
import {
  WORKFLOW_UNIT_KINDS,
  unitPropertyAssignments,
  type UnitResourcePolicy,
  type WorkflowUnitKind,
} from "./unit-properties.js";

const UNIT_PREFIX = "pi-workflow";
const UNIT_PATTERN = /^pi-workflow-(coordinator|agent|command|verification|measurement)-([a-f0-9]{32})\.service$/;
const PROPOSAL_WRITER_UNIT_PATTERN =
  /^pi-workflow-writer-([a-f0-9]{32})\.service$/u;
const PROPOSAL_COLLECTOR_UNIT_PATTERN =
  /^pi-workflow-collector-([a-f0-9]{32})\.service$/u;
const PROPOSAL_PUBLISHER_UNIT_PATTERN =
  /^pi-workflow-publisher-([a-f0-9]{32})-([a-f0-9]{8})\.service$/u;
const PROPOSAL_TRANSITION_ID = /^transition_([a-f0-9]{32})$/u;
const ID_PREFIX: Readonly<Record<WorkflowUnitKind, string>> = Object.freeze({
  coordinator: "flow_",
  agent: "agent_",
  command: "command_",
  verification: "verification_",
  measurement: "measurement_",
});

export interface WorkflowUnitIdentity {
  kind: WorkflowUnitKind;
  id: string;
}

export interface WorkflowUnitState {
  unit: string;
  description?: string;
  loadState: string;
  activeState: string;
  subState: string;
  result: string;
  mainPid?: number;
  controlGroup?: string;
  invocationId?: string;
  freezerState?: string;
  execMainCode?: number;
  execMainStatus?: number;
}

export type WorkflowUnitOutcome =
  | "success"
  | "exit-code"
  | "signal"
  | "timeout"
  | "oom"
  | "tasks-max"
  | "cancelled"
  | "infrastructure-failure";

export interface WorkflowUnitCompletion {
  unit: string;
  outcome: WorkflowUnitOutcome;
  exitCode: number | null;
  signal?: NodeJS.Signals;
  helperExitCode: number | null;
  state: WorkflowUnitState;
  metrics?: CgroupMetrics;
  startedAt: string;
  endedAt: string;
}

export interface WorkflowUnitLaunchRequest extends WorkflowUnitIdentity {
  argv: readonly string[];
  workingDirectory?: string;
  environment?: Readonly<Record<string, string>>;
  pipe?: boolean;
  resourcePolicy?: UnitResourcePolicy;
  cpuAffinity?: readonly number[];
  sandbox?: {
    network: "host" | "private";
    inaccessiblePaths?: readonly string[];
    readOnlyPaths?: readonly string[];
    readWritePaths?: readonly string[];
  };
  /** Attach protocol/output readers before a short-lived service can exit. */
  onSpawn?: (handle: WorkflowUnitHandle) => void | Promise<void>;
}

export interface UnitCleanupResult {
  unit: string;
  metrics?: CgroupMetrics;
  termSent: boolean;
  killSent: boolean;
  collected: boolean;
}

export interface StaleUnitReconciliation extends UnitCleanupResult {
  priorState: WorkflowUnitState;
}

export interface SystemdUserUnitLauncherOptions {
  systemdRunPath?: string;
  systemctlPath?: string;
  userManagerPath?: string;
  cgroupRoot?: string;
  launchTimeoutMs?: number;
  systemServiceOwner?: { uid: number; gid: number };
}

export interface SystemdSystemWriterControllerOptions {
  managerPath?: string;
  cgroupRoot?: string;
  timeoutMs?: number;
}

/** The systemd-run helper failed before this caller could prove unit ownership. */
export class WorkflowUnitClaimError extends Error {
  constructor(readonly unit: string, message = `Could not claim workflow unit ${unit}`) {
    super(message);
    this.name = "WorkflowUnitClaimError";
  }
}

/**
 * The one Linux process-lifetime primitive used by workflow services. Payloads
 * are services, never scopes: the user manager owns them after launch.
 */
export class SystemdUserUnitLauncher {
  readonly systemdRunPath: string;
  readonly systemctlPath: string;
  readonly userManagerPath: string;
  readonly cgroupRoot: string;
  private readonly launchTimeoutMs: number;
  private readonly systemServiceOwner?: { uid: number; gid: number };
  private preflightPromise?: Promise<void>;
  private managerControlGroup?: string;

  constructor(options: SystemdUserUnitLauncherOptions = {}) {
    this.systemdRunPath = options.systemdRunPath ?? "/usr/bin/systemd-run";
    this.systemctlPath = options.systemctlPath ?? "/usr/bin/systemctl";
    this.userManagerPath = path.resolve(
      options.userManagerPath ?? defaultUserSystemdManagerPath(),
    );
    this.cgroupRoot = options.cgroupRoot ?? "/sys/fs/cgroup";
    this.launchTimeoutMs = boundedInteger(options.launchTimeoutMs ?? 5_000, "systemd launch timeout", 100, 30_000);
    if (options.systemServiceOwner) {
      if ((process.geteuid?.() ?? -1) !== 0) {
        throw new Error("System workflow services require root");
      }
      this.systemServiceOwner = {
        uid: boundedInteger(
          options.systemServiceOwner.uid,
          "system service UID",
          1,
          0xffff_ffff,
        ),
        gid: boundedInteger(
          options.systemServiceOwner.gid,
          "system service GID",
          1,
          0xffff_ffff,
        ),
      };
    }
  }

  preflight(): Promise<void> {
    this.preflightPromise ??= this.runPreflight();
    return this.preflightPromise;
  }

  async launch(request: WorkflowUnitLaunchRequest): Promise<WorkflowUnitHandle> {
    validateLaunchRequest(request);
    await this.preflight();
    const unit = workflowUnitName(request.kind, request.id);
    const existing = await this.inspect(unit);
    if (existing.loadState !== "not-found") throw new Error(`Workflow unit already exists: ${unit}`);
    const description = `pi-workflow-launch-${crypto.randomUUID()}`;

    const args = [
      this.systemServiceOwner ? "--system" : "--user",
      "--quiet",
      "--wait",
      "--service-type=exec",
      "--expand-environment=no",
      `--slice=${this.systemServiceOwner ? "system.slice" : "app.slice"}`,
      `--unit=${unit}`,
      `--description=${description}`,
      ...unitPropertyAssignments(request.kind, {
        ...(request.resourcePolicy ? { policy: request.resourcePolicy } : {}),
        ...(request.cpuAffinity ? { cpuAffinity: request.cpuAffinity } : {}),
        ...(request.sandbox ? { sandbox: request.sandbox } : {}),
      }).map((property) => `--property=${property}`),
      ...(this.systemServiceOwner
        ? [
            `--property=User=${this.systemServiceOwner.uid}`,
            `--property=Group=${this.systemServiceOwner.gid}`,
            "--property=SupplementaryGroups=",
          ]
        : []),
      ...(request.workingDirectory ? [`--working-directory=${request.workingDirectory}`] : []),
      ...environmentArguments(request.environment),
      ...(request.pipe ? ["--pipe"] : []),
      "--",
      ...request.argv,
    ];
    if (!this.managerControlGroup) throw new Error("Service manager cgroup preflight was not retained");
    const child = spawn(this.systemdRunPath, args, {
      cwd: "/",
      stdio: request.pipe ? ["ignore", "pipe", "pipe"] : ["ignore", "ignore", "ignore"],
      env: serviceManagerEnvironment(),
    });
    if (!request.pipe) child.unref();
    const expectedControlGroup = this.systemServiceOwner
      ? `/system.slice/${unit}`
      : `${this.managerControlGroup}/app.slice/${unit}`;
    const handle = new WorkflowUnitHandle(
      this,
      request.kind,
      unit,
      child,
      new Date().toISOString(),
      expectedControlGroup,
      description,
    );
    try {
      await request.onSpawn?.(handle);
      await handle.waitUntilStarted(this.launchTimeoutMs);
    } catch (error) {
      // A same-name launch race may belong to another process. Never stop a
      // unit when our systemd-run helper failed before proving ownership.
      if (!(error instanceof WorkflowUnitClaimError)) await handle.stop().catch(() => undefined);
      throw error;
    }
    return handle;
  }

  async inspect(unit: string): Promise<WorkflowUnitState> {
    assertWorkflowUnitName(unit);
    const result = this.systemServiceOwner
      ? await this.systemctl([
          "show",
          unit,
          "--property=Description,LoadState,ActiveState,SubState,Result,MainPID,ControlGroup,ExecMainCode,ExecMainStatus",
          "--no-pager",
        ], 2_000, true)
      : await this.userManager(["inspect", unit], 2_000);
    if (result.code !== 0) {
      if (this.systemServiceOwner) return missingState(unit);
      throw new Error(
        result.stderr.trim()
        || `Could not inspect user workflow unit ${unit}`,
      );
    }
    const values = parseProperties(result.stdout);
    const loadState = values.LoadState || "not-found";
    return {
      unit,
      ...(values.Description ? { description: values.Description } : {}),
      loadState,
      activeState: values.ActiveState || "inactive",
      subState: values.SubState || "dead",
      result: values.Result || "success",
      ...positiveProperty(values.MainPID),
      ...(values.ControlGroup?.startsWith("/") ? { controlGroup: values.ControlGroup } : {}),
      ...integerProperty(values.ExecMainCode, "execMainCode"),
      ...integerProperty(values.ExecMainStatus, "execMainStatus"),
    };
  }

  async metrics(unit: string): Promise<CgroupMetrics | undefined> {
    const state = await this.inspect(unit);
    return await this.metricsForState(state);
  }

  async stop(unit: string, graceMs?: number): Promise<UnitCleanupResult> {
    assertWorkflowUnitName(unit);
    const timeout = graceMs === undefined
      ? unitTimeoutStopMs(parseWorkflowUnitName(unit).kind)
      : boundedInteger(graceMs, "systemd stop grace", 1, 30_000);
    const before = await this.inspect(unit);
    let metrics = await this.metricsForState(before);
    if (before.loadState === "not-found") {
      return { unit, ...(metrics ? { metrics } : {}), termSent: false, killSent: false, collected: true };
    }

    let termSent = false;
    let killSent = false;
    if (isActive(before)) {
      termSent = (await this.control("kill-term", unit)).code === 0;
      const settled = await this.waitInactive(unit, timeout, (sample) => { metrics = newerMetrics(metrics, sample); });
      if (!settled) {
        killSent = (await this.control("kill-kill", unit)).code === 0;
        await this.control("stop", unit);
        await this.waitInactive(unit, Math.max(250, timeout), (sample) => { metrics = newerMetrics(metrics, sample); });
      }
    }
    const cleanup = await this.collectInactive(unit, metrics);
    return { unit, ...(cleanup.metrics ? { metrics: cleanup.metrics } : {}), termSent, killSent, collected: cleanup.collected };
  }

  async collect(unit: string): Promise<UnitCleanupResult> {
    assertWorkflowUnitName(unit);
    const state = await this.inspect(unit);
    let metrics = await this.metricsForState(state);
    if (isActive(state)) return await this.stop(unit);
    const cleanup = await this.collectInactive(unit, metrics);
    metrics = newerMetrics(metrics, cleanup.metrics);
    return {
      unit,
      ...(metrics ? { metrics } : {}),
      termSent: false,
      killSent: false,
      collected: cleanup.collected,
    };
  }

  async list(): Promise<WorkflowUnitState[]> {
    await this.preflight();
    const result = await this.systemctl([
      "list-units",
      "--all",
      "--type=service",
      "--plain",
      "--no-legend",
      "--no-pager",
      `${UNIT_PREFIX}-*.service`,
    ], 5_000);
    const units = result.stdout.split("\n")
      .map((line) => line.trim().split(/\s+/, 1)[0] ?? "")
      .filter(isWorkflowUnitName)
      .sort();
    return await Promise.all(units.map((unit) => this.inspect(unit)));
  }

  async reconcileStale(expectedUnits: Iterable<string>): Promise<StaleUnitReconciliation[]> {
    const expected = new Set<string>();
    for (const unit of expectedUnits) {
      assertWorkflowUnitName(unit);
      expected.add(unit);
    }
    const stale = (await this.list()).filter((state) => !expected.has(state.unit));
    const reconciled: StaleUnitReconciliation[] = [];
    for (const priorState of stale) {
      const cleanup = await this.stop(priorState.unit);
      reconciled.push({ ...cleanup, priorState });
    }
    return reconciled;
  }

  async metricsForState(state: WorkflowUnitState): Promise<CgroupMetrics | undefined> {
    if (!state.controlGroup) return undefined;
    try {
      return await readCgroupMetrics(state.controlGroup, this.cgroupRoot);
    } catch (error: any) {
      const code = error?.code ?? error?.cause?.code;
      if (code === "ENOENT" || code === "ENODEV") return undefined;
      throw error;
    }
  }

  async waitForState(
    unit: string,
    condition: "started" | "terminal" | "inactive" | "absent",
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkflowUnitState | undefined> {
    assertWorkflowUnitName(unit);
    const timeout = boundedInteger(
      timeoutMs,
      "systemd wait timeout",
      1,
      43_200_000,
    );
    if (this.systemServiceOwner) {
      const deadline = Date.now() + timeout;
      let backoff = 10;
      while (Date.now() < deadline && !signal?.aborted) {
        const state = await this.inspect(unit);
        if (unitStateSatisfies(state, condition)) return state;
        await delay(Math.min(backoff, Math.max(1, deadline - Date.now())));
        backoff = Math.min(backoff * 2, 250);
      }
      return undefined;
    }
    const result = await spawnResult(
      this.userManagerPath,
      ["wait", unit, condition, String(timeout)],
      timeout + 1_000,
      signal,
    );
    if (signal?.aborted || result.code === 3) return undefined;
    if (result.code !== 0) {
      throw new Error(
        result.stderr.trim()
        || `Could not wait for user workflow unit ${unit}`,
      );
    }
    return stateFromManagerProperties(unit, result.stdout);
  }

  async systemctl(
    args: readonly string[],
    timeoutMs: number,
    allowFailure = false,
  ): Promise<ProcessResult> {
    const result = await spawnResult(
      this.systemctlPath,
      [...(this.systemServiceOwner ? [] : ["--user"]), ...args],
      timeoutMs,
    );
    if (!allowFailure && result.code !== 0) {
      throw new Error(result.stderr.trim() || `systemctl ${args[0]} failed`);
    }
    return result;
  }

  private async runPreflight(): Promise<void> {
    await Promise.all([
      assertExecutable(this.systemdRunPath),
      assertExecutable(
        this.systemServiceOwner
          ? this.systemctlPath
          : this.userManagerPath,
      ),
      fs.promises.access(path.join(this.cgroupRoot, "cgroup.controllers"), fs.constants.R_OK),
    ]);
    const stat = await fs.promises.statfs(this.cgroupRoot);
    if (stat.type !== 0x6367_7270) throw new Error(`${this.cgroupRoot} is not a cgroup v2 filesystem`);
    if (this.systemServiceOwner) {
      const manager = await this.systemctl(
        ["show-environment"],
        5_000,
        true,
      );
      if (manager.code !== 0) {
        throw new Error(
          `Service manager is unavailable${
            manager.stderr.trim()
              ? `: ${manager.stderr.trim()}`
              : ""
          }`,
        );
      }
      this.managerControlGroup = "/";
      return;
    }
    const manager = await this.userManager(["manager-state"], 5_000);
    if (manager.code !== 0) {
      throw new Error(
        manager.stderr.trim() || "Systemd user manager is unavailable",
      );
    }
    this.managerControlGroup =
      parseProperties(manager.stdout).ControlGroup;
    if (!this.managerControlGroup.startsWith("/")) throw new Error("Service manager has no cgroup v2 path");
  }

  private async waitInactive(
    unit: string,
    timeoutMs: number,
    onMetrics: (metrics: CgroupMetrics) => void,
  ): Promise<boolean> {
    const state = await this.waitForState(unit, "inactive", timeoutMs);
    if (!state) return false;
    const metrics = await this.metricsForState(state);
    if (metrics) onMetrics(metrics);
    return true;
  }

  private async collectInactive(
    unit: string,
    priorMetrics: CgroupMetrics | undefined,
  ): Promise<{ metrics?: CgroupMetrics; collected: boolean }> {
    let state = await this.inspect(unit);
    let metrics = newerMetrics(priorMetrics, await this.metricsForState(state));
    if (state.loadState !== "not-found") {
      await this.control("stop", unit);
      state = await this.inspect(unit);
      metrics = newerMetrics(metrics, await this.metricsForState(state));
      await this.control("reset-failed", unit);
    }
    state = await this.waitForState(unit, "absent", 2_000)
      ?? await this.inspect(unit);
    metrics = newerMetrics(metrics, await this.metricsForState(state));
    return {
      ...(metrics ? { metrics } : {}),
      collected: state.loadState === "not-found",
    };
  }

  private async control(
    command: "kill-term" | "kill-kill" | "stop" | "reset-failed",
    unit: string,
  ): Promise<ProcessResult> {
    if (!this.systemServiceOwner) {
      return await this.userManager([command, unit], 5_000, true);
    }
    const args = command === "kill-term"
      ? ["kill", "--kill-whom=all", "--signal=SIGTERM", unit]
      : command === "kill-kill"
        ? ["kill", "--kill-whom=all", "--signal=SIGKILL", unit]
        : [command, unit];
    return await this.systemctl(args, 5_000, true);
  }

  private async userManager(
    args: readonly string[],
    timeoutMs: number,
    allowFailure = false,
  ): Promise<ProcessResult> {
    const result = await spawnResult(
      this.userManagerPath,
      args,
      timeoutMs,
    );
    if (!allowFailure && result.code !== 0) {
      throw new Error(
        result.stderr.trim()
        || `Workflow user systemd manager ${args[0]} failed`,
      );
    }
    return result;
  }
}

/**
 * Reviewed direct-D-Bus lifecycle control for proposal system units.
 * A capless semantic caller reaches the fixed root worker through the
 * descriptor-bound physical broker.
 */
export class SystemdSystemWriterController {
  readonly managerPath: string;
  readonly cgroupRoot: string;
  private readonly timeoutMs: number;

  constructor(options: SystemdSystemWriterControllerOptions = {}) {
    this.managerPath = path.resolve(
      options.managerPath
        ?? "/usr/lib/pi-workflows/launcher/workflow-systemd-manager-worker",
    );
    this.cgroupRoot = path.resolve(
      options.cgroupRoot ?? "/sys/fs/cgroup",
    );
    this.timeoutMs = boundedInteger(
      options.timeoutMs ?? 5_000,
      "system writer timeout",
      100,
      30_000,
    );
  }

  async inspect(unit: string): Promise<WorkflowUnitState> {
    assertProposalSystemUnitName(unit);
    const result = await spawnResult(this.managerPath, [
      "inspect",
      unit,
    ], 2_000);
    if (result.code !== 0) {
      throw new Error(
        result.stderr.trim()
        || `Could not inspect proposal system unit ${unit}`,
      );
    }
    return stateFromManagerProperties(unit, result.stdout);
  }

  async freeze(
    unit: string,
    expectedInvocationId?: string,
  ): Promise<FrozenWorkflowCgroup> {
    assertSemanticSystemControl();
    assertProposalSystemUnitName(unit);
    const before = await this.inspect(unit);
    assertFreezableState(before, expectedInvocationId);
    const result = await spawnResult(
      this.managerPath,
      ["freeze", unit],
      this.timeoutMs,
    );
    if (result.code !== 0) {
      throw new Error(
        result.stderr.trim() || `Could not freeze proposal writer ${unit}`,
      );
    }
    const frozen = await spawnResult(
      this.managerPath,
      ["wait", unit, "frozen", String(this.timeoutMs)],
      this.timeoutMs + 1_000,
    );
    if (frozen.code !== 0) {
      throw new Error(
        frozen.stderr.trim()
        || `Timed out freezing proposal writer ${unit}`,
      );
    }
    const state = stateFromManagerProperties(unit, frozen.stdout);
    if (
      state.invocationId !== before.invocationId
      || state.controlGroup !== before.controlGroup
    ) {
      throw new Error(`Proposal writer ${unit} changed while freezing`);
    }
    return await frozenSystemCgroupEvidence(
      state,
      this.cgroupRoot,
      () => this.inspect(unit),
    );
  }

  async thaw(unit: string, expectedInvocationId?: string): Promise<void> {
    assertSemanticSystemControl();
    assertProposalSystemUnitName(unit);
    const before = await this.inspect(unit);
    if (before.loadState === "not-found") return;
    if (
      expectedInvocationId !== undefined
      && before.invocationId !== expectedInvocationId
    ) {
      throw new Error(`Proposal writer ${unit} changed before thaw`);
    }
    const result = await spawnResult(
      this.managerPath,
      ["thaw", unit],
      this.timeoutMs,
    );
    if (result.code !== 0 && before.freezerState === "frozen") {
      throw new Error(
        result.stderr.trim() || `Could not thaw proposal writer ${unit}`,
      );
    }
  }

  async stopAndCollect(
    unit: string,
    expectedInvocationId?: string,
  ): Promise<void> {
    assertSemanticSystemControl();
    assertProposalSystemUnitName(unit);
    const before = await this.inspect(unit);
    if (before.loadState === "not-found") return;
    if (
      expectedInvocationId !== undefined
      && before.invocationId !== expectedInvocationId
    ) {
      throw new Error(`Proposal writer ${unit} changed before stop`);
    }
    await spawnResult(
      this.managerPath,
      ["thaw", unit],
      this.timeoutMs,
    );
    await spawnResult(this.managerPath, [
      "kill-term", unit,
    ], this.timeoutMs);
    if (!await this.waitInactive(unit, 2_000, expectedInvocationId)) {
      await spawnResult(this.managerPath, [
        "kill-kill", unit,
      ], this.timeoutMs);
    }
    await spawnResult(
      this.managerPath,
      ["stop", unit],
      this.timeoutMs,
    );
    await spawnResult(
      this.managerPath,
      ["reset-failed", unit],
      this.timeoutMs,
    );
    const absent = await spawnResult(
      this.managerPath,
      ["wait", unit, "absent", String(this.timeoutMs)],
      this.timeoutMs + 1_000,
    );
    if (absent.code === 0) {
      return;
    }
    throw new Error(`Proposal writer ${unit} was not collected`);
  }

  private async waitInactive(
    unit: string,
    timeoutMs: number,
    expectedInvocationId?: string,
  ): Promise<boolean> {
    const result = await spawnResult(
      this.managerPath,
      ["wait", unit, "inactive", String(timeoutMs)],
      timeoutMs + 1_000,
    );
    if (result.code !== 0) {
      return false;
    }
    const state = stateFromManagerProperties(unit, result.stdout);
    if (
      expectedInvocationId !== undefined
      && state.invocationId !== undefined
      && state.invocationId !== expectedInvocationId
    ) {
      throw new Error(`Proposal writer ${unit} changed while stopping`);
    }
    return true;
  }
}

export class WorkflowUnitHandle {
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  private readonly closed: Promise<ProcessResult>;
  private stopRequested = false;
  private latestMetrics?: CgroupMetrics;
  private observedMainPid?: number;
  private observedControlGroup?: string;
  private terminalState?: Promise<WorkflowUnitState | undefined>;
  private readonly metricWatchers: fs.FSWatcher[] = [];
  private metricSamples: Promise<void> = Promise.resolve();

  constructor(
    private readonly launcher: SystemdUserUnitLauncher,
    readonly kind: WorkflowUnitKind,
    readonly unit: string,
    readonly helper: ChildProcess,
    readonly startedAt: string,
    private readonly expectedControlGroup: string,
    private readonly expectedDescription: string,
  ) {
    this.stdout = helper.stdout;
    this.stderr = helper.stderr;
    this.closed = childResult(helper, false);
  }

  get mainPid(): number | undefined {
    return this.observedMainPid;
  }

  get controlGroup(): string | undefined {
    return this.observedControlGroup ?? this.expectedControlGroup;
  }

  async waitUntilStarted(timeoutMs: number): Promise<void> {
    const controller = new AbortController();
    const outcome = await Promise.race([
      this.launcher.waitForState(
        this.unit,
        "started",
        timeoutMs,
        controller.signal,
      ).then(state => ({ kind: "state" as const, state })),
      this.closed.then(helper => ({ kind: "closed" as const, helper })),
    ]);
    controller.abort();
    if (outcome.kind === "closed") {
      if (outcome.helper.error || outcome.helper.code !== 0) {
        throw new WorkflowUnitClaimError(this.unit);
      }
      return;
    }
    const state = outcome.state;
    if (!state) {
      await this.launcher.stop(this.unit).catch(() => undefined);
      throw new Error(`Timed out waiting for workflow unit ${this.unit}`);
    }
    this.observeState(state);
    const metrics = await this.launcher.metricsForState(state);
    if (metrics) this.latestMetrics = newerMetrics(this.latestMetrics, metrics);
    this.watchMetricEvents(state);
    if (state.description !== this.expectedDescription) {
      throw new WorkflowUnitClaimError(
        this.unit,
        `Another launcher claimed workflow unit ${this.unit}`,
      );
    }
    if (this.kind !== "coordinator" && isActive(state)) {
      this.terminalState = this.launcher.waitForState(
        this.unit,
        "terminal",
        43_200_000,
      ).catch(() => undefined);
    } else if (!isActive(state)) {
      this.terminalState = Promise.resolve(state);
    }
  }

  async wait(): Promise<WorkflowUnitCompletion> {
    let helper: ProcessResult;
    let state: WorkflowUnitState;
    if (this.terminalState) {
      const watched = await this.terminalState;
      state = watched ?? await this.launcher.inspect(this.unit);
      helper = await this.closed;
    } else {
      helper = await this.closed;
      state = await this.launcher.inspect(this.unit);
    }
    this.observeState(state);
    const metrics = await this.launcher.metricsForState(state);
    if (metrics) this.latestMetrics = newerMetrics(this.latestMetrics, metrics);
    await this.settleMetricEvents();
    const exit = serviceExit(state, helper);
    return {
      unit: this.unit,
      outcome: this.stopRequested ? "cancelled" : classifyOutcome(state, helper, this.latestMetrics),
      exitCode: exit.exitCode,
      ...(exit.signal ? { signal: exit.signal } : {}),
      helperExitCode: helper.code,
      state,
      ...(this.latestMetrics ? { metrics: this.latestMetrics } : {}),
      startedAt: this.startedAt,
      endedAt: new Date().toISOString(),
    };
  }

  async stop(graceMs?: number): Promise<UnitCleanupResult> {
    this.stopRequested = true;
    const cleanup = await this.launcher.stop(this.unit, graceMs);
    await this.settleMetricEvents();
    if (cleanup.metrics) this.latestMetrics = newerMetrics(this.latestMetrics, cleanup.metrics);
    return { ...cleanup, ...(this.latestMetrics ? { metrics: this.latestMetrics } : {}) };
  }

  async collect(): Promise<UnitCleanupResult> {
    const cleanup = await this.launcher.collect(this.unit);
    await this.settleMetricEvents();
    if (cleanup.metrics) this.latestMetrics = newerMetrics(this.latestMetrics, cleanup.metrics);
    return { ...cleanup, ...(this.latestMetrics ? { metrics: this.latestMetrics } : {}) };
  }

  private observeState(state: WorkflowUnitState): void {
    this.observedMainPid ??= state.mainPid;
    this.observedControlGroup ??= state.controlGroup;
  }

  private watchMetricEvents(state: WorkflowUnitState): void {
    if (!state.controlGroup || this.metricWatchers.length > 0) return;
    const root = path.resolve(this.launcher.cgroupRoot);
    const group = path.resolve(root, state.controlGroup.slice(1));
    const relative = path.relative(root, group);
    if (
      !relative
      || relative === ".."
      || relative.startsWith(`..${path.sep}`)
      || path.isAbsolute(relative)
    ) {
      return;
    }
    for (const name of [
      "cgroup.events",
      "memory.events",
      "pids.events",
    ]) {
      try {
        const watcher = fs.watch(path.join(group, name), () => {
          this.metricSamples = this.metricSamples.then(async () => {
            const sample = await this.launcher.metricsForState(state);
            if (sample) {
              this.latestMetrics = newerMetrics(
                this.latestMetrics,
                sample,
              );
            }
          }).catch(() => undefined);
        });
        watcher.unref();
        this.metricWatchers.push(watcher);
      } catch {
        // A very short-lived service can disappear before watches attach.
      }
    }
  }

  private async settleMetricEvents(): Promise<void> {
    await new Promise<void>(resolve => setImmediate(resolve));
    await this.metricSamples;
    for (const watcher of this.metricWatchers.splice(0)) {
      watcher.close();
    }
  }
}

export function workflowUnitName(kind: WorkflowUnitKind, id: string): string {
  if (!WORKFLOW_UNIT_KINDS.includes(kind)) throw new Error(`Invalid workflow unit kind ${String(kind)}`);
  const prefix = ID_PREFIX[kind];
  if (!new RegExp(`^${prefix}[a-f0-9]{32}$`).test(id)) {
    throw new Error(`Invalid ${kind} unit identity`);
  }
  return `${UNIT_PREFIX}-${kind}-${id.slice(prefix.length)}.service`;
}

export function proposalWriterUnitName(transitionId: string): string {
  const match = PROPOSAL_TRANSITION_ID.exec(transitionId);
  if (!match) throw new Error("Invalid proposal writer transition identity");
  return `${UNIT_PREFIX}-writer-${match[1]}.service`;
}

export function parseProposalWriterUnitName(unit: string): {
  kind: "writer";
  transitionId: string;
} {
  const match = PROPOSAL_WRITER_UNIT_PATTERN.exec(unit);
  if (!match) {
    throw new Error("Unit is not a proposal writer system service");
  }
  return { kind: "writer", transitionId: `transition_${match[1]}` };
}

export function assertProposalWriterUnitName(unit: string): void {
  parseProposalWriterUnitName(unit);
}

export function isProposalWriterUnitName(unit: unknown): unit is string {
  return typeof unit === "string"
    && PROPOSAL_WRITER_UNIT_PATTERN.test(unit);
}

export function isProposalCollectorUnitName(unit: unknown): unit is string {
  return typeof unit === "string"
    && PROPOSAL_COLLECTOR_UNIT_PATTERN.test(unit);
}

export function isProposalPublisherUnitName(unit: unknown): unit is string {
  return typeof unit === "string"
    && PROPOSAL_PUBLISHER_UNIT_PATTERN.test(unit);
}

function isProposalSystemUnitName(unit: unknown): unit is string {
  return isProposalWriterUnitName(unit)
    || isProposalCollectorUnitName(unit)
    || isProposalPublisherUnitName(unit);
}

function assertProposalSystemUnitName(unit: string): void {
  if (!isProposalSystemUnitName(unit)) {
    throw new Error("Unit is not a proposal system service");
  }
}

export function parseWorkflowUnitName(unit: string): WorkflowUnitIdentity {
  const match = UNIT_PATTERN.exec(unit);
  if (!match) throw new Error("Unit is not a workflow-owned transient service");
  const kind = match[1] as WorkflowUnitKind;
  return { kind, id: `${ID_PREFIX[kind]}${match[2]}` };
}

export function assertWorkflowUnitName(unit: string): void {
  parseWorkflowUnitName(unit);
}

export function isWorkflowUnitName(unit: string): boolean {
  return UNIT_PATTERN.test(unit);
}

function validateLaunchRequest(request: WorkflowUnitLaunchRequest): void {
  workflowUnitName(request.kind, request.id);
  if (!Array.isArray(request.argv) || request.argv.length < 1 || request.argv.length > 4_096) {
    throw new Error("Systemd launch argv must contain 1–4096 entries");
  }
  for (const [index, argument] of request.argv.entries()) {
    if (typeof argument !== "string" || argument.includes("\0") || Buffer.byteLength(argument) > 1024 * 1024) {
      throw new Error(`Invalid systemd launch argv[${index}]`);
    }
  }
  if (!path.isAbsolute(request.argv[0]!)) throw new Error("Systemd launch executable must be absolute");
  if (request.workingDirectory !== undefined && !path.isAbsolute(request.workingDirectory)) {
    throw new Error("Systemd working directory must be absolute");
  }
  environmentArguments(request.environment);
}

function environmentArguments(environment: Readonly<Record<string, string>> | undefined): string[] {
  if (!environment) return [];
  const entries = Object.entries(environment).sort(([left], [right]) => left.localeCompare(right));
  if (entries.length > 128) throw new Error("Systemd launch environment has too many entries");
  return entries.map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) || typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value) > 64 * 1024) {
      throw new Error(`Invalid systemd launch environment entry ${key}`);
    }
    return `--setenv=${key}=${value}`;
  });
}

function parseProperties(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of text.split("\n")) {
    if (!line) continue;
    const index = line.indexOf("=");
    if (index < 1) continue;
    result[line.slice(0, index)] = line.slice(index + 1);
  }
  return result;
}

function unitStateSatisfies(
  state: WorkflowUnitState,
  condition: "started" | "terminal" | "inactive" | "absent",
): boolean {
  const inactive = !isActive(state);
  if (condition === "absent") return state.loadState === "not-found";
  if (condition === "inactive") {
    return state.loadState === "not-found" || inactive;
  }
  if (condition === "terminal") {
    return state.loadState !== "not-found" && inactive;
  }
  return state.loadState !== "not-found"
    && (state.mainPid !== undefined || inactive);
}

function defaultUserSystemdManagerPath(): string {
  const releaseRoot = process.env.PI_WORKFLOW_RELEASE_ROOT;
  if (
    releaseRoot
    && path.isAbsolute(releaseRoot)
    && path.resolve(releaseRoot) === releaseRoot
  ) {
    return path.join(
      releaseRoot,
      "native",
      "workflow-systemd-user-manager",
    );
  }
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(
      moduleDirectory,
      "../../native/workflow-systemd-user-manager",
    ),
    path.resolve(
      moduleDirectory,
      "../../dist/native/workflow-systemd-user-manager",
    ),
  ];
  return candidates.find(candidate => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }) ?? candidates[0]!;
}

function stateFromManagerProperties(
  unit: string,
  text: string,
): WorkflowUnitState {
  const values = parseProperties(text);
  const loadState = values.LoadState || "not-found";
  return {
    unit,
    ...(values.Description ? { description: values.Description } : {}),
    loadState,
    activeState: values.ActiveState || "inactive",
    subState: values.SubState || "dead",
    result: values.Result || "success",
    ...positiveProperty(values.MainPID),
    ...(values.ControlGroup?.startsWith("/")
      ? { controlGroup: values.ControlGroup }
      : {}),
    ...(/^[a-f0-9]{32}$/u.test(values.InvocationID ?? "")
      ? { invocationId: values.InvocationID }
      : {}),
    ...(values.FreezerState
      ? { freezerState: values.FreezerState }
      : {}),
    ...integerProperty(values.ExecMainCode, "execMainCode"),
    ...integerProperty(values.ExecMainStatus, "execMainStatus"),
  };
}

async function frozenSystemCgroupEvidence(
  state: WorkflowUnitState,
  cgroupRoot: string,
  reinspect: () => Promise<WorkflowUnitState>,
): Promise<FrozenWorkflowCgroup> {
  if (
    !state.controlGroup
    || !state.invocationId
    || !state.mainPid
    || state.freezerState !== "frozen"
  ) {
    throw new Error(`Proposal writer ${state.unit} lacks frozen identity`);
  }
  const target = path.resolve(
    cgroupRoot,
    state.controlGroup.slice(1),
  );
  const relative = path.relative(cgroupRoot, target);
  if (
    !relative
    || relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new Error("Proposal writer cgroup escapes cgroup v2");
  }
  const before = await fs.promises.lstat(target, { bigint: true });
  if (!before.isDirectory() || before.isSymbolicLink()) {
    throw new Error("Proposal writer cgroup is unsafe");
  }
  const entries = await fs.promises.readdir(target, {
    withFileTypes: true,
  });
  if (entries.some(entry => entry.isDirectory())) {
    throw new Error("Proposal writer has a delegated child cgroup");
  }
  const [eventsText, freezeText, processText] = await Promise.all([
    fs.promises.readFile(path.join(target, "cgroup.events"), "utf8"),
    fs.promises.readFile(path.join(target, "cgroup.freeze"), "utf8"),
    fs.promises.readFile(path.join(target, "cgroup.procs"), "utf8"),
  ]);
  const events = parseCgroupKeyValues(eventsText);
  const pids = parseCgroupPids(processText);
  if (
    events.populated !== "1"
    || events.frozen !== "1"
    || freezeText.trim() !== "1"
    || !pids.includes(String(state.mainPid))
  ) {
    throw new Error("Proposal writer frozen evidence is incomplete");
  }
  const [afterState, after] = await Promise.all([
    reinspect(),
    fs.promises.lstat(target, { bigint: true }),
  ]);
  if (
    afterState.invocationId !== state.invocationId
    || afterState.controlGroup !== state.controlGroup
    || afterState.freezerState !== "frozen"
    || after.dev !== before.dev
    || after.ino !== before.ino
  ) {
    throw new Error("Proposal writer changed while frozen");
  }
  const body: Omit<FrozenWorkflowCgroup, "evidenceHash"> = {
    format: "pi-workflow-frozen-cgroup",
    unit: state.unit,
    invocationId: state.invocationId,
    controlGroup: state.controlGroup,
    cgroupDevice: String(before.dev),
    cgroupInode: String(before.ino),
    mainPid: String(state.mainPid),
    pids,
    populated: true,
    frozen: true,
    childCgroupCount: 0,
  };
  return validateFrozenWorkflowCgroup({
    ...body,
    evidenceHash: stableHash(body),
  });
}

function assertSemanticSystemControl(): void {
  if (
    (process.geteuid?.() ?? -1) !== 1_000
    || (process.getegid?.() ?? -1) !== 1_000
  ) {
    throw new Error(
      "Proposal system control requires the admitted semantic coordinator",
    );
  }
}

function assertFreezableState(
  state: WorkflowUnitState,
  expectedInvocationId: string | undefined,
): void {
  if (
    !isActive(state)
    || !state.mainPid
    || !state.controlGroup
    || !state.invocationId
    || (
      expectedInvocationId !== undefined
      && state.invocationId !== expectedInvocationId
    )
  ) {
    throw new Error(`Workflow unit ${state.unit} has no freezable identity`);
  }
}

function parseCgroupKeyValues(input: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of input.trim().split("\n")) {
    const match = /^([a-z][a-z0-9_]*) ([0-9]+)$/u.exec(line);
    if (!match || result[match[1]!] !== undefined) {
      throw new Error("Workflow cgroup event evidence is invalid");
    }
    result[match[1]!] = match[2]!;
  }
  return result;
}

function parseCgroupPids(input: string): string[] {
  const values = input.trim() ? input.trim().split("\n") : [];
  if (
    values.length < 1
    || values.length > 65_536
    || values.some(value => !/^[1-9][0-9]*$/u.test(value))
    || new Set(values).size !== values.length
  ) {
    throw new Error("Workflow cgroup process evidence is invalid");
  }
  return values.sort((left, right) => {
    const leftValue = BigInt(left);
    const rightValue = BigInt(right);
    return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
  });
}

function parseProcessStatus(input: string): Record<string, string> {
  if (Buffer.byteLength(input, "utf8") > 1024 * 1024) {
    throw new Error("Frozen writer process status exceeds its bound");
  }
  const fields: Record<string, string> = {};
  for (const line of input.split("\n")) {
    if (!line) continue;
    const at = line.indexOf(":");
    if (at < 1) continue;
    const name = line.slice(0, at);
    if (fields[name] !== undefined) {
      throw new Error("Frozen writer process status is ambiguous");
    }
    fields[name] = line.slice(at + 1).trim();
  }
  return fields;
}

function processIdentityField(
  input: string | undefined,
  label: string,
): number[] {
  const values = input?.split(/\s+/u).map(Number) ?? [];
  if (
    values.length !== 4
    || values.some(value =>
      !Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff
    )
  ) {
    throw new Error(`Frozen writer process ${label} evidence is invalid`);
  }
  return values;
}

function processGroupsField(input: string | undefined): number[] {
  const values = input?.trim()
    ? input.trim().split(/\s+/u).map(Number)
    : [];
  if (
    values.length > 256
    || values.some(value =>
      !Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff)
    || new Set(values).size !== values.length
  ) {
    throw new Error("Frozen writer process group evidence is invalid");
  }
  return values.sort((left, right) => left - right);
}

async function scanUidProcesses(
  procRoot: string,
  uid: number,
): Promise<WorkflowUidProcessPopulationEntry[]> {
  const names = (await fs.promises.readdir(procRoot))
    .filter(name => /^[1-9][0-9]*$/u.test(name))
    .sort((left, right) => Number(left) - Number(right));
  if (names.length > 1_048_576) {
    throw new Error("Process population exceeds its scan limit");
  }
  const result: WorkflowUidProcessPopulationEntry[] = [];
  for (const pid of names) {
    let status: string;
    let cgroup: string;
    let stat: string;
    try {
      [status, cgroup, stat] = await Promise.all([
        fs.promises.readFile(path.join(procRoot, pid, "status"), "utf8"),
        fs.promises.readFile(path.join(procRoot, pid, "cgroup"), "utf8"),
        fs.promises.readFile(path.join(procRoot, pid, "stat"), "utf8"),
      ]);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") continue;
      throw error;
    }
    const fields = parseProcessStatus(status);
    if (!processIdentityField(fields.Uid, "UID").every(value => value === uid)) {
      continue;
    }
    const close = stat.lastIndexOf(") ");
    const tail = close >= 0
      ? stat.slice(close + 2).trim().split(/\s+/u)
      : [];
    const startTicks = tail[19];
    if (!startTicks || !/^[1-9][0-9]*$/u.test(startTicks)) {
      throw new Error(`Process ${pid} has invalid start-time evidence`);
    }
    result.push({
      pid,
      startTicks,
      controlGroup: unifiedCgroup(cgroup),
    });
  }
  return result;
}

function unifiedCgroup(input: string): string {
  const matches = input.trim().split("\n").filter(Boolean).map(line =>
    /^0::(\/[^\u0000\r\n]*)$/u.exec(line)
  ).filter((match): match is RegExpExecArray => match !== null);
  if (matches.length !== 1) {
    throw new Error("Frozen writer process has no unified cgroup");
  }
  return matches[0]![1]!;
}

function unsignedText(value: unknown, allowZero = true): value is string {
  return typeof value === "string"
    && (allowZero ? /^(?:0|[1-9][0-9]*)$/u : /^[1-9][0-9]*$/u).test(value)
    && BigInt(value) <= 0xffff_ffff_ffff_ffffn;
}

function positiveProperty(value: string | undefined): { mainPid?: number } {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? { mainPid: parsed } : {};
}

function integerProperty(value: string | undefined, key: "execMainCode" | "execMainStatus"): Partial<WorkflowUnitState> {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? { [key]: parsed } : {};
}

function missingState(unit: string): WorkflowUnitState {
  return { unit, loadState: "not-found", activeState: "inactive", subState: "dead", result: "success" };
}

function isActive(state: WorkflowUnitState): boolean {
  return state.loadState !== "not-found" && ["active", "activating", "deactivating", "reloading"].includes(state.activeState);
}

function serviceExit(
  state: WorkflowUnitState,
  helper: ProcessResult,
): { exitCode: number | null; signal?: NodeJS.Signals } {
  if (state.execMainCode === 1 && state.execMainStatus !== undefined) return { exitCode: state.execMainStatus };
  if ((state.execMainCode === 2 || state.execMainCode === 3) && state.execMainStatus !== undefined) {
    const signal = signalName(state.execMainStatus);
    return { exitCode: null, ...(signal ? { signal } : {}) };
  }
  return { exitCode: helper.code, ...(helper.signal ? { signal: helper.signal } : {}) };
}

function classifyOutcome(
  state: WorkflowUnitState,
  helper: ProcessResult,
  metrics: CgroupMetrics | undefined,
): WorkflowUnitOutcome {
  if (state.result === "oom-kill" || (metrics?.memory.oomKillEvents ?? 0) > 0) return "oom";
  if ((metrics?.pids.limitEvents ?? 0) > 0) return "tasks-max";
  if (["timeout", "watchdog"].includes(state.result)) return "timeout";
  const exit = serviceExit(state, helper);
  if (exit.signal) return "signal";
  if (exit.exitCode === 0 && !helper.error) return "success";
  if (exit.exitCode !== null) return "exit-code";
  return "infrastructure-failure";
}

function signalName(number: number): NodeJS.Signals | undefined {
  return Object.entries(os.constants.signals).find(([, value]) => value === number)?.[0] as NodeJS.Signals | undefined;
}

function unitTimeoutStopMs(kind: WorkflowUnitKind): number {
  return kind === "coordinator" ? 5_000 : kind === "command" ? 1_000 : 2_000;
}

function newerMetrics(left: CgroupMetrics | undefined, right: CgroupMetrics | undefined): CgroupMetrics | undefined {
  if (!left) return right;
  if (!right) return left;
  return Date.parse(right.sampledAt) >= Date.parse(left.sampledAt) ? right : left;
}

function serviceManagerEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
    ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
  };
}

async function assertExecutable(filePath: string): Promise<void> {
  await fs.promises.access(filePath, fs.constants.X_OK);
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function childResult(child: ChildProcess, captureOutput = true): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    if (captureOutput) {
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => { stdout = `${stdout}${chunk}`.slice(-64 * 1024); });
      child.stderr?.on("data", (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-64 * 1024); });
    }
    let error: Error | undefined;
    child.once("error", (value) => { error = value; });
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr, ...(error ? { error } : {}) }));
  });
}

async function spawnResult(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProcessResult> {
  const child = spawn(command, args, {
    cwd: "/",
    stdio: ["ignore", "pipe", "pipe"],
    env: serviceManagerEnvironment(),
    ...(signal ? { signal, killSignal: "SIGKILL" as const } : {}),
  });
  const result = childResult(child);
  const timeout = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  timeout.unref?.();
  try {
    return await result;
  } finally {
    clearTimeout(timeout);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function boundedInteger(value: number, label: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be an integer from ${minimum} through ${maximum}`);
  }
  return value;
}

export interface FrozenWorkflowCgroup {
  format: "pi-workflow-frozen-cgroup";
  unit: string;
  invocationId: string;
  controlGroup: string;
  cgroupDevice: string;
  cgroupInode: string;
  mainPid: string;
  pids: string[];
  populated: true;
  frozen: true;
  childCgroupCount: 0;
  evidenceHash: string;
}

export interface FrozenWriterProcess {
  pid: string;
  uid: string;
  gid: string;
  groups: [string];
  noNewPrivileges: true;
  capabilities: "all-five-empty";
}

export interface FrozenWriterCgroupCredentials {
  format: "pi-workflow-frozen-writer-credentials";
  frozenCgroupEvidenceHash: string;
  uid: string;
  gid: string;
  processes: FrozenWriterProcess[];
  evidenceHash: string;
}

export interface WorkflowUidProcessPopulationEntry {
  pid: string;
  startTicks: string;
  controlGroup: string;
}

export interface WorkflowUidProcessPopulationEvidence {
  format: "pi-workflow-uid-process-population";
  uid: string;
  expectedControlGroup: string | null;
  processes: WorkflowUidProcessPopulationEntry[];
  outsidePids: string[];
  complete: boolean;
  checkedAt: string;
  evidenceHash: string;
}

export function validateFrozenWorkflowCgroup(
  input: unknown,
): FrozenWorkflowCgroup {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Frozen workflow cgroup evidence is invalid");
  }
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",")
      !== "cgroupDevice,cgroupInode,childCgroupCount,controlGroup,evidenceHash,format,frozen,invocationId,mainPid,pids,populated,unit"
    || value.format !== "pi-workflow-frozen-cgroup"
    || typeof value.unit !== "string"
    || (!isWorkflowUnitName(value.unit)
      && !isProposalSystemUnitName(value.unit))
    || typeof value.invocationId !== "string"
    || !/^[a-f0-9]{32}$/u.test(value.invocationId)
    || typeof value.controlGroup !== "string"
    || !value.controlGroup.startsWith("/")
    || value.controlGroup.includes("\0")
    || !unsignedText(value.cgroupDevice)
    || !unsignedText(value.cgroupInode)
    || !unsignedText(value.mainPid, false)
    || !Array.isArray(value.pids)
    || value.pids.length < 1
    || value.pids.length > 65_536
    || value.pids.some(pid => !unsignedText(pid, false))
    || value.populated !== true
    || value.frozen !== true
    || value.childCgroupCount !== 0
    || typeof value.evidenceHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(value.evidenceHash)
  ) {
    throw new TypeError("Frozen workflow cgroup evidence is invalid");
  }
  const pids = value.pids as string[];
  const canonicalPids = [...new Set(pids)].sort((left, right) => {
    const leftValue = BigInt(left);
    const rightValue = BigInt(right);
    return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
  });
  if (
    canonicalPids.length !== pids.length
    || canonicalPids.some((pid, index) => pid !== pids[index])
    || !pids.includes(value.mainPid as string)
  ) {
    throw new TypeError("Frozen workflow cgroup process evidence is invalid");
  }
  const { evidenceHash, ...body } = value;
  if (evidenceHash !== stableHash(body)) {
    throw new TypeError("Frozen workflow cgroup evidence hash changed");
  }
  return structuredClone(value) as unknown as FrozenWorkflowCgroup;
}

export function validateFrozenWriterCgroupCredentials(
  input: unknown,
): FrozenWriterCgroupCredentials {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Frozen writer credential evidence is invalid");
  }
  const value = input as FrozenWriterCgroupCredentials;
  if (
    Object.keys(value).sort().join(",")
      !== "evidenceHash,format,frozenCgroupEvidenceHash,gid,processes,uid"
    || value.format !== "pi-workflow-frozen-writer-credentials"
    || !/^sha256:[a-f0-9]{64}$/u.test(value.frozenCgroupEvidenceHash)
    || !/^[1-9][0-9]*$/u.test(value.uid)
    || !/^[1-9][0-9]*$/u.test(value.gid)
    || !Array.isArray(value.processes)
    || value.processes.length < 1
    || value.processes.length > 65_536
    || !/^sha256:[a-f0-9]{64}$/u.test(value.evidenceHash)
  ) {
    throw new TypeError("Frozen writer credential evidence is invalid");
  }
  let previous = 0n;
  for (const process of value.processes) {
    if (
      Object.keys(process).sort().join(",")
        !== "capabilities,gid,groups,noNewPrivileges,pid,uid"
      || !/^[1-9][0-9]*$/u.test(process.pid)
      || BigInt(process.pid) <= previous
      || process.uid !== value.uid
      || process.gid !== value.gid
      || !Array.isArray(process.groups)
      || process.groups.length !== 1
      || process.groups[0] !== value.gid
      || process.noNewPrivileges !== true
      || process.capabilities !== "all-five-empty"
    ) {
      throw new TypeError("Frozen writer process evidence is invalid");
    }
    previous = BigInt(process.pid);
  }
  const { evidenceHash, ...body } = value;
  if (evidenceHash !== stableHash(body)) {
    throw new TypeError("Frozen writer credential evidence hash changed");
  }
  return structuredClone(value);
}

/**
 * Bounded double scan used before release, at final freeze, and after
 * collection. A disappearing or newly appearing target-UID process forces a
 * retry; no unstable prefix is returned as complete evidence.
 */
export async function inspectUidProcessPopulation(input: {
  uid: number;
  expectedControlGroup?: string;
  procRoot?: string;
  checkedAt?: string;
}): Promise<WorkflowUidProcessPopulationEvidence> {
  if (
    !Number.isSafeInteger(input.uid)
    || input.uid < 1
    || input.uid > 0xffff_ffff
  ) {
    throw new TypeError("Process-population UID is invalid");
  }
  const procRoot = path.resolve(input.procRoot ?? "/proc");
  const expectedControlGroup = input.expectedControlGroup ?? null;
  if (
    expectedControlGroup !== null
    && (
      !expectedControlGroup.startsWith("/")
      || expectedControlGroup.includes("\0")
      || expectedControlGroup.split("/").some(component =>
        component === "." || component === "..")
    )
  ) {
    throw new TypeError("Expected process-population cgroup is invalid");
  }
  let previous: WorkflowUidProcessPopulationEntry[] | undefined;
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await scanUidProcesses(
      procRoot,
      input.uid,
    );
    if (previous && stableHash(previous) === stableHash(current)) {
      const outsidePids = current
        .filter(process =>
          expectedControlGroup === null
          || process.controlGroup !== expectedControlGroup)
        .map(process => process.pid);
      const checkedAt = input.checkedAt ?? new Date().toISOString();
      if (
        !Number.isFinite(Date.parse(checkedAt))
        || new Date(checkedAt).toISOString() !== checkedAt
      ) {
        throw new TypeError("Process-population check time is invalid");
      }
      const body: Omit<
        WorkflowUidProcessPopulationEvidence,
        "evidenceHash"
      > = {
        format: "pi-workflow-uid-process-population",
        uid: String(input.uid),
        expectedControlGroup,
        processes: current,
        outsidePids,
        complete: outsidePids.length === 0,
        checkedAt,
      };
      return {
        ...body,
        evidenceHash: stableHash(body),
      };
    }
    previous = current;
    await delay(5);
  }
  throw new Error("Target UID process population changed during inspection");
}

export async function inspectFrozenWriterCgroupCredentials(
  frozenInput: FrozenWorkflowCgroup,
  expected: { uid: number; gid: number },
  procRoot = "/proc",
  cgroupRoot = "/sys/fs/cgroup",
): Promise<FrozenWriterCgroupCredentials> {
  const frozen = validateFrozenWorkflowCgroup(frozenInput);
  if (
    !Number.isSafeInteger(expected.uid)
    || expected.uid < 1
    || expected.uid > 0xffff_ffff
    || !Number.isSafeInteger(expected.gid)
    || expected.gid < 1
    || expected.gid > 0xffff_ffff
  ) {
    throw new TypeError("Frozen writer credentials are invalid");
  }
  const processes: FrozenWriterProcess[] = [];
  for (const pid of frozen.pids) {
    const [status, cgroup] = await Promise.all([
      fs.promises.readFile(path.join(procRoot, pid, "status"), "utf8"),
      fs.promises.readFile(path.join(procRoot, pid, "cgroup"), "utf8"),
    ]);
    const fields = parseProcessStatus(status);
    const uids = processIdentityField(fields.Uid, "UID");
    const gids = processIdentityField(fields.Gid, "GID");
    const groups = processGroupsField(fields.Groups);
    const zero = "0000000000000000";
    const capabilityFields = [
      fields.CapInh,
      fields.CapPrm,
      fields.CapEff,
      fields.CapBnd,
      fields.CapAmb,
    ];
    if (
      uids.some(value => value !== expected.uid)
      || gids.some(value => value !== expected.gid)
      || groups.length !== 1
      || groups[0] !== expected.gid
      || fields.NoNewPrivs !== "1"
      || unifiedCgroup(cgroup) !== frozen.controlGroup
      || capabilityFields.some(value =>
        value === undefined || !/^[a-f0-9]{16}$/u.test(value)
      )
      || capabilityFields.some(value => value !== zero)
    ) {
      throw new Error(`Frozen writer process ${pid} has unsafe credentials`);
    }
    processes.push({
      pid,
      uid: String(expected.uid),
      gid: String(expected.gid),
      groups: [String(expected.gid)],
      noNewPrivileges: true,
      capabilities: "all-five-empty",
    });
  }
  const cgroupPath = path.join(cgroupRoot, frozen.controlGroup.slice(1));
  const [status, processText, freezeText, eventsText] = await Promise.all([
    fs.promises.lstat(cgroupPath, { bigint: true }),
    fs.promises.readFile(path.join(cgroupPath, "cgroup.procs"), "utf8"),
    fs.promises.readFile(path.join(cgroupPath, "cgroup.freeze"), "utf8"),
    fs.promises.readFile(path.join(cgroupPath, "cgroup.events"), "utf8"),
  ]);
  const events = parseCgroupKeyValues(eventsText);
  if (
    String(status.dev) !== frozen.cgroupDevice
    || String(status.ino) !== frozen.cgroupInode
    || parseCgroupPids(processText).join(",") !== frozen.pids.join(",")
    || freezeText.trim() !== "1"
    || events.populated !== "1"
    || events.frozen !== "1"
  ) {
    throw new Error("Frozen writer cgroup changed during credential inspection");
  }
  const body: Omit<FrozenWriterCgroupCredentials, "evidenceHash"> = {
    format: "pi-workflow-frozen-writer-credentials",
    frozenCgroupEvidenceHash: frozen.evidenceHash,
    uid: String(expected.uid),
    gid: String(expected.gid),
    processes,
  };
  return validateFrozenWriterCgroupCredentials({
    ...body,
    evidenceHash: stableHash(body),
  });
}
