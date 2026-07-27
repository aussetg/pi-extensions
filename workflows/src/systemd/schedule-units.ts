import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  getAgentDir,
  workflowScheduleRoot,
} from "../persistence/paths.js";
import {
  assertCanonicalWorkflowScheduleDirectory,
  workflowScheduleReconcileEntryPath,
  workflowScheduleWorkerEntryPath,
} from "../schedules/entry-paths.js";
import {
  WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT,
  WORKFLOW_SCHEDULE_SERVICE_TEMPLATE_UNIT,
  WORKFLOW_SCHEDULE_SYSTEMD_UNIT_FORMAT_VERSION,
  assertWorkflowScheduleId,
  normalizeWorkflowScheduleDefinition,
  workflowScheduleUnitName,
} from "../schedules/contracts.js";
import {
  workflowScheduleDefinitionPaths,
  workflowSchedulePaths,
} from "../schedules/store.js";
import type {
  WorkflowScheduleDefinition,
  WorkflowScheduleId,
} from "../schedules/types.js";
import { stableHash } from "../utils/hashes.js";

const UNIT_FILE_LIMIT = 64 * 1024;
const DEFAULT_OPERATION_TIMEOUT_MS = 10_000;
const UNIT_LOCK = ".pi-workflow-schedule-units.lock";

export type WorkflowScheduleUnitFileState =
  | "exact"
  | "missing"
  | "drifted"
  | "unsafe";

export interface WorkflowScheduleUnitProjection {
  formatVersion: typeof WORKFLOW_SCHEDULE_SYSTEMD_UNIT_FORMAT_VERSION;
  scheduleId: WorkflowScheduleId;
  definitionHash: string;
  serviceTemplateUnit: typeof WORKFLOW_SCHEDULE_SERVICE_TEMPLATE_UNIT;
  reconcileServiceUnit: typeof WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT;
  serviceUnit: string;
  timerUnit: string;
  servicePath: string;
  reconcileServicePath: string;
  timerPath: string;
  definitionPath: string;
  serviceContents: string;
  reconcileServiceContents: string;
  timerContents: string;
  projectionHash: string;
}

export interface WorkflowScheduleManagedUnitState {
  unit: string;
  loadState: string;
  activeState: string;
  unitFileState: string;
  fragmentPath?: string;
  needDaemonReload: boolean;
}

export interface WorkflowScheduleUnitInspection {
  projection: WorkflowScheduleUnitProjection;
  serviceFile: WorkflowScheduleUnitFileState;
  reconcileServiceFile: WorkflowScheduleUnitFileState;
  timerFile: WorkflowScheduleUnitFileState;
  service: WorkflowScheduleManagedUnitState;
  reconciler: WorkflowScheduleManagedUnitState;
  timer: WorkflowScheduleManagedUnitState;
  exact: boolean;
  reconcilerEnabled: boolean;
  enabled: boolean;
  active: boolean;
}

export interface WorkflowScheduleUnitManagerOptions {
  nodePath?: string;
  workerEntryPath?: string;
  reconcileEntryPath?: string;
  agentDir?: string;
  scheduleRoot?: string;
  unitDirectory?: string;
  systemctlPath?: string;
  systemdAnalyzePath?: string;
  operationTimeoutMs?: number;
}

/**
 * Owns only persistent schedule projections. It deliberately does not share
 * the transient workflow launcher namespace or accept arbitrary unit names.
 */
export class WorkflowScheduleUnitManager {
  readonly nodePath: string;
  readonly workerEntryPath: string;
  readonly reconcileEntryPath: string;
  readonly agentDir: string;
  readonly scheduleRoot: string;
  readonly unitDirectory: string;
  readonly systemctlPath: string;
  readonly systemdAnalyzePath: string;
  private readonly operationTimeoutMs: number;

