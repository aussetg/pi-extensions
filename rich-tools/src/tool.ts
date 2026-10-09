import type { AgentToolUpdateCallback, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  prepareApplyPatchToolArguments,
  registerApplyPatchCompatibility,
} from "./apply-patch-compat.ts";
import { APPLY_PATCH_LARK_GRAMMAR } from "./apply-patch-grammar.ts";
import { executePatchOperation } from "./patch-operation.ts";
import { patchToolResult } from "./patch-tool-result.ts";
import { createThrottledProgressEmitter } from "./progress.ts";
import { renderApplyPatchCall, renderApplyPatchResult } from "./render.ts";
import type { ApplyPatchDetails } from "./types.ts";
import { DiffError } from "./util.ts";
import { PATCH_FEEDBACK_EVENT, type PatchFeedbackDiscovery } from "./patch-feedback.ts";

export function registerApplyPatchTool(pi: ExtensionAPI): void {
  registerApplyPatchCompatibility(pi);

  // Pi drops execute()'s result when we throw to mark a tool error. Restore the
  // structured mutation outcome in its result hook without changing isError,
  // content, or other extensions' details. Entries live only until finalization.
  const failedDetails = new Map<string, ReturnType<typeof patchToolResult>["details"]>();
  pi.on("tool_result", (event) => {
    if (event.toolName !== "apply_patch") return;
    const details = failedDetails.get(event.toolCallId);
    if (!details) return;
    failedDetails.delete(event.toolCallId);
    return {
      details: {
        ...(event.details && typeof event.details === "object" ? event.details : {}),
        ...details,
      },
    };
  });
  pi.on("session_shutdown", () => failedDetails.clear());

  pi.registerTool({
    name: "apply_patch",
    label: "apply_patch",
    description:
      "Apply file edits with one complete apply_patch patch (*** Begin Patch ... *** End Patch).",
    promptSnippet: "Add, update, or delete files using a patch.",
    parameters: Type.Object(
      {
        patch: Type.String({
          description:
            "A complete patch beginning with *** Begin Patch and ending with *** End Patch.",
        }),
      },
      { additionalProperties: false },
    ),
    constrainedSampling: {
      type: "grammar",
      variants: { openai_lark: APPLY_PATCH_LARK_GRAMMAR },
    },
    prepareArguments: prepareApplyPatchToolArguments,
    renderShell: "self",

    renderCall(args, theme, context) {
      return renderApplyPatchCall(args, theme, context);
    },

    renderResult(result, options, theme, context) {
      return renderApplyPatchResult(result, options, theme, context);
    },

    async execute(toolCallId, params, signal, onUpdate, ctx) {
      failedDetails.delete(toolCallId);
      const update = onUpdate as
        | AgentToolUpdateCallback<ApplyPatchDetails>
        | undefined;
      const progressEmitter = createThrottledProgressEmitter(update, 40);

      const discovery: PatchFeedbackDiscovery = {
        isProjectTrusted: () => ctx.isProjectTrusted(),
      };
      pi.events.emit(PATCH_FEEDBACK_EVENT, discovery);
      const operation = await executePatchOperation({
        input: params,
        cwd: ctx.cwd,
        signal,
        operationId: toolCallId,
        feedback: discovery.participant,
        onProgress: (message, preview) => {
          progressEmitter.emit(message, preview);
          if (message === "Settling patch formatting..." || message === "Collecting patch diagnostics...") {
            progressEmitter.flush();
          }
        },
      });
      try {
        progressEmitter.flush();
      } catch (error) {
        operation.warnings.push(`Warning: patch progress reporting failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      const result = patchToolResult(operation);
      // Preserve native partial-success behavior. A future CLI maps partial to
      // nonzero independently; neither adapter infers outcomes from prose.
      if ((operation.mutation.outcome !== "applied" && operation.mutation.outcome !== "partial") ||
        operation.feedback.strictError) {
        failedDetails.set(toolCallId, result.details);
        throw new DiffError(result.content.map((block) => block.text).join("\n\n"));
      }
      return result;
    },
  });
}
