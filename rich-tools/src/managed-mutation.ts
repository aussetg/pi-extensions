import path from "node:path";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { withMutationQueues, type ApplyOperationsResult, type QueueLease } from "./apply.ts";
import type { PatchOperationResult } from "./patch-operation-contract.ts";
import type { ApplyPatchOpType } from "./types.ts";
import {
  skippedPatchFeedback, type PatchFeedbackContext, type PatchFeedbackParticipant, type PatchFeedbackSession,
} from "./patch-feedback.ts";
import { beginPatchPreview } from "./patch-preview.ts";

export type Report = (message: string, preview?: { path?: string; diff?: string }) => void;

/** Everything shared by apply_patch, apply_edit and their native adapters. */
export interface ManagedMutationOptions {
  /** Explicit absolute cwd. This service does not establish caller authority. */
  cwd: string;
  signal?: AbortSignal;
  operationId?: string;
  feedback?: PatchFeedbackParticipant;
  /** Optional adapter admission limits; checked before snapshots/application. */
  limits?: { maxOperations: number; maxFileBytes: number; maxTotalFileBytes: number };
  /** Adapter-owned authority check, also run after waiting for file queues. */
  authorize?: () => void;
  /** Queue keys lent by the parent Bash call that holds them (declared files). */
  lease?: QueueLease;
  /** Capture bounded net diffs including formatter changes, for persisted UI. */
  capturePreview?: boolean;
  /** Observational only: throwing must not discard a mutation result. */
  onProgress?: Report;
}

/** A parsed request, ready to run inside the mutation window. */
export interface PreparedMutation {
  /** One row per requested operation, reported as failed if nothing runs. */
  rows: Array<{ type: ApplyPatchOpType; path: string }>;
  /** Every path the mutation may touch; all are locked for the whole window. */
  paths: string[];
  /** Absolute targets handed to formatter and diagnostics. */
  tasks: PatchFeedbackContext["tasks"];
  tool: NonNullable<PatchFeedbackContext["tool"]>;
  warnings?: string[];
  progress?: { message: string; preview?: { path?: string } };
  /** Runs inside the window. Expected failures are outcomes, not exceptions. */
  apply(report: Report): Promise<ApplyOperationsResult>;
}

/**
 * The managed mutation window. Feedback is explicitly injected, never a global
 * service. Before snapshots, mutation, formatting and final snapshots share one
 * queue window; read-only diagnostics run after releasing it.
 *
 * `prepare` returns a rejection message or a mutation. An unexpected exception
 * after entering application is conservatively unknown, never "not applied".
 */
export async function runManagedMutation(
  options: ManagedMutationOptions,
  prepare: () => Promise<PreparedMutation | string>,
): Promise<PatchOperationResult> {
  const { cwd, signal, onProgress } = options;
  const warnings: string[] = [];
  let rows: PreparedMutation["rows"] = [];
  let applying = false;
  let feedback = skippedPatchFeedback(options.feedback ? "Patch did not enter mutation." : "code-feedback unavailable.");
  let feedbackSession: PatchFeedbackSession | undefined;
  let preview: PatchOperationResult["preview"];
  let progressFailed = false;
  const report: Report = (message, preview) => {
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
      results: rows.map(({ type, path }) => ({ type, path, status: "failed", output: explanation })),
    },
    fuzz: 0,
    warnings,
    feedback,
    ...(signal?.aborted ? { interruptedBy: "abort" as const } : {}),
  });

  try {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return reject("Managed edits require an absolute execution cwd.");
    if (signal?.aborted) return reject("Aborted before preparation; no changes were applied.");
    const prepared = await prepare();
    if (typeof prepared === "string") return reject(prepared);
    rows = prepared.rows;
    warnings.push(...prepared.warnings ?? []);
    if (options.limits && rows.length > options.limits.maxOperations) {
      return reject(`Request exceeds ${options.limits.maxOperations} operations.`);
    }
    report(prepared.progress?.message ?? "Applying changes...", prepared.progress?.preview);
    const result = await withMutationQueues(prepared.paths, async () => {
      options.authorize?.();
      if (options.limits) {
        let total = 0;
        for (const target of new Set(prepared.paths)) {
          let size = 0;
          try { size = (await lstat(target)).size; }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          total += size;
          if (size > options.limits.maxFileBytes || total > options.limits.maxTotalFileBytes) {
            throw new Error("Patch target files exceed bridge size limits");
          }
        }
      }
      let finishPreview: Awaited<ReturnType<typeof beginPatchPreview>> | undefined;
      if (options.capturePreview) {
        try { finishPreview = await beginPatchPreview(prepared.paths); }
        catch { warnings.push("Warning: before-state preview capture failed."); }
      }
      if (options.feedback) {
        try {
          feedbackSession = await options.feedback.begin({
            operationId: options.operationId ?? randomUUID(), tool: prepared.tool, cwd, signal, tasks: prepared.tasks,
          });
        } catch (error) {
          feedback = {
            formatting: { status: "skipped", explanation: "Before-state capture failed." },
            diagnostics: { status: "failed", explanation: errorMessage(error) },
          };
          warnings.push(`Warning: patch feedback preparation failed: ${errorMessage(error)}`);
        }
      }
      options.authorize?.();
      applying = true;
      let applied: ApplyOperationsResult;
      try {
        applied = await prepared.apply(report);
      } catch (error) {
        // Reconcile uncertain mutations too, but never format uncertain files.
        const unknown = reject(`Patch state is unknown after an unexpected application failure: ${errorMessage(error)}`);
        applied = { ...unknown.mutation, fuzz: 0, warnings: [], aborted: signal?.aborted };
      }
      if (feedbackSession) {
        // Exact progress strings are signals for tool.ts; keep them stable.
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
    }, signal, options.lease);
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

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
