import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import type { SafetyConfiguration } from "../runtime/durable-types.js";
import type { CgroupMetrics } from "../systemd/cgroup-metrics.js";
import { discoverPhysicalCoreTopology, physicalCoreAffinity } from "../systemd/cpu-topology.js";
import {
  SystemdUserUnitLauncher,
  proposalWriterUnitName,
  workflowUnitName,
  type WorkflowUnitHandle,
} from "../systemd/launcher.js";
import type { WorkflowUnitKind } from "../systemd/unit-properties.js";
import {
  resolveCommandInvocation,
  type CommandArgumentValues,
  type CommandProfileSnapshot,
  type ResolvedCommandInvocation,
} from "./profiles.js";
import { resolveCommandExecutionLimits } from "./run-safety.js";
import {
  sandboxedCommandExecutorDescriptor,
  type HostCommandExecutorDescriptor,
  type SandboxedCommandExecutorOptions,
} from "./executor-descriptor.js";
import {
  DurableWorkflowProposalWriter,
  type WorkflowWriterOperation,
} from "../systemd/proposal-writer.js";

export {
  sameCommandExecutorProtocol,
  type CommandExecutableDiagnostic,
  type HostCommandExecutorDescriptor,
  type SandboxedCommandExecutorOptions,
} from "./executor-descriptor.js";

export interface HostCommandRequest {
  runId: string;
  operationPath: string;
  attempt: number;
  executionId: string;
  runDir: string;
  /** Immutable launch snapshot or the exact assigned workspace root. */
  workspaceRoot: string;
  /** Exact cwd inside workspaceRoot, chosen by the coordinator rather than workflow arguments. */
  cwd: string;
  profile: CommandProfileSnapshot;
  arguments: CommandArgumentValues;
  effect: "read-only" | "temporary" | "candidate";
  /** Host-owned limits persisted with the run; workflow source cannot set these. */
  safety: SafetyConfiguration;
  /** Host safety may lower the profile's reviewed output ceiling. */
  maximumOutputBytes: number;
  /** Per-stream bytes returned inline before an immutable overflow artifact is used. */
  inlineLimitBytes: number;
  /** Host-selected service class; workflow source cannot set this. */
  unitKind?: Extract<WorkflowUnitKind, "command" | "verification" | "measurement">;
  /** Measurement-only physical-core pinning resolved from this machine's topology. */
  physicalCoreAffinity?: number;
}

export type HostCommandStatus =
  | "completed"
  | "timed-out"
  | "output-limited"
  | "infrastructure-failure"
  | "cancelled";

export interface CommandOverflowArtifact {
  path: string;
  digest: string;
  bytes: number;
  truncated: boolean;
}

export interface CommandStreamEvidence {
  bytes: number;
  digest: string;
  inlineBytes: number;
  truncated: boolean;
  overflowArtifact?: CommandOverflowArtifact;
}

export interface CommandExitEvidence {
  kind: "exit" | "signal" | "timeout" | "cancelled" | "output-limit" | "spawn-error";
  code: number | null;
  signal?: NodeJS.Signals;
}

export interface HostCommandResult {
  status: HostCommandStatus;
  exitCode: number | null;
  signal?: NodeJS.Signals;
  timedOut: boolean;
  stdout: Buffer;
  stderr: Buffer;
  stdoutEvidence: CommandStreamEvidence;
  stderrEvidence: CommandStreamEvidence;
  exitEvidence: CommandExitEvidence;
  invocation: ResolvedCommandInvocation;
  executor: HostCommandExecutorDescriptor;
  startedAt: string;
  endedAt: string;
  pid?: number;
  unit: string;
  cgroup?: string;
  resources?: CgroupMetrics;
  unitCleaned: boolean;
  message?: string;
}

export interface HostCommandExecutor {
  describe(): HostCommandExecutorDescriptor;
  execute(
    request: HostCommandRequest,
    signal: AbortSignal,
    onStart?: (pid: number, unit: string) => void | Promise<void>,
  ): Promise<HostCommandResult>;
}

/**
 * Linux-only command containment. Every command runs in one hardened,
 * networkless systemd service against a fresh disposable workspace copy.
 */
export class SandboxedCommandExecutor implements HostCommandExecutor {
  private readonly systemdRun: string;
  private readonly systemctl: string;
  private readonly launcher: SystemdUserUnitLauncher;
  private readonly descriptor: HostCommandExecutorDescriptor;
  private readonly serviceOwner?: { uid: number; gid: number };

