import path from "node:path";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { PatchOperationReceipt, PatchOperationRecord } from "../patch-operation-contract.ts";
import type { ApplyPatchResultEntry } from "../types.ts";
import { renderApplyPatchCall, renderApplyPatchResult } from "../render.ts";
import { relativePathFromCwd } from "../util.ts";
import type { ShellContextLike, ThemeLike } from "../rich-tools/util.ts";
import { patchReceipts } from "./records.ts";

/** File contents and filenames must never become terminal commands. */
function safeText(value: string): string {
  return value.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (char) => {
    const code = char.charCodeAt(0);
    return code === 0x7f ? "␡" : code <= 0x1f ? String.fromCharCode(0x2400 + code) : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}
function label(value: string): string {
  return safeText(value).replaceAll("\n", "␤").replaceAll("\t", "␉");
}
function safeData(value: unknown): any {
  if (typeof value === "string") return safeText(value);
  if (Array.isArray(value)) return value.map(safeData);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, typeof item === "string" && /path$/i.test(key) ? label(item) : safeData(item),
    ]));
  }
  return value;
}

/** One feedback panel: latest diagnostics per file, cumulative formatter results. */
function feedbackFor(receipts: PatchOperationReceipt[]) {
  const edits = new Map<string, any>();
  const fallback = new Set<string>();
  for (const receipt of receipts) {
    // A newer edit invalidates older diagnostic locations, even if its own
    // feedback was omitted. Formatter history remains useful.
    for (const result of [...receipt.mutation.results, ...(receipt.preview?.results ?? [])]) {
      if (result.status !== "completed") continue;
      // Moves invalidate their source too, even when diff/feedback evidence
      // was omitted. Saved previews also cover older receipts without it.
      for (const file of [result.path, result.originalPath]) {
        if (file === undefined) continue;
        const previous = edits.get(path.resolve(receipt.cwd, file));
        if (previous) {
          delete previous.diagnostics;
          delete previous.workspaceDelta;
        }
      }
    }
    const feedback = receipt.codeFeedback;
    if (!feedback) continue;
    if (!Array.isArray(feedback.edits) || !feedback.edits.length) {
      if (typeof feedback.inlineText === "string") fallback.add(feedback.inlineText);
      continue;
    }
    for (const edit of feedback.edits) {
      if (!edit || typeof edit.filePath !== "string") continue;
      const filePath = path.resolve(receipt.cwd, edit.filePath);
      const previous = edits.get(filePath);
      const formatter = edit.formatter ?? previous?.formatter;
      edits.set(filePath, {
        ...edit, filePath,
        ...(formatter ? { formatter: {
          ...formatter,
          changed: !!(formatter.changed || previous?.formatter?.changed),
          errors: [...new Set([previous?.formatter?.errors, formatter.errors].flatMap((errors) =>
            Array.isArray(errors) ? errors.filter((error) => typeof error === "string") : []))],
        } } : {}),
      });
    }
  }
  return { edits: [...edits.values()], inlineText: [...fallback].join("\n") };
}

interface RunningPatch { operationId: string; cwd: string; progress: string; kind?: string }

function previewEntry(entry: ApplyPatchResultEntry): ApplyPatchResultEntry {
  if (entry.change?.type !== "update") return entry;
  const diff = entry.change.unifiedDiff;
  const hunks = diff.indexOf("\n@@");
  if (hunks < 0) return entry;
  // Capture uses neutral before/after labels, not a filesystem rename.
  // Only rewrite the header; never touch deleted/added source lines.
  const header = diff.slice(0, hunks)
    .replace(/^--- before[^\n]*$/m, "--- file")
    .replace(/^\+\+\+ after[^\n]*$/m, "+++ file");
  return { ...entry, change: { type: "update", unifiedDiff: header + diff.slice(hunks) } };
}

/**
 * A display-only native patch view, not a synthetic tool invocation.
 * Keep each saved diff intact: receipts do not prove that successive patches
 * share a complete before/after state, so do not invent a combined net diff.
 */
