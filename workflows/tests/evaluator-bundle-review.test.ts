import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { normalizeMeasurementProfile } from "../src/measurements/profiles.js";
import { assertIndependentEvaluator, copyEvaluatorBundle } from "../src/measurements/evaluator-bundle.js";
import { captureMeasurementRuntime, measurementRuntimeIdentity } from "../src/measurements/runtime-identity.js";
import { stableHash } from "../src/utils/hashes.js";

const execute = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true }); });
const profile = (changes = {}) => {
  const definition = normalizeMeasurementProfile({
    name: "probe", description: "Independent evaluator",
    argv: ["/usr/bin/node", "eval/main.mjs"], timeoutMs: 1000,
    evaluator: { entry: "eval/main.mjs", files: ["eval/main.mjs", "eval/helper.mjs"] },
    outputs: { score: { extract: { kind: "json-path", path: "$.score" } } }, ...changes,
  });
  return { ...definition, id: "project:probe" as const, namespace: "project" as const,
    path: "/project/.pi/measurements/probe.json", hash: stableHash(definition) };
};

it.each([".", "eval", "eval/main.mjs", "eval/main.mjs/child"])("refuses candidate/evaluator overlap at %s", writePath => {
  expect(() => assertIndependentEvaluator(profile(), [writePath])).toThrow("overlaps");
});
it("refuses unpinned profiles and runtime injection while allowing subject-only edits", () => {
  expect(() => assertIndependentEvaluator(profile({ evaluator: undefined }), ["subject"])).toThrow("independent");
  expect(() => assertIndependentEvaluator(profile({ env: { NODE_OPTIONS: "--import=/workspace/attack.mjs" } }), ["subject"]))
    .toThrow("injection");
  expect(assertIndependentEvaluator(profile(), ["subject", "evaluation"])).toEqual(profile().evaluator);
});
it.each([
  { entry: "../escape.mjs", files: ["../escape.mjs"] },
  { entry: "/absolute.mjs", files: ["/absolute.mjs"] },
  { entry: "eval/main.mjs", files: ["eval/main.mjs", "eval/main.mjs"] },
  { entry: "eval/main.mjs", files: ["eval/helper.mjs"] },
  { entry: "eval/main.mjs", files: ["eval", "eval/main.mjs"] },
])("refuses incomplete or unsafe evaluator inventory %#", evaluator => {
  expect(() => profile({ evaluator })).toThrow();
});

