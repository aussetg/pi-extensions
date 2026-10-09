import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import type { PatchOperationPreview } from "./patch-operation-contract.ts";
import type { ApplyPatchResultEntry } from "./types.ts";

// Evidence is optional and bounded independently of the mutation admission limits.
const MAX_FILE_BYTES = 512 * 1024;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_PREVIEW_BYTES = 96 * 1024;
type Snapshot = { content: string | null } | { reason: string };

async function snapshot(file: string, budget: { bytes: number }): Promise<Snapshot> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) return { reason: "not a regular file" };
    if (stat.size > MAX_FILE_BYTES || stat.size > budget.bytes) return { reason: "snapshot size limit" };
    // Bound reads even if a concurrent external writer grows the file.
    const buffer = Buffer.alloc(Math.min(MAX_FILE_BYTES, budget.bytes) + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size === buffer.length) return { reason: "snapshot size limit" };
    budget.bytes -= size;
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size));
    if (content.includes("\0")) return { reason: "binary content" };
    return { content };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { content: null };
    return { reason: "snapshot unavailable (unreadable, symlink, or invalid UTF-8)" };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function parentIdentity(directory: string): Promise<string> {
  try { return await realpath(directory); }
  catch (error) {
    const parent = path.dirname(directory);
    if (parent === directory || !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    return path.join(await parentIdentity(parent), path.basename(directory));
  }
}

/** No later reads: finish() must run after formatting, before releasing queues. */
export async function beginPatchPreview(paths: string[]): Promise<() => Promise<PatchOperationPreview>> {
  const before = new Map<string, Snapshot>();
  const budget = { bytes: MAX_SNAPSHOT_BYTES };
  for (const original of new Set(paths)) {
    let file = original;
    // Deduplicate directory aliases, never dereference a final-component symlink.
    try { file = path.join(await parentIdentity(path.dirname(original)), path.basename(original)); } catch {}
    if (!before.has(file)) before.set(file, await snapshot(file, budget));
  }
  return async () => {
    const afterBudget = { bytes: MAX_SNAPSHOT_BYTES };
    const pairs: Pair[] = [];
    for (const [file, old] of before) pairs.push({ path: file, old, next: await snapshot(file, afterBudget) });
    return previewPairs(pairs);
  };
}

/**
 * The same bounded evidence when the before state was saved elsewhere (a
 * Bash command's declared files): `before` is the snapshot file, or null
 * when the file did not exist. Reads the final state at `path`.
 */
export async function previewChanges(changes: Array<{ path: string; before: string | null }>): Promise<PatchOperationPreview> {
  const beforeBudget = { bytes: MAX_SNAPSHOT_BYTES };
  const afterBudget = { bytes: MAX_SNAPSHOT_BYTES };
  const pairs: Pair[] = [];
  for (const change of changes) {
    pairs.push({
      path: change.path,
      old: change.before === null ? { content: null } : await snapshot(change.before, beforeBudget),
      next: await snapshot(change.path, afterBudget),
    });
  }
  return previewPairs(pairs);
}

type Pair = { path: string; old: Snapshot; next: Snapshot };

function previewPairs(pairs: Pair[]): PatchOperationPreview {
  const preview: PatchOperationPreview = { basis: "before-to-final", results: [], omitted: [] };
  let remaining = MAX_PREVIEW_BYTES;
  const deadline = Date.now() + 500;
  for (const { path: file, old, next } of pairs) {
    if ("reason" in old || "reason" in next) {
      preview.omitted.push({ path: file, reason: "reason" in old ? old.reason : (next as { reason: string }).reason });
      continue;
    }
    if (old.content === next.content) continue;
    let entry: ApplyPatchResultEntry;
    if (old.content === null) {
      entry = { type: "create_file", path: file, status: "completed", change: { type: "add", content: next.content! } };
    } else if (next.content === null) {
      entry = { type: "delete_file", path: file, status: "completed", change: { type: "delete", content: old.content } };
    } else {
      if (Date.now() >= deadline) {
        preview.omitted.push({ path: file, reason: "diff computation limit" });
        continue;
      }
      // Stable labels: filesystem paths are stored separately, not interpolated
      // into a diff header where tabs/newlines could change its interpretation.
      const unifiedDiff = createTwoFilesPatch("before", "after", old.content, next.content, "", "", {
        context: 3, timeout: 100, maxEditLength: 10_000,
      });
      if (unifiedDiff === undefined) {
        preview.omitted.push({ path: file, reason: "diff computation limit" });
        continue;
      }
      entry = { type: "update_file", path: file, status: "completed", change: { type: "update", unifiedDiff } };
    }
    const size = Buffer.byteLength(JSON.stringify(entry));
    if (size > remaining) {
      preview.omitted.push({ path: file, reason: "diff size limit" });
    } else {
      preview.results.push(entry);
      remaining -= size;
    }
  }
  return preview;
}
