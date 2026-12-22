import { createHash } from "node:crypto";
import * as path from "node:path";
import type { FormatService } from "./format/service.ts";
import { readUtf8IfSmall } from "./fs.ts";
import type { LanguageServerConfiguration } from "./lsp/server-config.ts";
import type { LspService } from "./lsp/service.ts";
import { RUST_MODES, type CompletedEdit, type DelayedDiagnosticFeedback, type FeedbackConfig, type PendingEdit, type RustMode, type TrackedToolName } from "./types.ts";

export interface FileMutationToken {
  filePath: string;
  generation: number;
}

interface ActiveDelayedDiagnosticRequest {
  generation: number;
  controller: AbortController;
}

const MAX_TRACKED_FILE_MUTATIONS = 1_000;
// Each re-check holds a diagnostic refresh slot that inline feedback shares.
const MAX_DELAYED_RECHECKS = 8;

export interface CodeFeedbackRuntime {
  config: FeedbackConfig;
  projectRoot: string;
  turnIndex: number;
  writeIndex: number;
  lspRestartCount: number;
  lastLspRestartAt?: number;
  lastReloadReason?: string;
  lastError?: string;
  projectTrusted: boolean;
  trustedEnvironmentRoots: string[];
  pendingEdits: Map<string, PendingEdit>;
  completedEdits: CompletedEdit[];
  delayedFeedback: DelayedDiagnosticFeedback[];
  fileMutationCounter: number;
  fileMutationGenerations: Map<string, number>;
  delayedDiagnosticRequests: Map<string, ActiveDelayedDiagnosticRequest>;
  /** Delayed checks overtaken by a later edit, re-run at the next injection point. */
  delayedRechecks: Map<string, () => void>;
}

export function createRuntime(config: FeedbackConfig): CodeFeedbackRuntime {
  return {
    config,
    projectRoot: process.cwd(),
    turnIndex: 0,
    writeIndex: 0,
    lspRestartCount: 0,
    projectTrusted: true,
    trustedEnvironmentRoots: [],
    pendingEdits: new Map(),
    completedEdits: [],
    delayedFeedback: [],
    fileMutationCounter: 0,
    fileMutationGenerations: new Map(),
    delayedDiagnosticRequests: new Map(),
    delayedRechecks: new Map(),
  };
}

export function setProjectRoot(runtime: CodeFeedbackRuntime, cwd: string): void {
  const projectRoot = path.resolve(cwd);
  if (projectRoot !== runtime.projectRoot) {
    cancelDelayedDiagnostics(runtime);
    runtime.fileMutationGenerations.clear();
  }
  runtime.projectRoot = projectRoot;
}

export function setProjectTrust(runtime: CodeFeedbackRuntime, ctx: { isProjectTrusted(): boolean }): void {
  const trusted = ctx.isProjectTrusted();
  if (runtime.projectTrusted && !trusted) cancelDelayedDiagnostics(runtime);
  runtime.projectTrusted = trusted;
}

export function configureFeedbackServices(
  runtime: CodeFeedbackRuntime,
  lspService: LspService,
  formatService: FormatService,
  serverConfiguration?: LanguageServerConfiguration,
): void {
  lspService.configure({
    projectRoot: runtime.projectRoot,
    trustedEnvironmentRoots: runtime.trustedEnvironmentRoots,
    idleTimeoutMs: runtime.config.lsp.idleTimeoutMs,
    maxActiveClients: runtime.config.lsp.maxActiveClients,
    initializationConcurrency: runtime.config.lsp.initializationConcurrency,
    diagnosticRefreshConcurrency: runtime.config.lsp.diagnosticRefreshConcurrency,
    serverConfiguration,
  });
  formatService.configure({
    projectRoot: runtime.projectRoot,
    trustedEnvironmentRoots: runtime.trustedEnvironmentRoots,
  });
}

export function beginTurn(runtime: CodeFeedbackRuntime): void {
  runtime.turnIndex += 1;
  runtime.writeIndex = 0;
  runtime.pendingEdits.clear();
}

export function nextWriteIndex(runtime: CodeFeedbackRuntime): number {
  runtime.writeIndex += 1;
  return runtime.writeIndex;
}

export function takePendingEdit(
  runtime: CodeFeedbackRuntime,
  id: string,
): PendingEdit | undefined {
  const edit = runtime.pendingEdits.get(id);
  if (!edit) return undefined;
  runtime.pendingEdits.delete(id);
  return edit;
}

export function discardPendingEditsForToolCall(
  runtime: CodeFeedbackRuntime,
  toolCallId: string,
  toolName: TrackedToolName,
): PendingEdit[] {
  const prefix = `${toolCallId}:`;
  const discarded: PendingEdit[] = [];
  for (const [id, edit] of [...runtime.pendingEdits.entries()]) {
    if (edit.toolName !== toolName) continue;
    if (id !== toolCallId && !id.startsWith(prefix)) continue;
    runtime.pendingEdits.delete(id);
    discarded.push(edit);
  }

  return discarded;
}