  constructor(options: SandboxedCommandExecutorOptions = {}) {
    this.systemdRun = options.systemdRunPath ?? "/usr/bin/systemd-run";
    this.systemctl = options.systemctlPath ?? "/usr/bin/systemctl";
    const systemdScope = options.systemdScope
      ?? ((process.geteuid?.() ?? -1) === 0
        ? "system-storage"
        : "user");
    this.serviceOwner = systemdScope === "system-storage"
      ? { uid: 1_000, gid: 1_000 }
      : undefined;
    this.launcher = new SystemdUserUnitLauncher({
      systemdRunPath: this.systemdRun,
      systemctlPath: this.systemctl,
      ...(this.serviceOwner
        ? { systemServiceOwner: this.serviceOwner }
        : {}),
    });
    this.descriptor = sandboxedCommandExecutorDescriptor({
      ...options,
      systemdScope,
    });
  }

  describe(): HostCommandExecutorDescriptor {
    return structuredClone(this.descriptor);
  }

  async execute(
    request: HostCommandRequest,
    signal: AbortSignal,
    onStart?: (pid: number, unit: string) => void | Promise<void>,
  ): Promise<HostCommandResult> {
    validateRequest(request);
    const invocation = resolveCommandInvocation(request.profile, request.arguments, request.effect);
    const unitKind = request.unitKind ?? "command";
    const limits = resolveCommandExecutionLimits(
      unitKind,
      request.safety,
      invocation.timeoutMs,
      Math.min(invocation.outputLimitBytes, request.maximumOutputBytes),
    );
    const inlineLimitBytes = Math.min(request.inlineLimitBytes, limits.outputBytes);
    await this.launcher.preflight();
    await assertExecutionDirectories(request.runDir, request.workspaceRoot, request.cwd);

    const relativeCwd = path.relative(
      request.workspaceRoot,
      request.cwd,
    );
    const scratchRoot = path.join(
      await commandRuntimeRoot(),
      request.runId,
      request.executionId,
    );
    const home = path.join(scratchRoot, "home");
    const workspace = path.join(scratchRoot, "workspace");
    const serviceCwd = relativeCwd && relativeCwd !== "."
      ? path.join(workspace, relativeCwd)
      : workspace;
    const outputRoot = path.join(request.runDir, "outputs", request.executionId);
    const unitIdentity = `${unitKind}_${commandExecutionHash(request.executionId, unitKind)}`;
    const unit = workflowUnitName(unitKind, unitIdentity);
    const stale = await this.launcher.inspect(unit);
    if (["active", "activating", "deactivating", "reloading"].includes(stale.activeState)) {
      await this.launcher.stop(unit, limits.resourcePolicy.timeoutStopMs);
    } else if (stale.loadState !== "not-found") {
      await this.launcher.collect(unit);
    }
    await Promise.all([
      fs.promises.rm(scratchRoot, { recursive: true, force: true }),
      fs.promises.rm(outputRoot, { recursive: true, force: true }),
    ]);
    await prepareCommandRunParent(
      path.dirname(scratchRoot),
      this.serviceOwner,
    );
    await createExecutionDirectories(home, outputRoot);
    await copyDisposableWorkspace(request.workspaceRoot, workspace);
    if (this.serviceOwner) {
      await chownDisposableTree(scratchRoot, this.serviceOwner);
    }

    const stdoutCapture = new StreamCapture("stdout", outputRoot, request.runDir, inlineLimitBytes);
    const stderrCapture = new StreamCapture("stderr", outputRoot, request.runDir, inlineLimitBytes);
    const serviceArgv = [
      "/usr/bin/env",
      "-i",
      `HOME=${home}`,
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/bin",
      "LANG=C.UTF-8",
      "LC_ALL=C.UTF-8",
      ...Object.entries(invocation.env)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, value]) => `${key}=${value}`),
      ...invocation.argv,
    ];

    const cpuAffinity = request.physicalCoreAffinity === undefined
      ? undefined
      : physicalCoreAffinity(await discoverPhysicalCoreTopology(), request.physicalCoreAffinity);
    const startedAt = new Date().toISOString();
    let stopReason: "timeout" | "cancel" | "output" | undefined;
    let escalation: NodeJS.Timeout | undefined;
    let outputBytes = 0;
    const maximumOutputBytes = limits.outputBytes;
    let service!: WorkflowUnitHandle;
    let stopPromise: Promise<unknown> | undefined;
    let timeout!: NodeJS.Timeout;
    let startCallback: Promise<void> | undefined;

    const killTree = async (reason: "timeout" | "cancel" | "output"): Promise<void> => {
      stopReason ??= reason;
      stopPromise ??= service.stop(limits.resourcePolicy.timeoutStopMs).catch(() => undefined);
      await stopPromise;
    };
    const collect = (capture: StreamCapture, chunk: Buffer): void => {
      if (outputBytes >= maximumOutputBytes) {
        capture.markTruncated();
        void killTree("output");
        return;
      }
      const permitted = Math.min(chunk.length, maximumOutputBytes - outputBytes);
      if (permitted > 0) {
        capture.append(chunk.subarray(0, permitted));
        outputBytes += permitted;
      }
      if (permitted < chunk.length) {
        capture.markTruncated();
        void killTree("output");
      }
    };
    const abort = () => void killTree("cancel");
    service = await this.launcher.launch({
      kind: unitKind,
      id: unitIdentity,
      argv: serviceArgv,
      workingDirectory: serviceCwd,
      pipe: true,
      resourcePolicy: limits.resourcePolicy,
      sandbox: {
        network: "private",
        inaccessiblePaths: [
          commonAncestor(request.runDir, request.workspaceRoot),
        ],
        readOnlyPaths: request.effect === "read-only"
          ? [workspace]
          : [],
        readWritePaths: request.effect === "read-only"
          ? [home, outputRoot]
          : [scratchRoot, outputRoot],
      },
      ...(cpuAffinity ? { cpuAffinity } : {}),
      onSpawn: (spawned) => {
        service = spawned;
        spawned.stdout!.on("data", (chunk: Buffer) => collect(stdoutCapture, Buffer.from(chunk)));
        spawned.stderr!.on("data", (chunk: Buffer) => collect(stderrCapture, Buffer.from(chunk)));
        timeout = setTimeout(() => void killTree("timeout"), limits.timeoutMs);
        timeout.unref?.();
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        if (spawned.helper.pid && onStart) {
          startCallback = Promise.resolve(onStart(spawned.helper.pid, unit));
        }
      },
    });
    const cgroup = service.controlGroup;
    const completionPromise = service.wait();

    if (startCallback) {
      try {
        await startCallback;
      } catch (error) {
        await killTree("cancel");
        await completionPromise;
        await settleCommandTimers(timeout, escalation, signal, abort);
        await service.collect();
        stdoutCapture.discard();
        stderrCapture.discard();
        await cleanupScratch(scratchRoot, outputRoot);
        throw error;
      }
    }

    const completion = await completionPromise;
    if (stopPromise) await stopPromise;
    await settleCommandTimers(timeout, escalation, signal, abort);
    let stdout: Awaited<ReturnType<StreamCapture["finish"]>>;
    let stderr: Awaited<ReturnType<StreamCapture["finish"]>>;
    try {
      [stdout, stderr] = await Promise.all([stdoutCapture.finish(), stderrCapture.finish()]);
    } catch (error) {
      stdoutCapture.discard();
      stderrCapture.discard();
      await service.collect();
      await cleanupScratch(scratchRoot, outputRoot);
      throw error;
    }
    const stderrText = stderr.inline.toString("utf8");
    const containmentFailure =
      /Failed to (?:connect to bus|start transient scope unit|set unit properties)/i.test(stderrText)
      || (
        completion.exitCode !== null
        && completion.exitCode >= 200
        && completion.exitCode <= 242
      );
    const serviceFailed = !["success", "exit-code"].includes(completion.outcome) || completion.signal !== undefined;
    const status: HostCommandStatus = stopReason === "cancel"
      ? "cancelled"
      : stopReason === "timeout"
        ? "timed-out"
        : stopReason === "output"
          ? "output-limited"
          : serviceFailed || containmentFailure
            ? "infrastructure-failure"
            : "completed";
    const exitKind: CommandExitEvidence["kind"] = stopReason === "cancel"
      ? "cancelled"
      : stopReason === "timeout"
        ? "timeout"
        : stopReason === "output"
          ? "output-limit"
          : completion.outcome === "infrastructure-failure"
            ? "spawn-error"
            : completion.signal
              ? "signal"
              : "exit";
    const cleanup = await service.collect();
    const unitCleaned = cleanup.collected;
    await fs.promises.rm(scratchRoot, { recursive: true, force: true }).catch(() => undefined);
    await cleanupCommandRuntimeParents(scratchRoot);
    await removeEmptyDirectory(outputRoot);
    const message = containmentFailure
        ? "Command containment failed before verified execution"
        : completion.outcome === "oom"
          ? "Command exceeded its memory limit"
          : completion.outcome === "tasks-max"
            ? "Command exceeded its task limit"
            : completion.outcome === "infrastructure-failure"
              ? "Command service failed before verified execution"
        : status === "output-limited"
          ? `Command output exceeded ${maximumOutputBytes} bytes`
          : status === "timed-out"
            ? "Command timed out"
            : status === "cancelled"
              ? "Command cancelled"
              : undefined;
    return {
      status,
      exitCode: completion.exitCode,
      ...(completion.signal ? { signal: completion.signal } : {}),
      timedOut: status === "timed-out",
      stdout: stdout.inline,
      stderr: stderr.inline,
      stdoutEvidence: stdout.evidence,
      stderrEvidence: stderr.evidence,
      exitEvidence: {
        kind: exitKind,
        code: completion.exitCode,
        ...(completion.signal ? { signal: completion.signal } : {}),
      },
      invocation,
      executor: this.describe(),
      startedAt,
      endedAt: new Date().toISOString(),
      ...(service.mainPid ? { pid: service.mainPid } : {}),
      unit,
      ...(cgroup ? { cgroup } : {}),
      ...((cleanup.metrics ?? completion.metrics) ? { resources: cleanup.metrics ?? completion.metrics } : {}),
      unitCleaned,
      ...(message ? { message } : {}),
    };
  }
}

