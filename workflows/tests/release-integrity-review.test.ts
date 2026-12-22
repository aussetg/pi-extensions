import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
import ts from "typescript";
import { afterEach, expect, it } from "vitest";
import { verifyWorkflowRelease } from "../src/runtime/release-manifest.js";
import { stableHash } from "../src/utils/hashes.js";

const scriptRoot = path.resolve("scripts");
const { publishBuild, snapshotBuildInputs, removeOwnedBuildTree, withReleaseLock, sha256 } =
  await import(pathToFileURL(path.join(scriptRoot, "release-io.mjs")).href);
const { stageApprovedRelease, assertOfflineReleaseReplacement } =
  await import(pathToFileURL(path.join(scriptRoot, "approved-release.mjs")).href);
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await removeOwnedBuildTree(root); });
async function fixture() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-release-review-"));
  roots.push(root);
  return root;
}
const A = `sha256:${"a".repeat(64)}`, B = `sha256:${"b".repeat(64)}`;

it("removes an owned failed build with copied read-only directories without masking its original error", async () => {
  const root = await fixture(), temporary = path.join(root, ".dist-failed");
  await fs.promises.mkdir(path.join(temporary, "systemd"), { recursive: true });
  await fs.promises.writeFile(path.join(temporary, "systemd/service"), "sealed input");
  await fs.promises.chmod(path.join(temporary, "systemd/service"), 0o444);
  await fs.promises.chmod(path.join(temporary, "systemd"), 0o555);
  const failure = new Error("native compile failed");
  const build = async () => {
    try { throw failure; } catch (error) {
      await removeOwnedBuildTree(temporary);
      throw error;
    }
  };
  await expect(build()).rejects.toBe(failure);
  await expect(fs.promises.lstat(temporary)).rejects.toMatchObject({ code: "ENOENT" });
});

it("builds from copied source and dependency bytes despite change-and-restore in the original tree", async () => {
  const root = await fixture(), source = path.join(root, "source"), snapshot = path.join(root, "snapshot");
  await fs.promises.mkdir(source); await fs.promises.mkdir(snapshot);
  for (const name of ["src", "native", "systemd", "scripts", "node_modules"]) {
    await fs.promises.mkdir(path.join(source, name));
    await fs.promises.writeFile(path.join(source, name, "input"), `${name}-original`);
  }
  for (const name of ["workflow-api.d.ts", "package.json", "package-lock.json"])
    await fs.promises.writeFile(path.join(source, name), name);
  await fs.promises.symlink("input", path.join(source, "node_modules", "tool"));
  await snapshotBuildInputs(source, snapshot);
  for (const name of ["src", "native", "systemd", "scripts", "node_modules"]) {
    const original = path.join(source, name, "input"), frozen = path.join(snapshot, name, "input");
    await fs.promises.writeFile(original, "changed");
    expect(await fs.promises.readFile(frozen, "utf8")).toBe(`${name}-original`);
    await fs.promises.writeFile(original, `${name}-original`);
    expect((await fs.promises.stat(frozen)).ino).not.toBe((await fs.promises.stat(original)).ino);
    expect((await fs.promises.stat(frozen)).mode & 0o222).toBe(0);
  }
  expect((await fs.promises.lstat(path.join(snapshot, "node_modules/tool"))).isSymbolicLink()).toBe(false);
});

it("atomically publishes over a real directory, retains the old tree, and pins later sessions to one generation", async () => {
  const root = await fixture(), output = path.join(root, "dist");
  await fs.promises.mkdir(output); await fs.promises.writeFile(path.join(output, "value"), "legacy");
  for (const [hash, value] of [[A, "first"], [B, "second"]]) {
    const complete = path.join(root, value);
    await fs.promises.mkdir(complete);
    await fs.promises.writeFile(path.join(complete, "value"), value);
    const previous = await fs.promises.realpath(output);
    await publishBuild(root, complete, hash);
    expect(await fs.promises.readFile(path.join(output, "value"), "utf8")).toBe(value);
    if (value === "first") {
      const generations = await fs.promises.readdir(path.join(root, ".workflow-builds"));
      expect(await fs.promises.readFile(path.join(root, ".workflow-builds", generations[0], "pointer/value"), "utf8")).toBe("legacy");
    } else {
      expect(await fs.promises.readFile(path.join(previous, "value"), "utf8")).toBe("first");
    }
  }
  const pinned = await fs.promises.realpath(output);
  await expect(publishBuild(root, path.join(root, "missing"), A)).rejects.toThrow();
  expect(await fs.promises.realpath(output)).toBe(pinned);
  expect(await fs.promises.readFile(path.join(output, "value"), "utf8")).toBe("second");
});