export function recordCompletedEdit(runtime: CodeFeedbackRuntime, edit: CompletedEdit): void {
  runtime.completedEdits.push(edit);
  if (runtime.completedEdits.length > 50) {
    runtime.completedEdits.splice(0, runtime.completedEdits.length - 50);
  }
}

export function hasPendingEditForFile(runtime: CodeFeedbackRuntime, filePath: string): boolean {
  const resolved = path.resolve(filePath);
  for (const edit of runtime.pendingEdits.values()) {
    if (path.resolve(edit.filePath) === resolved) return true;
    if (edit.originalPath && path.resolve(edit.originalPath) === resolved) return true;
  }
  return false;
}

export function recordFileMutation(runtime: CodeFeedbackRuntime, filePath: string): FileMutationToken {
  const resolved = path.resolve(filePath);
  runtime.fileMutationCounter += 1;
  const generation = runtime.fileMutationCounter;
  runtime.fileMutationGenerations.delete(resolved);
  runtime.fileMutationGenerations.set(resolved, generation);
  while (runtime.fileMutationGenerations.size > MAX_TRACKED_FILE_MUTATIONS) {
    const oldest = runtime.fileMutationGenerations.keys().next().value;
    if (oldest === undefined) break;
    runtime.fileMutationGenerations.delete(oldest);
  }

  const active = runtime.delayedDiagnosticRequests.get(resolved);
  if (active) {
    runtime.delayedDiagnosticRequests.delete(resolved);
    active.controller.abort();
  }
  if (runtime.delayedFeedback.length > 0) {
    runtime.delayedFeedback = runtime.delayedFeedback.filter((feedback) => path.resolve(feedback.filePath) !== resolved);
  }

  return { filePath: resolved, generation };
}

export function isFileMutationCurrent(runtime: CodeFeedbackRuntime, token: FileMutationToken): boolean {
  const resolved = path.resolve(token.filePath);
  return (runtime.fileMutationGenerations.get(resolved) ?? 0) === token.generation;
}

export function startDelayedDiagnosticRequest(
  runtime: CodeFeedbackRuntime,
  token: FileMutationToken,
): AbortController | undefined {
  if (!isFileMutationCurrent(runtime, token)) return undefined;

  const resolved = path.resolve(token.filePath);
  const existing = runtime.delayedDiagnosticRequests.get(resolved);
  if (existing) existing.controller.abort();

  const controller = new AbortController();
  runtime.delayedDiagnosticRequests.set(resolved, {
    generation: token.generation,
    controller,
  });
  return controller;
}

export function finishDelayedDiagnosticRequest(
  runtime: CodeFeedbackRuntime,
  token: FileMutationToken,
  controller: AbortController,
): void {
  const resolved = path.resolve(token.filePath);
  const active = runtime.delayedDiagnosticRequests.get(resolved);
  if (active?.generation === token.generation && active.controller === controller) {
    runtime.delayedDiagnosticRequests.delete(resolved);
  }
}

export function contentHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("base64url");
}

export function fileContentMatchesHash(filePath: string, expectedHash: string): boolean {
  const content = readUtf8IfSmall(path.resolve(filePath)).content;
  return content !== undefined && contentHash(content) === expectedHash;
}

export function enqueueDelayedFeedback(runtime: CodeFeedbackRuntime, feedback: DelayedDiagnosticFeedback): boolean {
  if (!isDelayedFeedbackCurrent(runtime, feedback)) return false;

  const existingIndex = runtime.delayedFeedback.findIndex((candidate) => candidate.id === feedback.id);
  if (existingIndex >= 0) {
    runtime.delayedFeedback.splice(existingIndex, 1, feedback);
  } else {
    runtime.delayedFeedback.push(feedback);
  }

  if (runtime.delayedFeedback.length > 20) {
    runtime.delayedFeedback.splice(0, runtime.delayedFeedback.length - 20);
  }
  return true;
}

/**
 * Take feedback that still describes the workspace as it is now. Findings
 * computed before a later edit are checked again instead: that edit may have
 * fixed them or changed their cause. Call only at injection points, when every
 * finished tool has synchronized its writes with the language servers.
 */
export function consumeDelayedFeedback(runtime: CodeFeedbackRuntime, limit = 3): DelayedDiagnosticFeedback[] {
  const current: DelayedDiagnosticFeedback[] = [];
  const kept: DelayedDiagnosticFeedback[] = [];
  for (const feedback of runtime.delayedFeedback) {
    if (!isDelayedEditCurrent(runtime, feedback)) continue;
    if (feedback.workspaceGeneration !== runtime.fileMutationCounter) {
      if (feedback.recheck) requestDelayedRecheck(runtime, feedback.editId, feedback.recheck);
      continue;
    }
    if (!delayedFeedbackFilesUnchanged(feedback)) continue;
    if (current.length < limit) current.push(feedback);
    else kept.push(feedback);
  }
  runtime.delayedFeedback = kept;

  const rechecks = [...runtime.delayedRechecks.values()];
  runtime.delayedRechecks.clear();
  for (const recheck of rechecks) recheck();
  return current;
}

