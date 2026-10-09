import { applyOperations, prepareApplyTasks } from "./apply.ts";
import { prepareApplyPatchToolArguments } from "./apply-patch-compat.ts";
import { prepareApplyPatchArguments, takePreparedApplyPatchWarnings } from "./patch-envelope.ts";
import type { PatchOperationResult } from "./patch-operation-contract.ts";
import type { ApplyPatchOperation } from "./types.ts";
import { shortenPathForDisplay } from "./util.ts";
import { runManagedMutation, type ManagedMutationOptions } from "./managed-mutation.ts";

export interface PatchOperationRequest extends ManagedMutationOptions {
  /** Same argument preparation as the native tool, including historical calls. */
  input: unknown;
}

/** apply_patch envelopes through the managed mutation window (managed-mutation.ts). */
export function executePatchOperation(request: PatchOperationRequest): Promise<PatchOperationResult> {
  const { cwd, signal } = request;
  return runManagedMutation(request, async () => {
    const params = prepareApplyPatchToolArguments(request.input) as { patch?: unknown } | undefined;
    if (typeof params?.patch !== "string") return "apply_patch requires a complete patch envelope.";
    const prepared = prepareApplyPatchArguments({ patch: params.patch }) as { operations?: unknown };
    if (!Array.isArray(prepared.operations)) {
      return "Invalid apply_patch patch envelope. Use a full envelope beginning with '*** Begin Patch' and ending with '*** End Patch'.";
    }
    const operations = prepared.operations as ApplyPatchOperation[];
    if (operations.length === 0) return "apply_patch requires at least one operation.";
    const { tasks, failedTouchedPaths } = prepareApplyTasks(operations, cwd);
    const first = operations.find((operation) => operation.type === "update_file" && operation.diff);
    return {
      rows: operations.map(({ type, path }) => ({ type, path })),
      paths: [...tasks.flatMap((task) => task.touchedPaths), ...failedTouchedPaths.flat()],
      tasks: tasks.map((task) => ({ index: task.index, type: task.type, path: task.abs, movePath: task.moveAbs })),
      tool: "apply_patch",
      warnings: takePreparedApplyPatchWarnings(prepared),
      progress: { message: "Applying patch operations...", preview: first ? { path: shortenPathForDisplay(first.path) } : undefined },
      apply: (report) => applyOperations(operations, cwd, signal, report),
    };
  });
}
