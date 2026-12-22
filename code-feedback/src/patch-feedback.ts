import * as fs from "node:fs";
import path from "node:path";
import type {
  PatchFeedbackContext, PatchFeedbackParticipant, PatchFeedbackResult,
} from "../../rich-tools/src/patch-feedback.ts";
import type { PatchMutationResult } from "../../rich-tools/src/patch-operation-contract.ts";
import { computeTouchedRanges } from "./diagnostics/ranges.ts";
import { mapTouchedRangesThroughFormatting } from "./format/mapping.ts";
import type { FormatService } from "./format/service.ts";
import { readUtf8IfSmall, type ReadUtf8Result } from "./fs.ts";
import type { LspService } from "./lsp/service.ts";
import type { LspFileMutation } from "./lsp/file-mutations.ts";
import { shouldTrackFile } from "./paths.ts";
import { createTimingRecorder, type TimingRecorder } from "./perf.ts";
import {
  contentHash, fileContentMatchesHash, isFileMutationCurrent, nextWriteIndex,
  recordCompletedEdit, recordFileMutation, type CodeFeedbackRuntime, type FileMutationToken,
} from "./runtime.ts";
import type { CodeFeedbackTiming, CompletedEdit, DiagnosticSnapshot, FormatterResult } from "./types.ts";
import {
  appendInlineFeedbackForEdits, attachDiagnosticFilterFromSnapshots,
  fileReadSkippedReason, scheduleDelayedDiagnosticsIfNeeded, summarizeFormatter,
} from "./events/tool-result.ts";

interface Snapshot {
  read: ReadUtf8Result;
  diagnostics?: DiagnosticSnapshot;
  timing?: CodeFeedbackTiming;
}

interface NetEdit {
  filePath: string;
  originalPath?: string;
  before: Snapshot;
  deleted?: boolean;
}

interface CapturedEdit {
  completed: CompletedEdit;
  beforeDiagnostics?: DiagnosticSnapshot;
  token: FileMutationToken;
  timing: TimingRecorder;
}

