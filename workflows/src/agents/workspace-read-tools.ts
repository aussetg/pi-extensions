import fs from "node:fs";
import { spawn } from "node:child_process";
import type { JsonValue } from "../types.js";

const OUTPUT_BYTES = 50 * 1024;
const OUTPUT_LINES = 2_000;

export async function executeWorkspaceReadTool(input: {
  name: "read" | "grep" | "find" | "ls";
  path: string;
  payload: Record<string, unknown>;
  signal: AbortSignal;
}): Promise<JsonValue> {
  input.signal.throwIfAborted();
  switch (input.name) {
    case "read":
      return await read(input.path, input.payload);
    case "grep":
      return content(await grep(input.path, input.payload, input.signal));
    case "find":
      return content(await find(input.path, input.payload, input.signal));
    case "ls":
      return content(await list(input.path, input.payload));
  }
}

async function read(
  target: string,
  payload: Record<string, unknown>,
): Promise<JsonValue> {
  const status = await fs.promises.lstat(target);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.size > 512 * 1024 * 1024
  ) {
    throw new Error("Workspace read target is not a bounded regular file");
  }
  const offset = bounded(payload.offset, "read offset", 1, 10_000_000) ?? 1;
  const limit = bounded(payload.limit, "read limit", 1, OUTPUT_LINES)
    ?? OUTPUT_LINES;
  const source = await fs.promises.readFile(target);
  const mimeType = imageMime(source);
  if (mimeType) {
    return {
      content: [{
        type: "image",
        data: source.toString("base64"),
        mimeType,
      }],
    };
  }
  const text = source.toString("utf8");
  const lines = text.split("\n");
  if (offset > lines.length) {
    throw new Error(
      `Offset ${offset} is beyond end of file (${lines.length} lines total)`,
    );
  }
  const selected = lines.slice(offset - 1, offset - 1 + limit).join("\n");
  return content(truncate(selected));
}

async function grep(
  target: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  const pattern = requiredText(payload.pattern, "grep pattern");
  const limit = bounded(payload.limit, "grep limit", 1, 10_000) ?? 100;
  const context = bounded(payload.context, "grep context", 0, 100) ?? 0;
  const argv = [
    "--color=never",
    "--no-heading",
    "--line-number",
    "--with-filename",
    ...(payload.ignoreCase === true ? ["--ignore-case"] : []),
    ...(payload.literal === true ? ["--fixed-strings"] : []),
    ...(context ? ["--context", String(context)] : []),
    ...(typeof payload.glob === "string"
      ? ["--glob", requiredText(payload.glob, "grep glob")]
      : []),
    "--",
    pattern,
    target,
  ];
  const output = await executeBounded("/usr/bin/rg", argv, signal, [0, 1]);
  return truncate(output.split("\n").filter(Boolean).slice(0, limit).join("\n"));
}

async function find(
  target: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  const pattern = requiredText(payload.pattern, "find pattern");
  const limit = bounded(payload.limit, "find limit", 1, 10_000) ?? 1_000;
  const output = await executeBounded("/usr/bin/fd", [
    "--color=never",
    "--glob",
    "--max-results",
    String(limit),
    "--base-directory",
    target,
    "--",
    pattern,
    ".",
  ], signal, [0, 1]);
  return truncate(output.split("\n").filter(Boolean).map(entry =>
    entry.startsWith("./") ? entry.slice(2) : entry
  ).join("\n"));
}

async function list(
  target: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const limit = bounded(payload.limit, "ls limit", 1, 10_000) ?? 500;
  const entries = await fs.promises.readdir(target, { withFileTypes: true });
  return truncate(entries
    .filter(entry => entry.name !== ".git")
    .sort((left, right) => left.name.localeCompare(right.name))
    .slice(0, limit)
    .map(entry => `${entry.name}${entry.isDirectory() ? "/" : ""}`)
    .join("\n"));
}

function content(text: string): JsonValue {
  return {
    content: [{ type: "text", text }],
  };
}

function imageMime(source: Buffer): string | undefined {
  if (source.subarray(0, 8).equals(
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  )) return "image/png";
  if (source[0] === 0xff && source[1] === 0xd8) return "image/jpeg";
  if (source.subarray(0, 6).toString("ascii").match(/^GIF8[79]a$/u)) {
    return "image/gif";
  }
  if (
    source.subarray(0, 4).toString("ascii") === "RIFF"
    && source.subarray(8, 12).toString("ascii") === "WEBP"
  ) return "image/webp";
  return undefined;
}

function truncate(source: string): string {
  const lines = source.split("\n").slice(0, OUTPUT_LINES).join("\n");
  const bytes = Buffer.from(lines, "utf8");
  if (bytes.length <= OUTPUT_BYTES) return lines;
  return bytes.subarray(0, OUTPUT_BYTES).toString("utf8");
}

function requiredText(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || value.length === 0
    || Buffer.byteLength(value, "utf8") > 4_096
    || value.includes("\0")
  ) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function bounded(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value < minimum
    || value > maximum
  ) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

async function executeBounded(
  executable: string,
  argv: string[],
  signal: AbortSignal,
  accepted: number[],
): Promise<string> {
  const child = spawn(executable, argv, {
    cwd: "/",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    },
  });
  const output: Buffer[] = [];
  const errors: Buffer[] = [];
  let bytes = 0;
  let truncated = false;
  const append = (chunks: Buffer[], chunk: Buffer) => {
    const remaining = Math.max(0, OUTPUT_BYTES - bytes);
    chunks.push(chunk.subarray(0, remaining));
    bytes += Math.min(chunk.length, remaining);
    if (remaining < chunk.length) {
      truncated = true;
      child.kill("SIGTERM");
    }
  };
  child.stdout.on("data", chunk => append(output, Buffer.from(chunk)));
  child.stderr.on("data", chunk => append(errors, Buffer.from(chunk)));
  const abort = () => child.kill("SIGTERM");
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    signal.throwIfAborted();
    if ((code === null && !truncated) || (
      code !== null && !accepted.includes(code)
    )) {
      throw new Error(
        Buffer.concat(errors).toString("utf8").trim()
        || `${executable} exited ${String(code)}`,
      );
    }
    return Buffer.concat(output).toString("utf8").trimEnd();
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
