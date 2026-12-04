import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { canonicalIgnoredPaths, importExclusions, snapshotProjectIgnores } from "../src/workspaces/project-ignore.js";
import { MAXIMUM_IGNORE_POLICY_BYTES, parseProjectIgnorePolicy, projectIgnoreMatcher } from "../src/workspaces/project-ignore-policy.js";
import { parseWorkflowRunProjectContext, workflowRunProjectSource } from "../src/persistence/run-project-root.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});
async function project() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-ignore-"));
  roots.push(root);
  return root;
}

it("keeps one bytewise-sorted entry per ignored subtree", () => {
  expect(canonicalIgnoredPaths(["b", ".ruff_cache/x", "a-b", ".ruff_cache", "a/c", "a", "b"]))
    .toEqual([".ruff_cache", "a", "a-b", "b"]);
  expect(() => canonicalIgnoredPaths(["bad\\name"])).toThrow("cannot be represented");
  expect(() => canonicalIgnoredPaths([".pi-workflow-store"])).toThrow("cannot be represented");
});

it("imports node_modules trees but no other ignored path", () => {
  expect(importExclusions([".agent", "pkg/node_modules", "node_modules", "target"])).toEqual([".agent", "target"]);
});

it("asks git for untracked ignored paths below the project root only", async () => {
  const root = await project();
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", root, ...args], {
    env: { PATH: "/usr/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1" }, stdio: "pipe" });
  git("init", "-q");
  await fs.promises.writeFile(path.join(root, ".gitignore"), "node_modules/\n*.log\ndist/\n");
  await fs.promises.mkdir(path.join(root, "pkg/node_modules/dep"), { recursive: true });
  await fs.promises.writeFile(path.join(root, "pkg/node_modules/dep/index.js"), "");
  await fs.promises.writeFile(path.join(root, "pkg/.gitignore"), "cache/\n");
  await fs.promises.mkdir(path.join(root, "pkg/cache"));
  await fs.promises.writeFile(path.join(root, "pkg/cache/x"), "");
  await fs.promises.writeFile(path.join(root, "debug.log"), "");
  await fs.promises.mkdir(path.join(root, "dist"));
  await fs.promises.writeFile(path.join(root, "dist/kept.js"), "tracked despite the pattern");
  await fs.promises.writeFile(path.join(root, "dist/built.js"), "");
  await fs.promises.writeFile(path.join(root, "src.js"), "");
  git("add", "-f", "dist/kept.js");
  expect((await snapshotProjectIgnores(root)).ignored).toEqual(["debug.log", "dist/built.js", "pkg/cache", "pkg/node_modules"]);
  expect((await snapshotProjectIgnores(path.join(root, "pkg"))).ignored).toEqual(["cache", "node_modules"]);
});

it("treats a project outside git as ignoring nothing", async () => {
  expect((await snapshotProjectIgnores(await project())).ignored).toEqual([]);
});

it("admits only the canonical project context", () => {
  const binding = { canonicalRoot: "/home/u/p", cwdRelative: "." };
  const source = workflowRunProjectSource("/home/u/p", [".agent", "node_modules"]);
  expect(parseWorkflowRunProjectContext(source, binding)).toEqual({ projectRoot: "/home/u/p", ignored: [".agent", "node_modules"], ignorePolicy: null });
  expect(() => parseWorkflowRunProjectContext(workflowRunProjectSource("/home/u/p", ["b", "a"]), binding))
    .toThrow("not canonical");
  expect(() => parseWorkflowRunProjectContext(`${JSON.stringify({ projectRoot: "/home/u/p" })}\n`, binding))
    .toThrow("ignore policy");
});

async function repository() {
  const root = await project();
  vi.stubEnv("HOME", root);
  vi.stubEnv("XDG_CONFIG_HOME", path.join(root, ".config"));
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", root, ...args], { stdio: "pipe" });
  git("init", "-q");
  async function write(name: string, content: string) {
    await fs.promises.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.promises.writeFile(path.join(root, name), content);
  }
  return { root, git, write };
}

it("captures patterns for names that do not exist, preserves tracked exceptions and freezes host policy", async () => {
  const { root, git, write } = await repository();
  await write(".gitignore", "*.log\nbuild/\n");
  await write("tracked.log", "tracked");
  git("add", "-f", "tracked.log");
  const snapshot = await snapshotProjectIgnores(root);
  expect(snapshot.ignored).toEqual([]);
  const matches = projectIgnoreMatcher(snapshot.ignorePolicy!);
  expect(matches("new.log", false)).toBe(true);
  expect(matches("build", true)).toBe(true);
  expect(matches("build", false)).toBe(false);
  expect(matches("tracked.log", false)).toBe(false);
  await write(".gitignore", "!new.log\n*.ts\n");
  await write("later.log", "now tracked");
  git("add", "-f", "later.log");
  expect(matches("new.log", false)).toBe(true);
  expect(matches("later.log", false)).toBe(true);
  expect(matches("source.ts", false)).toBe(false);
  expect(() => (snapshot.ignorePolicy!.sources as unknown[]).push({})).toThrow();
});

