import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
  ApplyPatchFileChange,
  ApplyPatchOperation,
  ApplyPatchOpType,
  ApplyPatchResultEntry,
} from "./types.ts";
import { applyPatchCreateBody, applyPatchUpdateWithRecovery } from "./apply-body.ts";
import type { FuzzyMatchKind } from "./context-match.ts";
import { generateDiffFromReplacements } from "./diff-generate.ts";
import { generateDiffString, planEdits, successText, type EditEntry } from "./edit-plan.ts";
import { unifiedPatchFromNumberedDiff } from "./unified-diff.ts";
import type { PatchMutationResult } from "./patch-operation-contract.ts";
import {
  detectLineEnding,
  DiffError,
  isNotFoundError,
  normalizeLineEndings,
  restoreLineEndings,
  shortenPathForDisplay,
  stripBom,
  toFsPath,
  validatePatchPath,
} from "./util.ts";

let tempCounter = 0;
const MAX_PERSISTED_CHANGE_BYTES = 1_000_000;

type FileMutationQueue = <T>(
  filePath: string,
  fn: () => Promise<T>,
) => Promise<T>;

let piFileMutationQueue: FileMutationQueue | null | undefined;
const localMutationQueues = new Map<string, Promise<void>>();

async function getFileMutationQueue(): Promise<FileMutationQueue> {
  if (piFileMutationQueue !== undefined) {
    return piFileMutationQueue ?? localWithFileMutationQueue;
  }

  try {
    const mod = (await import("@earendil-works/pi-coding-agent")) as {
      withFileMutationQueue?: FileMutationQueue;
    };
    piFileMutationQueue =
      typeof mod.withFileMutationQueue === "function"
        ? mod.withFileMutationQueue
        : null;
  } catch {
    piFileMutationQueue = null;
  }

  return piFileMutationQueue ?? localWithFileMutationQueue;
}

async function localWithFileMutationQueue<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = localMutationQueues.get(filePath) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.then(() => next);
  localMutationQueues.set(filePath, queued);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (localMutationQueues.get(filePath) === queued) {
      localMutationQueues.delete(filePath);
    }
  }
}

/**
 * Existing files use Pi's realpath identity. For new files, resolve the
 * nearest existing ancestor so parent-directory aliases share a patch queue.
 * This is coordination, not protection against concurrent symlink swaps.
 */
export async function mutationQueueKey(filePath: string): Promise<string> {
  const suffix: string[] = [];
  let current = path.resolve(filePath);
  for (;;) {
    try {
      return path.join(await fs.realpath(current), ...suffix);
    } catch (error) {
      if (!isNotFoundError(error) && (error as NodeJS.ErrnoException)?.code !== "ENOTDIR") {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Aborted");
}

/** Stop waiting without allowing an abandoned queue callback to mutate later. */
function waitForMutationQueue<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("Aborted"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function nextSiblingTempPath(abs: string, tag: string): string {
  const dir = path.dirname(abs);
  const base = path.basename(abs);
  tempCounter += 1;
  return path.join(
    dir,
    `.${base}.apply-patch-${process.pid}-${Date.now()}-${tempCounter}-${Math.random().toString(16).slice(2)}.${tag}`,
  );
}

function chmodMode(mode: number | undefined): number | undefined {
  return typeof mode === "number" ? mode & 0o7777 : undefined;
}

async function unlinkIfExists(abs: string): Promise<void> {
  try {
    await fs.unlink(abs);
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
  }
}

async function rmdirIfExists(abs: string): Promise<void> {
  try {
    await fs.rmdir(abs);
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
  }
}

function isAlreadyExistsError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "EEXIST"
  );
}

async function lstatIfExists(abs: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(abs);
  } catch (err) {
    if (isNotFoundError(err)) return undefined;
    throw err;
  }
}

async function reserveSiblingPath(abs: string, tag: string): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = nextSiblingTempPath(abs, tag);
    try {
      const handle = await fs.open(candidate, "wx");
      await handle.close();
      return candidate;
    } catch (err) {
      if (!isAlreadyExistsError(err)) throw err;
    }
  }

  throw new DiffError(`Could not reserve temporary path near '${abs}'`);
}