/** No Pi tool events or process-global state: one participant, one session runtime. */
export function createPatchFeedbackParticipant(
  runtime: CodeFeedbackRuntime,
  lsp: LspService,
  formatter: FormatService,
): PatchFeedbackParticipant {
  return {
    async begin(context) {
      const enabled = runtime.config.enabled && runtime.projectTrusted;
      const explanation = !runtime.projectTrusted ? "Project is not trusted." : "code-feedback disabled.";
      const feedback: PatchFeedbackResult = {
        formatting: { status: "skipped", explanation },
        diagnostics: { status: "skipped", explanation },
      };
      const snapshots = new Map<string, Snapshot>();
      const tasks = context.tasks.map((task) => ({
        ...task, path: feedbackPath(task.path),
        movePath: task.movePath ? feedbackPath(task.movePath) : undefined,
      }));
      const scope = runtime.config.diagnostics.inline === "all" || runtime.config.diagnostics.includeCrossFileRelated
        ? "workspace" : "file";
      if (enabled) {
        for (const task of tasks) {
          for (const filePath of [task.path, task.movePath]) {
            if (!filePath || snapshots.has(filePath)) continue;
            const timing = createTimingRecorder();
            // A Bash command already changed the file: its snapshot holds the before state.
            const source = filePath === task.path ? task.snapshotPath : undefined;
            const read = timing.measure("patch.read_before", (): ReadUtf8Result => source === null
              ? { skippedReason: "missing" } : readSnapshot(source ?? filePath));
            const tracked = shouldTrackFile(filePath, runtime.projectRoot);
            const diagnostics = tracked && runtime.config.lsp.enabled && read.content !== undefined
              ? timing.measure("patch.before_diagnostics_cache", () => lsp.cachedDiagnosticsIfKnown(filePath, undefined, scope)) : undefined;
            snapshots.set(filePath, { read, diagnostics, timing: timing.snapshot() });
            if (tracked && runtime.config.lsp.enabled && read.content !== undefined) lsp.prewarm(filePath);
          }
        }
      }
      const edits: CapturedEdit[] = [];
      const notifications: LspFileMutation[] = [];
      const tokens = new Map<string, FileMutationToken>();
      const finalPaths = new Set<string>();
      const writeIndex = enabled ? nextWriteIndex(runtime) : runtime.writeIndex;
      const startedAt = Date.now();
      let settled = false;
      return {
        async afterMutation(mutation) {
          if (settled) throw new Error("Patch feedback mutation already settled.");
          settled = true;
          if (!enabled || !runtime.config.enabled || !runtime.projectTrusted) return feedback;
          feedback.formatting = { status: "skipped", explanation: "No net text changes to format." };
          feedback.diagnostics = { status: "skipped", explanation: "No net text changes to diagnose." };
          if (mutation.outcome === "unknown") {
            // An uncertain rollback must invalidate stale diagnostics, not trigger
            // another write or manufacture exact edit provenance.
            for (const filePath of snapshots.keys()) {
              if (!shouldTrackFile(filePath, runtime.projectRoot)) continue;
              recordFileMutation(runtime, filePath);
              observeLsp(() => {
                lsp.forgetFile(filePath);
                lsp.notifyFileMutations([{
                  type: readSnapshot(filePath).skippedReason === "missing" ? "deleted" : "changed",
                  filePath,
                }]);
              });
            }
            feedback.formatting.explanation = feedback.diagnostics.explanation = "Mutation state is unknown.";
            return feedback;
          }
          if (mutation.outcome !== "applied" && mutation.outcome !== "partial") return feedback;
          const net = netEdits(tasks, snapshots, mutation);
          if (net.length > 0 && net.every((edit) => !shouldTrackFile(edit.filePath, runtime.projectRoot))) {
            feedback.formatting.explanation = feedback.diagnostics.explanation =
              "Target paths are outside code-feedback tracking scope (project root or excluded directories).";
          }
          // Invalidate the batch once, before any formatter yields. A move
          // followed by recreation must not invalidate its own final-file token.
          for (const edit of net) {
            if (!edit.deleted) finalPaths.add(edit.filePath);
            for (const filePath of [edit.filePath, edit.originalPath]) {
              if (filePath && !tokens.has(filePath) && shouldTrackFile(filePath, runtime.projectRoot)) {
                tokens.set(filePath, recordFileMutation(runtime, filePath));
              }
            }
          }
          for (const edit of net) {
            try {
              await settleFile(edit);
            } catch (error) {
              // Earlier file results remain useful. A feedback failure must not
              // erase the mutation outcome or prevent settling later files.
              feedback.formatting = { status: "failed", explanation: message(error) };
              feedback.diagnostics = { status: "failed", explanation: "Final feedback capture failed." };
            }
          }
          observeLsp(() => lsp.notifyFileMutations(notifications));
          return present();
        },
        async diagnose() {
          if (!settled) throw new Error("Patch feedback has not settled its mutations.");
          if (!enabled || !runtime.config.enabled || !runtime.projectTrusted) return present();
          if (!runtime.config.lsp.enabled || runtime.config.diagnostics.inline === "off") {
            feedback.diagnostics = { status: "skipped", explanation: "Inline diagnostics disabled." };
            return present();
          }
          // One absolute budget for the entire patch, not one full timeout per file.
          const budget = lsp.diagnosticTimeoutMs(
            edits.filter(({ completed }) => completed.afterContent !== undefined && !completed.skippedReason)
              .map(({ completed }) => completed.filePath),
            runtime.config.strict ? runtime.config.diagnostics.timeoutMs
              : Math.min(runtime.config.diagnostics.inlineTimeoutMs, runtime.config.diagnostics.timeoutMs),
            runtime.config.diagnostics.coldStartTimeoutMs,
          );
          const deadline = Date.now() + budget;
          const statuses: PatchFeedbackResult["diagnostics"][] = [];
          const pendingFiles: string[] = [];
          for (const { completed, beforeDiagnostics, token, timing } of edits) {
            const content = completed.afterContent;
            if (content === undefined || completed.skippedReason) continue;
            if (context.signal?.aborted) {
              statuses.push({ status: "skipped", explanation: "Diagnostics cancelled." });
              break;
            }
            const current = () => isFileMutationCurrent(runtime, token) &&
              fileContentMatchesHash(completed.filePath, contentHash(content));
            if (!current()) {
              statuses.push({ status: "skipped", explanation: "Edit superseded before diagnostics." });
              continue;
            }
            try {
              const remaining = deadline - Date.now();
              const refresh = remaining > 0 ? await timing.measureAsync("patch.after_diagnostics", () => lsp.diagnosticsForFileDetailed(completed.filePath, content, {
                timeoutMs: remaining,
                settleMs: runtime.config.strict ? Math.min(runtime.config.diagnostics.settleMs, remaining) : 0,
                snapshotScope: scope, signal: context.signal,
              })) : undefined;
              if (context.signal?.aborted || !current()) {
                statuses.push({ status: "skipped", explanation: "Diagnostics cancelled or edit superseded." });
                continue;
              }
              if (refresh?.fresh) {
                attachDiagnosticFilterFromSnapshots(beforeDiagnostics, completed, runtime, refresh.snapshot);
                statuses.push({ status: "completed" });
              } else if (!refresh && remaining > 0) {
                // Budget left but no refresh: no language server owns this file.
                statuses.push({ status: "skipped", explanation: "No language server for this file." });
              } else {
                const now = Date.now();
                const pending = scheduleDelayedDiagnosticsIfNeeded(refresh ?? {
                  fresh: false, timedOut: true, requestedAt: now, completedAt: now,
                  snapshot: { takenAt: now, byUri: new Map() },
                }, lsp, runtime, completed, beforeDiagnostics, content, token);
                if (pending) pendingFiles.push(path.relative(runtime.projectRoot, completed.filePath) || completed.filePath);
                statuses.push(pending
                  ? { status: "pending" }
                  : { status: "skipped", explanation: "No fresh diagnostics available." });
              }
            } catch (error) {
              statuses.push({ status: context.signal?.aborted ? "skipped" : "failed", explanation: message(error) });
            } finally {
              completed.timing = timing.snapshot();
            }
          }
          if (feedback.diagnostics.status !== "failed") {
            for (const status of ["failed", "pending", "skipped", "completed"] as const) {
              const result = statuses.find((item) => item.status === status);
              if (result) { feedback.diagnostics = result; break; }
            }
            // Other files of the batch may already show fresh diagnostics: name
            // the slow ones so the banner does not read as covering everything.
            if (feedback.diagnostics.status === "pending") {
              const shown = pendingFiles.slice(0, 3).join(", ");
              const more = pendingFiles.length > 3 ? ` and ${pendingFiles.length - 3} more` : "";
              feedback.diagnostics = {
                status: "pending",
                explanation: `still checking ${shown}${more}; issues will be reported in a later message.`,
              };
            }
          }
          return present();
        },
      };

      function present(): PatchFeedbackResult {
        // A later file's refresh may have yielded long enough for an earlier
        // file to change. Recheck the entire batch at the presentation boundary.
        for (const { completed, token } of edits) {
          if (completed.afterContent === undefined || !completed.diagnosticFilter) continue;
          if (isFileMutationCurrent(runtime, token) &&
            fileContentMatchesHash(completed.filePath, contentHash(completed.afterContent))) continue;
          completed.diagnosticFilter = undefined;
          completed.workspaceDelta = undefined;
          if (feedback.diagnostics.status === "completed") {
            feedback.diagnostics = { status: "skipped", explanation: "Some edits were superseded during diagnostics." };
          }
        }
        const rendered = appendInlineFeedbackForEdits(
          { content: [] }, edits.map((edit) => edit.completed), runtime,
          new Map(edits.map((edit) => [edit.completed.id, edit.timing])),
        );
        // The model reads content, not statuses: say that a follow-up is coming.
        const pending = feedback.diagnostics.status === "pending" && feedback.diagnostics.explanation
          ? [{ type: "text" as const, text: `code-feedback: diagnostics pending: ${feedback.diagnostics.explanation}` }]
          : [];
        return {
          ...feedback,
          ...(pending.length ? { content: pending } : {}),
          ...(rendered ? {
            content: [...(rendered.content ?? []).filter((part) => part.type === "text"), ...pending],
            details: rendered.details as Record<string, unknown> | undefined,
            strictError: rendered.isError === true,
          } : {}),
        };
      }

      function observeLsp(run: () => void): void {
        if (!runtime.config.enabled || !runtime.projectTrusted || !runtime.config.lsp.enabled) return;
        try { run(); }
        catch (error) {
          feedback.diagnostics = { status: "failed", explanation: message(error) };
          runtime.lastError = message(error);
        }
      }

      async function settleFile(edit: NetEdit): Promise<void> {
        const timing = createTimingRecorder(edit.before.timing);
        const finalTracked = shouldTrackFile(edit.filePath, runtime.projectRoot);
        const originalTracked = edit.originalPath && shouldTrackFile(edit.originalPath, runtime.projectRoot);
        const moved = edit.originalPath !== undefined && edit.originalPath !== edit.filePath;
        const after = edit.deleted ? { skippedReason: "missing" as const } :
          timing.measure("patch.read_after", () => readSnapshot(edit.filePath));
        if (!moved && after.content !== undefined && after.content === edit.before.read.content) return;
        const token = tokens.get(edit.filePath);
        const originRemoved = moved && !finalPaths.has(edit.originalPath!);
        const fileNotifications: LspFileMutation[] = originRemoved && originalTracked && finalTracked
          ? [{ type: "renamed", oldFilePath: edit.originalPath!, newFilePath: edit.filePath }]
          : [
            ...(originRemoved && originalTracked ? [{ type: "deleted" as const, filePath: edit.originalPath! }] : []),
            ...(finalTracked ? [{
              type: edit.deleted ? "deleted" as const :
                snapshots.get(edit.filePath)?.read.skippedReason === "missing" ? "created" as const : "changed" as const,
              filePath: edit.filePath,
            }] : []),
          ];
        notifications.push(...fileNotifications);
        if (!finalTracked || !token) return;
        const beforeContent = edit.before.read.content;
        const afterAgentContent = after.content;
        const skippedReason = edit.deleted ? "deleted" :
          fileReadSkippedReason(after) ?? (after.skippedReason === "missing" ? "file disappeared after patch" : undefined) ??
          (beforeContent === undefined && edit.before.read.skippedReason !== "missing"
            ? fileReadSkippedReason(edit.before.read) : undefined);
        const range = afterAgentContent === undefined || skippedReason ? undefined : timing.measure("patch.touched_ranges", () => computeTouchedRanges({
          filePath: edit.filePath, beforeContent, afterContent: afterAgentContent, toolName: context.tool ?? "apply_patch",
        }));
        let touchedRanges = range?.ranges ?? [];
        let formatting: FormatterResult | undefined;
        if (afterAgentContent !== undefined && !skippedReason && touchedRanges.length > 0) {
          if (context.format === false || !runtime.config.autoFormat || !runtime.config.enabled ||
            !runtime.projectTrusted || context.signal?.aborted) {
            if (feedback.formatting.status !== "failed") feedback.formatting = {
              status: "skipped",
              explanation: context.format === false ? "Formatting disabled for this call (format: false)."
                : context.signal?.aborted
                  ? "Remaining formatting cancelled; earlier files may have been formatted."
                  : "Automatic formatting disabled or project trust revoked.",
            };
          } else {
            try {
              // We already own the mutation window. Do not reacquire queues or
              // skip because a sibling native edit is waiting for this window.
              formatting = await timing.measureAsync("patch.format", () => formatter.formatFile(edit.filePath, afterAgentContent, context.signal));
              if (formatting.errors.length > 0) {
                feedback.formatting = { status: "failed", explanation: formatting.errors.join("\n") };
              } else if (!formatting.skippedReason && feedback.formatting.status !== "failed") {
                feedback.formatting = { status: "completed" };
              } else if (feedback.formatting.status === "skipped") {
                feedback.formatting.explanation = formatting.skippedReason;
              }
            } catch (error) {
              formatting = { changed: false, finalContent: afterAgentContent, errors: [message(error)] };
              feedback.formatting = { status: "failed", explanation: message(error) };
            }
          }
        }
        // Read actual state even after a failed formatter; a failing process can
        // have written before exiting. Never substitute its old input as final.
        const finalRead = formatting || feedback.formatting.status === "failed"
          ? timing.measure("patch.read_final", () => readSnapshot(edit.filePath)) : after;
        const finalContent = finalRead.content;
        if (formatting && finalContent !== undefined && afterAgentContent !== undefined) {
          formatting = { ...formatting, finalContent, changed: finalContent !== afterAgentContent };
        }
        if (finalContent !== undefined && afterAgentContent !== undefined && finalContent !== afterAgentContent) {
          touchedRanges = mapTouchedRangesThroughFormatting(edit.filePath, afterAgentContent, finalContent, touchedRanges);
          notifications.push({ type: "changed", filePath: edit.filePath });
        }
        if (finalContent === undefined) observeLsp(() => lsp.forgetFile(edit.filePath));
        const completed: CompletedEdit = {
          id: `${context.operationId}:file:${edits.length}`,
          toolName: context.tool ?? "apply_patch", filePath: edit.filePath, originalPath: edit.originalPath,
          beforeContent, afterAgentContent, afterContent: finalContent, touchedRanges,
          turnIndex: runtime.turnIndex, writeIndex, startedAt, completedAt: Date.now(),
          rangeComputation: range?.computation, formatter: summarizeFormatter(formatting),
          timing: timing.snapshot(),
          skippedReason: skippedReason ?? (finalContent === undefined ? "final file unavailable" : undefined),
        };
        recordCompletedEdit(runtime, completed);
        edits.push({ completed, beforeDiagnostics: edit.before.diagnostics, token, timing });
      }
    },
  };
}

