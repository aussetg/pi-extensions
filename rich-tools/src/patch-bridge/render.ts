import path from "node:path";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { PatchOperationReceipt, PatchOperationRecord } from "../patch-operation-contract.ts";
import type { ApplyPatchResultEntry } from "../types.ts";
import { renderApplyPatchCall, renderApplyPatchResult } from "../render.ts";
import { relativePathFromCwd } from "../util.ts";
import type { ShellContextLike, ThemeLike } from "../rich-tools/util.ts";
import { patchReceipts } from "./records.ts";
import { BRIDGE_TOOLS } from "./protocol.ts";

/** Header names, in display order; "bash" is a command that declared its files. */
const TITLES: ReadonlyArray<[string, string]> = [...BRIDGE_TOOLS.map((tool): [string, string] => [tool, tool]), ["bash", "files"]];
const MAX_OMISSION_LINES = 8;

/** The command's own outcome for a declared-files receipt, or nothing. */
function commandStatus(receipt: PatchOperationReceipt): string | undefined {
  if (receipt.tool !== "bash") return;
  if (receipt.interruptedBy === "deadline") return "timed out";
  if (receipt.interruptedBy === "abort") return "aborted";
  const code = receipt.command?.exitCode;
  return code === undefined || code === 0 ? undefined : `exit ${code}`;
}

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

