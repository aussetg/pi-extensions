import { randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  copyFile,
  open,
  rename,
  rm,
  type FileHandle,
} from "node:fs/promises";
import {
  cleanShellPtyArtifacts,
  safeBashModelText,
} from "./bash-model-output.ts";
import { collapseCarriageReturns, isVisibleFrame, stripAnsiEscapes } from "./shell-ansi.ts";
import { isRecord } from "./util.ts";

const SHELL_CLEANING_CARRY_BYTES = 16 * 1024;
const POSSIBLY_DIRTY_SHELL_TEXT = /[\x00-\x08\x0b-\x1f\x7f\ufffd]/;

export type ShellFullOutputCleanupResult =
  | "unchanged"
  | "reflink"
  | "rewrite"
  | "failed";

type SourceChunk = {
  rawBytes: Buffer;
  rawText: string;
  /** Frames of an unfinished line that a later `\r` frame has overwritten. */
  overwritten?: boolean;
};

export async function cleanShellFullOutputFile(details: unknown): Promise<void> {
  if (!isRecord(details) || typeof details.fullOutputPath !== "string") return;
  await cleanShellFullOutputFilePath(details.fullOutputPath);
}

/**
 * Clean a completed Bash output file without rewriting the common, already
 * clean case. On Btrfs, the first dirty chunk creates a reflink and only the
 * suffix from that chunk onward is rewritten; the untouched prefix remains
 * shared CoW data. Other filesystems fall back to a conventional atomic
 * rewrite only after dirtiness has been established.
 */
export async function cleanShellFullOutputFilePath(
  outputPath: string,
): Promise<ShellFullOutputCleanupResult> {
  const tempBase = `${outputPath}.rich-tools-cleaning-${process.pid}-${randomUUID()}`;

  try {
    const reflinkResult = await cleanWithReflink(outputPath, `${tempBase}-reflink`);
    if (reflinkResult !== "rewrite") return reflinkResult;

    await rewriteCleanedFile(outputPath, `${tempBase}-rewrite`);
    return "rewrite";
  } catch {
    await Promise.all([
      rm(`${tempBase}-reflink`, { force: true }).catch(() => {}),
      rm(`${tempBase}-rewrite`, { force: true }).catch(() => {}),
    ]);
    // Best effort. The in-memory tool result is still stripped for model context.
    return "failed";
  }
}

export function contextShellText(rawText: string): string {
  return safeBashModelText(plainShellText(rawText));
}

/** Output without colour-PTY artifacts, ANSI escapes or overwritten progress frames: the data scripts receive. */
export function plainShellText(rawText: string): string {
  return collapseCarriageReturns(stripAnsiEscapes(cleanShellPtyArtifacts(rawText)));
}

async function cleanWithReflink(
  outputPath: string,
  tempPath: string,
): Promise<"unchanged" | "reflink" | "rewrite"> {
  let target: FileHandle | undefined;
  let targetOffset = 0;
  let firstChunk = true;
  let renamed = false;

  try {
    for await (const chunk of cleanedSourceChunks(outputPath)) {
      const cleaned = cleanChunk(chunk, firstChunk);
      firstChunk = false;

      if (!target && cleaned === chunk.rawText) {
        // Before the first change, target offsets are source byte offsets. Use
        // raw byte lengths so malformed UTF-8 in binary output stays aligned.
        targetOffset += chunk.rawBytes.length;
        continue;
      }

      if (!target) {
        target = await openReflink(outputPath, tempPath);
        if (!target) return "rewrite";
      }

      targetOffset += await writeText(target, cleaned, targetOffset);
    }

    if (!target) return "unchanged";
    await target.truncate(targetOffset);
    await target.close();
    target = undefined;
    await rename(tempPath, outputPath);
    renamed = true;
    return "reflink";
  } finally {
    await target?.close().catch(() => {});
    if (!renamed) await rm(tempPath, { force: true }).catch(() => {});
  }
}

async function openReflink(
  outputPath: string,
  tempPath: string,
): Promise<FileHandle | undefined> {
  try {
    await copyFile(outputPath, tempPath, constants.COPYFILE_FICLONE_FORCE);
    return await open(tempPath, "r+");
  } catch {
    await rm(tempPath, { force: true }).catch(() => {});
    return undefined;
  }
}

