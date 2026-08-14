import { spawn } from "node:child_process";
import net from "node:net";
import {
  proposalCoordinatorUnitName,
} from "./coordinator-identity.js";
import {
  encodeWorkflowPrivilegedStorageRequest,
  encodeWorkflowPrivilegedDeleteRequest,
  parseWorkflowPrivilegedLaunchResponse,
} from "./privileged-launch-contract.js";
import type {
  WorkflowPrivilegedCoordinatorInspector,
  WorkflowPrivilegedLaunchTransport,
} from "./privileged-launch-contract.js";
import type {
  WorkflowUnitState,
} from "../systemd/launcher.js";

export const WORKFLOW_PRIVILEGED_LAUNCH_SOCKET =
  "/run/pi-workflows/launch.sock";

export class UnixWorkflowPrivilegedLaunchTransport
implements WorkflowPrivilegedLaunchTransport {
  private readonly socketPath: string;
  private readonly timeoutMs: number;

  constructor(options: {
    socketPath?: string;
    timeoutMs?: number;
  } = {}) {
    this.socketPath = options.socketPath
      ?? WORKFLOW_PRIVILEGED_LAUNCH_SOCKET;
    this.timeoutMs = boundedInteger(
      options.timeoutMs ?? 10_000,
      "privileged launch timeout",
      100,
      30_000,
    );
  }

  async exchange(request: Uint8Array): Promise<Uint8Array> {
    if (
      !(request instanceof Uint8Array)
      || ![48, 49].includes(request.byteLength)
    ) {
      throw new TypeError(
        "Privileged launch transport requires 48 or 49 bytes",
      );
    }
    return await new Promise<Uint8Array>((resolve, reject) => {
      const socket = net.createConnection({
        path: this.socketPath,
        allowHalfOpen: true,
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let settled = false;
      const timer = setTimeout(() => {
        finish(new Error("Privileged launch socket timed out"));
      }, this.timeoutMs);
      timer.unref?.();
      socket.once("connect", () => {
        socket.write(Buffer.from(request), error => {
          if (error) finish(error);
        });
      });
      socket.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 64) {
          finish(new Error("Privileged launch response exceeded its bound"));
          return;
        }
        chunks.push(chunk);
      });
      socket.once("end", () => {
        finish(undefined, Buffer.concat(chunks));
      });
      socket.once("error", error => finish(error));

      function finish(error?: Error, response?: Buffer): void {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) reject(error);
        else resolve(response ?? Buffer.alloc(0));
      }
    });
  }
}

export async function admitWorkflowPrivilegedStorage(
  runId: string,
  options: {
    transport?: WorkflowPrivilegedLaunchTransport;
  } = {},
): Promise<void> {
  const transport = options.transport
    ?? new UnixWorkflowPrivilegedLaunchTransport();
  const response = parseWorkflowPrivilegedLaunchResponse(
    await transport.exchange(
      encodeWorkflowPrivilegedStorageRequest(runId),
    ),
  );
  if (response.status === "rejected") {
    throw new Error(
      `Privileged workflow storage admission rejected ${runId}: ${
        response.code
      }`,
    );
  }
  if (response.status !== "storage-admitted") {
    throw new Error(
      `Privileged workflow storage admission returned ${response.status}`,
    );
  }
}

export async function deleteWorkflowPrivilegedEvidence(
  runId: string,
  options: {
    transport?: WorkflowPrivilegedLaunchTransport;
  } = {},
): Promise<void> {
  const transport = options.transport
    ?? new UnixWorkflowPrivilegedLaunchTransport();
  const response = parseWorkflowPrivilegedLaunchResponse(
    await transport.exchange(
      encodeWorkflowPrivilegedDeleteRequest(runId),
    ),
  );
  if (response.status === "rejected") {
    throw new Error(
      `Privileged workflow evidence deletion rejected ${runId}: ${
        response.code
      }`,
    );
  }
  if (response.status !== "evidence-deleted") {
    throw new Error(
      `Privileged workflow evidence deletion returned ${response.status}`,
    );
  }
}

