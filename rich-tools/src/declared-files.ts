// Bash `files`: the agent declares which files a command may change. Their
// before state is a copy-on-write stash (btrfs reflinks: metadata only), the
// command runs while their file queues are held, and the net changes go
// through the same formatter, diagnostics, preview and receipts as apply_edit.
// Writes to undeclared files are not observed at all.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createQueueLease, mutationQueueKey, withMutationQueues, type QueueLease } from "./apply.ts";
import { errorMessage } from "./managed-mutation.ts";
import type { PatchMutationResult, PatchOperationPreview, PatchOperationResult } from "./patch-operation-contract.ts";
import {
  skippedPatchFeedback, type PatchFeedbackParticipant, type PatchFeedbackResult, type PatchFeedbackSession,
} from "./patch-feedback.ts";
import { previewChanges } from "./patch-preview.ts";

export const MAX_DECLARED_FILES = 2_000;
const MAX_ENTRIES = 64;
// Only copies that could not be reflinked (tmpfs, another filesystem) cost bytes.
const MAX_COPY_FILE_BYTES = 16 * 1024 * 1024;
const MAX_COPY_TOTAL_BYTES = 128 * 1024 * 1024;
const RG_TIMEOUT_MS = 10_000;
const CONCURRENCY = 16;
const NO_REFLINK = new Set(["EXDEV", "EOPNOTSUPP", "ENOTSUP", "EINVAL", "ENOSYS"]);
const GLOB = /[*?[\]{}]/;

export interface DeclaredFiles {
  files: string[];
  format: boolean;
}

/** Bash `files`/`format`. Undefined (or an empty list): plain Bash, exactly as before. */
export function declaredFiles(params: unknown): DeclaredFiles | undefined {
  if (!params || typeof params !== "object") return;
  const { files, format } = params as { files?: unknown; format?: unknown };
  if (files === undefined || (Array.isArray(files) && files.length === 0)) return;
  if (!Array.isArray(files) || files.length > MAX_ENTRIES ||
    !files.every((entry) => typeof entry === "string" && entry.length > 0 && !entry.includes("\0"))) {
    throw new Error(`files must be at most ${MAX_ENTRIES} non-empty paths or globs.`);
  }
  if (format !== undefined && typeof format !== "boolean") throw new Error("format must be a boolean.");
  return { files, format: format !== false };
}

/**
 * Absolute, sorted paths named by the declaration. Globs are rg globs relative
 * to cwd (.gitignore-aware, hidden files included, .git excluded, `!glob`
 * excludes). Literal paths are taken as they are, even if ignored; a literal
 * directory means every non-ignored file below it; a missing literal path is
 * a file the command may create.
 */
export async function expandDeclared(cwd: string, entries: string[], signal?: AbortSignal): Promise<string[]> {
  const globs: string[] = [];
  const directories: string[] = [];
  const files = new Set<string>();
  for (const entry of entries) {
    const negated = entry.startsWith("!");
    if (negated || GLOB.test(entry)) {
      const pattern = negated ? entry.slice(1) : entry;
      if (!pattern || path.isAbsolute(pattern) || pattern.split("/").includes("..")) {
        throw new Error(`Glob '${entry}' must stay inside the working directory (no leading '/' or '..'). ` +
          "Leave throwaway files undeclared; for files the user should review, declare a directory or a literal path.");
      }
      globs.push(entry);
      continue;
    }
    const absolute = path.resolve(cwd, entry);
    const stat = await fs.lstat(absolute).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw new Error(`Declared path '${entry}' is unavailable: ${error.code ?? errorMessage(error)}.`);
    });
    if (stat?.isDirectory()) directories.push(absolute);
    else if (!stat || stat.isFile() || stat.isSymbolicLink()) files.add(absolute);
    else throw new Error(`Declared path '${entry}' is not a file, symlink or directory.`);
  }
  if (globs.length && globs.every((glob) => glob.startsWith("!"))) {
    throw new Error("A '!' exclusion needs another glob in files to exclude from.");
  }
  // .git last: a later rg glob takes precedence over earlier ones.
  const listings = [
    ...(globs.length ? [["--hidden", ...globs.flatMap((glob) => ["-g", glob]), "-g", "!.git"]] : []),
    ...(directories.length ? [["--hidden", "-g", "!.git", "--", ...directories]] : []),
  ];
  for (const args of listings) {
    for (const file of await listFiles(cwd, args, signal)) files.add(path.resolve(cwd, file));
  }
  // Our own snapshots are never declared files, even when cwd contains them.
  const stash = `${stashRootPath()}/`;
  for (const file of files) if (file.startsWith(stash)) files.delete(file);
  if (files.size > MAX_DECLARED_FILES) throw tooMany();
  return [...files].sort();
}

