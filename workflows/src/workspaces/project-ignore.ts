import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { btrfsExclusions } from "./btrfs-native.js";
import { readBoundedTextFile } from "../persistence/safe-paths.js";
import { bytewise, MAXIMUM_IGNORE_POLICY_BYTES, parseProjectIgnorePolicy, projectIgnoreMatcher, type ProjectIgnorePolicy } from "./project-ignore-policy.js";
import { WORKFLOW_STORAGE_POLICY } from "./storage-policy.js";
import { DIR, fd } from "../runtime/held.js";

/** Bound of one project's ignored set, far above what a project declares. */
export const MAXIMUM_IGNORED_PATHS = 65_536;

/** `node_modules` is the one ignored tree a verification command (`npm test`)
 * needs in place. It is copied into the private baseline like source, but,
 * like every ignored path, it is never compared, selected or applied. */
const IMPORTED_IGNORED_NAME = "node_modules";

/** Strictly bytewise-sorted exact paths with no path below another. */
export function canonicalIgnoredPaths(paths: Iterable<string>): string[] {
  const sorted = [...new Set(paths)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const kept = new Set<string>();
  for (const value of sorted) {
    const parts = value.split("/");
    if (!parts.slice(1).some((_, index) => kept.has(parts.slice(0, index + 1).join("/")))) kept.add(value);
  }
  const canonical = [...kept];
  if (canonical.length > MAXIMUM_IGNORED_PATHS) {
    throw new Error(`Project ignores ${canonical.length} paths; at most ${MAXIMUM_IGNORED_PATHS} are admitted`);
  }
  for (const value of canonical) {
    try { btrfsExclusions([value]); } catch {
      throw new Error(`Ignored project path ${JSON.stringify(value)} cannot be represented in private storage`);
    }
  }
  return [...btrfsExclusions(canonical)];
}

/** Paths left out of the private baseline import. */
export function importExclusions(ignored: readonly string[]): string[] {
  return ignored.filter(value => path.posix.basename(value) !== IMPORTED_IGNORED_NAME);
}

/** Snapshot all policy inputs as the user, before private admission. No
 * rules or index from the worker or a later host edit can change this policy. */
export async function snapshotProjectIgnores(projectRoot: string, signal?: AbortSignal): Promise<{
  ignored: string[]; ignorePolicy: ProjectIgnorePolicy | null;
}> {
  const top = await git(projectRoot, ["rev-parse", "--show-toplevel"], signal, [128]);
  if (top === undefined) return { ignored: [], ignorePolicy: null };
  const repository = top.replace(/\n$/u, "");
  const prefix = path.relative(repository, projectRoot);
  if (prefix === ".." || prefix.startsWith("../") || path.isAbsolute(prefix)) throw new Error("Git project escaped repository");
  const [trackedOutput, rulesOutput, info, global, caseOutput] = await Promise.all([
    git(projectRoot, ["ls-files", "-z", "--cached"], signal),
    // Include ignore files even when their own names are ignored. Git reads
    // them too. Only names, never ignored dependency contents, are discovered.
    git(projectRoot, ["ls-files", "-z", "--cached", "--others", "--", ".gitignore", ":(glob)**/.gitignore"], signal),
    git(projectRoot, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], signal),
    git(projectRoot, ["config", "--path", "--get", "core.excludesFile"], signal, [1]),
    git(projectRoot, ["config", "--type=bool", "--get", "core.ignorecase"], signal, [1]),
  ]);
  const split = (output: string) => output.split("\0").filter(Boolean);
  const tracked = [...new Set(split(trackedOutput!))].sort(bytewise);
  const names = new Set<string>();
  const ancestors = prefix ? ["", ...prefix.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/"))] : [""];
  for (const base of ancestors) names.add(path.posix.join(base, ".gitignore"));
  for (const name of split(rulesOutput!)) {
    if (path.posix.basename(name) === ".gitignore") names.add(path.posix.join(prefix, name));
  }
  // Git does not consult files below an excluded directory. Avoid reading
  // irrelevant rules in dependencies, including oversized or unreadable ones.
  const bases = [...new Set([...names].map(name => path.posix.dirname(name)).filter(base => base !== "."))];
  const ignoredBases = new Set((await git(repository, ["check-ignore", "-z", "--stdin"], signal, [1],
    bases.map(base => `${base}/\0`).join("")) ?? "").split("\0").filter(Boolean));
  const sources: Array<{ base: string; content: string }> = [];
  let bytes = 0;
  async function read(file: string, base: string, follow = false) {
    signal?.throwIfAborted();
    try {
      if (follow) file = await fs.promises.realpath(file);
      const stat = await fs.promises.lstat(file);
      // Git never follows a .gitignore symlink in the working tree.
      if (stat.isSymbolicLink()) return;
      if (sources.length >= 4096) throw new Error("Workflow project ignore policy exceeds rule-file bound");
      const content = await readBoundedTextFile(file, MAXIMUM_IGNORE_POLICY_BYTES - bytes);
      bytes += Buffer.byteLength(content);
      sources.push({ base, content });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const globalFile = global === undefined
    ? path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "git/ignore")
    : global.replace(/\n$/u, "");
  if (globalFile) await read(path.resolve(projectRoot, globalFile), "", true);
  await read(info!.replace(/\n$/u, ""), "", true);
  for (const name of [...names].sort((a, b) => a.split("/").length - b.split("/").length || bytewise(a, b))) {
    const base = path.posix.dirname(name);
    if (!ignoredBases.has(`${base}/`)) await read(path.join(repository, name), base === "." ? "" : base);
  }
  const ignorePolicy = parseProjectIgnorePolicy({
    format: "pi-workflow-project-ignore", prefix, ignoreCase: caseOutput?.trim() === "true", tracked, sources,
  });
  const root = await fs.promises.open(projectRoot, DIR);
  try {
    return { ignored: [...await listTreeIgnoredPaths(root, [], ignorePolicy, { skipGit: true, signal })], ignorePolicy };
  } finally { await root.close(); }
}

/** Names and directory types only. Match new names before native content
 * hashing; a directory full of ignored files is not itself an ignored name. */
export async function listTreeIgnoredPaths(
  root: fs.promises.FileHandle, ignored: readonly string[], policy: ProjectIgnorePolicy | null,
  options: { skipGit?: boolean; signal?: AbortSignal } = {},
): Promise<readonly string[]> {
  if (!policy || !policy.sources.length) return ignored;
  const matches = projectIgnoreMatcher(policy), known = new Set(ignored), found = [...ignored];
  const limits = WORKFLOW_STORAGE_POLICY.inventory, device = (await root.stat()).dev;
  let entries = 0, pathBytes = 0;
  async function walk(directory: fs.promises.FileHandle, prefix: string, depth: number): Promise<void> {
    if (depth > limits.maximumDepth) throw new Error("Project ignore discovery exceeds depth bound");
    const listing = await fs.promises.opendir(`${fd(directory)}/.`);
    for await (const entry of listing) {
      options.signal?.throwIfAborted();
      if (!prefix && options.skipGit && entry.name === ".git") continue;
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      const bytes = Buffer.byteLength(name);
      if (++entries > limits.maximumEntries || bytes > limits.maximumPathBytes
        || (pathBytes += bytes) > limits.maximumAggregatePathBytes) {
        throw new Error("Project ignore discovery exceeds path bounds");
      }
      if (known.has(name)) continue;
      if (matches(name, entry.isDirectory())) { found.push(name); continue; }
      if (entry.isDirectory()) {
        const child = await fs.promises.open(`${fd(directory)}/${entry.name}`, DIR);
        try {
          if ((await child.stat()).dev !== device) throw new Error("Project ignore discovery crossed a filesystem");
          await walk(child, name, depth + 1);
        } finally { await child.close(); }
      }
    }
  }
  await walk(root, "", 0);
  return canonicalIgnoredPaths(found);
}

async function git(projectRoot: string, args: string[], signal?: AbortSignal, absent: number[] = [], input = ""): Promise<string | undefined> {
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: os.homedir(), LC_ALL: "C" };
  if (process.env.XDG_CONFIG_HOME) env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
  return new Promise<string | undefined>((resolve, reject) => {
    const child = execFile("/usr/bin/git", [
      "-C", projectRoot, "--no-optional-locks", "-c", "core.fsmonitor=false",
      ...args,
    ], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000, ...(signal ? { signal } : {}) },
    (error, stdout, stderr) => {
      if (!error) resolve(stdout);
      else if (absent.includes(Number((error as { code?: unknown }).code))
        && ((error as { code?: unknown }).code !== 128 || /not a git repository/u.test(stderr))) resolve(undefined);
      else reject(new Error(`git ls-files in ${projectRoot} failed: ${stderr.trim() || error.message}`));
    });
    child.stdin?.on("error", error => { if ((error as NodeJS.ErrnoException).code !== "EPIPE") reject(error); });
    child.stdin?.end(input);
  });
}