export class SystemdWorkflowPrivilegedCoordinatorInspector
implements WorkflowPrivilegedCoordinatorInspector {
  private readonly managerPath: string;

  constructor(options: { managerPath?: string } = {}) {
    this.managerPath = options.managerPath
      ?? "/usr/lib/pi-workflows/launcher/workflow-systemd-manager-worker";
  }

  async inspect(runId: string): Promise<WorkflowUnitState> {
    const unit = proposalCoordinatorUnitName(runId);
    const result = await commandResult(this.managerPath, [
      "inspect",
      unit,
    ], 2_000);
    if (result.code !== 0) {
      throw new Error(
        result.stderr.trim()
        || `Could not inspect privileged coordinator ${unit}`,
      );
    }
    return unitState(unit, result.stdout);
  }

  async waitForInactive(
    runId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkflowUnitState | undefined> {
    const timeout = boundedInteger(
      timeoutMs,
      "privileged coordinator wait timeout",
      1,
      43_200_000,
    );
    const unit = proposalCoordinatorUnitName(runId);
    const before = await this.inspect(runId);
    if (!active(before.activeState)) return before;
    let result: CommandResult;
    try {
      result = await commandResult(
        this.managerPath,
        ["wait", unit, "inactive", String(timeout)],
        timeout + 1_000,
        signal,
      );
    } catch (error) {
      if (signal?.aborted) return undefined;
      throw error;
    }
    if (signal?.aborted || result.code === 3) return undefined;
    if (result.code !== 0) {
      throw new Error(
        result.stderr.trim()
        || `Could not wait for privileged coordinator ${unit}`,
      );
    }
    return unitState(unit, result.stdout);
  }
}

export async function inspectPrivilegedCoordinatorSystemUnit(
  runId: string,
  managerPath =
    "/usr/lib/pi-workflows/launcher/workflow-systemd-manager-worker",
): Promise<WorkflowUnitState> {
  return await new SystemdWorkflowPrivilegedCoordinatorInspector({
    managerPath,
  }).inspect(runId);
}

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export async function privilegedSystemCommand(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<CommandResult> {
  return await commandResult(command, args, timeoutMs);
}

async function commandResult(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CommandResult> {
  const child = spawn(command, args, {
    cwd: "/",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    },
    ...(signal ? { signal, killSignal: "SIGKILL" as const } : {}),
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout = `${stdout}${chunk}`.slice(-64 * 1024);
  });
  child.stderr.on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-64 * 1024);
  });
  const completion = new Promise<CommandResult>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  timer.unref?.();
  try {
    return await completion;
  } finally {
    clearTimeout(timer);
  }
}

function unitState(unit: string, source: string): WorkflowUnitState {
  const values: Record<string, string> = {};
  for (const line of source.split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0) {
      values[line.slice(0, separator)] = line.slice(separator + 1);
    }
  }
  return {
    unit,
    ...(values.Description ? { description: values.Description } : {}),
    loadState: values.LoadState || "not-found",
    activeState: values.ActiveState || "inactive",
    subState: values.SubState || "dead",
    result: values.Result || "success",
    ...positive(values.MainPID, "mainPid"),
    ...(values.ControlGroup?.startsWith("/")
      ? { controlGroup: values.ControlGroup }
      : {}),
    ...(/^[a-f0-9]{32}$/u.test(values.InvocationID ?? "")
      ? { invocationId: values.InvocationID }
      : {}),
    ...nonnegative(values.ExecMainCode, "execMainCode"),
    ...nonnegative(values.ExecMainStatus, "execMainStatus"),
  };
}

function positive(
  value: string | undefined,
  key: "mainPid",
): Partial<WorkflowUnitState> {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? { [key]: parsed }
    : {};
}

function nonnegative(
  value: string | undefined,
  key: "execMainCode" | "execMainStatus",
): Partial<WorkflowUnitState> {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0
    ? { [key]: parsed }
    : {};
}

function active(value: string): boolean {
  return ["active", "activating", "deactivating", "reloading"]
    .includes(value);
}

function boundedInteger(
  value: number,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (
    !Number.isSafeInteger(value)
    || value < minimum
    || value > maximum
  ) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}
