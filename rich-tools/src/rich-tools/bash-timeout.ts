export const DEFAULT_BASH_TIMEOUT_SECONDS = 300;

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
