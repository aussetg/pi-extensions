import type { ShellAnalysis } from "./types.ts";

/**
 * Rich summaries are only trustworthy when every displayed event is exact and
 * the analysis accounts for all command effects.
 */
export function canSummarizeShellAnalysis(
  analysis: ShellAnalysis,
): boolean {
  return isCompleteExactReadOnlyAnalysis(analysis);
}

/**
 * Bash output may be hidden only when the summary is a complete replacement
 * for it. Keep this decision separate from rendering so either policy can
 * evolve without silently changing the other.
 */
export function canSuppressShellOutput(
  analysis: ShellAnalysis,
): boolean {
  return isCompleteExactReadOnlyAnalysis(analysis);
}

/**
 * PTY color capture is reserved for bounded, understood read-only commands.
 * Unknown or side-effecting commands stay in plain non-interactive mode.
 */
export function canUseColorPty(
  analysis: ShellAnalysis,
): boolean {
  return isCompleteExactReadOnlyAnalysis(analysis);
}

/**
 * Only calls with complete summaries may be folded into an adjacent
 * exploration block.
 */
export function canCoalesceShellAnalysis(
  analysis: ShellAnalysis,
): boolean {
  return isCompleteExactReadOnlyAnalysis(analysis);
}

function isCompleteExactReadOnlyAnalysis(
  analysis: ShellAnalysis,
): boolean {
  return (
    analysis.completeness === "complete" &&
    analysis.effects === "read_only" &&
    analysis.events.length > 0 &&
    analysis.events.every((event) =>
      event.kind !== "unknown" && event.certainty === "exact"
    )
  );
}