/** Collapse successful sections, including move chains, before formatting. */
function netEdits(
  tasks: PatchFeedbackContext["tasks"], snapshots: Map<string, Snapshot>, mutation: PatchMutationResult,
): NetEdit[] {
  const missing = (): Snapshot => ({ read: { skippedReason: "missing" } });
  const live = new Map<string, { originalPath?: string; before: Snapshot }>();
  for (const [filePath, before] of snapshots) {
    if (before.read.skippedReason !== "missing") live.set(filePath, { originalPath: filePath, before });
  }
  const touched = new Set<string>();
  for (const task of tasks) {
    if (mutation.results[task.index]?.status !== "completed") continue;
    touched.add(task.path);
    if (task.type === "delete_file") live.delete(task.path);
    else if (task.type === "create_file") live.set(task.path, { before: missing() });
    else if (task.movePath && task.movePath !== task.path) {
      touched.add(task.movePath);
      live.set(task.movePath, live.get(task.path) ?? { before: snapshots.get(task.path) ?? missing() });
      live.delete(task.path);
    }
  }
  const survivingOrigins = new Set([...live.values()].map((entry) => entry.originalPath));
  const edits: NetEdit[] = [];
  for (const filePath of touched) {
    const entry = live.get(filePath);
    if (entry) {
      // Delete/recreate at a path is one net replacement unless its former
      // identity survived elsewhere through a move.
      const before = entry.originalPath === undefined && !survivingOrigins.has(filePath)
        ? snapshots.get(filePath) ?? entry.before : entry.before;
      edits.push({ filePath, originalPath: entry.originalPath, before });
    } else if (!survivingOrigins.has(filePath)) {
      const before = snapshots.get(filePath);
      if (before && before.read.skippedReason !== "missing") edits.push({ filePath, before, deleted: true });
    }
  }
  return edits;
}

/** Resolve parent aliases, but never follow a final-component symlink for feedback. */
function feedbackPath(filePath: string): string {
  let parent = path.dirname(filePath);
  const suffix = [path.basename(filePath)];
  for (;;) {
    try { return path.join(fs.realpathSync(parent), ...suffix); }
    catch {
      const next = path.dirname(parent);
      if (next === parent) return path.resolve(filePath);
      suffix.unshift(path.basename(parent));
      parent = next;
    }
  }
}

function readSnapshot(filePath: string): ReadUtf8Result {
  try {
    if (!fs.lstatSync(filePath).isFile()) return { skippedReason: "not-file" };
  } catch (error) {
    return { skippedReason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "read-error" };
  }
  return readUtf8IfSmall(filePath);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
