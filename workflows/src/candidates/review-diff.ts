import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const GIT = "/usr/bin/git";
const STDERR_LIMIT_BYTES = 64 * 1024;

export class WorkflowCandidateReviewDiffError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowCandidateReviewDiffError";
  }
}

/**
 * Produce a complete, deterministic Git binary patch between two admitted
 * candidate trees. The temporary symlinks give the patch stable
 * baseline/ and candidate/ path names without copying either tree.
 */
export async function generateCandidateReviewDiff(options: {
  baselineRoot: string;
  candidateRoot: string;
  temporaryRoot: string;
  maximumBytes: number;
  signal: AbortSignal;
}): Promise<string> {
  options.signal.throwIfAborted();
  if (!Number.isSafeInteger(options.maximumBytes) || options.maximumBytes < 1) {
    throw new WorkflowCandidateReviewDiffError(
      "Candidate diff exceeds the adversarial-review input budget",
    );
  }
  const [baselineRoot, candidateRoot] = await Promise.all([
    canonicalDirectory(options.baselineRoot, "Candidate diff baseline"),
    canonicalDirectory(options.candidateRoot, "Candidate diff workspace"),
  ]);
  if (baselineRoot === candidateRoot) {
    throw new Error("Candidate diff roots must be distinct");
  }

  const temporaryRoot = path.resolve(options.temporaryRoot);
  await fs.promises.mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
  const scratch = await fs.promises.mkdtemp(
    path.join(temporaryRoot, ".candidate-review-diff-"),
  );
  try {
    await Promise.all([
      fs.promises.symlink(baselineRoot, path.join(scratch, "baseline")),
      fs.promises.symlink(candidateRoot, path.join(scratch, "candidate")),
    ]);
    const body = await gitDiff(scratch, options.maximumBytes, options.signal);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch {
      throw new WorkflowCandidateReviewDiffError(
        "Candidate diff is not valid UTF-8 for adversarial review",
      );
    }
  } finally {
    await fs.promises.rm(scratch, { recursive: true, force: true });
  }
}

async function canonicalDirectory(input: string, label: string): Promise<string> {
  const requested = path.resolve(input);
  const stat = await fs.promises.lstat(requested);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a real directory`);
  }
  const canonical = await fs.promises.realpath(requested);
  if (canonical !== requested) throw new Error(`${label} path contains a symlink`);
  return canonical;
}

async function gitDiff(
  cwd: string,
  maximumBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted();
  return await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(GIT, [
      "diff",
      "--no-index",
      "--binary",
      "--full-index",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--",
      "baseline/",
      "candidate/",
    ], {
      cwd,
      env: {
        GIT_CEILING_DIRECTORIES: cwd,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_SYSTEM: "/dev/null",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        PATH: "/usr/bin:/bin",
      },
      signal,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let tooLarge = false;
    let childError: unknown;
    let settled = false;

    const finish = (error?: unknown, body?: Buffer): void => {
      if (settled) return;
      settled = true;
      if (error !== undefined) reject(error);
      else resolve(body ?? Buffer.alloc(0));
    };

    child.stdout.on("data", (value: Buffer) => {
      if (tooLarge) return;
      stdoutBytes += value.length;
      if (stdoutBytes > maximumBytes) {
        tooLarge = true;
        child.kill("SIGKILL");
        return;
      }
      stdout.push(value);
    });
    child.stderr.on("data", (value: Buffer) => {
      if (stderrBytes >= STDERR_LIMIT_BYTES) return;
      const remaining = STDERR_LIMIT_BYTES - stderrBytes;
      const chunk = value.subarray(0, remaining);
      stderr.push(chunk);
      stderrBytes += chunk.length;
    });
    child.once("error", error => {
      childError = error;
    });
    child.once("close", code => {
      if (signal.aborted) {
        finish(signal.reason ?? childError ?? new Error("Candidate diff capture aborted"));
        return;
      }
      if (childError !== undefined) {
        finish(childError);
        return;
      }
      if (tooLarge) {
        finish(new WorkflowCandidateReviewDiffError(
          "Candidate diff exceeds the adversarial-review input budget",
        ));
        return;
      }
      if (code !== 0 && code !== 1) {
        const detail = Buffer.concat(stderr).toString("utf8").trim();
        finish(new Error(`Git could not produce the candidate review diff${detail ? `: ${detail}` : ""}`));
        return;
      }
      finish(undefined, Buffer.concat(stdout));
    });
  });
}