async function fixture() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "evaluator-review-")); roots.push(root);
  const source = path.join(root, "q"), target = path.join(root, "bundle");
  await fs.promises.mkdir(path.join(source, "eval"), { recursive: true });
  await fs.promises.mkdir(target);
  await fs.promises.writeFile(path.join(source, "eval/main.mjs"),
    'import {score} from "./helper.mjs"; import fs from "node:fs"; console.log(JSON.stringify({score:score+Number(fs.readFileSync("subject","utf8"))}));');
  await fs.promises.writeFile(path.join(source, "eval/helper.mjs"), "export const score=10;");
  await fs.promises.writeFile(path.join(root, "subject"), "5");
  const handles = await Promise.all([source, target].map(p => fs.promises.open(p, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)));
  return { root, source, target, handles };
}
it("executes the copied original evaluator and helper after substitution, with fresh subject bytes", async () => {
  const f = await fixture();
  try {
    const identity = await copyEvaluatorBundle(f.handles[0]!, f.handles[1]!, profile().evaluator!);
    await fs.promises.writeFile(path.join(f.source, "eval/main.mjs"), 'console.log("{\\"score\\":999}");');
    await fs.promises.writeFile(path.join(f.source, "eval/helper.mjs"), "export const score=999;");
    const sample = () => execute("/usr/bin/node", [path.join(f.target, identity.entry)], { cwd: f.root });
    expect(JSON.parse((await sample()).stdout)).toEqual({ score: 15 });
    await fs.promises.writeFile(path.join(f.root, "subject"), "1");
    expect(JSON.parse((await sample()).stdout)).toEqual({ score: 11 });
    expect(identity.files).toHaveLength(2);
    expect(identity.hash).toMatch(/^sha256:[a-f0-9]{64}$/);
  } finally { for (const handle of f.handles) await handle.close(); }
});
it.each(["leaf", "ancestor", "hardlink"])("refuses evaluator %s substitution", async kind => {
  const f = await fixture();
  try {
    if (kind === "ancestor") {
      await fs.promises.rename(path.join(f.source, "eval"), path.join(f.root, "foreign"));
      await fs.promises.symlink("../foreign", path.join(f.source, "eval"));
    } else {
      await fs.promises.unlink(path.join(f.source, "eval/helper.mjs"));
      if (kind === "leaf") await fs.promises.symlink("../../subject", path.join(f.source, "eval/helper.mjs"));
      else {
        await fs.promises.link(path.join(f.root, "subject"), path.join(f.source, "eval/helper.mjs"));
      }
    }
    await expect(copyEvaluatorBundle(f.handles[0]!, f.handles[1]!, profile().evaluator!)).rejects.toThrow();
  } finally { for (const handle of f.handles) await handle.close(); }
});
it("records actual Node/ELF bytes and a repeatable installed-package identity", async () => {
  const first = await captureMeasurementRuntime();
  expect(first.runtime.some(f => f.path === "/usr/bin/node")).toBe(true);
  expect(first.runtime.length).toBeGreaterThan(1);
  expect(await captureMeasurementRuntime()).toEqual(first);
});
it("invalidates comparison identity on an installed-package update with unchanged argv", async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "evaluator-packages-")); roots.push(root);
  const pkg = path.join(root, "synthetic-runtime-1");
  await fs.promises.mkdir(pkg);
  for (const name of ["desc", "files", "mtree"]) await fs.promises.writeFile(path.join(pkg, name), "original");
  const first = await captureMeasurementRuntime(root);
  await fs.promises.writeFile(path.join(pkg, "mtree"), "updated dependency bytes");
  const second = await captureMeasurementRuntime(root);
  expect(second.runtime).toEqual(first.runtime);
  expect(second.packagesHash).not.toBe(first.packagesHash);
  expect(second.hash).not.toBe(first.hash);
});
it("re-hashes the runtime only when a stat moved, and refuses a changed series", async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "evaluator-packages-")); roots.push(root);
  const pkg = path.join(root, "synthetic-runtime-1");
  await fs.promises.mkdir(pkg);
  for (const name of ["desc", "files", "mtree"]) await fs.promises.writeFile(path.join(pkg, name), "original");
  const runtime = measurementRuntimeIdentity(root);
  const first = await runtime.check();
  expect(first).toEqual(await captureMeasurementRuntime(root));
  const reads = vi.spyOn(fs.promises, "readFile");
  expect(await runtime.check()).toBe(first);
  expect(reads).not.toHaveBeenCalled();
  // Metadata-only change: one re-hash, same identity.
  await fs.promises.utimes(path.join(pkg, "desc"), new Date(0), new Date(0));
  expect(await runtime.check()).toBe(first);
  expect(reads).toHaveBeenCalled();
  reads.mockClear();
  expect(await runtime.check()).toBe(first);
  expect(reads).not.toHaveBeenCalled();
  // An in-place rewrite keeps the directory stat; the file stat still moves.
  await fs.promises.writeFile(path.join(pkg, "desc"), "reinstalled as dependency");
  await expect(runtime.check()).rejects.toThrow("runtime changed");
  reads.mockRestore();
});
it("binds top-level package database files such as CACHY_UPDATE_NOTICE instead of refusing them", async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "evaluator-packages-")); roots.push(root);
  const pkg = path.join(root, "synthetic-runtime-1");
  await fs.promises.mkdir(pkg);
  for (const name of ["desc", "files", "mtree"]) await fs.promises.writeFile(path.join(pkg, name), "original");
  await fs.promises.writeFile(path.join(root, "ALPM_DB_VERSION"), "9\n");
  await fs.promises.writeFile(path.join(root, "CACHY_UPDATE_NOTICE"), "notice\n");
  const first = await captureMeasurementRuntime(root);
  expect(await captureMeasurementRuntime(root)).toEqual(first);
  await fs.promises.writeFile(path.join(root, "CACHY_UPDATE_NOTICE"), "changed notice\n");
  expect((await captureMeasurementRuntime(root)).packagesHash).not.toBe(first.packagesHash);
  await fs.promises.symlink("synthetic-runtime-1", path.join(root, "alias"));
  await expect(captureMeasurementRuntime(root)).rejects.toThrow("not a file or directory");
});
