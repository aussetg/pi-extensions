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
import { discoverPatchFeedback } from "./patch-feedback.ts";

export function registerApplyPatchTool(pi: ExtensionAPI): void {
  registerApplyPatchCompatibility(pi);

  pi.registerTool({
    name: "apply_patch",
    defaultActive: false,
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
    // Normalizes legacy shapes; anything else passes through to schema validation.
    prepareArguments: (input) => prepareApplyPatchToolArguments(input) as { patch: string },
    renderShell: "self",

    renderCall(args, theme, context) {
      return renderApplyPatchCall(args, theme, context);
    },

    renderResult(result, options, theme, context) {
      return renderApplyPatchResult(result, options, theme, context);
    },

    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const update = onUpdate as
        | AgentToolUpdateCallback<ApplyPatchDetails>
        | undefined;
      const progressEmitter = createThrottledProgressEmitter(update, 40);

      const operation = await executePatchOperation({
        input: params,
        cwd: ctx.cwd,
        signal,
        operationId: toolCallId,
        feedback: discoverPatchFeedback(pi, ctx, toolCallId),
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
      // An isError result (Pi >= 0.99) keeps details, so failures carry their
      // mutation outcome without a result hook. Partial success is not an
      // error here; the bridge CLI maps it to a nonzero exit independently.
      return {
        ...patchToolResult(operation),
        isError: (operation.mutation.outcome !== "applied" && operation.mutation.outcome !== "partial") ||
          operation.feedback.strictError === true,
      };
    },
  });
}