  constructor(options: WorkflowScheduleUnitManagerOptions = {}) {
    this.nodePath = absolutePath(
      options.nodePath ?? process.execPath,
      "workflow schedule Node executable",
    );
    this.workerEntryPath = absolutePath(
      options.workerEntryPath
        ?? workflowScheduleWorkerEntryPath(),
      "workflow schedule worker entry",
    );
    this.reconcileEntryPath = absolutePath(
      options.reconcileEntryPath
        ?? workflowScheduleReconcileEntryPath(),
      "workflow schedule reconciler entry",
    );
    this.agentDir = absolutePath(
      options.agentDir ?? getAgentDir(),
      "workflow schedule agent directory",
    );
    this.scheduleRoot = absolutePath(
      options.scheduleRoot ?? workflowScheduleRoot(this.agentDir),
      "workflow schedule root",
    );
    if (this.scheduleRoot !== workflowScheduleRoot(this.agentDir)) {
      throw new TypeError(
        "Workflow schedule root must belong to its agent directory",
      );
    }
    this.unitDirectory = absolutePath(
      options.unitDirectory ?? defaultUserUnitDirectory(),
      "workflow schedule user unit directory",
    );
    this.systemctlPath = absolutePath(
      options.systemctlPath ?? "/usr/bin/systemctl",
      "systemctl executable",
    );
    this.systemdAnalyzePath = absolutePath(
      options.systemdAnalyzePath ?? "/usr/bin/systemd-analyze",
      "systemd-analyze executable",
    );
    this.operationTimeoutMs = boundedInteger(
      options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS,
      "workflow schedule systemd operation timeout",
      100,
      60_000,
    );
  }

  projection(
    value: WorkflowScheduleDefinition,
  ): WorkflowScheduleUnitProjection {
    const definition = normalizeWorkflowScheduleDefinition(value);
    const shared = this.sharedProjection();
    const serviceUnit = workflowScheduleUnitName(
      "service",
      definition.scheduleId,
    );
    const timerUnit = workflowScheduleUnitName(
      "timer",
      definition.scheduleId,
    );
    const stored = workflowSchedulePaths(
      this.scheduleRoot,
      definition.scheduleId,
    );
    const revision = workflowScheduleDefinitionPaths(
      stored.root,
      definition.definitionHash,
    );
    const timerPath = path.join(this.unitDirectory, timerUnit);
    const timerContents = scheduleTimerContents({
      definition,
      serviceUnit,
      timerUnit,
      definitionPath: revision.definition,
    });
    const projectionHash = stableHash({
      formatVersion: WORKFLOW_SCHEDULE_SYSTEMD_UNIT_FORMAT_VERSION,
      scheduleId: definition.scheduleId,
      definitionHash: definition.definitionHash,
      serviceContents: shared.serviceContents,
      reconcileServiceContents: shared.reconcileServiceContents,
      timerContents,
    });
    return Object.freeze({
      formatVersion: WORKFLOW_SCHEDULE_SYSTEMD_UNIT_FORMAT_VERSION,
      scheduleId: definition.scheduleId,
      definitionHash: definition.definitionHash,
      serviceTemplateUnit: WORKFLOW_SCHEDULE_SERVICE_TEMPLATE_UNIT,
      reconcileServiceUnit: WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT,
      serviceUnit,
      timerUnit,
      servicePath: shared.servicePath,
      reconcileServicePath: shared.reconcileServicePath,
      timerPath,
      definitionPath: revision.definition,
      serviceContents: shared.serviceContents,
      reconcileServiceContents: shared.reconcileServiceContents,
      timerContents,
      projectionHash,
    });
  }

  /**
   * Publish the definition-independent services before the first schedule
   * directory becomes durable. This closes the initial-install recovery gap.
   */
  async bootstrap(): Promise<void> {
    const shared = this.sharedProjection();
    await this.preflightShared();
    await this.withUnitLock(async () => {
      await this.verifyUnitFiles([
        {
          name: WORKFLOW_SCHEDULE_SERVICE_TEMPLATE_UNIT,
          contents: shared.serviceContents,
        },
        {
          name: WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT,
          contents: shared.reconcileServiceContents,
        },
      ], "systemd rejected workflow schedule startup services");
      await atomicWriteUnit(shared.servicePath, shared.serviceContents);
      await atomicWriteUnit(
        shared.reconcileServicePath,
        shared.reconcileServiceContents,
      );
      await this.systemctl(["daemon-reload"]);
      await this.systemctl([
        "enable",
        WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT,
      ]);
      const [serviceFile, reconcileServiceFile, reconciler] =
        await Promise.all([
          inspectUnitFile(shared.servicePath, shared.serviceContents),
          inspectUnitFile(
            shared.reconcileServicePath,
            shared.reconcileServiceContents,
          ),
          this.inspectManagedUnit(
            WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT,
          ),
        ]);
      if (serviceFile !== "exact"
        || reconcileServiceFile !== "exact"
        || !managedProjectionIsCurrent(
          reconciler,
          shared.reconcileServicePath,
        )
        || reconciler.unitFileState !== "enabled") {
        throw new Error(
          "Workflow schedule startup service bootstrap is incomplete",
        );
      }
    });
  }