/**
 * Proposal command path. The command is a child of the already-running exact writer
 * supervisor, so its provisional output persists in W and cannot escape into
 * a separate overlay or cgroup.
 */
export class ProposalWriterCommandExecutor implements HostCommandExecutor {
  constructor(readonly writer: DurableWorkflowProposalWriter) {}

  describe(): HostCommandExecutorDescriptor {
    return {
      id: "proposal-writer-command",
      sandbox: "systemd-writer-supervisor",
    };
  }

  async execute(
    request: HostCommandRequest,
    signal: AbortSignal,
    onStart?: (pid: number, unit: string) => void | Promise<void>,
  ): Promise<HostCommandResult> {
    validateRequest(request);
    if (
      request.effect !== "candidate"
      || path.resolve(request.workspaceRoot)
        !== this.writer.authority.providerViewRoot
      || path.resolve(request.cwd) !== this.writer.authority.providerViewCwd
    ) {
      throw new Error(
        "Proposal writer commands require the exact writable epoch authority",
      );
    }
    const invocation = resolveCommandInvocation(
      request.profile,
      request.arguments,
      request.effect,
    );
    const limits = resolveCommandExecutionLimits(
      request.unitKind ?? "command",
      request.safety,
      invocation.timeoutMs,
      Math.min(invocation.outputLimitBytes, request.maximumOutputBytes),
    );
    await this.writer.ready(signal);
    const unit = proposalWriterUnitName(this.writer.authority.transitionId);
    await onStart?.(this.writer.authority.writerMainPid, unit);
    const relativeCwd = path.relative(
      request.workspaceRoot,
      request.cwd,
    ).split(path.sep).join("/") || ".";
    const operation: WorkflowWriterOperation = {
      kind: "command",
      argv: [...invocation.argv],
      cwd: relativeCwd,
      environment: { ...invocation.env },
      timeoutMs: limits.timeoutMs,
      outputLimitBytes: limits.outputBytes,
    };
    const startedAt = new Date().toISOString();
    const value = await this.writer.executeOperation({
      workspace: {
        mode: "candidate",
        root: this.writer.authority.providerViewRoot,
        cwd: this.writer.authority.providerViewCwd,
        workspaceId: this.writer.authority.workspaceId,
        objectId: this.writer.authority.writableObjectId,
        authorityHash: this.writer.authority.writableAuthorityHash,
        mutationHead: this.writer.authority.writableBindingHash,
      },
      executionId: request.executionId,
      attemptId: `${request.executionId}:attempt:${request.attempt}`,
      toolCallId: `${request.executionId}:command`,
      operation,
      signal,
    });
    const response = writerCommandResponse(value);
    const stdout = Buffer.from(response.stdout, "utf8");
    const stderr = Buffer.from(response.stderr, "utf8");
    const status: HostCommandStatus = response.timedOut
      ? "timed-out"
      : response.outputLimited
        ? "output-limited"
        : response.infrastructureFailure
          ? "infrastructure-failure"
          : "completed";
    const exitKind: CommandExitEvidence["kind"] = response.timedOut
      ? "timeout"
      : response.outputLimited
        ? "output-limit"
        : response.signal
          ? "signal"
          : "exit";
    return {
      status,
      exitCode: response.exitCode,
      ...(response.signal ? { signal: response.signal } : {}),
      timedOut: response.timedOut,
      stdout: stdout.subarray(0, request.inlineLimitBytes),
      stderr: stderr.subarray(0, request.inlineLimitBytes),
      stdoutEvidence: writerStreamEvidence(
        stdout,
        request.inlineLimitBytes,
        response.outputLimited,
      ),
      stderrEvidence: writerStreamEvidence(
        stderr,
        request.inlineLimitBytes,
        response.outputLimited,
      ),
      exitEvidence: {
        kind: exitKind,
        code: response.exitCode,
        ...(response.signal ? { signal: response.signal } : {}),
      },
      invocation,
      executor: this.describe(),
      startedAt,
      endedAt: new Date().toISOString(),
      pid: this.writer.authority.writerMainPid,
      unit,
      cgroup: this.writer.authority.writerControlGroup,
      // The command child is gone. The intentionally persistent supervisor
      // is collected only at proposal capture.
      unitCleaned: true,
      ...(!response.ok
        ? { message: response.error ?? "Writer command failed" }
        : {}),
    };
  }
}