function patchView(
  receipts: PatchOperationReceipt[], unfinished: PatchOperationRecord[], running: RunningPatch[],
  expanded: boolean, theme: ThemeLike, context?: ShellContextLike,
): Component {
  const cwd = context?.cwd ?? receipts[0]?.cwd;
  const displayPath = (file: string, origin: string) => {
    const absolute = path.resolve(origin, file);
    return label(relativePathFromCwd(absolute, cwd) ?? absolute);
  };
  const results: ApplyPatchResultEntry[] = [];
  const notices = new Set<string>();
  const audits: string[] = [];
  for (const receipt of receipts) {
    const safe = safeData(receipt) as PatchOperationReceipt;
    const failed = safe.mutation.results.filter((entry) => entry.status === "failed");
    const observed = safe.preview?.results.map(previewEntry) ?? safe.mutation.results.filter((entry) => entry.status === "completed");
    results.push(...observed.map((entry) => ({ ...entry, path: displayPath(entry.path, receipt.cwd) })),
      ...failed.map((entry) => ({ ...entry, path: displayPath(entry.path, receipt.cwd) })));
    const explanation = safe.mutation.explanation;
    if (explanation && !failed.some((entry) => entry.output === explanation)) notices.add(explanation);
    if (safe.mutation.outcome === "unknown") notices.add("Patch outcome unknown; files may have changed.");
    if (safe.mutation.outcome === "rolled-back" && !explanation) notices.add("Patch rolled back.");
    if (safe.interruptedBy) notices.add(`Patch interrupted by ${safe.interruptedBy}; mutation ${safe.mutation.outcome}.`);
    const formatErrors = Array.isArray(safe.codeFeedback?.edits) &&
      safe.codeFeedback.edits.some((edit: any) => Array.isArray(edit?.formatter?.errors) && edit.formatter.errors.length);
    for (const phase of ["formatting", "diagnostics"] as const) {
      const status = safe[phase];
      if ((status.status === "failed" && !(phase === "formatting" && formatErrors)) || status.status === "pending") {
        notices.add(`${phase} ${status.status}${status.explanation ? `: ${status.explanation}` : ""}`);
      }
    }
    for (const warning of safe.warnings) {
      // Phase errors already have a native feedback panel or the notice above.
      if (/^Warning: patch (formatting|diagnostics) feedback failed:/.test(warning)) continue;
      if (warning !== explanation) notices.add(warning);
    }
    if (safe.preview) {
      for (const entry of safe.preview.omitted) {
        notices.add(`Preview omitted: ${displayPath(entry.path, receipt.cwd)} — ${entry.reason}`);
      }
    } else if (!["rejected", "rolled-back"].includes(safe.mutation.outcome)) {
      notices.add("Saved diff unavailable for some patch operations.");
    }
    if (expanded) {
      audits.push(
        `${label(safe.operationId)} · ${safe.mutation.outcome} · formatting ${safe.formatting.status} · diagnostics ${safe.diagnostics.status}`,
        `${label(receipt.cwd)} · ${new Date(safe.settledAt).toISOString()} · ${safe.patchHash}`,
        ...(["formatting", "diagnostics"] as const).flatMap((phase) =>
          safe[phase].status === "skipped" && safe[phase].explanation ? [`${phase}: ${safe[phase].explanation}`] : []),
      );
    }
  }
  for (const record of unfinished) {
    if (record.phase !== "started") continue;
    notices.add("Patch outcome unknown: started without a saved terminal receipt. Files may have changed; inspect before retrying.");
    if (expanded) audits.push(`${label(record.identity.operationId)} · ${label(record.identity.cwd)} · ${record.identity.patchHash}`);
  }
  const feedback = safeData(feedbackFor(receipts));
  const isError = unfinished.length > 0 || receipts.some((receipt) => receipt.mutation.outcome !== "applied" ||
    receipt.formatting.status === "failed" || receipt.diagnostics.status === "failed");
  const kinds = new Set([...receipts.map((receipt) => receipt.kind ?? "patch"),
    ...unfinished.flatMap((record) => record.phase === "started" ? [record.identity.kind ?? "patch"] : []),
    ...running.map((item) => item.kind === "edit" ? "edit" : "patch")]);
  const title = kinds.has("edit") ? kinds.has("patch") ? "apply_patch + apply_edit" : "apply_edit" : "apply_patch";
  const viewContext = { ...context, cwd, isError, isPartial: running.length > 0, viaBash: true, title, lastComponent: undefined };
  const args = { operations: results.map(({ type, path }) => ({ type, path })) };
  const result = { content: [], details: {
    stage: "done", fuzz: 0, results, warnings: [...notices], piCodeFeedback: feedback,
  } };
  const header = renderApplyPatchCall(args, theme, viewContext);
  const body = receipts.length || unfinished.length
    ? renderApplyPatchResult(result, { expanded, isPartial: false }, theme, viewContext) : undefined;
  const progress = [...new Set(running.map((item) =>
    expanded ? `${label(item.operationId)} · ${label(item.cwd)} · ${label(item.progress)}` : label(item.progress)))];
  const background = theme.bg ? (text: string) =>
    theme.bg!(running.length ? "toolPendingBg" : isError ? "toolErrorBg" : "toolSuccessBg", text) : undefined;
  return {
    render(width) {
      // Native diff folding remains responsible for compact/expanded rendering.
      // Do not impose an extra per-receipt crop that can hide errors or feedback.
      return [
        ...header.render(width),
        ...(body?.render(width) ?? []),
        ...(progress.length ? new Text(theme.fg("warning", progress.join("\n")), 1, 0, background).render(width) : []),
        ...(expanded && audits.length ? new Text(theme.fg("dim",
          `Saved per-operation before → final evidence\n${audits.join("\n")}`), 1, 1, background).render(width) : []),
      ].map((line) => truncateToWidth(line, Math.max(1, width), ""));
    },
    invalidate() { header.invalidate(); body?.invalidate(); },
  };
}

export function renderPatchChildren(
  details: unknown, expanded: boolean, theme: ThemeLike, context?: ShellContextLike,
): Component {
  const bridge = (details as { piPatchBridge?: { running?: unknown } })?.piPatchBridge;
  const running = context?.isPartial && Array.isArray(bridge?.running) ? bridge.running.slice(0, 4).filter(
    (item): item is RunningPatch => item && typeof item.operationId === "string" &&
      typeof item.cwd === "string" && typeof item.progress === "string",
  ) : [];
  return patchView(patchReceipts(details), [], running, expanded, theme, context);
}

export function renderPatchRecords(records: PatchOperationRecord[], expanded: boolean, theme: ThemeLike): Component {
  return patchView(records.flatMap((record) => record.phase === "settled" ? [record.receipt] : []),
    records.filter((record) => record.phase === "started"), [], expanded, theme);
}

/** Independent fallback when the originating Bash result is unavailable. */
export function renderPatchRecord(record: PatchOperationRecord, expanded: boolean, theme: ThemeLike): Component {
  return renderPatchRecords([record], expanded, theme);
}
