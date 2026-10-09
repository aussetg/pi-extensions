import type {
  PatchOperationIdentity, PatchOperationReceipt, PatchOperationRecord, PatchOperationResult,
} from "../patch-operation-contract.ts";
import { BRIDGE_TOOLS, boundedText } from "./protocol.ts";

const CHILD_TOOLS: readonly string[] = [...BRIDGE_TOOLS, "bash"];
const MAX_RECEIPT_RESULTS = 128;

export const PATCH_RECORD_TYPE = "rich-tools:patch-operation-v1";
/**
 * Result details key of a tool that ran other tools (codemode): the views of
 * its nested calls, which have no transcript result of their own. Written by
 * nested-tools.ts; Bash views carry receipts: `{toolName: "bash", receipts}`.
 */
export const NESTED_VIEWS_KEY = "piNestedViews";
export const MAX_RECEIPT_BYTES = 192 * 1024;
const MAX_FEEDBACK_BYTES = 32 * 1024;
export const MAX_INVOCATION_EVIDENCE_BYTES = 1024 * 1024;

export function recordKey(identity: PatchOperationIdentity): string {
  return `${identity.sessionGeneration}/${identity.operationId}`;
}

/** Only bounded, JSON-safe evidence crosses into session storage. Never raw input. */
export function buildPatchReceipt(
  operation: PatchOperationResult, identity: PatchOperationIdentity, startedAt: number,
  evidenceBudget: { bytes: number },
): PatchOperationReceipt {
  let abbreviated = false;
  const short = (value: string, maximum: number) => {
    const text = boundedText(value, maximum);
    abbreviated ||= text !== value;
    return text;
  };
  const receipt: PatchOperationReceipt = {
    ...identity, version: 1, startedAt, settledAt: Date.now(),
    mutation: {
      outcome: operation.mutation.outcome,
      explanation: operation.mutation.explanation && short(operation.mutation.explanation, 1024),
      results: operation.mutation.results.slice(0, MAX_RECEIPT_RESULTS).map(({ type, path, originalPath, status, output }) => ({
        // Edit failures carry multi-line planner messages; keep them readable.
        type, path: short(path, 512), status, ...(output ? { output: short(output, 2048) } : {}),
        ...(originalPath !== undefined ? { originalPath: short(originalPath, 512) } : {}),
      })),
    },
    formatting: { ...operation.feedback.formatting },
    diagnostics: { ...operation.feedback.diagnostics },
    interruptedBy: operation.interruptedBy,
    warnings: operation.warnings.slice(0, 16).map((warning) => short(warning, 512)),
  };
  for (const phase of [receipt.formatting, receipt.diagnostics]) {
    if (phase.explanation) phase.explanation = short(phase.explanation, 1024);
  }
  const unlisted = operation.mutation.results.length - MAX_RECEIPT_RESULTS;
  if (unlisted > 0) receipt.warnings.push(`${unlisted} more file results are not listed in this receipt.`);
  const evidence: Pick<PatchOperationReceipt, "preview" | "codeFeedback"> = {};
  if (operation.preview) {
    evidence.preview = {
      ...operation.preview,
      results: operation.preview.results.map((entry) => ({ ...entry, path: short(entry.path, 1024) })),
      omitted: operation.preview.omitted.slice(0, 256).map(({ path, reason }) => ({
        path: short(path, 512), reason: short(reason, 128),
      })),
    };
  }
  const feedback = operation.feedback.details?.piCodeFeedback;
  if (isObject(feedback)) {
    try {
      const text = JSON.stringify(feedback);
      if (Buffer.byteLength(text) <= MAX_FEEDBACK_BYTES) evidence.codeFeedback = JSON.parse(text);
      else abbreviated = true;
    } catch { abbreviated = true; }
  }
  const evidenceSize = Buffer.byteLength(JSON.stringify(evidence));
  if (evidenceSize <= evidenceBudget.bytes &&
    Buffer.byteLength(JSON.stringify({ ...receipt, ...evidence })) < MAX_RECEIPT_BYTES - 1024) {
    Object.assign(receipt, evidence);
    evidenceBudget.bytes -= evidenceSize;
  } else {
    receipt.warnings.push("Diff/feedback evidence omitted: receipt or invocation storage limit.");
  }
  if (abbreviated || operation.warnings.length > 16) receipt.warnings.push("Some receipt paths, text, or feedback were abbreviated.");
  // JSON escaping can double otherwise bounded path/output text. Retain every
  // operation's status, but reserve a hard envelope even for pathological names.
  if (Buffer.byteLength(JSON.stringify(receipt)) > MAX_RECEIPT_BYTES - 512) {
    delete receipt.preview;
    delete receipt.codeFeedback;
    receipt.mutation.results = receipt.mutation.results.map((entry) => ({
      ...entry, path: short(entry.path, 256), ...(entry.output ? { output: short(entry.output, 128) } : {}),
      ...(entry.originalPath !== undefined ? { originalPath: short(entry.originalPath, 128) } : {}),
    }));
    receipt.warnings.push("Receipt text/evidence reduced to fit its serialized storage limit.");
  }
  return receipt;
}