class StreamCapture {
  private readonly descriptor: number;
  private readonly temporaryPath: string;
  private readonly hash = crypto.createHash("sha256");
  private readonly inline: Buffer[] = [];
  private inlineBytes = 0;
  private bytes = 0;
  private truncated = false;
  private closed = false;

  constructor(
    private readonly stream: "stdout" | "stderr",
    private readonly outputRoot: string,
    private readonly runDir: string,
    private readonly inlineLimitBytes: number,
  ) {
    this.temporaryPath = path.join(outputRoot, `.${stream}-${crypto.randomUUID()}.tmp`);
    this.descriptor = fs.openSync(this.temporaryPath, "wx", 0o600);
  }

  append(chunk: Buffer): void {
    if (this.closed) throw new Error(`${this.stream} capture is already closed`);
    if (chunk.length === 0) return;
    fs.writeSync(this.descriptor, chunk);
    this.hash.update(chunk);
    this.bytes += chunk.length;
    if (this.inlineBytes < this.inlineLimitBytes) {
      const retained = chunk.subarray(0, Math.min(chunk.length, this.inlineLimitBytes - this.inlineBytes));
      this.inline.push(Buffer.from(retained));
      this.inlineBytes += retained.length;
    }
  }

  markTruncated(): void {
    this.truncated = true;
  }

