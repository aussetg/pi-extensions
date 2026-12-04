import type { PatchOperationResult } from "./patch-operation-contract.ts";
import type { ApplyPatchDetails } from "./types.ts";
import { shortenPathForDisplay } from "./util.ts";

/** Native-tool presentation only. Mutation semantics live in patch-operation. */
export function patchToolResult(operation: PatchOperationResult, subject = "Patch"): {
  content: Array<{ type: "text"; text: string }>;
  details: Extract<ApplyPatchDetails, { stage: "done" }>;
} {
  const { mutation, fuzz, warnings, interruptedBy } = operation;
  const { outcome, results, explanation } = mutation;
  const prefix = outcome === "partial" ? `${subject} partially applied:`
    : outcome === "unknown" ? `${subject} state is unknown; changes may remain:`
      : outcome === "rolled-back" ? `${subject} rolled back:`
        : outcome === "rejected" && results.length > 0 ? `${subject} was not applied:`
          : undefined;
  const lines = results.map((result) => {
    const action = result.type === "create_file" ? "create"
      : result.type === "update_file" ? "update" : "delete";
    const status = result.status === "completed" ? "✓" : "✗";
    // An edit's own "Edited <path>:" header repeats this line.
    const output = result.output?.replace(/^Edited [^\n]*:\n/, "");
    const sep = output && output !== result.output ? "\n" : " — ";
    return `${status} ${action} ${shortenPathForDisplay(result.path)}${output ? `${sep}${output}` : ""}`;
  });
  const text = [
    prefix,
    ...lines,
    ...(results.length === 0 && explanation ? [explanation] : []),
    ...(results.length === 0 && outcome === "applied" ? ["✓"] : []),
    ...warnings,
  ].filter(Boolean).join("\n");
  return {
    content: [{ type: "text", text }, ...(operation.feedback?.content ?? [])],
    details: {
      ...operation.feedback?.details,
      stage: "done",
      fuzz,
      results,
      warnings,
      mutation: { outcome, ...(explanation ? { explanation } : {}) },
      feedback: operation.feedback && {
        formatting: operation.feedback.formatting,
        diagnostics: operation.feedback.diagnostics,
        strictError: operation.feedback.strictError,
      },
      ...(interruptedBy ? { interruptedBy } : {}),
    },
  };
}
