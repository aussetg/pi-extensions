import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { mergeProcessEnv } from "../language-environments.ts";
import type { SelectedFormatter } from "./formatters.ts";

export interface FormatterProcessResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

const MAX_OUTPUT_CHARS = 8_000;

/**
 * Trusted local formatters run in their own process group. Cancellation and
 * deadlines stop that group, and completion drains remaining group members.
 * This is process supervision, not confinement of hostile programs that setsid().
 */
export async function runFormatterProcess(
  formatter: SelectedFormatter, cwd: string, timeoutMs: number, signal?: AbortSignal,
): Promise<FormatterProcessResult> {
  if (signal?.aborted) {
    return { status: null, signal: null, stdout: "", stderr: "", timedOut: false, aborted: true };
  }
  const child = spawn(formatter.command, formatter.args, {
    cwd, env: mergeProcessEnv(formatter.env),
    detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const group = child.pid;
  let stdout = "", stderr = "";
  let timedOut = false, aborted = false;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const killGroup = (name: NodeJS.Signals) => {
    if (!group) return;
    try { process.kill(-group, name); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        stderr = append(stderr, `\nFailed to signal formatter group: ${String(error)}`);
      }
    }
  };
  const stop = () => {
    killGroup("SIGTERM");
    escalation ??= setTimeout(() => killGroup("SIGKILL"), 750);
  };
  const abort = () => { aborted = true; stop(); };
  const timeout = setTimeout(() => { timedOut = true; stop(); }, Math.max(1, timeoutMs));
  child.stdout.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk.toString("utf8")); });
  child.stderr.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk.toString("utf8")); });
  // A wrapper can exit leaving a child with redirected output. Do not mistake
  // the wrapper's close event for settlement of that child's future writes.
  child.once("exit", () => killGroup("SIGKILL"));
  const closed = new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", (error) => { stderr = append(stderr, error.message); });
    child.once("close", (status, exitSignal) => resolve({ status, signal: exitSignal }));
  });
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const result = await closed;
    // Clear timers before draining to avoid signalling a reused process group.
    clearTimeout(timeout);
    if (escalation) clearTimeout(escalation);
    if (group) {
      killGroup("SIGKILL");
      let inspectionWarning = false;
      for (;;) {
        try {
          if (!await hasLiveGroupMembers(group)) break;
        } catch (error) {
          // Inability to inspect is not evidence of settlement. Keep the
          // mutation window until the group disappears or can be verified.
          if (!inspectionWarning) {
            stderr = append(stderr, `\nWaiting to verify formatter settlement: ${String(error)}`);
            inspectionWarning = true;
          }
        }
        await delay(10);
      }
    }
    return { ...result, stdout, stderr, timedOut, aborted };
  } finally {
    clearTimeout(timeout);
    if (escalation) clearTimeout(escalation);
    signal?.removeEventListener("abort", abort);
  }
}

async function hasLiveGroupMembers(group: number): Promise<boolean> {
  try { process.kill(-group, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
  // Unreaped zombies cannot write and must not stall formatting forever.
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = await readFile(`/proc/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(fields[2]) === group && fields[0] !== "Z" && fields[0] !== "X") return true;
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return false;
}

function append(existing: string, extra: string): string {
  return (existing + extra).slice(-MAX_OUTPUT_CHARS);
}