it("serializes competing builders on a retained kernel lock and releases it after failure", async () => {
  const root = await fixture(), lock = path.join(root, "build.flock");
  let active = 0, maximum = 0;
  await Promise.all(Array.from({ length: 5 }, () => withReleaseLock(lock, async () => {
    maximum = Math.max(maximum, ++active);
    await new Promise(resolve => setTimeout(resolve, 20));
    active--;
  })));
  expect(maximum).toBe(1);
  const inode = (await fs.promises.stat(lock)).ino;
  await expect(withReleaseLock(lock, async () => { throw new Error("interrupted"); })).rejects.toThrow("interrupted");
  await withReleaseLock(lock, async () => expect((await fs.promises.stat(lock)).ino).toBe(inode));
});

it("keeps the last complete runtime after SIGKILL between generation retention and pointer exchange", async () => {
  const root = await fixture(), complete = path.join(root, "complete");
  await fs.promises.mkdir(path.join(root, "dist"));
  await fs.promises.writeFile(path.join(root, "dist/value"), "last-good");
  await fs.promises.mkdir(complete); await fs.promises.writeFile(path.join(complete, "value"), "new");
  const child = spawn("/usr/bin/node", ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { publishBuild } from ${JSON.stringify(pathToFileURL(path.join(scriptRoot, "release-io.mjs")).href)};
    const rename = fs.promises.rename;
    fs.promises.rename = async (...args) => {
      await rename(...args);
      if (args[0] === ${JSON.stringify(complete)}) {
        console.log("RETAINED");
        await new Promise(() => setInterval(() => {}, 1000));
      }
    };
    await publishBuild(${JSON.stringify(root)}, ${JSON.stringify(complete)}, ${JSON.stringify(A)});
  `], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once("data", data => data.toString().includes("RETAINED") ? resolve() : reject(new Error(data.toString())));
      child.once("error", reject); child.once("exit", code => reject(new Error(`premature exit ${code}`)));
    });
    const closed = once(child, "close"); child.kill("SIGKILL"); await closed;
    expect(await fs.promises.readFile(path.join(root, "dist/value"), "utf8")).toBe("last-good");
    const generations = await fs.promises.readdir(path.join(root, ".workflow-builds"));
    expect(await fs.promises.readFile(path.join(root, ".workflow-builds", generations[0], "dist/value"), "utf8")).toBe("new");
    const retry = path.join(root, "retry");
    await fs.promises.mkdir(retry); await fs.promises.writeFile(path.join(retry, "value"), "retry");
    await publishBuild(root, retry, B);
    expect(await fs.promises.readFile(path.join(root, "dist/value"), "utf8")).toBe("retry");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close"); child.kill("SIGKILL"); await closed;
    }
  }
}, 15_000);

it("activates the actual extension bootstrap from one resolved, sealed generation across a rebuild", async () => {
  const root = await fixture();
  const index = ts.transpileModule(await fs.promises.readFile(path.resolve("index.ts"), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).outputText;
  const bootstrap = path.join(root, "index.mjs");
  await fs.promises.writeFile(bootstrap, index);
  await fs.promises.symlink(path.resolve("node_modules"), path.join(root, "node_modules"), "dir");
  async function generation(name: string) {
    const complete = path.join(root, name);
    await fs.promises.mkdir(path.join(complete, "src"), { recursive: true });
    await fs.promises.writeFile(path.join(complete, "package.json"), '{"type":"module"}');
    await fs.promises.writeFile(path.join(complete, "runtime.json"), JSON.stringify({ version: (name === "old" ? "a" : "b").repeat(32) }));
    await fs.promises.writeFile(path.join(complete, "release.json"), JSON.stringify({ releaseHash: name === "old" ? A : B }));
    await fs.promises.writeFile(path.join(complete, "src/extension.js"),
      `export async function createWorkflowExtension(pi) {
        pi.activated = ${JSON.stringify(name)};
        pi.lazy = async () => (await import("./late.js")).value;
      }`);
    await fs.promises.writeFile(path.join(complete, "src/late.js"), `export const value = ${JSON.stringify(name)};`);
    await fs.promises.mkdir(path.join(complete, "src/ui"), { recursive: true });
    await fs.promises.writeFile(path.join(complete, "src/ui/history-renderers.js"),
      `export function registerWorkflowHistoryRenderers(pi) { pi.renderers = ${JSON.stringify(name)}; }`);
    await publishBuild(root, complete, name === "old" ? A : B);
  }
  await generation("old");
  const extension = await import(pathToFileURL(bootstrap).href);
  let start: (...args: any[]) => Promise<void>;
  const names: string[] = [];
  const pi: any = { registerTool: (tool: { name: string }) => names.push(tool.name),
    on: (_event: string, handler: typeof start) => { start = handler; } };
  const releases = path.join(root, "releases");
  const seal = (hash: string) => fs.promises.mkdir(path.join(releases, hash.slice(7)), { recursive: true });
  await seal(A);
  await extension.default(pi, releases);
  expect(pi.renderers).toBe("old");
  expect(names).toEqual(["workflow_draft", "workflow"]);
  await start!({}, {});
  expect(pi.activated).toBe("old");
  await generation("new");
  expect(await pi.lazy()).toBe("old");
  // The rebuild is not sealed yet: only history still renders.
  const unsealed: any = { on: () => expect.unreachable(), registerTool: () => expect.unreachable() };
  await extension.default(unsealed, releases);
  expect(unsealed.renderers).toBe("new");
  await seal(B);
  const next: any = { on: pi.on, registerTool: pi.registerTool };
  await extension.default(next, releases); await start!({}, {});
  expect(next.renderers).toBe("new");
  expect(next.activated).toBe("new");
  expect(await next.lazy()).toBe("new");
});

async function candidate(root: string, entries: Record<string, string> = { "src/runtime/release-manifest.js": "throw Error('must not execute');" }) {
  const source = path.join(root, "source"), staging = path.join(root, "staging");
  await fs.promises.mkdir(source); await fs.promises.mkdir(staging, { mode: 0o700 });
  const files = [];
  for (const [name, content] of Object.entries(entries)) {
    await fs.promises.mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await fs.promises.writeFile(path.join(source, name), content);
    files.push({ path: name, bytes: Buffer.byteLength(content), mode: 0o644, sha256: sha256(content) });
  }
  const manifest = { format: "pi-workflow-release", formatVersion: 2, productionAdmission: false, releaseHash: A, files };
  const raw = Buffer.from(JSON.stringify(manifest));
  await fs.promises.writeFile(path.join(source, "release.json"), raw);
  return { source, staging, manifest, digest: sha256(raw) };
}
const read = (file: string) => fs.promises.readFile(file);

it("keeps the actual capsule mount target through the installer's file-only projection", async () => {
  const root = await fixture(), staging = path.join(root, "inventory-copy");
  await fs.promises.mkdir(staging, { mode: 0o700 });
  const source = await fs.promises.realpath("dist");
  const raw = await fs.promises.readFile(path.join(source, "release.json"));
  const approved = await stageApprovedRelease(source, staging, sha256(raw), read);
  expect(approved.files.some((entry: { path: string }) => entry.path === "capsule/.mountpoint")).toBe(true);
  expect((await fs.promises.lstat(path.join(staging, "capsule"))).isDirectory()).toBe(true);
  await expect(verifyWorkflowRelease(staging, approved.releaseHash)).resolves.toMatchObject({
    manifest: { releaseHash: approved.releaseHash },
  });
});

it("refuses a rehashed release that relies on an unlisted empty capsule directory", async () => {
  const root = await fixture();
  const { releaseHash: _hash, ...body } = JSON.parse(await fs.promises.readFile("dist/release.json", "utf8"));
  body.files = body.files.filter((entry: { path: string }) => entry.path !== "capsule/.mountpoint");
  const releaseHash = stableHash(body);
  await fs.promises.mkdir(path.join(root, "capsule"));
  await fs.promises.writeFile(path.join(root, "release.json"), JSON.stringify({ ...body, releaseHash }));
  await expect(verifyWorkflowRelease(root, releaseHash)).rejects.toThrow("inventoried capsule mount target");
});

it("treats a hostile verifier as data and rejects self-recomputed approval before any file import", async () => {
  const root = await fixture(), f = await candidate(root);
  await stageApprovedRelease(f.source, f.staging, f.digest, read);
  expect(await fs.promises.readFile(path.join(f.staging, f.manifest.files[0].path), "utf8")).toContain("must not execute");
  await removeOwnedBuildTree(f.staging); await fs.promises.mkdir(f.staging, { mode: 0o700 });
  f.manifest.files[0].sha256 = B;
  await fs.promises.writeFile(path.join(f.source, "release.json"), JSON.stringify(f.manifest));
  await expect(stageApprovedRelease(f.source, f.staging, f.digest, read)).rejects.toThrow("operator approval");
  expect(await fs.promises.readdir(f.staging)).toEqual([]);
});

it("rejects substitution after manifest approval while retaining a private, unpublished stage", async () => {
  const root = await fixture(), f = await candidate(root, { "asset": "approved" });
  const racingRead = async (file: string) => {
    if (file.endsWith("/asset")) await fs.promises.writeFile(file, "substituted");
    return await fs.promises.readFile(file);
  };
  await expect(stageApprovedRelease(f.source, f.staging, f.digest, racingRead)).rejects.toThrow("content changed");
  expect((await fs.promises.stat(f.staging)).mode & 0o777).toBe(0o700);
  expect(await fs.promises.readdir(f.staging)).toEqual([]);
});

it.each(["../escape", "/absolute", "a//b", "a/./b", "a/../b", "release.json", "a\\b"])("refuses unsafe inventory path %s before copying", async name => {
  const root = await fixture(), f = await candidate(root);
  f.manifest.files[0].path = name;
  const raw = Buffer.from(JSON.stringify(f.manifest));
  await fs.promises.writeFile(path.join(f.source, "release.json"), raw);
  await expect(stageApprovedRelease(f.source, f.staging, sha256(raw), read)).rejects.toThrow("inventory");
  expect(await fs.promises.readdir(f.staging)).toEqual([]);
});

it("requires approval, rejects prefix collisions and refuses permissive staging", async () => {
  const root = await fixture(), f = await candidate(root);
  await expect(stageApprovedRelease(f.source, f.staging, "", read)).rejects.toThrow("approved manifest");
  f.manifest.files.push({ ...f.manifest.files[0], path: "src" });
  const raw = Buffer.from(JSON.stringify(f.manifest));
  await fs.promises.writeFile(path.join(f.source, "release.json"), raw);
  await expect(stageApprovedRelease(f.source, f.staging, sha256(raw), read)).rejects.toThrow("collision");
  f.manifest.files.pop();
  const clean = Buffer.from(JSON.stringify(f.manifest));
  await fs.promises.writeFile(path.join(f.source, "release.json"), clean);
  await fs.promises.chmod(f.staging, 0o755);
  await expect(stageApprovedRelease(f.source, f.staging, sha256(clean), read)).rejects.toThrow("private empty");
});

it("allows fresh/exact offline installation but refuses replacement with old or invalid retained authority", () => {
  expect(() => assertOfflineReleaseReplacement(undefined, A, [])).not.toThrow();
  expect(() => assertOfflineReleaseReplacement(A, A, [A])).not.toThrow();
  expect(() => assertOfflineReleaseReplacement(A, B, [])).not.toThrow();
  expect(() => assertOfflineReleaseReplacement(A, B, [A])).toThrow("retained run authority");
  expect(() => assertOfflineReleaseReplacement(undefined, B, [A])).toThrow("retained run authority");
  expect(() => assertOfflineReleaseReplacement(A, B, [undefined])).toThrow("Invalid retained");
});
