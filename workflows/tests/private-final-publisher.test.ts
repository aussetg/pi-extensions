import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { projectPrivateFinalFiles } from "../src/runtime/private-final-publisher.js";
import { privateFinalProposalPlan } from "../src/runtime/private-final-plan.js";
import { sha256, stableHash } from "../src/utils/hashes.js";
import type { BtrfsDirectoryPathState, BtrfsImmutablePathState } from "../src/workspaces/btrfs-native.js";

const directory: BtrfsDirectoryPathState = {
  format: "pi-workflow-btrfs-path-state", kind: "directory", mode: 0o700,
  uid: "1000", gid: "1000", linkCount: "1", statxAttributes: "0", statxAttributeMask: "0",
  xattrVisibility: "caller", xattrs: [], inodeFlags: "0", fsxFlags: "0",
  projectId: "0", extentSizeHint: "0", cowExtentSizeHint: "0",
};
const file = (value: string): BtrfsImmutablePathState => ({
  ...directory, kind: "file", mode: 0o600, bytes: String(Buffer.byteLength(value)),
  sha256: sha256(Buffer.from(value)), sparse: false,
});
const tree = (states: Record<string, BtrfsImmutablePathState>) =>
  ({ root: directory, states, hash: stableHash({ root: directory, states }) });
async function fixture(work: (p: string, c: string, run: (plan: ReturnType<typeof privateFinalProposalPlan>) => Promise<unknown>) => Promise<void>) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-publisher-"));
  const p = path.join(root, "p"), c = path.join(root, "c");
  await fs.promises.mkdir(p); await fs.promises.mkdir(c);
  const proposal = await fs.promises.open(p, "r"), curated = await fs.promises.open(c, "r");
  try { await work(p, c, plan => projectPrivateFinalFiles(proposal, curated, plan.entries)); }
  finally { await proposal.close(); await curated.close(); await fs.promises.rm(root, { recursive: true, force: true }); }
}

it("projects deep deletion, creation and type changes while preserving unselected inodes", async () => {
  await fixture(async (p, c, run) => {
    await fs.promises.mkdir(path.join(c, "old"));
    await fs.promises.writeFile(path.join(c, "old/gone"), "old");
    await fs.promises.writeFile(path.join(c, "keep"), "untouched");
    await fs.promises.writeFile(path.join(c, "becomes-dir"), "old");
    await fs.promises.mkdir(path.join(p, "becomes-dir"));
    await fs.promises.writeFile(path.join(p, "becomes-dir/new"), "new");
    await fs.promises.writeFile(path.join(p, "old"), "now a file");
    await fs.promises.writeFile(path.join(p, "__proto__"), "ordinary");
    const plan = privateFinalProposalPlan(tree({
      old: directory, "old/gone": file("old"), keep: file("untouched"), "becomes-dir": file("old"),
    }), tree(Object.fromEntries([
      ["old", file("now a file")], ["keep", file("untouched")], ["becomes-dir", directory],
      ["becomes-dir/new", file("new")], ["__proto__", file("ordinary")],
    ])));
    const identity = (await fs.promises.stat(path.join(c, "keep"))).ino;
    await run(plan);
    expect(await fs.promises.readFile(path.join(c, "old"), "utf8")).toBe("now a file");
    expect(await fs.promises.readFile(path.join(c, "becomes-dir/new"), "utf8")).toBe("new");
    expect(await fs.promises.readFile(path.join(c, "__proto__"), "utf8")).toBe("ordinary");
    expect((await fs.promises.stat(path.join(c, "keep"))).ino).toBe(identity);
    expect((await fs.promises.stat(path.join(c, "old"))).mode & 0o777).toBe(0o600);
  });
});

it("excludes protected files and refuses promoted protection before any mutation", async () => {
  await fixture(async (p, c, run) => {
    await fs.promises.mkdir(path.join(p, ".git"));
    await fs.promises.writeFile(path.join(p, ".git/config"), "host control");
    await fs.promises.writeFile(path.join(p, "ok"), "new");
    const plan = privateFinalProposalPlan(tree({}), tree({ ".git": directory, ".git/config": file("host control"), ok: file("new") }));
    const changed = structuredClone(plan);
    changed.entries[0]!.action = "select";
    await expect(run(changed)).rejects.toThrow("selection");
    expect(await fs.promises.readdir(c)).toEqual([]);
    await run(plan);
    expect(await fs.promises.readdir(c)).toEqual(["ok"]);
  });
});

it("does not follow a replaced parent or recursively delete unlisted descendants", async () => {
  await fixture(async (p, c, run) => {
    await fs.promises.mkdir(path.join(p, "d"));
    await fs.promises.writeFile(path.join(p, "d/x"), "new");
    await fs.promises.symlink(p, path.join(c, "d"));
    await expect(run(privateFinalProposalPlan(tree({ d: directory }),
      tree({ d: directory, "d/x": file("new") })))).rejects.toThrow();
    expect(await fs.promises.readFile(path.join(p, "d/x"), "utf8")).toBe("new");
    await fs.promises.unlink(path.join(c, "d"));
    await fs.promises.mkdir(path.join(c, "d"));
    await fs.promises.writeFile(path.join(c, "d/unlisted"), "retain");
    await expect(run(privateFinalProposalPlan(tree({ d: directory }), tree({})))).rejects.toThrow();
    expect(await fs.promises.readFile(path.join(c, "d/unlisted"), "utf8")).toBe("retain");
  });
});

it("retains a partial C on a wrong source digest", async () => {
  await fixture(async (p, c, run) => {
    await fs.promises.writeFile(path.join(p, "x"), "bad");
    await expect(run(privateFinalProposalPlan(tree({}), tree({ x: file("new") })))).rejects.toThrow("digest");
    expect(await fs.promises.readFile(path.join(c, "x"), "utf8")).toBe("bad");
  });
});