async function rewriteCleanedFile(
  outputPath: string,
  tempPath: string,
): Promise<void> {
  let target: FileHandle | undefined;
  let targetOffset = 0;
  let firstChunk = true;
  let renamed = false;

  try {
    target = await open(tempPath, "wx");
    for await (const chunk of cleanedSourceChunks(outputPath)) {
      const cleaned = cleanChunk(chunk, firstChunk);
      firstChunk = false;
      targetOffset += await writeText(target, cleaned, targetOffset);
    }

    await target.close();
    target = undefined;
    await rename(tempPath, outputPath);
    renamed = true;
  } finally {
    await target?.close().catch(() => {});
    if (!renamed) await rm(tempPath, { force: true }).catch(() => {});
  }
}

async function* cleanedSourceChunks(outputPath: string): AsyncGenerator<SourceChunk> {
  const source = createReadStream(outputPath);
  let carry = Buffer.alloc(0);

  try {
    for await (const value of source) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      const text = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
      const { length, overwritten } = nextCut(text);
      if (length === 0) {
        carry = text;
        continue;
      }

      const rawBytes = text.subarray(0, length);
      carry = Buffer.from(text.subarray(length));
      yield { rawBytes, rawText: rawBytes.toString("utf8"), overwritten };
    }

    if (carry.length > 0) {
      yield { rawBytes: carry, rawText: carry.toString("utf8") };
    }
  } finally {
    source.destroy();
  }
}

/**
 * How much of the buffer to clean now. A line with `\r` frames is never split,
 * since only its last frame survives; while it is unfinished, the frames
 * already overwritten are dropped, so a long progress bar stays bounded.
 */
function nextCut(text: Buffer): { length: number; overwritten?: boolean } {
  const end = utf8BoundaryAtOrBefore(text, Math.max(0, text.length - SHELL_CLEANING_CARRY_BYTES));
  if (end === 0) return { length: 0 };

  const lineStart = text.lastIndexOf(0x0a, end - 1) + 1;
  const newline = text.indexOf(0x0a, lineStart);
  const line = text.subarray(lineStart, newline === -1 ? text.length : newline);
  if (!line.includes(0x0d)) return { length: end };
  if (lineStart > 0) return { length: lineStart };
  if (newline !== -1) return { length: newline + 1 };

  // The last frame may be incomplete, even an escape cut in half: keep the
  // visible frame before it too, unless it is too long to be only an escape.
  let frameEnd = line.length;
  while (frameEnd > 0) {
    const frameStart = line.lastIndexOf(0x0d, frameEnd - 1) + 1;
    const frame = line.subarray(frameStart, frameEnd);
    const visible = frameEnd === line.length
      ? frame.length > SHELL_CLEANING_CARRY_BYTES
      : isVisibleFrame(frame.toString("utf8"));
    if (visible) return { length: frameStart, overwritten: true };
    frameEnd = frameStart - 1;
  }
  return { length: 0 };
}

function cleanChunk({ rawText, overwritten }: SourceChunk, firstChunk: boolean): string {
  if (overwritten) return "";
  if (
    !POSSIBLY_DIRTY_SHELL_TEXT.test(rawText) &&
    !(firstChunk && rawText.startsWith("^@"))
  ) {
    return rawText;
  }
  return contextShellText(rawText);
}

function utf8BoundaryAtOrBefore(buffer: Buffer, index: number): number {
  while (
    index > 0 &&
    index < buffer.length &&
    (buffer[index]! & 0xc0) === 0x80
  ) {
    index -= 1;
  }
  return index;
}

async function writeText(
  target: FileHandle,
  text: string,
  position: number,
): Promise<number> {
  const data = Buffer.from(text, "utf8");
  let written = 0;
  while (written < data.length) {
    const result = await target.write(
      data,
      written,
      data.length - written,
      position + written,
    );
    if (result.bytesWritten === 0) throw new Error("Could not write cleaned Bash output");
    written += result.bytesWritten;
  }
  return written;
}