  discard(): void {
    if (!this.closed) {
      this.closed = true;
      try { fs.closeSync(this.descriptor); } catch {}
    }
    try { fs.rmSync(this.temporaryPath, { force: true }); } catch {}
  }

  async finish(): Promise<{ inline: Buffer; evidence: CommandStreamEvidence }> {
    if (this.closed) throw new Error(`${this.stream} capture already finalized`);
    this.closed = true;
    fs.fsyncSync(this.descriptor);
    fs.closeSync(this.descriptor);
    const digest = `sha256:${this.hash.digest("hex")}`;
    let overflowArtifact: CommandOverflowArtifact | undefined;
    if (this.bytes > this.inlineLimitBytes) {
      const finalPath = path.join(this.outputRoot, `${this.stream}.overflow`);
      await fs.promises.rename(this.temporaryPath, finalPath);
      await fs.promises.chmod(finalPath, 0o400);
      await syncDirectory(this.outputRoot);
      overflowArtifact = {
        path: relativePath(this.runDir, finalPath),
        digest,
        bytes: this.bytes,
        truncated: this.truncated,
      };
    } else {
      await fs.promises.rm(this.temporaryPath, { force: true });
    }
    return {
      inline: Buffer.concat(this.inline),
      evidence: {
        bytes: this.bytes,
        digest,
        inlineBytes: this.inlineBytes,
        truncated: this.truncated,
        ...(overflowArtifact ? { overflowArtifact } : {}),
      },
    };
  }
}