it("matches Git for nested, anchored, escaped, global and info/exclude rules on new paths", async () => {
  const { root, git, write } = await repository();
  await write(".config/git/ignore", "*.global\nfolder/\n*.tmp\n");
  await write(".git/info/exclude", "!from-info.global\n*.info\n");
  await write(".gitignore", "\uFEFF!folder/\n*.log\n!keep.log\n/build/ \ndist/\nspace\\ \n\\#hash\n\\!bang\n[[:digit:]].dat\n");
  await write("pkg/.gitignore", "*.tmp\n!keep.tmp\n/root-only\ncache/ \n");
  await write("special[dir]/.gitignore", "*.local\n!keep.local\n");
  await write("dist/tracked.log", "tracked");
  git("add", "-f", "dist/tracked.log");
  const { ignorePolicy } = await snapshotProjectIgnores(root);
  const matches = projectIgnoreMatcher(ignorePolicy!);
  const names = [
    "new.log", "keep.log", "pkg/keep.log", "pkg/new.tmp", "pkg/keep.tmp",
    "outside/new.tmp", "pkg/root-only", "pkg/deep/root-only",
    "pkg/cache/new.txt", "pkg/deep/cache/new.txt", "pkg/deep/new.tmp",
    "special[dir]/new.local", "special[dir]/keep.local", "outside/new.local",
    "file.global", "from-info.global", "file.info", "folder/new.txt",
    "build/new.txt", "other/build/new.txt", "dist/new.log", "dist/tracked.log",
    "space ", "#hash", "!bang", "3.dat", "d.dat",
  ];
  for (const name of names) await write(name, "");
  const output = execFileSync("/usr/bin/git", ["-C", root, "check-ignore", "-z", "--stdin"], {
    input: `${names.join("\0")}\0`, encoding: "utf8",
  });
  const expected = new Set(output.split("\0").filter(Boolean));
  for (const name of names) expect(matches(name, false), name).toBe(expected.has(name));
  expect(matches("dist", true)).toBe(false);
});

it("captures ancestor and nested rules when the project is below the Git root", async () => {
  const { root, write } = await repository();
  await write(".gitignore", "*.log\n/repo-only\n");
  await write("pkg/.gitignore", "*.tmp\n/local-only\n");
  await write("pkg/child/.gitignore", "!keep.tmp\n");
  const { ignorePolicy } = await snapshotProjectIgnores(path.join(root, "pkg"));
  const matches = projectIgnoreMatcher(ignorePolicy!);
  expect(ignorePolicy!.prefix).toBe("pkg");
  expect(matches("child/new.log", false)).toBe(true);
  expect(matches("new.tmp", false)).toBe(true);
  expect(matches("child/keep.tmp", false)).toBe(false);
  expect(matches("local-only", false)).toBe(true);
  expect(matches("child/local-only", false)).toBe(false);
  expect(matches("repo-only", false)).toBe(false);
});

it("uses configured global excludes, case folding and even an ignored .gitignore", async () => {
  const { root, git, write } = await repository();
  await write("global-ignore", "*.global\n");
  git("config", "core.excludesFile", "global-ignore");
  git("config", "core.ignorecase", "true");
  await write(".gitignore", "*.gitignore\n");
  await write("pkg/.gitignore", "*.LOG\n");
  const { ignorePolicy } = await snapshotProjectIgnores(root);
  const matches = projectIgnoreMatcher(ignorePolicy!);
  expect(matches("new.global", false)).toBe(true);
  expect(matches("pkg/new.log", false)).toBe(true);
  expect(matches("outside/new.log", false)).toBe(false);
  // A directory containing only ignored files remains available for new,
  // non-ignored names; it must not become a permanent subtree exclusion.
  expect((await snapshotProjectIgnores(root)).ignored).not.toContain("pkg");
});

it("does not follow .gitignore symlinks or invent policy outside Git", async () => {
  const { root, write } = await repository();
  await write("rules", "*.log\n");
  await fs.promises.symlink("rules", path.join(root, ".gitignore"));
  expect(projectIgnoreMatcher((await snapshotProjectIgnores(root)).ignorePolicy!)("new.log", false)).toBe(false);
  expect(await snapshotProjectIgnores(await project())).toEqual({ ignored: [], ignorePolicy: null });
});

it("does not read rules below excluded directories or collapse merely empty source directories", async () => {
  const { root, write } = await repository();
  await write(".gitignore", "cache/\n*.log\n");
  await write("cache/.gitignore", "x".repeat(MAXIMUM_IGNORE_POLICY_BYTES + 1));
  await write("source/old.log", "ignored, but its directory is not");
  const snapshot = await snapshotProjectIgnores(root);
  expect(snapshot.ignored).toEqual(["cache", "source/old.log"]);
  expect(projectIgnoreMatcher(snapshot.ignorePolicy!)("source/new.ts", false)).toBe(false);
});

it("binds the complete canonical policy to context and refuses path-list-only admissions", async () => {
  const { root, write } = await repository();
  await write(".gitignore", "*.log\n");
  const { ignored, ignorePolicy } = await snapshotProjectIgnores(root);
  const binding = { canonicalRoot: root, cwdRelative: "." };
  const source = workflowRunProjectSource(root, ignored, ignorePolicy);
  expect(parseWorkflowRunProjectContext(source, binding).ignorePolicy).toEqual(ignorePolicy);
  expect(() => parseWorkflowRunProjectContext(`${JSON.stringify({ projectRoot: root, ignored })}\n`, binding)).toThrow("ignore policy");
  expect(() => parseProjectIgnorePolicy({ ...ignorePolicy, tracked: ["z", "a"] })).toThrow("malformed");
  expect(() => parseProjectIgnorePolicy({ ...ignorePolicy, sources: [{ base: "../outside", content: "*" }] })).toThrow("malformed");
  expect(() => parseProjectIgnorePolicy({ ...ignorePolicy, extra: true })).toThrow("malformed");
  await write(".gitignore", "x".repeat(MAXIMUM_IGNORE_POLICY_BYTES + 1));
  await expect(snapshotProjectIgnores(root)).rejects.toThrow("exceeds");
});