  async install(
    definition: WorkflowScheduleDefinition,
  ): Promise<WorkflowScheduleUnitInspection> {
    const projection = this.projection(definition);
    await this.preflight(projection);
    await this.bootstrap();
    return await this.withUnitLock(async () => {
      await this.verifyUnitFiles([
        {
          name: projection.serviceTemplateUnit,
          contents: projection.serviceContents,
        },
        {
          name: projection.reconcileServiceUnit,
          contents: projection.reconcileServiceContents,
        },
        {
          name: projection.timerUnit,
          contents: projection.timerContents,
        },
      ], "systemd rejected the workflow schedule unit projection");
      // The harmless shared service template is published first. A crash can
      // never leave a timer pointing at an absent template.
      await atomicWriteUnit(
        projection.servicePath,
        projection.serviceContents,
      );
      await atomicWriteUnit(
        projection.reconcileServicePath,
        projection.reconcileServiceContents,
      );
      await atomicWriteUnit(projection.timerPath, projection.timerContents);
      await this.systemctl(["daemon-reload"]);
      await this.systemctl([
        "enable",
        projection.reconcileServiceUnit,
      ]);
      const inspection = await this.inspectProjection(projection);
      assertExactProjection(inspection);
      if (!inspection.reconcilerEnabled) {
        throw new Error(
          "Workflow schedule startup reconciler is not enabled",
        );
      }
      return inspection;
    });
  }

  async inspect(
    definition: WorkflowScheduleDefinition,
  ): Promise<WorkflowScheduleUnitInspection> {
    return await this.inspectProjection(this.projection(definition));
  }

  async enable(
    definition: WorkflowScheduleDefinition,
  ): Promise<WorkflowScheduleUnitInspection> {
    const projection = this.projection(definition);
    await this.preflight(projection);
    return await this.withUnitLock(async () => {
      const before = await this.inspectProjection(projection);
      assertExactProjection(before);
      await this.systemctl(["enable", "--now", projection.timerUnit]);
      const after = await this.inspectProjection(projection);
      assertExactProjection(after);
      if (!after.enabled || !after.active) {
        throw new Error(
          `Workflow schedule timer ${projection.timerUnit} did not become enabled and active`,
        );
      }
      return after;
    });
  }

  /**
   * Disable future activations and erase Persistent= timestamp state. The
   * matching service is not stopped: an already admitted occurrence remains
   * independent of the timer projection.
   */
  async disable(scheduleId: WorkflowScheduleId): Promise<void> {
    assertWorkflowScheduleId(scheduleId);
    await fs.promises.access(this.systemctlPath, fs.constants.X_OK);
    await this.withUnitLock(async () => {
      await this.disableTimer(scheduleId);
    });
  }

  async remove(scheduleId: WorkflowScheduleId): Promise<void> {
    assertWorkflowScheduleId(scheduleId);
    await fs.promises.access(this.systemctlPath, fs.constants.X_OK);
    await this.withUnitLock(async () => {
      await this.disableTimer(scheduleId);
      const timerPath = path.join(
        this.unitDirectory,
        workflowScheduleUnitName("timer", scheduleId),
      );
      const state = await inspectUnitFile(timerPath, undefined);
      if (state === "unsafe") {
        throw new Error("Unsafe workflow schedule timer projection");
      }
      await fs.promises.rm(timerPath, { force: true });
      await syncDirectory(this.unitDirectory);
      await this.systemctl(["daemon-reload"]);
    });
  }

  private async disableTimer(scheduleId: WorkflowScheduleId): Promise<void> {
    const timerUnit = workflowScheduleUnitName("timer", scheduleId);
    const timerPath = path.join(this.unitDirectory, timerUnit);
    const exists = await pathExists(timerPath);
    const disabled = await this.systemctl(
      ["disable", "--now", timerUnit],
      true,
    );
    if (disabled.code !== 0 && exists) {
      throw processFailure("Could not disable workflow schedule timer", disabled);
    }
    if (!exists) return;
    await this.cleanTimerState(timerUnit);
  }