function validateRequest(request: HostCommandRequest): void {
  const unitKind = request.unitKind ?? "command";
  if (
    !/^flow_(?:[a-f0-9]{32}|[0-9a-f-]{36})$/.test(request.runId) ||
    commandExecutionHash(request.executionId, unitKind) === undefined ||
    !Number.isSafeInteger(request.attempt) || request.attempt < 1
  ) throw new Error("Command execution identity is invalid");
  if (!path.isAbsolute(request.runDir) || !path.isAbsolute(request.workspaceRoot) || !path.isAbsolute(request.cwd)) {
    throw new Error("Command execution roots must be absolute");
  }
  const relativeCwd = path.relative(request.workspaceRoot, request.cwd);
  if (relativeCwd === ".." || relativeCwd.startsWith(`..${path.sep}`) || path.isAbsolute(relativeCwd)) {
    throw new Error("Command cwd escapes its workspace");
  }
  if (!request.arguments || typeof request.arguments !== "object" || Array.isArray(request.arguments)) {
    throw new Error("Command arguments must be an object");
  }
  if (!Number.isSafeInteger(request.maximumOutputBytes) || request.maximumOutputBytes < 1 || request.maximumOutputBytes > DEFINITION_LIMITS.commandStreamBytes) {
    throw new Error("Command output ceiling is invalid");
  }
  if (!Number.isSafeInteger(request.inlineLimitBytes) || request.inlineLimitBytes < 1 || request.inlineLimitBytes > DEFINITION_LIMITS.commandInlineBytes) {
    throw new Error("Command inline output bound is invalid");
  }
  if (request.inlineLimitBytes > request.maximumOutputBytes) throw new Error("Command inline output bound exceeds its hard ceiling");
  if (request.unitKind !== undefined && !["command", "verification", "measurement"].includes(request.unitKind)) {
    throw new Error("Command unit kind is invalid");
  }
  if (
    request.physicalCoreAffinity !== undefined &&
    (!Number.isSafeInteger(request.physicalCoreAffinity) || request.physicalCoreAffinity < 1 || request.physicalCoreAffinity > 4_096)
  ) throw new Error("Command physical-core affinity is invalid");
}

function commandExecutionHash(
  executionId: string,
  unitKind: Extract<WorkflowUnitKind, "command" | "verification" | "measurement">,
): string | undefined {
  const match = /^(execution|command|verification|measurement)_([a-f0-9]{32})$/.exec(executionId);
  if (!match || !["execution", "command", unitKind].includes(match[1]!)) return undefined;
  return match[2];
}

async function createExecutionDirectories(home: string, outputRoot: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(outputRoot), { recursive: true, mode: 0o700 });
  await fs.promises.mkdir(outputRoot, { mode: 0o700 });
  await fs.promises.mkdir(home, { recursive: true, mode: 0o700 });
}

async function commandRuntimeRoot(): Promise<string> {
  const system = (process.geteuid?.() ?? -1) === 0;
  const root = system
    ? "/run/pi-workflow-commands"
    : path.join(
        process.env.XDG_RUNTIME_DIR
          ?? `/run/user/${process.getuid?.() ?? 0}`,
        "pi-workflow-commands",
      );
  await fs.promises.mkdir(root, {
    recursive: true,
    mode: 0o700,
  });
  await fs.promises.chmod(root, 0o700);
  if (system) await fs.promises.chown(root, 1_000, 1_000);
  return root;
}

async function prepareCommandRunParent(
  target: string,
  owner: { uid: number; gid: number } | undefined,
): Promise<void> {
  await fs.promises.mkdir(target, {
    recursive: true,
    mode: 0o700,
  });
  await fs.promises.chmod(target, 0o700);
  if (owner) {
    await fs.promises.chown(target, owner.uid, owner.gid);
  }
}

