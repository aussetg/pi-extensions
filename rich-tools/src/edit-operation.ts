import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { mutationQueueKey, updateChangeFromNumberedDiff, type ApplyOperationsResult } from "./apply.ts";
import { generateDiffString, planEdits, successText, type EditEntry, type EditEntryOutcome } from "./edit-plan.ts";
import { errorMessage, runManagedMutation, type ManagedMutationOptions, type Report } from "./managed-mutation.ts";
import type { PatchOperationResult } from "./patch-operation-contract.ts";
import { identityOf, replaceFiles, ReplaceError, type FileIdentity, type Replacement } from "./swap.ts";
import type { ApplyPatchResultEntry } from "./types.ts";
import { detectLineEnding, normalizeLineEndings, restoreLineEndings, stripBom, toFsPath, validatePatchPath } from "./util.ts";

// The exact-replacement engine behind the edit tool and apply_edit: the edit
// planner and one all-or-nothing commit. Every file is read and planned before
// any is written; replaceFiles then swaps in all of them or none, and rejects
// the commit if another process wrote one of them after it was read.

export interface EditFileRequest {
  path: string;
  edits: EditEntry[];
}

export interface EditOperationRequest extends ManagedMutationOptions {
  files: EditFileRequest[];
}

/** The agent's change to one file, before any formatter. */
export interface EditedFile {
  /** Requested path, normalized. */
  path: string;
  /** Planner input and output: BOM stripped, LF line endings. */
  baseContent: string;
  newContent: string;
  /** Numbered diff in Pi's edit format. */
  diff: string;
  firstChangedLine?: number;
  entries: EditEntryOutcome[];
}

export interface EditOperationResult extends PatchOperationResult {
  /** Applied files in request order; empty unless the mutation was applied. */
  files: EditedFile[];
}

interface Target {
  rel: string;
  /** The file itself: a final-component symlink is resolved, so the link stays a link. */
  abs: string;
  edits: EditEntry[];
}

export async function executeEditOperation(request: EditOperationRequest): Promise<EditOperationResult> {
  const { cwd, signal, files } = request;
  const edited: EditedFile[] = [];
  const result = await runManagedMutation(request, async () => {
    if (files.length === 0) return "apply_edit requires at least one file.";
    // Entries naming one file, directly or through an alias, are planned
    // together, so the planner's overlap check sees all of them.
    const groups = new Map<string, { rel: string; abs: string; entries: Array<{ edit: EditEntry; file: number; index: number }> }>();
    for (const [file, { path: requested, edits }] of files.entries()) {
      const rel = validatePatchPath(requested);
      const lexical = toFsPath(cwd, rel);
      const key = await mutationQueueKey(lexical);
      if (!groups.has(key)) groups.set(key, { rel, abs: await resolveFinalSymlink(lexical), entries: [] });
      groups.get(key)!.entries.push(...edits.map((edit, index) => ({ edit, file, index })));
    }
    const targets: Target[] = [...groups.values()].map(({ rel, abs, entries }) => {
      const merged = new Set(entries.map((entry) => entry.file)).size > 1;
      return {
        rel, abs,
        edits: entries.map(({ edit, file, index }) =>
          ({ ...edit, label: merged ? `files[${file}].edits[${index}]` : `edit ${index + 1}` })),
      };
    });
    return {
      rows: targets.map(({ rel }) => ({ type: "update_file", path: rel })),
      paths: targets.map(({ abs }) => abs),
      tasks: targets.map(({ abs }, index) => ({ index, type: "update_file", path: abs })),
      tool: "edit",
      progress: { message: `Editing ${plural(targets.length, "file")}...` },
      apply: (report) => applyEdits(targets, signal, report, edited),
    };
  });
  return { ...result, files: result.mutation.outcome === "applied" ? edited : [] };
}