  private async cleanTimerState(timerUnit: string): Promise<void> {
    const cleaned = await this.systemctl(
      ["clean", "--what=state", timerUnit],
      true,
    );
    if (cleaned.code !== 0) {
      throw processFailure(
        "Could not clean workflow schedule timer state",
        cleaned,
      );
    }
  }

  private async inspectProjection(
    projection: WorkflowScheduleUnitProjection,
  ): Promise<WorkflowScheduleUnitInspection> {
    const [
      serviceFile,
      reconcileServiceFile,
      timerFile,
      service,
      reconciler,
      timer,
    ] = await Promise.all([
      inspectUnitFile(
        projection.servicePath,
        projection.serviceContents,
      ),
      inspectUnitFile(
        projection.reconcileServicePath,
        projection.reconcileServiceContents,
      ),
      inspectUnitFile(projection.timerPath, projection.timerContents),
      this.inspectManagedUnit(
        projection.serviceUnit,
      ),
      this.inspectManagedUnit(
        projection.reconcileServiceUnit,
      ),
      this.inspectManagedUnit(projection.timerUnit),
    ]);
    const exact = serviceFile === "exact"
      && reconcileServiceFile === "exact"
      && timerFile === "exact"
      && managedProjectionIsCurrent(service, projection.servicePath)
      && managedProjectionIsCurrent(
        reconciler,
        projection.reconcileServicePath,
      )
      && managedProjectionIsCurrent(timer, projection.timerPath);
    return Object.freeze({
      projection,
      serviceFile,
      reconcileServiceFile,
      timerFile,
      service,
      reconciler,
      timer,
      exact,
      reconcilerEnabled: reconciler.unitFileState === "enabled",
      enabled: timer.unitFileState === "enabled",
      active: timer.activeState === "active",
    });
  }

  private async inspectManagedUnit(
    unit: string,
  ): Promise<WorkflowScheduleManagedUnitState> {
    // Unit names were derived through workflowScheduleUnitName; this method
    // never accepts caller-provided manager identities.
    const result = await this.systemctl([
      "show",
      unit,
      "--property=LoadState,ActiveState,UnitFileState,FragmentPath,NeedDaemonReload",
      "--no-pager",
    ], true);
    if (result.code !== 0) return missingManagedUnit(unit);
    const properties = parseProperties(result.stdout);
    const fragmentPath = properties.FragmentPath
      ? path.resolve(properties.FragmentPath)
      : undefined;
    return Object.freeze({
      unit,
      loadState: properties.LoadState || "not-found",
      activeState: properties.ActiveState || "inactive",
      unitFileState: properties.UnitFileState || "",
      ...(fragmentPath ? { fragmentPath } : {}),
      needDaemonReload: properties.NeedDaemonReload === "yes",
    });
  }

  private async preflight(
    projection: WorkflowScheduleUnitProjection,
  ): Promise<void> {
    await this.preflightShared();
    await assertSafeRegularFile(
      projection.definitionPath,
      "Workflow schedule definition source",
    );
  }

  private async preflightShared(): Promise<void> {
    await Promise.all([
      fs.promises.access(this.nodePath, fs.constants.X_OK),
      fs.promises.access(this.workerEntryPath, fs.constants.R_OK),
      fs.promises.access(this.reconcileEntryPath, fs.constants.R_OK),
      fs.promises.access(this.systemctlPath, fs.constants.X_OK),
      fs.promises.access(this.systemdAnalyzePath, fs.constants.X_OK),
      assertCanonicalWorkflowScheduleDirectory(
        this.agentDir,
        "Workflow agent directory",
      ),
      assertCanonicalWorkflowScheduleDirectory(
        this.scheduleRoot,
        "Workflow schedule root",
      ),
    ]);
    await ensureCanonicalUnitDirectory(this.unitDirectory);
  }

  private sharedProjection(): {
    servicePath: string;
    reconcileServicePath: string;
    serviceContents: string;
    reconcileServiceContents: string;
  } {
    return {
      servicePath: path.join(
        this.unitDirectory,
        WORKFLOW_SCHEDULE_SERVICE_TEMPLATE_UNIT,
      ),
      reconcileServicePath: path.join(
        this.unitDirectory,
        WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT,
      ),
      serviceContents: scheduleServiceContents({
        nodePath: this.nodePath,
        workerEntryPath: this.workerEntryPath,
        agentDir: this.agentDir,
        scheduleRoot: this.scheduleRoot,
      }),
      reconcileServiceContents: scheduleReconcileServiceContents({
        nodePath: this.nodePath,
        reconcileEntryPath: this.reconcileEntryPath,
        agentDir: this.agentDir,
        scheduleRoot: this.scheduleRoot,
        unitDirectory: this.unitDirectory,
      }),
    };
  }