function tooMany(): Error {
  return new Error(`The files declaration matches more than ${MAX_DECLARED_FILES} files. Narrow the globs or split the command.`);
}

function listFiles(cwd: string, args: string[], signal?: AbortSignal): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn("rg", ["--files", "-0", ...args], {
      cwd, signal, timeout: RG_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"],
    });
    const files: string[] = [];
    let rest = "", stderr = "", overflow = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const parts = (rest + chunk).split("\0");
      rest = parts.pop()!;
      files.push(...parts);
      if (files.length > MAX_DECLARED_FILES && !overflow) {
        overflow = true;
        child.kill();
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { if (stderr.length < 4096) stderr += chunk; });
    child.on("error", (error: NodeJS.ErrnoException) => reject(error.code === "ENOENT"
      ? new Error("files globs need ripgrep (rg) on PATH.") : error));
    child.on("close", (code) => {
      if (overflow) reject(tooMany());
      else if (code === 0 || code === 1) resolve(files);
      else reject(new Error(`rg could not expand files: ${stderr.trim() || `exit ${code}`}`));
    });
  });
}

/** What a declared path was, or is. `key` changes on every write (multigrain ctime). */
interface State {
  kind: "absent" | "file" | "symlink" | "other";
  key?: string;
  size?: number;
  target?: string;
}

interface Saved extends State {
  /** A mirror of the before state: a reflink (or copy) of a file, or the same symlink. */
  mirror?: string;
  /** Why no mirror was kept. */
  lost?: string;
}

export interface DeclaredChange {
  type: "create_file" | "update_file" | "delete_file";
  path: string;
  /** Mirror of the before state; null: the path did not exist; undefined: not kept. */
  before: string | null | undefined;
  /** Sizes and hashes, a symlink target, or why the before state is missing. */
  note?: string;
}

export class Stash {
  readonly directory: string;
  private readonly saved = new Map<string, Saved>();
  private copied = 0;

  private constructor(directory: string) {
    this.directory = directory;
  }

  static async capture(files: readonly string[]): Promise<Stash> {
    const stash = new Stash(await fs.mkdtemp(path.join(await stashRoot(), `${process.pid}-`)));
    try {
      await eachLimit(files, async (file, index) => {
        stash.saved.set(file, await stash.save(file, path.join(stash.directory, String(index))));
      });
    } catch (error) {
      await stash.dispose();
      throw error;
    }
    return stash;
  }