async function writeTempSibling(
  abs: string,
  content: string,
  mode?: number,
): Promise<string> {
  const tmp = nextSiblingTempPath(abs, "tmp");
  try {
    await fs.writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
    const nextMode = chmodMode(mode);
    if (typeof nextMode === "number") await fs.chmod(tmp, nextMode);
    return tmp;
  } catch (err) {
    await unlinkIfExists(tmp).catch(() => {});
    throw err;
  }
}

async function installCreatedFile(
  abs: string,
  content: string,
  mode?: number,
): Promise<void> {
  const tmp = await writeTempSibling(abs, content, mode);
  try {
    // link(2) fails if `abs` already exists, so create_file cannot race into
    // overwriting a file that appeared after preflight.
    await fs.link(tmp, abs);
  } catch (err) {
    await unlinkIfExists(tmp).catch(() => {});
    throw err;
  }

  await unlinkIfExists(tmp).catch(() => {});
}

async function installReplacementFile(
  abs: string,
  content: string,
  mode?: number,
): Promise<void> {
  const tmp = await writeTempSibling(abs, content, mode);
  try {
    await fs.rename(tmp, abs);
  } catch (err) {
    await unlinkIfExists(tmp).catch(() => {});
    throw err;
  }
}

async function reflinkBackupFile(abs: string, mode?: number): Promise<string> {
  const backup = nextSiblingTempPath(abs, "backup");
  try {
    await fs.copyFile(
      abs,
      backup,
      fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE_FORCE,
    );
  } catch {
    await unlinkIfExists(backup).catch(() => {});
    await fs.copyFile(abs, backup, fs.constants.COPYFILE_EXCL);
  }

  const nextMode = chmodMode(mode);
  if (typeof nextMode === "number") {
    await fs.chmod(backup, nextMode).catch(() => {});
  }
  return backup;
}

export async function withMutationQueues<T>(
  touchedPaths: string[],
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  checkAbort(signal);
  const withFileMutationQueue = await getFileMutationQueue();
  const keys: string[] = [];
  for (const filePath of touchedPaths) {
    checkAbort(signal);
    keys.push(await mutationQueueKey(filePath));
  }
  // Deduplicate and order *before* acquiring Pi's non-reentrant queues.
  // Ordering textual aliases first can both self-deadlock and invert locks.
  const uniquePaths = [...new Set(keys)].sort();
  let entered = false;
  let run = async () => {
    checkAbort(signal);
    entered = true;
    return fn();
  };

  for (let i = uniquePaths.length - 1; i >= 0; i--) {
    const filePath = uniquePaths[i]!;
    const next = run;
    run = async () => {
      checkAbort(signal);
      const pending = withFileMutationQueue(filePath, next);
      try {
        return await waitForMutationQueue(pending, signal);
      } catch (error) {
        // Release earlier locks promptly if admission is cancelled while
        // waiting for a later path. The abandoned callback checks the signal.
        // Once entered, every layer must instead drain application/rollback.
        if (entered) return pending;
        throw error;
      }
    };
  }

  return run();
}

export type ApplyOperationResult = ApplyPatchResultEntry;

export interface ApplyOperationsResult extends PatchMutationResult {
  fuzz: number;
  warnings: string[];
  aborted?: boolean;
}

export interface PreparedApplyTask {
  index: number;
  type: ApplyPatchOpType;
  rel: string;
  abs: string;
  displayPath: string;
  touchedPaths: string[];
  diff?: string;
  edits?: EditEntry[];
  moveRel?: string;
  moveAbs?: string;
}

interface VirtualFileState {
  exists: boolean;
  content?: string;
  mode?: number;
  isFile?: boolean;
  isDirectory?: boolean;
  isSymlink?: boolean;
  size?: number;
}

type PlannedMutation =
  | {
      kind: "write";
      abs: string;
      content: string;
      replace: boolean;
      mode?: number;
    }
  | {
      kind: "delete";
      abs: string;
    }
  | {
      kind: "move-write";
      fromAbs: string;
      toAbs: string;
      content: string;
      mode?: number;
    };

