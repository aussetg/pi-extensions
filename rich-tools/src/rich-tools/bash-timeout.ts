export const DEFAULT_BASH_TIMEOUT_SECONDS = 300;

/** A timeout kills the command's process group; the model has to know what is gone. */
const TIMEOUT_NOTE =
  "The command and its background jobs were killed; only processes started with setsid keep running. " +
  "If it needs longer, pass a larger timeout, or run it with `setsid -f COMMAND > LOG 2>&1` and check the log.";

const deadlines = new Map<string, BashDeadline>();

/** The time limit of one Bash call. It stands still while the user answers a prompt. */
export class BashDeadline {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private startedAt = 0;
  private remaining: number;
  private holds = 0;
  private readonly toolCallId: string;
  private readonly expire: () => void;

  constructor(toolCallId: string, seconds: number, expire: () => void) {
    this.toolCallId = toolCallId;
    this.remaining = seconds * 1000;
    this.expire = expire;
    deadlines.set(toolCallId, this);
    this.start();
  }

  private start(): void {
    this.startedAt = Date.now();
    this.timer = setTimeout(this.expire, this.remaining);
  }

  /** Stops the clock until the returned function is called. */
  hold(): () => void {
    if (this.holds++ === 0) {
      clearTimeout(this.timer);
      this.remaining = Math.max(0, this.remaining - (Date.now() - this.startedAt));
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--this.holds === 0 && deadlines.get(this.toolCallId) === this) this.start();
    };
  }

  stop(): void {
    clearTimeout(this.timer);
    if (deadlines.get(this.toolCallId) === this) deadlines.delete(this.toolCallId);
  }
}

/** Holds the deadline of a running Bash call; does nothing for a call that ended. */
export function holdBashDeadline(toolCallId: string): () => void {
  return deadlines.get(toolCallId)?.hold() ?? (() => {});
}

/** Runs a command under its deadline. Pi's own timer cannot wait, so Pi gets a signal instead of a timeout. */
export async function withBashDeadline<T>(
  toolCallId: string, seconds: number, signal: AbortSignal | undefined, execute: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const expired = new AbortController();
  const deadline = new BashDeadline(toolCallId, seconds, () => expired.abort());
  try {
    return await execute(signal ? AbortSignal.any([signal, expired.signal]) : expired.signal);
  } catch (error) {
    if (!expired.signal.aborted || signal?.aborted) throw error;
    throw new Error(bashTimeoutMessage(error, seconds));
  } finally {
    deadline.stop();
  }
}

export function bashTimeoutMessage(error: unknown, seconds: number): string {
  return `${error instanceof Error ? error.message : String(error)}\nCommand timed out after ${seconds} seconds`;
}

/** Pi and the patch bridge both report a timeout by throwing, with this sentence last. */
export function explainBashTimeout(error: unknown): unknown {
  if (!(error instanceof Error) || !/(?:^|\n)Command timed out after [\d.]+ seconds[^\n]*$/.test(error.message)) return error;
  return new Error(`${error.message}\n${TIMEOUT_NOTE}`, { cause: error });
}

export function explicitBashTimeoutSeconds(args: unknown): number | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;

  const timeout = (args as { timeout?: unknown }).timeout;
  return typeof timeout === "number" && Number.isFinite(timeout) ? timeout : undefined;
}

export function effectiveBashTimeoutSeconds(args: unknown): number | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return DEFAULT_BASH_TIMEOUT_SECONDS;
  }

  const timeout = (args as { timeout?: unknown }).timeout;
  if (timeout === undefined) return DEFAULT_BASH_TIMEOUT_SECONDS;
  return typeof timeout === "number" && Number.isFinite(timeout) ? timeout : undefined;
}