  private async save(file: string, mirror: string): Promise<Saved> {
    const state = await stateOf(file);
    if (state.kind === "symlink") {
      await fs.symlink(state.target!, mirror);
      return { ...state, mirror };
    }
    if (state.kind !== "file") return state;
    try {
      await fs.copyFile(file, mirror, constants.COPYFILE_FICLONE_FORCE);
      return { ...state, mirror };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "ENOENT") return { kind: "absent" };
      if (!NO_REFLINK.has(code)) return { ...state, lost: `unreadable (${code || errorMessage(error)})` };
    }
    // Reserve before awaiting: saves run concurrently.
    if (state.size! > MAX_COPY_FILE_BYTES || this.copied + state.size! > MAX_COPY_TOTAL_BYTES) {
      return { ...state, lost: "not kept: over the snapshot copy limit on a filesystem without reflinks" };
    }
    this.copied += state.size!;
    try {
      await fs.copyFile(file, mirror);
      return { ...state, mirror };
    } catch (error) {
      return { ...state, lost: `unreadable (${(error as NodeJS.ErrnoException).code ?? errorMessage(error)})` };
    }
  }

  /** Net changes over every saved path and every path declared now. */
  async changes(now: readonly string[]): Promise<{ changes: DeclaredChange[]; problems: string[]; missing: string[] }> {
    const paths = [...new Set([...this.saved.keys(), ...now])].sort();
    const changes: DeclaredChange[] = [];
    const problems: string[] = [];
    const missing: string[] = [];
    await eachLimit(paths, async (file) => {
      try {
        const change = await this.compare(file);
        if (typeof change === "string") problems.push(`${file}: ${change}`);
        else if (change === MISSING) missing.push(file);
        else if (change) changes.push(change);
      } catch (error) {
        problems.push(`${file}: ${errorMessage(error)}`);
      }
    });
    changes.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return { changes, problems: problems.sort(), missing: missing.sort() };
  }

  /** A change, nothing, MISSING (absent before and after), or why the path cannot be compared. */
  private async compare(file: string): Promise<DeclaredChange | string | typeof MISSING | undefined> {
    const old: Saved = this.saved.get(file) ?? { kind: "absent" };
    const now = await stateOf(file);
    if (old.kind === "absent" && now.kind === "absent") return MISSING;
    if (old.kind === now.kind && old.key !== undefined && old.key === now.key) return;
    if (old.kind === "other" || now.kind === "other") {
      return old.kind === "absent" ? undefined : "not a regular file or symlink";
    }
    if (old.kind === "absent") {
      return { type: "create_file", path: file, before: null, note: `new · ${await describe(file, now)}` };
    }
    const before = old.mirror;
    if (now.kind === "absent") {
      return { type: "delete_file", path: file, before, note: old.lost ?? `was ${await describe(before!, old)}` };
    }
    if (old.lost) {
      return { type: "update_file", path: file, before, note: `before content ${old.lost} · now ${size(now.size!)}` };
    }
    if (old.kind === "symlink" || now.kind === "symlink") {
      if (old.kind === now.kind && old.target === now.target) return;
      const was = old.kind === "symlink" ? `symlink to ${old.target}` : "file";
      const is = now.kind === "symlink" ? `symlink to ${now.target}` : "file";
      return { type: "update_file", path: file, before, note: `${was} → ${is}` };
    }
    const [a, b] = await Promise.all([hashFile(before!), hashFile(file)]);
    if (a === b) return; // Rewritten with identical bytes.
    return { type: "update_file", path: file, before, note: `${size(old.size!)} ${short(a)} → ${size(now.size!)} ${short(b)}` };
  }

  async dispose(): Promise<void> {
    await fs.rm(this.directory, { recursive: true, force: true });
  }
}

const MISSING = Symbol("missing");

