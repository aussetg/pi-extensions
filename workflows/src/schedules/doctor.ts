import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { getAgentDir } from "../persistence/paths.js";
import type {
  WorkflowScheduleId,
  WorkflowScheduleStatus,
} from "./types.js";

const PROCESS_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_PROCESS_TIMEOUT_MS = 5_000;
const ERROR_FREE_BYTES = 512n * 1024n * 1024n;
const WARNING_FREE_BYTES = 2n * 1024n * 1024n * 1024n;
const ERROR_FREE_PERCENT = 1n;
const WARNING_FREE_PERCENT = 5n;
const CHECK_ID = /^[a-z][a-z0-9-]{0,127}$/u;
const MAXIMUM_SUMMARY_SCALARS = 192;
const WORKFLOW_CREDENTIAL_NAMES = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "PI_WORKFLOW_KAGI_API_KEY",
  "KAGI_API_KEY",
] as const;

export const WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_SCHEDULES = 24;
export const WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_CHECKS = 16;

export type WorkflowScheduleDoctorStatus = "ok" | "warning" | "error";

export interface WorkflowScheduleDoctorCheck {
  id: string;
  status: WorkflowScheduleDoctorStatus;
  summary: string;
}

export interface WorkflowScheduleDoctorSchedule {
  scheduleId: WorkflowScheduleId;
  name: string;
  stateStatus: WorkflowScheduleStatus;
  checks: readonly WorkflowScheduleDoctorCheck[];
}

export interface WorkflowScheduleDoctorReport {
  generatedAt: string;
  projectRoot: string;
  status: WorkflowScheduleDoctorStatus;
  counts: Readonly<Record<WorkflowScheduleDoctorStatus, number>>;
  host: readonly WorkflowScheduleDoctorCheck[];
  schedules: readonly WorkflowScheduleDoctorSchedule[];
}

export interface WorkflowScheduleHostDoctorProbe {
  inspect(projectRoot: string): Promise<
    readonly WorkflowScheduleDoctorCheck[]
  >;
}

interface DoctorProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

interface DoctorFilesystem {
  device: string;
  totalBytes: bigint;
  availableBytes: bigint;
}