async function applyEdits(
  targets: Target[], signal: AbortSignal | undefined, report: Report, edited: EditedFile[],
): Promise<ApplyOperationsResult> {
  const failure = (outcome: ApplyOperationsResult["outcome"], explanation: string, output: (target: Target, index: number) => string) => ({
    outcome, explanation, fuzz: 0, warnings: [],
    results: targets.map((target, index): ApplyPatchResultEntry =>
      ({ type: "update_file", path: target.rel, status: "failed", output: output(target, index) })),
    ...(signal?.aborted ? { aborted: true } : {}),
  });

  const plans = new Map<Target, { file: EditedFile; replacement: Replacement }>();
  const problems = new Map<Target, string>();
  for (const target of targets) {
    if (signal?.aborted) break;
    try {
      const read = await readTarget(target);
      const { bom, text } = stripBom(read.text);
      const plan = planEdits(normalizeLineEndings(text), target.edits, target.rel);
      const content = bom + restoreLineEndings(plan.newContent, detectLineEnding(text));
      const { diff, firstChangedLine } = generateDiffString(plan.baseContent, plan.newContent);
      plans.set(target, {
        file: { path: target.rel, baseContent: plan.baseContent, newContent: plan.newContent, diff, firstChangedLine, entries: plan.entries },
        replacement: { path: target.abs, name: target.rel, content, mode: read.mode, seen: read.seen },
      });
    } catch (error) {
      problems.set(target, errorMessage(error));
    }
  }
  if (signal?.aborted) {
    const explanation = "Aborted before commit; no files were written.";
    return failure("rejected", explanation, () => explanation);
  }
  if (problems.size) {
    return failure("rejected", `${problems.size} of ${targets.length} file(s) failed validation; no files were written.`,
      (target) => problems.get(target) ?? "Not written: another file failed validation.");
  }

  report(`Writing ${plural(targets.length, "file")}...`);
  let warnings: string[];
  try {
    warnings = await replaceFiles(targets.map((target) => plans.get(target)!.replacement), signal);
  } catch (error) {
    const { touched, stranded, index } = error instanceof ReplaceError ? error : new ReplaceError(errorMessage(error), false);
    const explanation = stranded.length
      ? `${errorMessage(error)}; rollback was incomplete:\n${stranded.join("\n")}`
      : touched ? `${errorMessage(error)}; every swapped file was restored.` : `${errorMessage(error)}; no files were written.`;
    const culprit = index === undefined ? undefined : targets[index]?.rel;
    return failure(stranded.length ? "unknown" : touched ? "rolled-back" : "rejected", explanation,
      (_target, i) => culprit === undefined || i === index ? explanation : `Not written: committing ${culprit} failed.`);
  }

  edited.push(...targets.map((target) => plans.get(target)!.file));
  return {
    outcome: "applied",
    fuzz: 0,
    warnings,
    results: targets.map((target): ApplyPatchResultEntry => {
      const { file } = plans.get(target)!;
      return {
        type: "update_file", path: target.rel, status: "completed",
        output: successText(target.rel, file.entries),
        change: updateChangeFromNumberedDiff({ oldPath: target.rel, newPath: target.rel, diff: file.diff }),
        firstChangedLine: file.firstChangedLine,
      };
    }),
  };
}

/**
 * Edit what a symlink points to, as writeFile would; replacing the link itself
 * would break it. Only the final component is followed: directory symlinks
 * stay in the path. A dangling link resolves to its missing target.
 */
async function resolveFinalSymlink(abs: string): Promise<string> {
  for (let hops = 0; hops < 40; hops++) {
    try {
      if (!(await fs.lstat(abs)).isSymbolicLink()) return abs;
      abs = path.resolve(path.dirname(abs), await fs.readlink(abs));
    } catch {
      return abs; // Missing: readTarget reports it.
    }
  }
  return abs; // A loop: readTarget's O_NOFOLLOW refuses it.
}

// Keep a BOM in the text: stripBom handles it like the edit tool does.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Read through one descriptor: the identity is that of the bytes that were planned. */
async function readTarget({ rel, abs }: Target): Promise<{ text: string; mode: number; seen: FileIdentity }> {
  let handle: fs.FileHandle;
  try {
    // O_NOFOLLOW: the target was resolved during preparation; a new link is a race.
    handle = await fs.open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error(`File not found at path '${rel}'`);
    if (code === "ELOOP") throw new Error(`Refusing to edit ${rel}: symlink loop, or it became a symlink while being edited`);
    throw new Error(`Could not edit file: ${rel}. Error code: ${code ?? errorMessage(error)}.`);
  }
  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile()) throw new Error(`Path is not a regular file: '${rel}'`);
    try { await fs.access(abs, constants.W_OK); }
    catch (error) { throw new Error(`Could not edit file: ${rel}. Error code: ${(error as NodeJS.ErrnoException).code}.`); }
    const bytes = await handle.readFile();
    let text: string;
    try { text = utf8.decode(bytes); }
    catch { throw new Error(`${rel} is not valid UTF-8; it was not edited.`); }
    return { text, mode: Number(stats.mode & 0o7777n), seen: identityOf(stats) };
  } finally {
    await handle.close();
  }
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}