async function assertExecutionDirectories(runDir: string, workspaceRoot: string, cwd: string): Promise<void> {
  for (const [label, directory] of [["run", runDir], ["workspace", workspaceRoot]] as const) {
    const stat = await fs.promises.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Command ${label} root must be a real directory`);
  }
  const realWorkspace = await fs.promises.realpath(workspaceRoot);
  if (realWorkspace !== path.resolve(workspaceRoot)) throw new Error("Command workspace root may not traverse symlinks");
  const realCwd = await fs.promises.realpath(cwd);
  const relative = path.relative(realWorkspace, realCwd);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Command cwd resolves outside its workspace");
  }
}

async function settleCommandTimers(
  timeout: NodeJS.Timeout,
  escalation: NodeJS.Timeout | undefined,
  signal: AbortSignal,
  abort: () => void,
): Promise<void> {
  clearTimeout(timeout);
  if (escalation) clearTimeout(escalation);
  signal.removeEventListener("abort", abort);
}

async function copyDisposableWorkspace(
  source: string,
  target: string,
): Promise<void> {
  await fs.promises.cp(source, target, {
    recursive: true,
    force: false,
    errorOnExist: true,
    dereference: false,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    filter: candidate =>
      path.basename(candidate) !== ".git",
  });
}

async function chownDisposableTree(
  target: string,
  owner: { uid: number; gid: number },
): Promise<void> {
  const status = await fs.promises.lstat(target);
  if (status.isDirectory()) {
    for (const entry of await fs.promises.readdir(target)) {
      await chownDisposableTree(path.join(target, entry), owner);
    }
  } else if (!status.isFile() && !status.isSymbolicLink()) {
    throw new Error("Disposable command workspace has an unsafe entry");
  }
  await fs.promises.lchown(target, owner.uid, owner.gid);
}

async function cleanupScratch(scratchRoot: string, outputRoot: string): Promise<void> {
  await Promise.all([
    fs.promises.rm(scratchRoot, { recursive: true, force: true }).catch(() => undefined),
    fs.promises.rm(outputRoot, { recursive: true, force: true }).catch(() => undefined),
  ]);
  await cleanupCommandRuntimeParents(scratchRoot);
}

async function cleanupCommandRuntimeParents(scratchRoot: string): Promise<void> {
  await removeEmptyDirectory(path.dirname(scratchRoot));
  await removeEmptyDirectory(path.dirname(path.dirname(scratchRoot)));
}

async function removeEmptyDirectory(directory: string): Promise<void> {
  try {
    if ((await fs.promises.readdir(directory)).length === 0) await fs.promises.rmdir(directory);
  } catch (error: any) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTEMPTY") throw error;
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

function relativePath(root: string, target: string): string {
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Command overflow artifact escapes the run directory");
  }
  return relative.split(path.sep).join("/");
}

function commonAncestor(leftInput: string, rightInput: string): string {
  let left = path.resolve(leftInput);
  const right = path.resolve(rightInput);
  while (left !== path.dirname(left)) {
    const relative = path.relative(left, right);
    if (
      relative !== ".."
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative)
    ) {
      return left;
    }
    left = path.dirname(left);
  }
  throw new Error("Command run and workspace have no private common ancestor");
}

interface WriterCommandResponse {
  ok: boolean;
  exitCode: number | null;
  signal?: NodeJS.Signals;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputLimited: boolean;
  infrastructureFailure: boolean;
  error?: string;
}

function writerCommandResponse(value: unknown): WriterCommandResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Writer supervisor returned an invalid command result");
  }
  const response = value as Record<string, unknown>;
  if (response.ok === false && typeof response.error === "string") {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      outputLimited: false,
      infrastructureFailure: true,
      error: response.error,
    };
  }
  if (
    typeof response.ok !== "boolean"
    || (response.exitCode !== null
      && (!Number.isSafeInteger(response.exitCode)
        || (response.exitCode as number) < 0))
    || typeof response.stdout !== "string"
    || typeof response.stderr !== "string"
    || typeof response.timedOut !== "boolean"
    || typeof response.outputLimited !== "boolean"
    || (response.signal !== undefined
      && (
        typeof response.signal !== "string"
        || !(response.signal in os.constants.signals)
      ))
  ) {
    throw new Error("Writer supervisor returned malformed command evidence");
  }
  return {
    ok: response.ok,
    exitCode: response.exitCode as number | null,
    ...(response.signal
      ? { signal: response.signal as NodeJS.Signals }
      : {}),
    stdout: response.stdout,
    stderr: response.stderr,
    timedOut: response.timedOut,
    outputLimited: response.outputLimited,
    infrastructureFailure: false,
  };
}

function writerStreamEvidence(
  value: Buffer,
  inlineLimitBytes: number,
  truncated: boolean,
): CommandStreamEvidence {
  return {
    bytes: value.length,
    digest: `sha256:${crypto.createHash("sha256").update(value).digest("hex")}`,
    inlineBytes: Math.min(value.length, inlineLimitBytes),
    truncated,
  };
}
