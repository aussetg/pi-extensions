import path from "node:path";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { applyOperations, mutationQueueKey, prepareApplyTasks, withMutationQueues, type ApplyOperationsResult } from "./apply.ts";
import type { EditEntry } from "./edit-plan.ts";
import { prepareApplyPatchToolArguments } from "./apply-patch-compat.ts";
import { prepareApplyPatchArguments, takePreparedApplyPatchWarnings } from "./patch-envelope.ts";
import type { PatchOperationResult } from "./patch-operation-contract.ts";
import type { ApplyPatchOperation } from "./types.ts";
import { shortenPathForDisplay } from "./util.ts";
import { skippedPatchFeedback, type PatchFeedbackParticipant, type PatchFeedbackSession } from "./patch-feedback.ts";
import { beginPatchPreview } from "./patch-preview.ts";

export interface EditFileRequest {
  path: string;
  edits: EditEntry[];
}

export interface PatchOperationRequest {
  /** Same argument preparation as the native tool, including historical calls. */
  input?: unknown;
  /**
   * Instead of input: exact replacements per file (apply_edit). All-or-nothing
   * across every file; planned with the edit tool's rules inside the queues.
   */
  edits?: EditFileRequest[];
  /** Explicit absolute cwd. This service does not establish caller authority. */
  cwd: string;
  signal?: AbortSignal;
  operationId?: string;
  feedback?: PatchFeedbackParticipant;
  /** Optional adapter admission limits; checked before snapshots/application. */
  limits?: { maxOperations: number; maxFileBytes: number; maxTotalFileBytes: number };
  /** Adapter-owned authority check, also run after waiting for file queues. */
  authorize?: () => void;
  /** Capture bounded net diffs including formatter changes, for persisted UI. */
  capturePreview?: boolean;
  /** Observational only: throwing must not discard a mutation result. */
  onProgress?: (message: string, preview?: { path?: string; diff?: string }) => void;
}

/**
 * Shared managed edit. Feedback is explicitly injected, never a global service.
 * Before snapshots, mutation, formatting and final snapshots share one queue
 * window. Read-only diagnostics run after releasing it.
 *
 * Expected failures return structured outcomes. An unexpected engine exception
 * after entering application is conservatively unknown, never "not applied".
 */