export function requestDelayedRecheck(runtime: CodeFeedbackRuntime, editId: string, recheck: () => void): void {
  runtime.delayedRechecks.delete(editId);
  runtime.delayedRechecks.set(editId, recheck);
  while (runtime.delayedRechecks.size > MAX_DELAYED_RECHECKS) {
    const oldest = runtime.delayedRechecks.keys().next().value;
    if (oldest === undefined) break;
    runtime.delayedRechecks.delete(oldest);
  }
}

export function cancelDelayedDiagnostics(runtime: CodeFeedbackRuntime): void {
  for (const active of runtime.delayedDiagnosticRequests.values()) active.controller.abort();
  runtime.delayedDiagnosticRequests.clear();
  runtime.delayedRechecks.clear();
  runtime.delayedFeedback = [];
}

export async function switchLsp(runtime: CodeFeedbackRuntime, service: LspService, enabled: boolean): Promise<string> {
  if (enabled && !runtime.config.enabled) throw new Error("code-feedback is disabled for this session; LSP feedback cannot be enabled.");
  runtime.config.lsp.enabled = enabled;
  if (!enabled) {
    cancelDelayedDiagnostics(runtime);
    await service.shutdownAll();
  }
  return `LSP feedback ${enabled ? "enabled" : "disabled"} for this session. Formatting is unchanged.`;
}

export async function switchRustMode(runtime: CodeFeedbackRuntime, service: LspService, requested?: unknown): Promise<string> {
  const current = service.getStatus().rustMode;
  const mode = requested === undefined ? current : RUST_MODES.find((candidate) => candidate === requested);
  if (!mode) throw new Error("Rust mode must be full, native or off.");
  if (mode !== current) {
    await service.setRustMode(mode);
    // Invalidate only Rust mutation tokens. Queued rechecks also verify these
    // tokens before starting, even if the mode is switched back immediately.
    for (const file of runtime.fileMutationGenerations.keys()) {
      if (path.extname(file).toLowerCase() !== ".rs") continue;
      runtime.fileMutationGenerations.delete(file);
      runtime.delayedDiagnosticRequests.get(file)?.controller.abort();
      runtime.delayedDiagnosticRequests.delete(file);
    }
    runtime.delayedFeedback = runtime.delayedFeedback.filter((item) => path.extname(item.filePath).toLowerCase() !== ".rs");
  }
  const descriptions: Record<RustMode, string> = {
    full: "Configured Rust route (built-in: build scripts, proc macros and Clippy).",
    native: "Native diagnostics and navigation. Cargo metadata and indexing may still run.",
    off: "The rust route will not start.",
  };
  const previous = mode === current ? "" : ` (was ${current})`;
  return `Rust LSP: ${mode}${previous}. ${descriptions[mode]}${runtime.config.lsp.enabled ? "" : " LSP is disabled for this session."}`;
}

export function restartLsp(runtime: CodeFeedbackRuntime, reason: string): void {
  cancelDelayedDiagnostics(runtime);
  runtime.lspRestartCount += 1;
  runtime.lastLspRestartAt = Date.now();
  runtime.lastReloadReason = reason;
}

export function addTrustedEnvironmentRoot(runtime: CodeFeedbackRuntime, root: string): boolean {
  const resolved = path.resolve(root);
  if (runtime.trustedEnvironmentRoots.some((existing) => path.resolve(existing) === resolved)) return false;
  runtime.trustedEnvironmentRoots.push(resolved);
  runtime.trustedEnvironmentRoots.sort((left, right) => left.localeCompare(right));
  return true;
}

export function removeTrustedEnvironmentRoot(runtime: CodeFeedbackRuntime, root: string): boolean {
  const resolved = path.resolve(root);
  const before = runtime.trustedEnvironmentRoots.length;
  runtime.trustedEnvironmentRoots = runtime.trustedEnvironmentRoots.filter((existing) => path.resolve(existing) !== resolved);
  return runtime.trustedEnvironmentRoots.length !== before;
}

export function clearTrustedEnvironmentRoots(runtime: CodeFeedbackRuntime): number {
  const count = runtime.trustedEnvironmentRoots.length;
  runtime.trustedEnvironmentRoots = [];
  return count;
}

function isDelayedFeedbackCurrent(runtime: CodeFeedbackRuntime, feedback: DelayedDiagnosticFeedback): boolean {
  return isDelayedEditCurrent(runtime, feedback) && feedback.workspaceGeneration === runtime.fileMutationCounter &&
    delayedFeedbackFilesUnchanged(feedback);
}

/** No later tracked edit of the feedback's own file has superseded it. */
function isDelayedEditCurrent(runtime: CodeFeedbackRuntime, feedback: DelayedDiagnosticFeedback): boolean {
  return (runtime.fileMutationGenerations.get(path.resolve(feedback.filePath)) ?? 0) === feedback.mutationGeneration;
}

/** Untracked writes, such as a script or an editor, have not changed the files it shows. */
function delayedFeedbackFilesUnchanged(feedback: DelayedDiagnosticFeedback): boolean {
  return fileContentMatchesHash(feedback.filePath, feedback.contentHash) &&
    (feedback.validationContentHashes ?? []).every((entry) => fileContentMatchesHash(entry.filePath, entry.contentHash));
}