type JournalEntry =
  | {
      kind: "created";
      abs: string;
    }
  | {
      kind: "created-dir";
      abs: string;
    }
  | {
      kind: "replaced" | "deleted";
      abs: string;
      backup: string;
    };

interface PlannedApplyTask {
  task: PreparedApplyTask;
  result: ApplyOperationResult;
  mutation: PlannedMutation;
  fuzz: number;
  warning?: string;
  preview?: { path?: string; diff?: string };
}

export interface PrepareApplyTasksResult {
  tasks: PreparedApplyTask[];
  presetResults: Array<ApplyOperationResult | undefined>;
  /** Validated paths for operations that failed before normal preflight. */
  failedTouchedPaths: string[][];
}

export function prepareApplyTasks(
  operations: ApplyPatchOperation[],
  cwd: string,
): PrepareApplyTasksResult {
  const tasks: PreparedApplyTask[] = [];
  const presetResults: Array<ApplyOperationResult | undefined> = new Array(
    operations.length,
  ).fill(undefined);
  const failedTouchedPaths: string[][] = [];

  for (let i = 0; i < operations.length; i++) {
    const op = operations[i]!;
    const type = op.type;

    let rel: string;
    let abs: string;
    try {
      rel = validatePatchPath(op.path);
      abs = toFsPath(cwd, rel);
    } catch (err) {
      presetResults[i] = {
        type,
        path: typeof op.path === "string" ? op.path : "(invalid)",
        status: "failed",
        output: err instanceof Error ? err.message : String(err),
      };
      continue;
    }

    const task: PreparedApplyTask = {
      index: i,
      type,
      rel,
      abs,
      displayPath: shortenPathForDisplay(rel),
      touchedPaths: [abs],
      diff:
        typeof op.diff === "string" ? normalizeLineEndings(op.diff) : undefined,
      edits: type === "update_file" && Array.isArray(op.edits) ? op.edits : undefined,
    };

    if (
      type === "update_file" &&
      typeof op.move_path === "string" &&
      op.move_path.length > 0
    ) {
      try {
        task.moveRel = validatePatchPath(op.move_path);
        task.moveAbs = toFsPath(cwd, task.moveRel);
        if (task.moveAbs !== abs) task.touchedPaths.push(task.moveAbs);
      } catch (err) {
        presetResults[i] = {
          type,
          path: rel,
          status: "failed",
          output: err instanceof Error ? err.message : String(err),
        };
        failedTouchedPaths.push(task.touchedPaths);
        continue;
      }
    }

    if (
      (type === "create_file" || type === "update_file") &&
      typeof task.diff !== "string" && !task.edits
    ) {
      presetResults[i] = {
        type,
        path: rel,
        status: "failed",
        output: `${type} missing diff for ${rel}`,
      };
      failedTouchedPaths.push(task.touchedPaths);
      continue;
    }

    tasks.push(task);
  }

  return { tasks, presetResults, failedTouchedPaths };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function skippedResult(task: PreparedApplyTask, output: string): ApplyOperationResult {
  return {
    type: task.type,
    path: task.rel,
    status: "failed",
    output,
  };
}

function fuzzyMatchWarning(
  rel: string,
  fuzz: number,
  kinds: readonly FuzzyMatchKind[],
): string | undefined {
  if (fuzz <= 0) return undefined;

  const uniqueKinds = new Set(kinds);
  const labels: string[] = [];
  if (uniqueKinds.has("eof")) labels.push("EOF fallback");
  if (uniqueKinds.has("unicode")) labels.push("Unicode normalization");
  if (uniqueKinds.has("trim")) labels.push("trimmed whitespace");
  if (uniqueKinds.has("trim-end")) labels.push("trailing whitespace");

  const detail =
    labels.length > 0 ? `${labels.join(", ")}; score ${fuzz}` : `score ${fuzz}`;
  return `Warning: ${rel} applied with fuzzy context matching (${detail}). Review the diff.`;
}

function persistableChange(change: ApplyPatchFileChange): ApplyPatchFileChange | undefined {
  const bytes = Buffer.byteLength(changeBytesText(change), "utf8");
  return bytes <= MAX_PERSISTED_CHANGE_BYTES ? change : undefined;
}

function changeBytesText(change: ApplyPatchFileChange): string {
  switch (change.type) {
    case "add":
    case "delete":
      return change.content;
    case "update":
      return change.unifiedDiff;
  }
}

function updateChangeFromNumberedDiff(options: {
  oldPath: string;
  newPath: string;
  diff: string;
}): ApplyPatchFileChange | undefined {
  const unifiedDiff = unifiedPatchFromNumberedDiff(options);
  if (!unifiedDiff) return undefined;
  return persistableChange({
    type: "update",
    unifiedDiff,
    movePath: options.oldPath === options.newPath ? undefined : options.newPath,
  });
}

// Preflight operations against a virtual filesystem state before committing any
// writes. Preflight failures are isolated by path: an invalid edit for one file
// should not waste the rest of a multi-file patch, but later operations touching
// that same path are skipped to avoid applying dependent edits out of order. I/O
// errors can still happen during commit, so commit reporting explicitly marks
// completed/failed/skipped operations.
export async function applyOperations(
  operations: ApplyPatchOperation[],
  cwd: string,
  signal?: AbortSignal,
  onProgress?: (
    message: string,
    preview?: { path?: string; diff?: string },
  ) => void,
  /** All-or-nothing: any preflight failure rejects every operation before commit. */
  atomic = false,
): Promise<ApplyOperationsResult> {
  const { tasks, presetResults, failedTouchedPaths } = prepareApplyTasks(
    operations,
    cwd,
  );
  const results: Array<ApplyOperationResult | undefined> = presetResults;
  const planned: PlannedApplyTask[] = [];
  const virtualFiles = new Map<string, VirtualFileState>();
  const blockedPreflightPaths = new Set<string>(failedTouchedPaths.flat());

  const finalizeResults = (): ApplyOperationResult[] =>
    Array.from(results, (res, i): ApplyOperationResult => {
      if (res) return res;
      const op = operations[i]!;
      return {
        type: op.type,
        path: typeof op.path === "string" ? op.path : "(invalid)",
        status: "failed",
        output: "Internal error: missing result",
      };
    });

  const abortedPreflight = (): ApplyOperationsResult => {
    for (const task of tasks) {
      results[task.index] ??= skippedResult(task, "Aborted before commit; no patch changes were applied.");
    }
    return {
      outcome: "rejected",
      explanation: "Aborted before commit; no patch changes were applied.",
      results: finalizeResults(),
      fuzz: 0,
      warnings: [],
      aborted: true,
    };
  };

  const getVirtualState = async (
    abs: string,
    needContent: boolean,
  ): Promise<VirtualFileState> => {
    const cached = virtualFiles.get(abs);
    if (cached && (!needContent || cached.content !== undefined || !cached.exists)) {
      return cached;
    }

    try {
      const st = await fs.lstat(abs);
      const state: VirtualFileState = {
        exists: true,
        mode: st.mode,
        isFile: st.isFile(),
        isDirectory: st.isDirectory(),
        isSymlink: st.isSymbolicLink(),
        size: st.size,
      };
      if (needContent && state.isFile) {
        state.content = await fs.readFile(abs, "utf8");
      }
      virtualFiles.set(abs, state);
      return state;
    } catch (err) {
      if (isNotFoundError(err)) {
        const state: VirtualFileState = { exists: false };
        virtualFiles.set(abs, state);
        return state;
      }
      throw err;
    }
  };

  if (signal?.aborted) return abortedPreflight();
  onProgress?.(`Preflighting ${operations.length} operation(s)...`);

  for (const task of tasks) {
    if (signal?.aborted) return abortedPreflight();

    if (
      task.touchedPaths.some((touchedPath) =>
        blockedPreflightPaths.has(touchedPath),
      )
    ) {
      results[task.index] = skippedResult(
        task,
        "Skipped because an earlier operation on the same path failed preflight.",
      );
      for (const touchedPath of task.touchedPaths) {
        blockedPreflightPaths.add(touchedPath);
      }
      continue;
    }

    const stepPreview =
      task.type === "update_file" &&
      typeof task.diff === "string" &&
      task.diff.length > 0
        ? { path: task.displayPath }
        : undefined;
    onProgress?.(
      `${task.index + 1}/${operations.length} preflight ${task.type} ${task.rel}`,
      stepPreview,
    );

    const { type, rel, abs, diff } = task;
    try {
      checkAbort(signal);
      if (type === "create_file") {
        if (typeof diff !== "string")
          throw new DiffError(`create_file missing diff for ${rel}`);
        const state = await getVirtualState(abs, false);
        if (state.exists) throw new DiffError(`File already exists at path '${rel}'`);

        const content = applyPatchCreateBody(diff);
        planned.push({
          task,
          result: {
            type,
            path: rel,
            status: "completed",
            change: persistableChange({ type: "add", content }),
          },
          mutation: { kind: "write", abs, content, replace: false },
          fuzz: 0,
        });
        virtualFiles.set(abs, {
          exists: true,
          content,
          isFile: true,
          isDirectory: false,
          isSymlink: false,
          size: Buffer.byteLength(content, "utf8"),
        });
        continue;
      }

      if (type === "update_file") {
        if (typeof diff !== "string" && !task.edits)
          throw new DiffError(`update_file missing diff for ${rel}`);

        const state = await getVirtualState(abs, true);
        if (!state.exists) throw new DiffError(`File not found at path '${rel}'`);
        if (state.isDirectory) throw new DiffError(`Path is a directory: '${rel}'`);
        if (state.isSymlink)
          throw new DiffError(`Refusing to update symlink at path '${rel}'`);
        if (!state.isFile) throw new DiffError(`Path is not a regular file: '${rel}'`);

        const rawCurrent = state.content ?? "";
        const { bom, text: current } = stripBom(rawCurrent);
        const originalEnding = detectLineEnding(current);
        let output: string;
        let fuzz = 0;
        let fuzzKinds: readonly FuzzyMatchKind[] = [];
        let normalizedMarkers: string[] | undefined;
        let generatedDiff: { diff: string; firstChangedLine?: number };
        let editSummary: string | undefined;
        if (task.edits) {
          // Same planner and failure text as the edit tool; throws before any write.
          const plan = planEdits(normalizeLineEndings(current), task.edits, rel);
          output = plan.newContent;
          generatedDiff = generateDiffString(plan.baseContent, plan.newContent);
          editSummary = successText(rel, plan.entries);
        } else {
          const applied = applyPatchUpdateWithRecovery(current, diff!, rel);
          ({ output, fuzz, fuzzKinds, normalizedMarkers } = applied);
          if (!task.moveAbs && normalizeLineEndings(current) === output) {
            throw new DiffError(`No changes made to ${rel}.`);
          }
          generatedDiff = generateDiffFromReplacements(current, output, applied.replacements);
        }
        const finalOutput = bom + restoreLineEndings(output, originalEnding);
        const warningLines: string[] = [];
        if (normalizedMarkers && normalizedMarkers.length > 0) {
          warningLines.push(
            `Warning: forbidden marker lines were auto-removed: ${normalizedMarkers.join(", ")}. Use only @@/space/+/- lines.`,
          );
        }
        const fuzzyWarning = fuzzyMatchWarning(rel, fuzz, fuzzKinds);
        if (fuzzyWarning) warningLines.push(fuzzyWarning);
        const warning =
          warningLines.length > 0 ? warningLines.join("\n") : undefined;

        if (task.moveAbs && task.moveRel) {
          const relTo = task.moveRel;
          const absTo = task.moveAbs;
          const targetState = await getVirtualState(absTo, false);
          if (targetState.exists)
            throw new DiffError(`Target already exists at path '${relTo}'`);

          planned.push({
            task,
            result: {
              type,
              path: relTo,
              originalPath: rel,
              status: "completed",
              output: `Moved from ${rel}`,
              change: updateChangeFromNumberedDiff({
                oldPath: rel,
                newPath: relTo,
                diff: generatedDiff.diff,
              }),
              firstChangedLine: generatedDiff.firstChangedLine,
            },
            mutation: {
              kind: "move-write",
              fromAbs: abs,
              toAbs: absTo,
              content: finalOutput,
              mode: state.mode,
            },
            fuzz,
            warning,
            preview: stepPreview,
          });
          virtualFiles.set(abs, { exists: false });
          virtualFiles.set(absTo, {
            exists: true,
            content: finalOutput,
            mode: state.mode,
            isFile: true,
            isDirectory: false,
            isSymlink: false,
            size: Buffer.byteLength(finalOutput, "utf8"),
          });
          continue;
        }

        planned.push({
          task,
          result: {
            type,
            path: rel,
            status: "completed",
            ...(editSummary ? { output: editSummary } : {}),
            change: updateChangeFromNumberedDiff({
              oldPath: rel,
              newPath: rel,
              diff: generatedDiff.diff,
            }),
            firstChangedLine: generatedDiff.firstChangedLine,
          },
          mutation: {
            kind: "write",
            abs,
            content: finalOutput,
            replace: true,
            mode: state.mode,
          },
          fuzz,
          warning,
          preview: stepPreview,
        });
        virtualFiles.set(abs, {
          exists: true,
          content: finalOutput,
          mode: state.mode,
          isFile: true,
          isDirectory: false,
          isSymlink: false,
          size: Buffer.byteLength(finalOutput, "utf8"),
        });
        continue;
      }

      const state = await getVirtualState(abs, false);
      if (!state.exists) throw new DiffError(`File not found at path '${rel}'`);
      if (state.isDirectory) throw new DiffError(`Path is a directory: '${rel}'`);

      let change: ApplyPatchFileChange | undefined;
      if (
        state.isFile &&
        !state.isSymlink &&
        (state.content !== undefined || (state.size ?? 0) <= MAX_PERSISTED_CHANGE_BYTES)
      ) {
        try {
          const contentState = await getVirtualState(abs, true);
          if (contentState.content !== undefined) {
            change = persistableChange({
              type: "delete",
              content: contentState.content,
            });
          }
        } catch {
          // Delete previews are best-effort. Unlink permission depends on the
          // parent directory, not on being able to read the file itself.
        }
      }

      planned.push({
        task,
        result: { type, path: rel, status: "completed", change },
        mutation: { kind: "delete", abs },
        fuzz: 0,
      });
      virtualFiles.set(abs, { exists: false });
    } catch (err) {
      results[task.index] = {
        type,
        path: rel,
        status: "failed",
        output: errorMessage(err),
      };
      for (const touchedPath of task.touchedPaths) {
        blockedPreflightPaths.add(touchedPath);
      }
    }
  }

  if (signal?.aborted) return abortedPreflight();
  if (atomic && planned.length < operations.length) {
    const failed = operations.length - planned.length;
    for (const { task } of planned) {
      results[task.index] = skippedResult(task, "Not written: another file failed validation.");
    }
    return {
      outcome: "rejected",
      explanation: `${failed} of ${operations.length} file(s) failed validation; no files were written.`,
      results: finalizeResults(),
      fuzz: 0,
      warnings: [],
    };
  }
  let fuzzTotal = 0;
  const warnings = new Set<string>();

  // File-level transaction journal. Replacements keep a cheap reflink backup
  // when the filesystem supports it; deletes/moves rename the old path aside so
  // unreadable files and symlinks can still be restored on failure.
  const journal: JournalEntry[] = [];
  const journaledCreatedDirs = new Set<string>();
  const completedTasks: PlannedApplyTask[] = [];

  const journalCreatedDirs = (firstCreated: string, finalDir: string) => {
    const first = path.resolve(firstCreated);
    const final = path.resolve(finalDir);
    const relative = path.relative(first, final);
    const dirs = [first];

    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
      let current = first;
      for (const part of relative.split(path.sep)) {
        if (!part) continue;
        current = path.join(current, part);
        dirs.push(current);
      }
    }

    for (const dir of dirs) {
      if (journaledCreatedDirs.has(dir)) continue;
      journaledCreatedDirs.add(dir);
      journal.push({ kind: "created-dir", abs: dir });
    }
  };

  const ensuredDirs = new Map<string, Promise<void>>();
  const ensureDir = async (dir: string) => {
    const inFlight = ensuredDirs.get(dir);
    if (inFlight) return inFlight;

    const pending = fs
      .mkdir(dir, { recursive: true })
      .then((firstCreated) => {
        if (typeof firstCreated === "string") journalCreatedDirs(firstCreated, dir);
      })
      .catch((err) => {
        ensuredDirs.delete(dir);
        throw err;
      });
    ensuredDirs.set(dir, pending);
    return pending;
  };

  const assertAbsent = async (abs: string) => {
    const st = await lstatIfExists(abs);
    if (st) throw new DiffError(`Path appeared during commit: '${abs}'`);
  };

  const assertReplaceableFile = async (abs: string) => {
    const st = await lstatIfExists(abs);
    if (!st) throw new DiffError(`Path disappeared during commit: '${abs}'`);
    if (st.isDirectory()) throw new DiffError(`Path became a directory: '${abs}'`);
    if (st.isSymbolicLink())
      throw new DiffError(`Path became a symlink during commit: '${abs}'`);
    if (!st.isFile()) throw new DiffError(`Path is not a regular file: '${abs}'`);
    return st;
  };

  const commitMutation = async (mutation: PlannedMutation) => {
    if (mutation.kind === "write") {
      await ensureDir(path.dirname(mutation.abs));
      if (mutation.replace) {
        const st = await assertReplaceableFile(mutation.abs);
        const backup = await reflinkBackupFile(mutation.abs, st.mode);
        journal.push({ kind: "replaced", abs: mutation.abs, backup });
        await installReplacementFile(
          mutation.abs,
          mutation.content,
          mutation.mode,
        );
        return;
      }

      await assertAbsent(mutation.abs);
      await installCreatedFile(mutation.abs, mutation.content, mutation.mode);
      journal.push({ kind: "created", abs: mutation.abs });
      return;
    }

    if (mutation.kind === "delete") {
      const st = await lstatIfExists(mutation.abs);
      if (!st) throw new DiffError(`Path disappeared during commit: '${mutation.abs}'`);
      if (st.isDirectory())
        throw new DiffError(`Path became a directory: '${mutation.abs}'`);
      const backup = await reserveSiblingPath(mutation.abs, "deleted");
      try {
        await fs.rename(mutation.abs, backup);
      } catch (err) {
        await unlinkIfExists(backup).catch(() => {});
        throw err;
      }
      journal.push({ kind: "deleted", abs: mutation.abs, backup });
      return;
    }

    await ensureDir(path.dirname(mutation.toAbs));
    const source = await assertReplaceableFile(mutation.fromAbs);
    await assertAbsent(mutation.toAbs);
    await installCreatedFile(mutation.toAbs, mutation.content, mutation.mode);
    journal.push({ kind: "created", abs: mutation.toAbs });

    const backup = await reserveSiblingPath(mutation.fromAbs, "deleted");
    try {
      await fs.rename(mutation.fromAbs, backup);
    } catch (err) {
      await unlinkIfExists(backup).catch(() => {});
      throw err;
    }
    journal.push({
      kind: "deleted",
      abs: mutation.fromAbs,
      backup,
    });

    const nextMode = chmodMode(source.mode);
    if (typeof nextMode === "number") {
      await fs.chmod(backup, nextMode).catch(() => {});
    }
  };

  const cleanupJournal = async (): Promise<string[]> => {
    const cleanupWarnings: string[] = [];
    for (const entry of journal) {
      if (entry.kind === "created" || entry.kind === "created-dir") continue;
      try {
        await unlinkIfExists(entry.backup);
      } catch (err) {
        cleanupWarnings.push(
          `Warning: could not remove rollback backup ${shortenPathForDisplay(entry.backup)}: ${errorMessage(err)}`,
        );
      }
    }
    return cleanupWarnings;
  };

  const rollbackJournal = async (): Promise<string[]> => {
    const rollbackErrors: string[] = [];

    for (let i = journal.length - 1; i >= 0; i--) {
      const entry = journal[i]!;
      try {
        if (entry.kind === "created") {
          await unlinkIfExists(entry.abs);
          continue;
        }

        if (entry.kind === "created-dir") {
          await rmdirIfExists(entry.abs);
          continue;
        }

        await fs.rename(entry.backup, entry.abs);
      } catch (err) {
        rollbackErrors.push(
          `${shortenPathForDisplay(entry.abs)}: ${errorMessage(err)}`,
        );
      }
    }

    return rollbackErrors;
  };

  const commitFailure = (
    plannedTask: PlannedApplyTask,
    err: unknown,
    rollbackErrors: string[],
  ) => {
    const rolledBack = rollbackErrors.length === 0;
    const completedCount = completedTasks.length;
    const rollbackText = rolledBack
      ? " Rolled back applied changes; no files should have been modified."
      : ` Rollback failed; partial changes may remain. Rollback errors:\n${rollbackErrors.join("\n")}`;

    for (const completed of completedTasks) {
      results[completed.task.index] = {
        type: completed.task.type,
        path: completed.result.path,
        status: "failed",
        output: rolledBack
          ? "Rolled back after commit failure; no files were modified."
          : "Commit failed and rollback was incomplete; file state may be partial.",
      };
    }

    results[plannedTask.task.index] = {
      type: plannedTask.task.type,
      path: plannedTask.result.path,
      status: "failed",
      output: `Commit failed after ${completedCount} completed operation(s).${rollbackText} ${errorMessage(err)}`,
    };
    for (const pending of planned) {
      if (!results[pending.task.index]) {
        results[pending.task.index] = skippedResult(
          pending.task,
          rolledBack
            ? "Skipped after commit failure; no files were modified."
            : "Skipped after commit failure; earlier changes may have been applied.",
        );
      }
    }
  };

  onProgress?.(`Committing ${planned.length} operation(s)...`);

  for (let i = 0; i < planned.length; i++) {
    const plannedTask = planned[i]!;
    try {
      checkAbort(signal);

      onProgress?.(
        `${plannedTask.task.index + 1}/${operations.length} commit ${plannedTask.task.type} ${plannedTask.task.rel}`,
        plannedTask.preview,
      );
      checkAbort(signal);

      await commitMutation(plannedTask.mutation);
      checkAbort(signal);
    } catch (err) {
      const rollbackErrors = await rollbackJournal();
      commitFailure(plannedTask, err, rollbackErrors);
      return {
        outcome: rollbackErrors.length > 0
          ? "unknown"
          : journal.length > 0 ? "rolled-back" : "rejected",
        explanation: rollbackErrors.length > 0
          ? `Commit failed and rollback was incomplete: ${errorMessage(err)}\n${rollbackErrors.join("\n")}`
          : journal.length > 0
            ? `Rolled back after commit failure: ${errorMessage(err)}`
            : `Commit rejected before any journaled changes: ${errorMessage(err)}`,
        fuzz: fuzzTotal,
        results: finalizeResults(),
        warnings: [...warnings],
        ...(signal?.aborted ? { aborted: true } : {}),
      };
    }

    results[plannedTask.task.index] = plannedTask.result;
    completedTasks.push(plannedTask);
    fuzzTotal += plannedTask.fuzz;
    if (plannedTask.warning) warnings.add(plannedTask.warning);
  }

  for (const warning of await cleanupJournal()) warnings.add(warning);

  const finalResults = finalizeResults();
  const completed = finalResults.filter((result) => result.status === "completed").length;
  return {
    outcome: completed === 0 ? "rejected" : completed === operations.length ? "applied" : "partial",
    fuzz: fuzzTotal,
    results: finalResults,
    warnings: [...warnings],
    ...(signal?.aborted ? { aborted: true } : {}),
  };
}

