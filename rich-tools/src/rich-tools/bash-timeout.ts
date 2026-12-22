export const DEFAULT_BASH_TIMEOUT_SECONDS = 300;

/** A timeout kills the command's process group; the model has to know what is gone. */
const TIMEOUT_NOTE =
  "The command and its background jobs were killed; only processes started with setsid keep running. " +
  "If it needs longer, pass a larger timeout, or run it with `setsid -f COMMAND > LOG 2>&1` and check the log.";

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