  private async verifyUnitFiles(
    units: readonly { name: string; contents: string }[],
    failureMessage: string,
  ): Promise<void> {
    const temporary = path.join(
      this.unitDirectory,
      `.pi-workflow-unit-verification-${crypto.randomUUID()}`,
    );
    await fs.promises.mkdir(temporary, { mode: 0o700 });
    const files = units.map(unit => ({
      ...unit,
      path: path.join(temporary, unit.name),
    }));
    try {
      await Promise.all(files.map(file =>
        fs.promises.writeFile(file.path, file.contents, {
          mode: 0o600,
          flag: "wx",
        })));
      const result = await fixedProcessResult(
        this.systemdAnalyzePath,
        ["--user", "verify", ...files.map(file => file.path)],
        this.operationTimeoutMs,
      );
      if (result.code !== 0 || result.signal || result.error) {
        throw processFailure(failureMessage, result);
      }
    } finally {
      await fs.promises.rm(temporary, {
        recursive: true,
        force: true,
      });
    }
  }

  private async systemctl(
    args: readonly string[],
    allowFailure = false,
  ): Promise<ProcessResult> {
    const result = await fixedProcessResult(
      this.systemctlPath,
      ["--user", ...args],
      this.operationTimeoutMs,
    );
    if (!allowFailure && (result.code !== 0 || result.signal || result.error)) {
      throw processFailure(`systemctl ${args[0]} failed`, result);
    }
    return result;
  }

  private async withUnitLock<T>(body: () => Promise<T>): Promise<T> {
    await ensureCanonicalUnitDirectory(this.unitDirectory);
    const lock = path.join(this.unitDirectory, UNIT_LOCK);
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.mkdir(lock, { mode: 0o700 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST"
          || attempt >= 500) {
          throw new Error("Could not acquire workflow schedule unit lock", {
            cause: error,
          });
        }
        await clearStaleLock(lock);
        await delay(10);
      }
    }
    try {
      await fs.promises.writeFile(
        path.join(lock, "owner"),
        `${process.pid}\n`,
        { mode: 0o600, flag: "wx" },
      );
      return await body();
    } finally {
      await fs.promises.rm(lock, { recursive: true, force: true });
    }
  }
}

interface ScheduleServiceContentsInput {
  nodePath: string;
  workerEntryPath: string;
  agentDir: string;
  scheduleRoot: string;
}

function scheduleServiceContents(
  input: ScheduleServiceContentsInput,
): string {
  const writable = [...new Set([input.agentDir, input.scheduleRoot])]
    .map(value => unitWord(value))
    .join(" ");
  return [
    "[Unit]",
    "Description=Pi workflow scheduled occurrence %i",
    "StartLimitIntervalSec=15min",
    "StartLimitBurst=3",
    "",
    "[Service]",
    "Type=exec",
    `ExecStart=${[
      unitWord(input.nodePath),
      unitWord("--experimental-transform-types"),
      unitWord(input.workerEntryPath),
      unitWord("--schedule-id"),
      "\"schedule_%i\"",
      unitWord("--schedule-root"),
      unitWord(input.scheduleRoot),
    ].join(" ")}`,
    "WorkingDirectory=/",
    `Environment=${unitWord("PATH=/usr/bin")}`,
    `Environment=${unitWord("NODE_NO_WARNINGS=1")}`,
    `Environment=${unitWord(`PI_CODING_AGENT_DIR=${input.agentDir}`)}`,
    "UMask=0077",
    "MemoryMax=2147483648",
    "MemorySwapMax=0",
    "MemoryZSwapMax=0",
    "TasksMax=1024",
    "CPUWeight=50",
    "CPUQuota=200%",
    "IOWeight=50",
    "KillMode=mixed",
    "TimeoutStartSec=15min",
    "TimeoutStopSec=5s",
    "RuntimeMaxSec=15min",
    "Restart=on-failure",
    "RestartSec=5s",
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "ProtectSystem=strict",
    "ProtectHome=read-only",
    `ReadWritePaths=${writable}`,
    "ProtectControlGroups=yes",
    "ProtectKernelModules=yes",
    "ProtectKernelTunables=yes",
    "RestrictSUIDSGID=yes",
    "LockPersonality=yes",
    "RestrictRealtime=yes",
    "RestrictAddressFamilies=AF_UNIX",
    "",
  ].join("\n");
}