async function stateOf(file: string): Promise<State> {
  let stat: BigIntStats;
  try { stat = await fs.lstat(file, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return { kind: "absent" };
    return { kind: "other" };
  }
  const key = `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  if (stat.isSymbolicLink()) {
    try { return { kind: "symlink", key, target: await fs.readlink(file) }; }
    catch { return { kind: "other" }; }
  }
  if (stat.isFile()) return { kind: "file", key, size: Number(stat.size) };
  return { kind: "other", key };
}

async function describe(file: string, state: State): Promise<string> {
  return state.kind === "symlink" ? `symlink to ${state.target}` : `${size(state.size!)} ${short(await hashFile(file))}`;
}

async function hashFile(file: string): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) return hash.digest("hex");
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
}

const short = (hash: string) => `sha256:${hash.slice(0, 12)}`;
function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

/** Same filesystem as the home directory, where reflinks work; stale stashes of dead processes are removed once. */
const swept = new Set<string>();
function stashRootPath(): string {
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "pi", "bash-files");
}
async function stashRoot(): Promise<string> {
  const root = stashRootPath();
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  if (!swept.has(root)) {
    swept.add(root);
    for (const name of await fs.readdir(root)) {
      const pid = Number(name.split("-")[0]);
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && !alive(pid)) {
        await fs.rm(path.join(root, name), { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  return root;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

async function eachLimit<T>(items: readonly T[], fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await fn(items[index]!, index);
    }
  }));
}

export interface ObserveOptions {
  cwd: string;
  declared: DeclaredFiles;
  operationId: string;
  /** The Bash call's own signal: only a real abort cancels formatting and diagnostics. */
  signal?: AbortSignal;
  feedback?: PatchFeedbackParticipant;
  /** Append the started record. Throwing prevents the command from running. */
  started(): void;
  progress?(message: string): void;
}

export interface Observation<T> {
  /** The command's own result, whatever happened to the files. */
  command: PromiseSettledResult<T>;
  operation: PatchOperationResult;
  /** Paths compared: declared before or after the command. */
  matched: number;
}

/**
 * The declared-files window. Expansion or stash failures throw before the
 * command runs. Once it has run, every failure becomes part of the result:
 * the command outcome is never lost.
 */
export async function observeDeclaredFiles<T>(
  options: ObserveOptions, run: (lease: QueueLease) => Promise<T>,
): Promise<Observation<T>> {
  const { cwd, declared, signal, progress } = options;
  let ran = false;
  const refused = (error: unknown) => {
    if (ran) return error;
    const reason = errorMessage(error);
    return new Error(`${/[.!?]$/.test(reason) ? reason : `${reason}.`} The command did not run.`, { cause: error });
  };
  let before: string[], keys: string[];
  try {
    before = await expandDeclared(cwd, declared.files, signal);
    keys = await Promise.all(before.map((file) => mutationQueueKey(file)));
  } catch (error) {
    throw refused(error);
  }
  const lease = createQueueLease(keys);
  const warnings: string[] = [];
  const gaps: string[] = [];
  let feedback: PatchFeedbackResult = skippedPatchFeedback(options.feedback ? "No declared file changed." : "code-feedback unavailable.");
  let session: PatchFeedbackSession | undefined;
  let results: PatchMutationResult["results"] = [];
  let preview: PatchOperationPreview | undefined;
  let matched = before.length;

  progress?.(`Locking ${plural(before.length, "declared file")}...`);
  const command = await withMutationQueues(keys, async () => {
    progress?.(`Snapshotting ${plural(before.length, "declared file")}...`);
    const stash = await Stash.capture(before);
    try {
      options.started();
      ran = true;
      progress?.(`Running; ${plural(before.length, "declared file")} snapshotted.`);
      const command = await run(lease).then(
        (value): PromiseSettledResult<T> => ({ status: "fulfilled", value }),
        (reason): PromiseSettledResult<T> => ({ status: "rejected", reason }),
      );
      try {
        progress?.("Comparing declared files...");
        let after = before;
        try { after = await expandDeclared(cwd, declared.files); }
        catch (error) { gaps.push(`the declaration could not be expanded again (${errorMessage(error)}); files it would add are not compared`); }
        matched = new Set([...before, ...after]).size;
        const compared = await stash.changes(after);
        gaps.push(...compared.problems);
        // Only a literal path can be absent both times: almost always a wrong path.
        if (compared.missing.length) warnings.push(missingWarning(cwd, compared.missing));
        results = compared.changes.map(({ type, path }) => ({ type, path, status: "completed" }));
        if (compared.changes.length && options.feedback) {
          progress?.(declared.format ? "Settling formatting..." : "Notifying language servers...");
          ({ feedback, session } = await settle(options, compared.changes, results, warnings));
        }
        preview = await previewOf(compared.changes, warnings);
      } catch (error) {
        gaps.push(`comparison failed: ${errorMessage(error)}`);
      }
      return command;
    } finally {
      await stash.dispose().catch(() => warnings.push("Warning: the declared-files snapshot could not be removed."));
    }
  }, signal).catch((error) => { throw refused(error); });
  if (session) {
    progress?.("Collecting diagnostics...");
    try { feedback = await session.diagnose(); }
    catch (error) {
      feedback = { ...feedback, diagnostics: { status: "failed", explanation: errorMessage(error) } };
      warnings.push(`Warning: diagnostics failed: ${errorMessage(error)}`);
    }
  }
  const mutation: PatchMutationResult = gaps.length
    ? { outcome: "unknown", results, explanation: `Some declared files could not be compared: ${gaps.join("; ")}` }
    : { outcome: "applied", results };
  return {
    command, matched,
    operation: {
      mutation, fuzz: 0, warnings, feedback,
      ...(preview ? { preview } : {}),
      ...(signal?.aborted ? { interruptedBy: "abort" as const } : {}),
    },
  };
}

/** Formatter (unless format: false) and one language-server batch, inside the window. */
async function settle(
  options: ObserveOptions, changes: DeclaredChange[], results: PatchMutationResult["results"], warnings: string[],
): Promise<{ feedback: PatchFeedbackResult; session?: PatchFeedbackSession }> {
  let session: PatchFeedbackSession;
  try {
    session = await options.feedback!.begin({
      operationId: options.operationId, tool: "bash", format: options.declared.format,
      cwd: options.cwd, signal: options.signal,
      // A change whose before state was not kept gets no formatter or diagnostics.
      tasks: changes.flatMap((change, index) => change.before === undefined ? []
        : [{ index, type: change.type, path: change.path, snapshotPath: change.before }]),
    });
  } catch (error) {
    warnings.push(`Warning: feedback preparation failed: ${errorMessage(error)}`);
    return { feedback: {
      formatting: { status: "skipped", explanation: "Before-state capture failed." },
      diagnostics: { status: "failed", explanation: errorMessage(error) },
    } };
  }
  try {
    return { feedback: await session.afterMutation({ outcome: "applied", results }), session };
  } catch (error) {
    warnings.push(`Warning: formatting failed: ${errorMessage(error)}`);
    return { feedback: {
      formatting: { status: "failed", explanation: errorMessage(error) },
      diagnostics: { status: "skipped", explanation: "Feedback settlement failed." },
    } };
  }
}

/** Before (stash) to final (after formatting); files without a text diff are listed with their note. */
async function previewOf(changes: DeclaredChange[], warnings: string[]): Promise<PatchOperationPreview | undefined> {
  let preview: PatchOperationPreview;
  try {
    preview = await previewChanges(changes.flatMap(({ path, before }) => before === undefined ? [] : [{ path, before }]));
  } catch {
    warnings.push("Warning: final-state preview capture failed.");
    return;
  }
  const notes = new Map(changes.map((change) => [change.path, change.note]));
  for (const entry of preview.omitted) {
    const note = notes.get(entry.path);
    if (note) entry.reason = `${entry.reason} · ${note}`;
  }
  for (const change of changes) {
    if (change.before === undefined) preview.omitted.push({ path: change.path, reason: change.note ?? "before state not kept" });
  }
  return preview;
}

function missingWarning(cwd: string, missing: readonly string[]): string {
  const shown = missing.slice(0, 8).map((file) => path.relative(cwd, file) || file);
  return `Warning: ${plural(missing.length, "declared path")} existed neither before nor after the command ` +
    `(declared paths are relative to ${cwd}): ${shown.join(", ")}${missing.length > 8 ? `, … ${missing.length - 8} more` : ""}`;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}
