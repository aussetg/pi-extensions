import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { BtrfsNativeHelper, btrfsPhysicalAuthority } from "../../src/workspaces/btrfs-native.js";
import { privateMeasurementTree } from "../../src/runtime/private-measurement-tree.js";
import { privateFinalProposalPlan } from "../../src/runtime/private-final-plan.js";
import { parseProjectIgnorePolicy } from "../../src/workspaces/project-ignore-policy.js";

// Exact native state reader on real read-only subvolumes; no acceptance or
// application authority is fabricated. All populated objects remain retained.
const labRoot = () => {
  const root = process.env.PI_INTEGRITY_LAB_ROOT!;
  expect(root.startsWith("/lab/workspaces/proposal-integrity-")).toBe(true);
  return root;
};
const command = (program: string, args: string[]) => {
  const result = spawnSync(program, args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  expect(result.error, result.stderr?.toString()).toBeUndefined();
  expect(result.status, result.stderr.toString()).toBe(0);
  return result.stdout;
};
const helper = () => new BtrfsNativeHelper({ helperPath: fs.realpathSync("dist/native/workflow-btrfs-helper") });

test.each(["move", "swap", "nested-swap", "protected-descendant", "auxiliary-swap",
  "file-to-directory", "directory-to-file", "symlink-ancestor", "ignored", "new-ignored"])("native tree integrity: %s", async mode => {
  expect(process.geteuid?.()).toBe(0);
  const root = path.join(labRoot(), mode);
  await fs.promises.mkdir(root);
  const w = path.join(root, "working"), q = path.join(root, `obj_${"a".repeat(32)}`), p = path.join(root, `obj_${"b".repeat(32)}`);
  const native = helper();
  command("/usr/bin/btrfs", ["subvolume", "create", w]);
  const prefix = mode === "nested-swap" ? "nested/" : mode === "auxiliary-swap" ? "auxiliary/" : "";
  if (mode.includes("swap") || mode === "move" || mode === "protected-descendant") {
    for (const name of ["a", "b"]) {
      await fs.promises.mkdir(path.join(w, prefix, name), { recursive: true });
      await fs.promises.writeFile(path.join(w, prefix, name, "item"), name.toUpperCase(), { mode: 0o600 });
    }
    if (mode === "protected-descendant") {
      await fs.promises.mkdir(path.join(w, "a/.git"));
      await fs.promises.writeFile(path.join(w, "a/.git/config"), "protected", { mode: 0o600 });
    }
  } else if (mode === "file-to-directory" || mode === "symlink-ancestor") {
    await fs.promises.writeFile(path.join(w, "node"), "file", { mode: 0o600 });
    if (mode === "symlink-ancestor") await fs.promises.symlink("node", path.join(w, "link"));
  } else if (mode === "ignored" || mode === "new-ignored") {
    await fs.promises.mkdir(path.join(w, "src"));
    await fs.promises.writeFile(path.join(w, "src/main.js"), "one", { mode: 0o600 });
    await fs.promises.mkdir(path.join(w, "node_modules/dep"), { recursive: true });
    await fs.promises.writeFile(path.join(w, "node_modules/dep/index.js"), "dep", { mode: 0o600 });
    if (mode === "new-ignored") {
      await fs.promises.writeFile(path.join(w, ".gitignore"), "*.log\nbuild/\nnode_modules/\n", { mode: 0o600 });
      await fs.promises.writeFile(path.join(w, "tracked.log"), "tracked", { mode: 0o600 });
    }
  } else {
    await fs.promises.mkdir(path.join(w, "node"));
    await fs.promises.writeFile(path.join(w, "node/child"), "child", { mode: 0o600 });
  }
  command("/usr/bin/chown", ["-R", "1000:1000", w]);
  command("/usr/bin/btrfs", ["subvolume", "snapshot", "-r", w, q]);
  if (mode === "move" || mode === "protected-descendant") await fs.promises.rename(path.join(w, "a"), path.join(w, "c"));
  else if (mode.includes("swap")) {
    for (const [a, b] of [["a", "temporary"], ["b", "a"], ["temporary", "b"]]) {
      await fs.promises.rename(path.join(w, prefix, a!), path.join(w, prefix, b!));
    }
  } else if (mode === "file-to-directory") {
    await fs.promises.unlink(path.join(w, "node"));
    await fs.promises.mkdir(path.join(w, "node"));
    await fs.promises.writeFile(path.join(w, "node/child"), "child", { mode: 0o600 });
  } else if (mode === "directory-to-file") {
    await fs.promises.unlink(path.join(w, "node/child"));
    await fs.promises.rmdir(path.join(w, "node"));
    await fs.promises.writeFile(path.join(w, "node"), "file", { mode: 0o600 });
  } else if (mode === "ignored" || mode === "new-ignored") {
    await fs.promises.writeFile(path.join(w, "src/main.js"), "two");
    await fs.promises.writeFile(path.join(w, "node_modules/dep/index.js"), "changed dependency");
    command("/usr/bin/mkfifo", [path.join(w, "node_modules/dep/fifo")]);
    if (mode === "new-ignored") {
      await fs.promises.writeFile(path.join(w, "new.log"), "oversized ignored output", { mode: 0o600 });
      await fs.promises.truncate(path.join(w, "new.log"), 1024 * 1024 * 1024);
      await fs.promises.mkdir(path.join(w, "build"));
      command("/usr/bin/mkfifo", [path.join(w, "build/fifo")]);
      await fs.promises.writeFile(path.join(w, "tracked.log"), "changed tracked source");
      await fs.promises.writeFile(path.join(w, ".gitignore"), "!new.log\n!build/\n");
    }
  }
  command("/usr/bin/chown", ["-R", "1000:1000", w]);
  command("/usr/bin/btrfs", ["subvolume", "snapshot", "-r", w, p]);
  command("/usr/bin/btrfs", ["property", "set", "-ts", w, "ro", "true"]);
  const source = await native.inspect(q), proposal = await native.inspect(p);
  const authorities = [btrfsPhysicalAuthority(source), btrfsPhysicalAuthority(proposal)] as const;
  const ignored = mode === "ignored" || mode === "new-ignored" ? ["node_modules"] : [];
  const ignorePolicy = mode === "new-ignored" ? parseProjectIgnorePolicy({
    format: "pi-workflow-project-ignore", prefix: "", ignoreCase: false, tracked: ["tracked.log"],
    sources: [{ base: "", content: "*.log\nbuild/\nnode_modules/\n" }],
  }) : null;
  if (mode === "new-ignored") {
    await expect(native.inspectImmutablePath({ rootPath: p, expectedRoot: authorities[1], semanticPath: "new.log" }))
      .rejects.toMatchObject({ errno: 27 });
  }
  const handles = await Promise.all([q, p].map(name => fs.promises.open(name, "r")));
  try {
    const [baseline, final] = await Promise.all(handles.map((handle, index) =>
      privateMeasurementTree({ handle, objectName: path.basename(index ? p : q), inspection: index ? proposal : source },
        native, ignored, ignorePolicy)));
    // Parity: every tree entry, and every path absent from one side, equals
    // the per-path verb. The root equals root-state.
    for (const [index, tree] of [baseline!, final!].entries()) {
      const rootPath = index ? p : q, expectedRoot = authorities[index]!;
      expect(tree.root).toEqual(await native.inspectImmutableRoot({ rootPath, expectedRoot }));
      for (const semanticPath of new Set([...Object.keys(baseline!.states), ...Object.keys(final!.states)])) {
        expect(Object.hasOwn(tree.states, semanticPath) ? tree.states[semanticPath]
          : { format: "pi-workflow-btrfs-path-state", kind: "absent" })
          .toEqual(await native.inspectImmutablePath({ rootPath, expectedRoot, semanticPath }));
      }
    }
    if (mode === "symlink-ancestor") {
      await expect(native.inspectImmutablePath({ rootPath: q, expectedRoot: authorities[0], semanticPath: "link/child" }))
        .rejects.toMatchObject({ errno: 40 });
    }
    if (mode === "protected-descendant") {
      expect(() => privateFinalProposalPlan(baseline!, final!)).toThrow("incompatible parent");
    } else {
      const plan = privateFinalProposalPlan(baseline!, final!);
      if (mode === "ignored" || mode === "new-ignored") {
        expect(Object.keys(final!.states).some(name => name.startsWith("node_modules"))).toBe(false);
        expect(plan.entries.map(entry => [entry.path, entry.action])).toEqual(mode === "new-ignored"
          ? [[".gitignore", "select"], ["src/main.js", "select"], ["tracked.log", "select"]]
          : [["src/main.js", "select"]]);
      } else if (mode === "symlink-ancestor") {
        expect(plan.entries).toEqual([]);
      } else {
        expect(plan.entries.some(entry => entry.path.endsWith(mode.includes("to-") ? "/child" : "/item"))).toBe(true);
      }
      await fs.promises.writeFile(path.join(root, "result.json"), JSON.stringify({
        productionAdmission: false, mode, source, proposal, baseline: baseline!.hash, final: final!.hash, plan,
        authority: "native-tree-regression-not-settlement",
      }));
    }
  } finally { for (const handle of handles) await handle.close(); }
}, 120_000);

// Clean import of a source holding hardlinks, a foreign-owned readable file
// and an ignored tree. Reflink shares extents; the copy owns fresh inodes.
test("native clean import: hardlinks, foreign owners, exclusions and reflink", async () => {
  expect(process.geteuid?.()).toBe(0);
  const root = path.join(labRoot(), "clean-import");
  await fs.promises.mkdir(root);
  const project = path.join(root, "project"), parent = path.join(root, "store");
  command("/usr/bin/btrfs", ["subvolume", "create", project]);
  // The lab workspace is setgid; a store parent is exactly root:root 0700.
  await fs.promises.mkdir(parent);
  await fs.promises.chown(parent, 0, 0);
  await fs.promises.chmod(parent, 0o700);
  await fs.promises.mkdir(path.join(project, "src"));
  await fs.promises.writeFile(path.join(project, "src/a.js"), "x".repeat(256 * 1024), { mode: 0o644 });
  await fs.promises.link(path.join(project, "src/a.js"), path.join(project, "src/hard.js"));
  await fs.promises.mkdir(path.join(project, ".agent/scratch"), { recursive: true });
  await fs.promises.writeFile(path.join(project, ".agent/scratch/huge"), "ignored", { mode: 0o600 });
  command("/usr/bin/chown", ["-R", "1000:1000", project]);
  await fs.promises.writeFile(path.join(project, "root-built.o"), "root artifact", { mode: 0o644 });
  await fs.promises.writeFile(path.join(project, ".agent/root-secret"), "never read", { mode: 0o600 });
  const runId = `flow_${"d".repeat(32)}`;
  const name = `obj_${"e".repeat(32)}`;
  const result = await helper().bootstrap({ sourcePath: project, parentPath: parent, name, storageRunId: runId,
    exclude: [".agent"] });
  expect(result.construction).toMatchObject({ excluded: "1", files: "3" });
  const copy = path.join(parent, name);
  for (const file of ["src/a.js", "src/hard.js", "root-built.o"]) {
    const stat = await fs.promises.lstat(path.join(copy, file));
    expect([stat.uid, stat.gid, stat.nlink]).toEqual([1000, 1000, 1]);
  }
  expect(fs.existsSync(path.join(copy, ".agent"))).toBe(false);
  const shared = command("/usr/bin/btrfs", ["filesystem", "du", "--raw", "-s", project, copy]).toString();
  await fs.promises.writeFile(path.join(root, "result.json"), JSON.stringify({
    productionAdmission: false, result, shared, authority: "native-import-regression-not-settlement",
  }));
  // An unreadable foreign file outside the exclusions refuses the import.
  await fs.promises.rename(path.join(project, ".agent/root-secret"), path.join(project, "root-secret"));
  await expect(helper().bootstrap({ sourcePath: project, parentPath: parent, name: `obj_${"f".repeat(32)}`,
    storageRunId: runId, exclude: [".agent"] })).rejects.toMatchObject({ errno: 13 });
}, 120_000);

// Acceptance: a 10k-file tree costs one walking process, not one per path.
// A counting wrapper stands in front of the exact helper.
test("native tree walk of 10,000 files spawns O(1) helper processes", async () => {
  expect(process.geteuid?.()).toBe(0);
  const root = path.join(labRoot(), "spawn-count");
  await fs.promises.mkdir(root);
  const w = path.join(root, "working"), q = path.join(root, `obj_${"c".repeat(32)}`);
  command("/usr/bin/btrfs", ["subvolume", "create", w]);
  for (let directory = 0; directory < 100; directory++) {
    await fs.promises.mkdir(path.join(w, `d${directory}`));
    await Promise.all(Array.from({ length: 99 }, (_, index) =>
      fs.promises.writeFile(path.join(w, `d${directory}`, `f${index}`), `${directory}/${index}`, { mode: 0o600 })));
  }
  command("/usr/bin/chown", ["-R", "1000:1000", w]);
  command("/usr/bin/btrfs", ["subvolume", "snapshot", "-r", w, q]);
  const count = path.join(root, "spawns"), wrapper = path.join(root, "helper");
  await fs.promises.writeFile(count, "");
  await fs.promises.writeFile(wrapper,
    `#!/bin/sh\necho "$1" >> ${count}\nexec ${fs.realpathSync("dist/native/workflow-btrfs-helper")} "$@"\n`, { mode: 0o755 });
  const native = new BtrfsNativeHelper({ helperPath: wrapper });
  const inspection = await native.inspect(q);
  const handle = await fs.promises.open(q, "r");
  try {
    const started = performance.now();
    const held = { handle, objectName: path.basename(q), inspection };
    const tree = await privateMeasurementTree(held, native, [], null);
    const walked = performance.now() - started;
    expect(Object.keys(tree.states)).toHaveLength(10_000);
    // Settlement rereads F: these must not walk again.
    expect(await privateMeasurementTree(held, native, [], null)).toBe(tree);
    expect(await privateMeasurementTree(held, native, [], null)).toBe(tree);
    const spawns = (await fs.promises.readFile(count, "utf8")).trim().split("\n");
    expect(spawns).toEqual(["inspect", "tree", "inspect", "inspect", "inspect"]);
    await fs.promises.writeFile(path.join(root, "result.json"), JSON.stringify({
      productionAdmission: false, entries: 10_000, spawns, walkMilliseconds: Math.round(walked),
      authority: "native-tree-spawn-count-not-settlement",
    }));
  } finally { await handle.close(); }
}, 300_000);