function isObject(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function identityValid(value: unknown): boolean {
  return isObject(value) && typeof value.operationId === "string" && typeof value.sessionGeneration === "string" &&
    typeof value.cwd === "string" && value.cwd.startsWith("/") && /^sha256:[a-f0-9]{64}$/.test(value.patchHash) &&
    isObject(value.origin) && value.origin.kind === "bash" && typeof value.origin.toolCallId === "string" &&
    (value.tool === undefined || CHILD_TOOLS.includes(value.tool));
}
function resultsValid(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 256 && value.every((entry) =>
    isObject(entry) && ["create_file", "update_file", "delete_file"].includes(entry.type) &&
    typeof entry.path === "string" && ["completed", "failed"].includes(entry.status) &&
    (entry.originalPath === undefined || typeof entry.originalPath === "string") &&
    (entry.output === undefined || typeof entry.output === "string") &&
    (entry.change === undefined || (isObject(entry.change) &&
      (["add", "delete"].includes(entry.change.type) ? typeof entry.change.content === "string"
        : entry.change.type === "update" && typeof entry.change.unifiedDiff === "string"))));
}
export function readPatchReceipt(value: unknown): PatchOperationReceipt | undefined {
  if (!isObject(value) || value.version !== 1 || !identityValid(value) ||
    !Number.isFinite(value.startedAt) || !Number.isFinite(value.settledAt) ||
    !Number.isFinite(new Date(value.settledAt).getTime()) ||
    !isObject(value.mutation) || !["applied", "partial", "rejected", "rolled-back", "unknown"].includes(value.mutation.outcome) ||
    !resultsValid(value.mutation.results) ||
    !isObject(value.formatting) || !["completed", "skipped", "failed"].includes(value.formatting.status) ||
    !isObject(value.diagnostics) || !["completed", "skipped", "failed", "pending"].includes(value.diagnostics.status) ||
    !Array.isArray(value.warnings) || !value.warnings.every((text: unknown) => typeof text === "string")) return;
  if (value.preview !== undefined && (!isObject(value.preview) || value.preview.basis !== "before-to-final" ||
    !resultsValid(value.preview.results) || !Array.isArray(value.preview.omitted) ||
    value.preview.omitted.length > 256 || !value.preview.omitted.every((entry: unknown) =>
      isObject(entry) && typeof entry.path === "string" && typeof entry.reason === "string"))) return;
  for (const field of [value.mutation, value.formatting, value.diagnostics]) {
    if (field.explanation !== undefined && typeof field.explanation !== "string") return;
  }
  if (value.codeFeedback !== undefined && !isObject(value.codeFeedback)) return;
  if (value.command !== undefined && (!isObject(value.command) ||
    !(Number.isSafeInteger(value.command.matched) && value.command.matched >= 0) ||
    (value.command.exitCode !== undefined && !Number.isSafeInteger(value.command.exitCode)))) return;
  if (value.interruptedBy !== undefined && !["abort", "deadline", "parent-exit", "shutdown"].includes(value.interruptedBy)) return;
  try { if (Buffer.byteLength(JSON.stringify(value)) > MAX_RECEIPT_BYTES) return; } catch { return; }
  return value as PatchOperationReceipt;
}
export function readPatchRecord(value: unknown): PatchOperationRecord | undefined {
  if (!isObject(value) || value.version !== 1) return;
  if (value.phase === "settled") {
    const receipt = readPatchReceipt(value.receipt);
    return receipt ? { version: 1, phase: "settled", receipt } : undefined;
  }
  if (value.phase === "started" && identityValid(value.identity) && Number.isFinite(value.startedAt)) {
    return value as PatchOperationRecord;
  }
}
export function patchReceipts(details: unknown): PatchOperationReceipt[] {
  if (!isObject(details) || !isObject(details.piPatchBridge) || details.piPatchBridge.version !== 1 ||
    !Array.isArray(details.piPatchBridge.receipts)) return [];
  return details.piPatchBridge.receipts.slice(0, 32).map(readPatchReceipt).filter((value): value is PatchOperationReceipt => !!value);
}
export function hasPatchChildren(details: unknown): boolean {
  return isObject(details) && isObject(details.piPatchBridge) && details.piPatchBridge.version === 1 &&
    (details.piPatchBridge.hasOperations === true || patchReceipts(details).length > 0);
}

/** Receipts of the Bash calls a tool ran (codemode), saved in that tool's result. */
export function nestedPatchReceipts(details: unknown): PatchOperationReceipt[] {
  const views = isObject(details) && isObject(details[NESTED_VIEWS_KEY]) ? details[NESTED_VIEWS_KEY].views : undefined;
  if (!Array.isArray(views)) return [];
  return views.flatMap((view) => isObject(view) && view.toolName === "bash" && Array.isArray(view.receipts)
    ? view.receipts.slice(0, 32).map(readPatchReceipt).filter((value): value is PatchOperationReceipt => !!value) : []);
}

/** Session-local projection. Rebuilt from the selected branch, never other branches or disk files. */
export class PatchHistory {
  private readonly records = new Map<string, PatchOperationRecord>();
  private readonly live = new Set<string>();
  private readonly delivered = new Set<string>();

  observe(record: PatchOperationRecord): void {
    const identity = record.phase === "started" ? record.identity : record.receipt;
    const key = recordKey(identity);
    if (record.phase === "settled" || this.records.get(key)?.phase !== "settled") this.records.set(key, record);
  }
  beginParent(id: string): void { this.live.add(id); }
  finishParent(id: string): void { this.live.delete(id); }
  deliver(receipts: PatchOperationReceipt[]): void {
    for (const receipt of receipts) this.delivered.add(recordKey(receipt));
  }
  restore(entries: readonly unknown[], visibleEntries: readonly unknown[] = entries): void {
    this.records.clear();
    this.live.clear();
    this.delivered.clear();
    for (const entry of entries) {
      if (!isObject(entry) || entry.type !== "custom" || entry.customType !== PATCH_RECORD_TYPE) continue;
      const record = readPatchRecord(entry.data);
      if (record) this.observe(record);
    }
    const visit = (message: unknown) => {
      if (!isObject(message) || message.role !== "toolResult") return;
      if (message.toolName === "bash") this.deliver(patchReceipts(message.details));
      this.deliver(nestedPatchReceipts(message.details));
    };
    for (const entry of visibleEntries) {
      if (!isObject(entry)) continue;
      if (entry.type === "message") visit(entry.message);
      if (entry.type === "compaction" && Array.isArray(entry.retainedTail)) entry.retainedTail.forEach(visit);
    }
  }
  /** Show only the latest independent record if no parent result presents it. */
  fallback(record: PatchOperationRecord): PatchOperationRecord | undefined {
    const identity = record.phase === "started" ? record.identity : record.receipt;
    const key = recordKey(identity);
    if (this.live.has(identity.origin.toolCallId) || this.delivered.has(key)) return;
    const latest = this.records.get(key);
    return latest?.phase === record.phase ? latest : undefined;
  }

  /** One fallback surface per parent, anchored at its first surviving record. */
  fallbackGroup(record: PatchOperationRecord): PatchOperationRecord[] | undefined {
    if (!this.fallback(record)) return;
    const identity = record.phase === "started" ? record.identity : record.receipt;
    const group = [...this.records.values()].filter((candidate) => {
      const other = candidate.phase === "started" ? candidate.identity : candidate.receipt;
      return other.sessionGeneration === identity.sessionGeneration &&
        other.origin.toolCallId === identity.origin.toolCallId && this.fallback(candidate);
    });
    const first = group[0];
    if (!first) return;
    const leader = first.phase === "started" ? first.identity : first.receipt;
    return recordKey(leader) === recordKey(identity) ? group : undefined;
  }
}
