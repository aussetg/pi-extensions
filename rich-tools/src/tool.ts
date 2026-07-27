import type { AgentToolUpdateCallback, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { applyOperations, prepareApplyTasks, withMutationQueues } from "./apply.ts";
import {
  prepareApplyPatchToolArguments,
  registerApplyPatchCompatibility,
} from "./apply-patch-compat.ts";
import { APPLY_PATCH_LARK_GRAMMAR } from "./apply-patch-grammar.ts";
import {
  prepareApplyPatchArguments,
  takePreparedApplyPatchWarnings,
} from "./patch-envelope.ts";
import { createThrottledProgressEmitter } from "./progress.ts";
import { collectProgressPreview, renderApplyPatchCall, renderApplyPatchResult } from "./render.ts";
import type { ApplyPatchDetails, ApplyPatchOperation } from "./types.ts";
import { DiffError, shortenPathForDisplay } from "./util.ts";

export function registerApplyPatchTool(pi: ExtensionAPI): void {
  registerApplyPatchCompatibility(pi);

  pi.registerTool({
    name: "apply_patch",
    label: "apply_patch",
    description:
      "Apply file edits with one complete apply_patch patch (*** Begin Patch ... *** End Patch).",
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

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const update = onUpdate as
        | AgentToolUpdateCallback<ApplyPatchDetails>
        | undefined;
      const progressEmitter = createThrottledProgressEmitter(update, 40);

      const toolParams = prepareApplyPatchToolArguments(params) as {
        patch?: unknown;
      };
      if (typeof toolParams.patch !== "string") {
        throw new DiffError("apply_patch requires a complete patch envelope.");
      }

      const preparedParams = prepareApplyPatchArguments({
        patch: toolParams.patch,
      }) as { operations?: unknown };
      const ops = preparedParams.operations as ApplyPatchOperation[] | undefined;
      if (!Array.isArray(ops)) {
        throw new DiffError(
          "Invalid apply_patch patch envelope. Use a full envelope beginning with '*** Begin Patch' and ending with '*** End Patch'.",
        );
      }
      if (ops.length === 0) {
        throw new DiffError("apply_patch requires at least one operation.");
      }
      const preparedWarnings = takePreparedApplyPatchWarnings(preparedParams);

      const queueTasks = prepareApplyTasks(ops, ctx.cwd).tasks;
      const queuePaths = queueTasks.flatMap((task) => task.touchedPaths);
      const preview = collectProgressPreview(ops);
      progressEmitter.emit("Applying patch operations...", preview, true);
      const { fuzz, results, warnings: applyWarnings } = await (async () => {
        try {
          return await withMutationQueues(
            queuePaths,
            () =>
              applyOperations(
                ops,
                ctx.cwd,
                signal,
                (msg, stepPreview) => progressEmitter.emit(msg, stepPreview),
              ),
          );
        } finally {
          progressEmitter.flush();
        }
      })();
      const warnings = [...preparedWarnings, ...applyWarnings];

      const failed = results.filter((r) => r.status === "failed");
      const warningText = warnings.length > 0 ? warnings.join("\n") : undefined;
      const summaryLines = results
        .map((r) => {
          const opName =
            r.type === "create_file"
              ? "create"
              : r.type === "update_file"
                ? "update"
                : "delete";
          const status = r.status === "completed" ? "✓" : "✗";
          return `${status} ${opName} ${shortenPathForDisplay(r.path)}${r.output ? ` — ${r.output}` : ""}`;
        })
        .join("\n");

      const completedCount = results.filter(
        (r) => r.status === "completed",
      ).length;
      const prefix =
        failed.length === 0
          ? undefined
          : completedCount > 0
            ? "Patch partially applied:"
            : "Patch was not applied:";
      const bodyText = [
        prefix,
        summaryLines || (failed.length === 0 ? "✓" : ""),
      ]
        .filter(
          (line): line is string =>
            typeof line === "string" && line.length > 0,
        )
        .join("\n");
      const contentText = warningText
        ? `${bodyText || "✓"}\n${warningText}`
        : bodyText || "✓";

      // Pi only marks a tool result as an error when execute() throws. Keep
      // partial application as a normal result, but do not report an
      // entirely failed patch as a successful tool execution.
      if (completedCount === 0 && failed.length > 0) {
        throw new DiffError(contentText);
      }

      return {
        content: [{ type: "text", text: contentText }],
        details: { stage: "done", fuzz, results, warnings },
      };
    },
  });
}