interface RunningPatch { operationId: string; cwd: string; progress: string; tool?: string }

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
  // Identical failures across requests collapse into one line with a count.
  const failures = new Map<string, { entry: ApplyPatchResultEntry; count: number }>();
  const notices = new Set<string>();
  const omissions: Array<{ path: string; reason: string }> = [];
  const audits: string[] = [];
  const commands = new Set<string>();
  let unchanged: number | undefined;
  // A declared-files receipt is the net before → final of its paths, taken
  // before any child of the same call ran: it replaces their diffs there.
  const declared = new Set(receipts.filter((receipt) => receipt.tool === "bash").flatMap((receipt) => {
    const safe = safeData(receipt) as PatchOperationReceipt;
    return [...safe.mutation.results, ...safe.preview?.results ?? [], ...safe.preview?.omitted ?? []]
      .map((entry) => path.resolve(receipt.cwd, entry.path));
  }));
  for (const receipt of receipts) {
    const safe = safeData(receipt) as PatchOperationReceipt;
    const failed = safe.mutation.results.filter((entry) => entry.status === "failed");
    const observed = (safe.preview?.results.map(previewEntry) ?? safe.mutation.results.filter((entry) => entry.status === "completed"))
      .filter((entry) => safe.tool === "bash" || !declared.has(path.resolve(receipt.cwd, entry.path)));
    results.push(...observed.map((entry) => ({ ...entry, path: displayPath(entry.path, receipt.cwd) })));
    for (const entry of failed) {
      // apply_edit is all-or-nothing: "Not written: …" only restates another file's failure.
      if (entry.output?.startsWith("Not written: ")) continue;
      const output = expanded ? entry.output : entry.output?.split("\n")[0];
      const shown = { ...entry, path: displayPath(entry.path, receipt.cwd), output };
      const key = `${shown.type}\0${shown.path}\0${output}`;
      const seen = failures.get(key);
      if (seen) seen.count++;
      else failures.set(key, { entry: shown, count: 1 });
    }
    const explanation = safe.mutation.explanation;
    const restated = failed.some((entry) => entry.output === explanation) ||
      (!expanded && /failed validation; no files were written\.$/.test(explanation ?? ""));
    if (explanation && !restated) notices.add(explanation);
    const command = commandStatus(safe);
    if (command) commands.add(command);
    if (safe.tool === "bash") {
      // The header states the command's outcome; the explanation names any gaps.
      if (safe.mutation.outcome === "unknown" && !explanation) notices.add("Some declared files could not be compared; they may have changed.");
      if (!safe.mutation.results.length && !safe.preview?.omitted.length) unchanged = (unchanged ?? 0) + (safe.command?.matched ?? 0);
    } else {
      if (safe.mutation.outcome === "unknown") notices.add("Patch outcome unknown; files may have changed.");
      if (safe.mutation.outcome === "rolled-back" && !explanation) notices.add("Patch rolled back.");
      if (safe.interruptedBy) notices.add(`Patch interrupted by ${safe.interruptedBy}; mutation ${safe.mutation.outcome}.`);
    }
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
        omissions.push({ path: displayPath(entry.path, receipt.cwd), reason: entry.reason });
      }
    } else if (!["rejected", "rolled-back"].includes(safe.mutation.outcome)) {
      notices.add("Saved diff unavailable for some patch operations.");
    }
    if (expanded) {
      audits.push(
        `${label(safe.operationId)} · ${safe.mutation.outcome} · formatting ${safe.formatting.status} · diagnostics ${safe.diagnostics.status}`,
        ...(safe.command ? [`command ${command ?? "exit 0"} · ${safe.command.matched} declared files compared`] : []),
        `${label(receipt.cwd)} · ${new Date(safe.settledAt).toISOString()} · ${safe.patchHash}`,
        ...(["formatting", "diagnostics"] as const).flatMap((phase) =>
          safe[phase].status === "skipped" && safe[phase].explanation ? [`${phase}: ${safe[phase].explanation}`] : []),
      );
    }
  }
  for (const record of unfinished) {
    if (record.phase !== "started") continue;
    notices.add(`${record.identity.tool === "bash" ? "Command" : "Patch"} outcome unknown: started without a saved terminal receipt. ` +
      "Files may have changed; inspect before retrying.");
    if (expanded) audits.push(`${label(record.identity.operationId)} · ${label(record.identity.cwd)} · ${record.identity.patchHash}`);
  }
  for (const { entry, count } of failures.values()) {
    results.push(count > 1 ? { ...entry, output: `${count}× ${entry.output ?? "failed"}` } : entry);
  }
  const feedback = safeData(feedbackFor(receipts));
  // One background for the whole view, diff included, stating whether the
  // writes landed: red when a child did not fully apply, declared files could
  // not be compared, or an operation never settled. A failed command keeps its
  // red exit status in the header and its own Bash box; the files it wrote are
  // still a success. Formatting and diagnostics never change the background.
  const landed = results.some((entry) => entry.status === "completed");
  const children = receipts.filter((receipt) => receipt.tool !== "bash");
  const failedRequests = children.filter((receipt) => receipt.mutation.outcome !== "applied").length + unfinished.length;
  const isError = failedRequests > 0 || receipts.some((receipt) => receipt.mutation.outcome !== "applied");
  const requests = children.length + unfinished.length;
  const tally = failedRequests === 0 ? undefined
    : requests > 1 ? theme.fg("error", `· ${failedRequests} of ${requests} not applied`)
      : landed ? theme.fg("error", "· partially applied") : undefined;
  const status = [tally, ...[...commands].map((text) => theme.fg("error", `· ${text}`))].filter(Boolean).join(" ") || undefined;
  const tools = new Set<string>([...receipts.map((receipt) => receipt.tool ?? "apply_patch"),
    ...unfinished.flatMap((record) => record.phase === "started" ? [record.identity.tool ?? "apply_patch"] : []),
    ...running.map((item) => item.tool ?? "apply_patch")]);
  const title = TITLES.filter(([tool]) => tools.has(tool)).map(([, name]) => name).join(" + ") || "apply_patch";
  if (expanded || omissions.length <= MAX_OMISSION_LINES) {
    for (const { path: file, reason } of omissions) notices.add(`Preview omitted: ${file} — ${reason}`);
  } else {
    // Per-file reasons may carry sizes and hashes; group by their kind.
    const kinds = new Map<string, number>();
    for (const { reason } of omissions) {
      const kind = reason.split(" · ")[0]!;
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    for (const [kind, count] of kinds) notices.add(`Preview omitted for ${count} files: ${kind} (expand for paths)`);
  }
  const viewContext = { ...context, cwd, isError, isPartial: running.length > 0, viaBash: true, title, status, lastComponent: undefined };
  const args = { operations: results.map(({ type, path }) => ({ type, path })) };
  const quiet = !results.length && unchanged !== undefined;
  const result = { content: quiet ? [{ type: "text", text: `No declared file changed (${unchanged} compared).` }] : [], details: {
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
      // The block above already ends on a blank row; progress and audits each
      // drop their top padding when something padded precedes them.
      const progressLines = progress.length
        ? new Text(theme.fg("warning", progress.join("\n")), 1, 1, background).render(width).slice(1) : [];
      const auditLines = expanded && audits.length ? new Text(theme.fg("dim",
        `Saved per-operation before → final evidence\n${audits.join("\n")}`), 1, 1, background).render(width)
        .slice(progressLines.length ? 1 : 0) : [];
      return [
        ...header.render(width),
        ...(body?.render(width) ?? []),
        ...progressLines,
        ...auditLines,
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