function scheduleReconcileServiceContents(input: {
  nodePath: string;
  reconcileEntryPath: string;
  agentDir: string;
  scheduleRoot: string;
  unitDirectory: string;
}): string {
  const writable = [...new Set([
    input.agentDir,
    input.unitDirectory,
  ])].map(value => unitWord(value)).join(" ");
  return [
    "[Unit]",
    "Description=Reconcile durable Pi workflow schedules",
    "StartLimitIntervalSec=15min",
    "StartLimitBurst=3",
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=${[
      unitWord(input.nodePath),
      unitWord("--experimental-transform-types"),
      unitWord(input.reconcileEntryPath),
      unitWord("--schedule-root"),
      unitWord(input.scheduleRoot),
    ].join(" ")}`,
    "WorkingDirectory=/",
    `Environment=${unitWord("PATH=/usr/bin")}`,
    `Environment=${unitWord("NODE_NO_WARNINGS=1")}`,
    `Environment=${unitWord(`PI_CODING_AGENT_DIR=${input.agentDir}`)}`,
    "UMask=0077",
    "MemoryMax=1073741824",
    "MemorySwapMax=0",
    "MemoryZSwapMax=0",
    "TasksMax=512",
    "CPUWeight=50",
    "CPUQuota=200%",
    "IOWeight=50",
    "KillMode=mixed",
    "TimeoutStartSec=15min",
    "TimeoutStopSec=5s",
    "Restart=on-failure",
    "RestartSec=5s",
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "ProtectSystem=strict",
    "ProtectHome=read-only",
    `ReadWritePaths=${writable}`,
    "ProtectControlGroups=yes",
    "ProtectKernelModules=yes",
    "ProtectKernelTunables=yes",
    "RestrictSUIDSGID=yes",
    "LockPersonality=yes",
    "RestrictRealtime=yes",
    "RestrictAddressFamilies=AF_UNIX",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function scheduleTimerContents(input: {
  definition: WorkflowScheduleDefinition;
  serviceUnit: string;
  timerUnit: string;
  definitionPath: string;
}): string {
  return [
    "[Unit]",
    `Description=Pi workflow schedule ${input.definition.scheduleId.slice("schedule_".length)}`,
    `SourcePath=${unitPath(input.definitionPath)}`,
    "",
    "[Timer]",
    `OnCalendar=${input.definition.calendar.onCalendar}`,
    `Unit=${input.serviceUnit}`,
    `Persistent=${input.definition.calendar.catchUp === "once" ? "yes" : "no"}`,
    "AccuracySec=1min",
    "RandomizedDelaySec=0",
    "DeferReactivation=yes",
    "WakeSystem=no",
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");
}

function unitWord(value: string): string {
  if (value.length === 0
    || value.includes("\0")
    || /[\r\n]/u.test(value)
    || Buffer.byteLength(value, "utf8") > 16 * 1024) {
    throw new TypeError("Invalid workflow schedule systemd unit value");
  }
  return `"${value
    .replaceAll("\\", "\\\\")
    .replaceAll("\"", "\\\"")
    .replaceAll("%", "%%")}"`;
}

/** A scalar path directive is not an ExecStart word: quotes are literal. */
function unitPath(value: string): string {
  if (!path.isAbsolute(value)
    || value.includes("\0")
    || /[\r\n]/u.test(value)
    || value !== value.trimEnd()
    || value.endsWith("\\")
    || Buffer.byteLength(value, "utf8") > 16 * 1024) {
    throw new TypeError("Invalid workflow schedule systemd unit path");
  }
  return value;
}

function assertExactProjection(
  inspection: WorkflowScheduleUnitInspection,
): void {
  if (!inspection.exact) {
    throw new Error(
      `Workflow schedule unit projection ${inspection.projection.scheduleId} drifted`,
    );
  }
}

function managedProjectionIsCurrent(
  state: WorkflowScheduleManagedUnitState,
  expectedPath: string,
): boolean {
  return state.loadState === "loaded"
    && !state.needDaemonReload
    && state.fragmentPath === path.resolve(expectedPath);
}

