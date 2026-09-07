/** Global output limits and durable full-output persistence. */

import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
  type TruncationResult,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TruncatedToolOutput {
  text: string;
  truncation?: TruncationResult;
  fullOutputPath?: string;
}

export async function truncateToolOutput(
  text: string,
  tempPrefix: string,
  filename: string,
): Promise<TruncatedToolOutput> {
  const truncation = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  if (!truncation.truncated) return { text };

  const tempDir = await mkdtemp(join(tmpdir(), tempPrefix));
  const fullOutputPath = join(tempDir, filename);
  await withFileMutationQueue(fullOutputPath, () => writeFile(fullOutputPath, text, "utf8"));

  let truncatedText = truncation.content;
  truncatedText += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`;
  truncatedText += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
  truncatedText += ` Full output saved to: ${fullOutputPath}]`;

  return {
    text: truncatedText,
    truncation,
    fullOutputPath,
  };
}