export async function executePatchOperation(request: PatchOperationRequest): Promise<PatchOperationResult> {
  const { cwd, signal, onProgress } = request;
  const warnings: string[] = [];
  let operations: ApplyPatchOperation[] = [];
  let applying = false;
  let feedback = skippedPatchFeedback(request.feedback ? "Patch did not enter mutation." : "code-feedback unavailable.");
  let feedbackSession: PatchFeedbackSession | undefined;
  let preview: PatchOperationResult["preview"];
  let progressFailed = false;
  const report = (message: string, preview?: { path?: string; diff?: string }) => {
    if (progressFailed || !onProgress) return;
    try {
      onProgress(message, preview);
    } catch (error) {
      progressFailed = true;
      warnings.push(`Warning: patch progress reporting failed: ${errorMessage(error)}`);
    }
  };
  const reject = (explanation: string): PatchOperationResult => ({
    mutation: {
      outcome: applying ? "unknown" : "rejected",
      explanation,
      results: operations.map((operation) => ({
        type: operation.type,
        path: operation.path,
        status: "failed",
        output: explanation,
      })),
    },
    fuzz: 0,
    warnings,
    feedback,
    ...(signal?.aborted ? { interruptedBy: "abort" as const } : {}),
  });

  try {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) {
      return reject("apply_patch requires an absolute execution cwd.");
    }
    if (signal?.aborted) return reject("Aborted before patch preparation; no patch changes were applied.");
    const atomic = request.edits !== undefined;
    if (request.edits) {
      operations = request.edits.map(({ path, edits }) => ({ type: "update_file", path, edits }));
      if (operations.length === 0) return reject("apply_edit requires at least one file.");
    } else {
      const params = prepareApplyPatchToolArguments(request.input) as { patch?: unknown } | undefined;
      if (typeof params?.patch !== "string") {
        return reject("apply_patch requires a complete patch envelope.");
      }
      const prepared = prepareApplyPatchArguments({ patch: params.patch }) as { operations?: unknown };
      if (!Array.isArray(prepared.operations)) {
        return reject(
          "Invalid apply_patch patch envelope. Use a full envelope beginning with '*** Begin Patch' and ending with '*** End Patch'.",
        );
      }
      operations = prepared.operations as ApplyPatchOperation[];
      if (operations.length === 0) return reject("apply_patch requires at least one operation.");
      warnings.push(...takePreparedApplyPatchWarnings(prepared));
    }
    if (request.limits && operations.length > request.limits.maxOperations) {
      return reject(`Request exceeds ${request.limits.maxOperations} operations.`);
    }

    const { tasks, failedTouchedPaths } = prepareApplyTasks(operations, cwd);
    const queuePaths = [...tasks.flatMap((task) => task.touchedPaths), ...failedTouchedPaths.flat()];
    if (atomic) {
      if (tasks.length < operations.length) return reject("Invalid edit path; no files were written.");
      // Every entry is planned against the original file. Two entries reaching
      // one file (directly or through an alias) would silently overwrite each other.
      const seen = new Map<string, string>();
      for (const task of tasks) {
        const key = await mutationQueueKey(task.abs);
        const other = seen.get(key);
        if (other !== undefined) {
          return reject(`${other} and ${task.rel} name the same file. Merge their edits into one entry; no files were written.`);
        }
        seen.set(key, task.rel);
      }
    }
    const progressPreview = operations.find((operation) => operation.type === "update_file" && operation.diff);
    report("Applying patch operations...", progressPreview ? { path: shortenPathForDisplay(progressPreview.path) } : undefined);
    const result = await withMutationQueues(queuePaths, async () => {
      request.authorize?.();
      if (request.limits) {
        let total = 0;
        for (const target of new Set(queuePaths)) {
          let size = 0;
          try { size = (await lstat(target)).size; }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          total += size;
          if (size > request.limits.maxFileBytes || total > request.limits.maxTotalFileBytes) {
            throw new Error("Patch target files exceed bridge size limits");
          }
        }
      }
      let finishPreview: Awaited<ReturnType<typeof beginPatchPreview>> | undefined;
      if (request.capturePreview) {
        try { finishPreview = await beginPatchPreview(queuePaths); }
        catch { warnings.push("Warning: before-state preview capture failed."); }
      }
      if (request.feedback) {
        try {
          feedbackSession = await request.feedback.begin({
            operationId: request.operationId ?? randomUUID(),
            cwd, signal,
            tasks: tasks.map((task) => ({
              index: task.index, type: task.type, path: task.abs, movePath: task.moveAbs,
            })),
          });
        } catch (error) {
          feedback = {
            formatting: { status: "skipped", explanation: "Before-state capture failed." },
            diagnostics: { status: "failed", explanation: errorMessage(error) },
          };
          warnings.push(`Warning: patch feedback preparation failed: ${errorMessage(error)}`);
        }
      }
      request.authorize?.();
      applying = true;
      let applied: ApplyOperationsResult;
      try {
        applied = await applyOperations(operations, cwd, signal, report, atomic);
      } catch (error) {
        // Reconcile uncertain mutations too, but never format uncertain files.
        const unknown = reject(`Patch state is unknown after an unexpected application failure: ${errorMessage(error)}`);
        applied = { ...unknown.mutation, fuzz: 0, warnings: [], aborted: signal?.aborted };
      }
      if (feedbackSession) {
        report("Settling patch formatting...");
        try {
          feedback = await feedbackSession.afterMutation(applied);
        } catch (error) {
          feedback = {
            formatting: { status: "failed", explanation: errorMessage(error) },
            diagnostics: { status: "skipped", explanation: "Feedback settlement failed." },
          };
          feedbackSession = undefined;
          warnings.push(`Warning: patch feedback settlement failed: ${errorMessage(error)}`);
        }
      }
      if (finishPreview) {
        try { preview = await finishPreview(); }
        catch { warnings.push("Warning: final-state preview capture failed."); }
      }
      return applied;
    }, signal);
    if (feedbackSession) {
      report("Collecting patch diagnostics...");
      try {
        feedback = await feedbackSession.diagnose();
      } catch (error) {
        feedback = { ...feedback, diagnostics: { status: "failed", explanation: errorMessage(error) } };
        warnings.push(`Warning: patch diagnostics failed: ${errorMessage(error)}`);
      }
    }
    for (const phase of ["formatting", "diagnostics"] as const) {
      const status = feedback[phase];
      if (status.status === "failed" && status.explanation &&
        !warnings.some((warning) => warning.includes(status.explanation!))) {
        warnings.push(`Warning: patch ${phase} feedback failed: ${status.explanation}`);
      }
    }
    return {
      mutation: {
        outcome: result.outcome,
        results: result.results,
        ...(result.explanation ? { explanation: result.explanation } : {}),
      },
      fuzz: result.fuzz,
      warnings: [...warnings, ...result.warnings],
      feedback,
      ...(preview ? { preview } : {}),
      ...(result.aborted || signal?.aborted ? { interruptedBy: "abort" as const } : {}),
    };
  } catch (error) {
    return reject(applying
      ? `Patch state is unknown after an unexpected application failure: ${errorMessage(error)}`
      : `${errorMessage(error)}; no patch changes were applied.`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