export interface HostWorkflowScheduleDoctorProbeOptions {
  agentDir?: string;
  systemctlPath?: string;
  loginctlPath?: string;
  processTimeoutMs?: number;
  uid?: number;
  environment?: NodeJS.ProcessEnv;
  run?: (
    executable: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<DoctorProcessResult>;
  filesystem?: (target: string) => Promise<DoctorFilesystem>;
}

/**
 * Read-only host diagnostics. It executes only fixed absolute binaries with
 * fixed argv and never includes process environment or credential values in
 * its evidence.
 */
export class HostWorkflowScheduleDoctorProbe
implements WorkflowScheduleHostDoctorProbe {
  readonly agentDir: string;
  readonly systemctlPath: string;
  readonly loginctlPath: string;
  private readonly processTimeoutMs: number;
  private readonly uid: number;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly run: NonNullable<
    HostWorkflowScheduleDoctorProbeOptions["run"]
  >;
  private readonly filesystem: NonNullable<
    HostWorkflowScheduleDoctorProbeOptions["filesystem"]
  >;

  constructor(options: HostWorkflowScheduleDoctorProbeOptions = {}) {
    this.agentDir = absolutePath(
      options.agentDir ?? getAgentDir(),
      "workflow schedule doctor agent directory",
    );
    this.systemctlPath = absolutePath(
      options.systemctlPath ?? "/usr/bin/systemctl",
      "workflow schedule doctor systemctl executable",
    );
    this.loginctlPath = absolutePath(
      options.loginctlPath ?? "/usr/bin/loginctl",
      "workflow schedule doctor loginctl executable",
    );
    this.processTimeoutMs = boundedInteger(
      options.processTimeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS,
      "workflow schedule doctor process timeout",
      100,
      30_000,
    );
    const uid = options.uid
      ?? (typeof process.getuid === "function" ? process.getuid() : -1);
    if (!Number.isSafeInteger(uid) || uid < 0) {
      throw new TypeError("Workflow schedule doctor requires a numeric uid");
    }
    this.uid = uid;
    this.environment = options.environment ?? process.env;
    this.run = options.run ?? fixedProcessResult;
    this.filesystem = options.filesystem ?? inspectFilesystem;
  }

  async inspect(
    projectRoot: string,
  ): Promise<readonly WorkflowScheduleDoctorCheck[]> {
    const root = absolutePath(
      projectRoot,
      "workflow schedule doctor project root",
    );
    const checks = await Promise.all([
      this.inspectProject(root),
      this.inspectUserManager(),
      this.inspectLinger(),
      this.inspectManagerCredentials(),
    ]);
    const filesystems = await this.inspectFilesystems(root);
    return Object.freeze([...checks, ...filesystems]);
  }

  private async inspectProject(
    projectRoot: string,
  ): Promise<WorkflowScheduleDoctorCheck> {
    try {
      const [real, stat] = await Promise.all([
        fs.promises.realpath(projectRoot),
        fs.promises.stat(projectRoot),
        fs.promises.access(
          projectRoot,
          fs.constants.R_OK | fs.constants.X_OK,
        ),
      ]);
      if (real !== projectRoot || !stat.isDirectory()) {
        return doctorCheck(
          "project",
          "error",
          "Current project root is not a canonical readable directory",
        );
      }
      return doctorCheck(
        "project",
        "ok",
        "Current project root is canonical and readable",
      );
    } catch {
      return doctorCheck(
        "project",
        "error",
        "Current project root is unavailable or unreadable",
      );
    }
  }

  private async inspectUserManager(): Promise<WorkflowScheduleDoctorCheck> {
    try {
      const result = await this.run(
        this.systemctlPath,
        ["--user", "is-system-running"],
        this.processTimeoutMs,
      );
      const state = boundedProcessScalar(result.stdout);
      if (!result.error && !result.signal && state === "running"
        && result.code === 0) {
        return doctorCheck(
          "systemd-user-manager",
          "ok",
          "systemd user manager is running",
        );
      }
      if (!result.error && !result.signal
        && (state === "degraded"
          || state === "starting"
          || state === "initializing")) {
        return doctorCheck(
          "systemd-user-manager",
          "warning",
          `systemd user manager is ${state}`,
        );
      }
      return doctorCheck(
        "systemd-user-manager",
        "error",
        "systemd user manager is unavailable",
      );
    } catch {
      return doctorCheck(
        "systemd-user-manager",
        "error",
        "systemd user manager could not be inspected",
      );
    }
  }

  private async inspectLinger(): Promise<WorkflowScheduleDoctorCheck> {
    try {
      const result = await this.run(
        this.loginctlPath,
        [
          "show-user",
          String(this.uid),
          "--property=Linger",
          "--value",
        ],
        this.processTimeoutMs,
      );
      const state = boundedProcessScalar(result.stdout);
      if (!result.error && !result.signal && result.code === 0
        && state === "yes") {
        return doctorCheck(
          "linger",
          "ok",
          "User lingering is enabled; timers may run while logged out",
        );
      }
      if (!result.error && !result.signal && result.code === 0
        && state === "no") {
        return doctorCheck(
          "linger",
          "warning",
          "User lingering is disabled; timers run only while the user manager is available",
        );
      }
      return doctorCheck(
        "linger",
        "warning",
        "User lingering state is unavailable",
      );
    } catch {
      return doctorCheck(
        "linger",
        "warning",
        "User lingering state could not be inspected",
      );
    }
  }

  private async inspectManagerCredentials(): Promise<
    WorkflowScheduleDoctorCheck
  > {
    const expected = WORKFLOW_CREDENTIAL_NAMES.filter(name =>
      validCredential(this.environment[name]));
    if (expected.length === 0) {
      return doctorCheck(
        "manager-credentials",
        "ok",
        "No process-only workflow credentials require user-manager synchronization",
      );
    }
    try {
      const result = await this.run(
        this.systemctlPath,
        ["--user", "show-environment"],
        this.processTimeoutMs,
      );
      if (result.error || result.signal || result.code !== 0) {
        return doctorCheck(
          "manager-credentials",
          "error",
          "systemd user-manager credentials could not be inspected",
        );
      }
      const manager = parseManagerEnvironment(result.stdout);
      const missing = expected.filter(name =>
        manager.get(name) !== this.environment[name]);
      if (missing.length > 0) {
        return doctorCheck(
          "manager-credentials",
          "error",
          `${missing.length} workflow credential variable${
            missing.length === 1 ? " is" : "s are"
          } not synchronized with the systemd user manager`,
        );
      }
      return doctorCheck(
        "manager-credentials",
        "ok",
        `${expected.length} process workflow credential variable${
          expected.length === 1 ? " is" : "s are"
        } synchronized with the systemd user manager`,
      );
    } catch {
      return doctorCheck(
        "manager-credentials",
        "error",
        "systemd user-manager credentials could not be inspected",
      );
    }
  }

  private async inspectFilesystems(
    projectRoot: string,
  ): Promise<WorkflowScheduleDoctorCheck[]> {
    const targets = [
      { id: "disk-agent", label: "workflow storage", path: this.agentDir },
      { id: "disk-project", label: "project storage", path: projectRoot },
    ] as const;
    const result: WorkflowScheduleDoctorCheck[] = [];
    const devices = new Set<string>();
    for (const target of targets) {
      try {
        const filesystem = await this.filesystem(target.path);
        if (devices.has(filesystem.device)) continue;
        devices.add(filesystem.device);
        result.push(diskCheck(target.id, target.label, filesystem));
      } catch {
        result.push(doctorCheck(
          target.id,
          "error",
          `${target.label} filesystem space is unavailable`,
        ));
      }
    }
    return result;
  }
}

export function doctorCheck(
  id: string,
  status: WorkflowScheduleDoctorStatus,
  summary: string,
): WorkflowScheduleDoctorCheck {
  if (!CHECK_ID.test(id)) {
    throw new TypeError("Invalid workflow schedule doctor check id");
  }
  if (status !== "ok" && status !== "warning" && status !== "error") {
    throw new TypeError("Invalid workflow schedule doctor check status");
  }
  const normalized = boundedScalar(summary, MAXIMUM_SUMMARY_SCALARS);
  if (!normalized) {
    throw new TypeError("Workflow schedule doctor check summary is empty");
  }
  return Object.freeze({ id, status, summary: normalized });
}

export function createWorkflowScheduleDoctorReport(input: {
  generatedAt: string;
  projectRoot: string;
  host: readonly WorkflowScheduleDoctorCheck[];
  schedules: readonly WorkflowScheduleDoctorSchedule[];
}): WorkflowScheduleDoctorReport {
  const timestamp = new Date(input.generatedAt);
  if (!Number.isFinite(timestamp.getTime())
    || timestamp.toISOString() !== input.generatedAt) {
    throw new TypeError("Invalid workflow schedule doctor timestamp");
  }
  const projectRoot = absolutePath(
    input.projectRoot,
    "workflow schedule doctor project root",
  );
  if (input.host.length > WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_CHECKS) {
    throw new TypeError("Too many workflow schedule host diagnostics");
  }
  if (input.schedules.length > WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_SCHEDULES) {
    throw new TypeError("Too many workflow schedules in doctor report");
  }
  const host = Object.freeze(input.host.map(normalizeCheck));
  const schedules = Object.freeze(input.schedules.map(value => {
    if (value.checks.length > WORKFLOW_SCHEDULE_DOCTOR_MAXIMUM_CHECKS) {
      throw new TypeError("Too many workflow schedule diagnostics");
    }
    return Object.freeze({
      scheduleId: value.scheduleId,
      name: boundedScalar(value.name, 128),
      stateStatus: value.stateStatus,
      checks: Object.freeze(value.checks.map(normalizeCheck)),
    });
  }));
  const all = [...host, ...schedules.flatMap(value => value.checks)];
  const counts = Object.freeze({
    ok: all.filter(value => value.status === "ok").length,
    warning: all.filter(value => value.status === "warning").length,
    error: all.filter(value => value.status === "error").length,
  });
  return Object.freeze({
    generatedAt: input.generatedAt,
    projectRoot,
    status: counts.error > 0
      ? "error"
      : counts.warning > 0
        ? "warning"
        : "ok",
    counts,
    host,
    schedules,
  });
}

function normalizeCheck(
  value: WorkflowScheduleDoctorCheck,
): WorkflowScheduleDoctorCheck {
  return doctorCheck(value.id, value.status, value.summary);
}

function diskCheck(
  id: string,
  label: string,
  filesystem: DoctorFilesystem,
): WorkflowScheduleDoctorCheck {
  if (filesystem.totalBytes <= 0n
    || filesystem.availableBytes < 0n
    || filesystem.availableBytes > filesystem.totalBytes) {
    return doctorCheck(
      id,
      "error",
      `${label} returned invalid filesystem capacity`,
    );
  }
  const percent = filesystem.availableBytes * 100n
    / filesystem.totalBytes;
  const summary = `${label} has ${
    formatBytes(filesystem.availableBytes)
  } available (${percent}%)`;
  if (filesystem.availableBytes < ERROR_FREE_BYTES
    || percent < ERROR_FREE_PERCENT) {
    return doctorCheck(id, "error", summary);
  }
  if (filesystem.availableBytes < WARNING_FREE_BYTES
    || percent < WARNING_FREE_PERCENT) {
    return doctorCheck(id, "warning", summary);
  }
  return doctorCheck(id, "ok", summary);
}

async function inspectFilesystem(target: string): Promise<DoctorFilesystem> {
  const [stat, filesystem] = await Promise.all([
    fs.promises.stat(target, { bigint: true }),
    fs.promises.statfs(target, { bigint: true }),
  ]);
  return {
    device: stat.dev.toString(),
    totalBytes: filesystem.blocks * filesystem.bsize,
    availableBytes: filesystem.bavail * filesystem.bsize,
  };
}

async function fixedProcessResult(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<DoctorProcessResult> {
  return await new Promise(resolve => {
    const child = spawn(executable, [...args], {
      cwd: "/",
      env: {
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        PATH: "/usr/bin",
        ...(process.env.XDG_RUNTIME_DIR
          ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }
          : {}),
        ...(process.env.DBUS_SESSION_BUS_ADDRESS
          ? {
              DBUS_SESSION_BUS_ADDRESS:
                process.env.DBUS_SESSION_BUS_ADDRESS,
            }
          : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let overflow = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
      error?: Error,
    ): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: stdout.toString("utf8"),
        stderr: stderr.toString("utf8"),
        ...(error
          ? { error }
          : overflow
            ? { error: new Error("Diagnostic process output is too large") }
            : {}),
      });
    };
    const append = (
      current: Buffer<ArrayBufferLike>,
      chunk: Buffer<ArrayBufferLike>,
    ): Buffer<ArrayBufferLike> => {
      const next = Buffer.concat([current, chunk]);
      if (next.byteLength <= PROCESS_OUTPUT_BYTES) return next;
      overflow = true;
      child.kill("SIGKILL");
      return next.subarray(0, PROCESS_OUTPUT_BYTES);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    child.once("error", error => finish(null, null, error));
    child.once("close", (code, signal) => finish(code, signal));
    timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref?.();
  });
}

function boundedProcessScalar(value: string): string {
  if (Buffer.byteLength(value, "utf8") > PROCESS_OUTPUT_BYTES) return "";
  const scalar = value.trim();
  return /^[a-z-]{1,64}$/u.test(scalar) ? scalar : "";
}

function parseManagerEnvironment(source: string): Map<string, string> {
  if (Buffer.byteLength(source, "utf8") > PROCESS_OUTPUT_BYTES) {
    throw new Error("systemd user-manager environment is too large");
  }
  const result = new Map<string, string>();
  for (const line of source.split("\n")) {
    if (!line) continue;
    const separator = line.indexOf("=");
    if (separator < 1) continue;
    const name = line.slice(0, separator);
    if (WORKFLOW_CREDENTIAL_NAMES.includes(
      name as (typeof WORKFLOW_CREDENTIAL_NAMES)[number],
    )) {
      result.set(name, line.slice(separator + 1));
    }
  }
  return result;
}

function validCredential(value: string | undefined): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 16_384
    && !/[\u0000\r\n]/u.test(value);
}

function boundedScalar(value: string, maximum: number): string {
  if (typeof value !== "string"
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError("Invalid workflow schedule doctor text");
  }
  const scalars = Array.from(value.trim());
  return scalars.slice(0, maximum).join("");
}

function formatBytes(value: bigint): string {
  const gib = 1024n * 1024n * 1024n;
  const mib = 1024n * 1024n;
  if (value >= gib) {
    const tenths = value * 10n / gib;
    return `${tenths / 10n}.${tenths % 10n} GiB`;
  }
  return `${value / mib} MiB`;
}

function absolutePath(value: string, label: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value)
    || value.includes("\0")) {
    throw new TypeError(`${label} must be absolute`);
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