function missingManagedUnit(
  unit: string,
): WorkflowScheduleManagedUnitState {
  return Object.freeze({
    unit,
    loadState: "not-found",
    activeState: "inactive",
    unitFileState: "",
    needDaemonReload: false,
  });
}

async function inspectUnitFile(
  file: string,
  expected: string | undefined,
): Promise<WorkflowScheduleUnitFileState> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > UNIT_FILE_LIMIT) {
    return "unsafe";
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    return "unsafe";
  }
  if ((stat.mode & 0o777) !== 0o600) return "drifted";
  if (expected === undefined) return "drifted";
  const source = await fs.promises.readFile(file, "utf8");
  return source === expected ? "exact" : "drifted";
}

async function atomicWriteUnit(file: string, contents: string): Promise<void> {
  if (Buffer.byteLength(contents, "utf8") > UNIT_FILE_LIMIT) {
    throw new Error("Workflow schedule unit projection is too large");
  }
  const prior = await inspectUnitFile(file, contents);
  if (prior === "unsafe") {
    throw new Error(`Unsafe workflow schedule unit projection ${file}`);
  }
  if (prior === "exact") return;
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  const handle = await fs.promises.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await fs.promises.rename(temporary, file);
    await syncDirectory(path.dirname(file));
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
}

async function ensureCanonicalUnitDirectory(directory: string): Promise<void> {
  await fs.promises.mkdir(directory, {
    recursive: true,
    mode: 0o700,
  });
  await assertCanonicalWorkflowScheduleDirectory(
    directory,
    "Workflow schedule user unit directory",
  );
  await fs.promises.chmod(directory, 0o700);
}

async function assertSafeRegularFile(
  file: string,
  label: string,
): Promise<void> {
  const stat = await fs.promises.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} is unsafe`);
  }
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

async function fixedProcessResult(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<ProcessResult> {
  const child = spawn(command, args, {
    cwd: "/",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      ...(process.env.XDG_RUNTIME_DIR
        ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }
        : {}),
      ...(process.env.DBUS_SESSION_BUS_ADDRESS
        ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS }
        : {}),
    },
  });
  let stdout = "";
  let stderr = "";
  let error: Error | undefined;
  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    stdout = `${stdout}${chunk}`.slice(-UNIT_FILE_LIMIT);
  });
  child.stderr!.on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-UNIT_FILE_LIMIT);
  });
  child.once("error", value => {
    error = value;
  });
  const completed = new Promise<ProcessResult>(resolve => {
    child.once("close", (code, signal) => resolve({
      code,
      signal,
      stdout,
      stderr,
      ...(error ? { error } : {}),
    }));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  timer.unref?.();
  try {
    return await completed;
  } finally {
    clearTimeout(timer);
  }
}

function processFailure(label: string, result: ProcessResult): Error {
  const detail = Array.from(result.stderr.replace(
    /[\u0000-\u001f\u007f]/gu,
    " ",
  ).trim()).slice(0, 512).join("");
  return new Error(detail ? `${label}: ${detail}` : label, {
    ...(result.error ? { cause: result.error } : {}),
  });
}

function parseProperties(source: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of source.split("\n")) {
    const separator = line.indexOf("=");
    if (separator < 1) continue;
    result[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return result;
}

async function clearStaleLock(lock: string): Promise<void> {
  try {
    const source = await fs.promises.readFile(path.join(lock, "owner"), "utf8");
    const pid = Number(source.trim());
    if (Number.isSafeInteger(pid) && pid > 0 && processExists(pid)) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    const stat = await fs.promises.lstat(lock).catch(() => undefined);
    if (stat && Date.now() - stat.mtimeMs < 30_000) return;
  }
  await fs.promises.rm(lock, { recursive: true, force: true });
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(directory, fs.constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fs.promises.lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function defaultUserUnitDirectory(): string {
  const configured = process.env.XDG_CONFIG_HOME;
  if (configured !== undefined) {
    if (!path.isAbsolute(configured)) {
      throw new TypeError("XDG_CONFIG_HOME must be absolute");
    }
    return path.join(configured, "systemd", "user");
  }
  return path.join(os.homedir(), ".config", "systemd", "user");
}

function absolutePath(value: string, label: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value)
    || value.includes("\0") || /[\r\n]/u.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
  return path.resolve(value);
}

function boundedInteger(
  value: number,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(
      `${label} must be an integer from ${minimum} through ${maximum}`,
    );
  }
  return value;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  });
}
