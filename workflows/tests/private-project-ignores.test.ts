import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { listTreeIgnoredPaths } from "../src/workspaces/project-ignore.js";
import { privateMeasurementTree, privateMeasurementChanges } from "../src/runtime/private-measurement-tree.js";
import { privateFinalProposalPlan } from "../src/runtime/private-final-plan.js";
import { parseProjectIgnorePolicy } from "../src/workspaces/project-ignore-policy.js";
import type { BtrfsNativeHelper } from "../src/workspaces/btrfs-native.js";
import { stableHash } from "../src/utils/hashes.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});
async function fixture(work: (root: string, held: fs.promises.FileHandle) => Promise<void>) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-project-ignores-"));
  roots.push(root);
  const held = await fs.promises.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { await work(root, held); } finally { await held.close(); }
}
const policy = () => parseProjectIgnorePolicy({
  format: "pi-workflow-project-ignore", prefix: "", ignoreCase: false,
  tracked: ["dist/kept.log", "tracked.log"],
  sources: [{ base: "", content: "*.log\ncache/\ndist/\nnode_modules/\n" }],
})!;
const directory = {
  format: "pi-workflow-btrfs-path-state" as const, kind: "directory" as const, mode: 0o700,
  uid: "1000", gid: "1000", linkCount: "1", statxAttributes: "0", statxAttributeMask: "0",
  xattrVisibility: "caller" as const, xattrs: [], inodeFlags: "0", fsxFlags: "0", projectId: "0",
  extentSizeHint: "0", cowExtentSizeHint: "0",
};
const file = (body: string) => ({ ...directory, kind: "file" as const, mode: 0o600,
  bytes: String(body.length), sparse: false, sha256: stableHash(body) });
const inspection = {
  format: "pi-workflow-btrfs-inspection" as const, filesystemUuid: "11111111-1111-1111-1111-111111111111",
  metadataUuid: "11111111-1111-1111-1111-111111111111", subvolumeUuid: "22222222-2222-2222-2222-222222222222",
  parentUuid: "00000000-0000-0000-0000-000000000000", receivedUuid: "00000000-0000-0000-0000-000000000000",
  readOnly: true, subvolumeId: "300", generation: "1", changeTransaction: "1", creationTransaction: "1", rootItemFlags: "1",
};

it("discovers new ignores before reading content, preserves tracked ancestors and never follows symlinks", async () => {
  await fixture(async (root, held) => {
    for (const name of ["cache", "dist", "node_modules", "src"]) await fs.promises.mkdir(path.join(root, name));
    for (const name of ["new.log", "tracked.log", "dist/kept.log", "dist/new.log", "src/new.log", "src/keep.ts"]) {
      await fs.promises.writeFile(path.join(root, name), "source");
    }
    // Oversized ignored contents must not reach the native hashing limits.
    await fs.promises.truncate(path.join(root, "new.log"), 1024 * 1024 * 1024);
    await fs.promises.symlink("/proc", path.join(root, "external"));
    await fs.promises.symlink("/proc", path.join(root, "other.log"));
    await fs.promises.chmod(path.join(root, "cache"), 0);
    expect(await listTreeIgnoredPaths(held, ["node_modules"], policy()))
      .toEqual(["cache", "dist/new.log", "new.log", "node_modules", "other.log", "src/new.log"]);
    await fs.promises.chmod(path.join(root, "cache"), 0o700);
  });
});

it("keeps new logs out of measurement deltas, final selection and reconstructed candidate hashes", async () => {
  await fixture(async (root, held) => {
    const q = { root: directory, states: { "source.ts": file("Q"), "tracked.log": file("Q") } };
    const tree = (states: typeof q.states) => ({ root: directory, states, hash: stableHash({ root: directory, states }) });
    const baseline = tree(q.states);
    await fs.promises.writeFile(path.join(root, "new.log"), "unpublished");
    await fs.promises.writeFile(path.join(root, ".gitignore"), "!new.log\n");
    const walk = vi.fn(async ({ exclude }: { exclude: readonly string[] }) => {
      expect(exclude).toEqual(["new.log"]);
      return { root: directory, states: { "source.ts": file("P"), "tracked.log": file("P") }, bytes: "2", excluded: "1" };
    });
    const helper = { inspect: async () => inspection, inspectImmutableTree: walk } as unknown as BtrfsNativeHelper;
    const heldTree = { handle: held, inspection, objectName: `obj_${"a".repeat(32)}` };
    const snapshot = policy();
    const proposal = await privateMeasurementTree(heldTree, helper, [], snapshot);
    expect(privateMeasurementChanges(baseline, proposal)).toEqual(["source.ts", "tracked.log"]);
    const plan = privateFinalProposalPlan(baseline, proposal);
    expect(plan.entries.map(entry => entry.path)).toEqual(["source.ts", "tracked.log"]);
    expect(plan.selectedTreeHash).toBe(proposal.hash);
    expect(await privateMeasurementTree(heldTree, helper, [], snapshot)).toBe(proposal);
    expect(walk).toHaveBeenCalledOnce();
    // A newly reopened recovery handle recomputes with the same admitted
    // policy, even though the current project's .gitignore says otherwise.
    const reopened = await fs.promises.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      const recovered = await privateMeasurementTree({ ...heldTree, handle: reopened }, helper, [], snapshot);
      expect(privateFinalProposalPlan(baseline, recovered)).toEqual(plan);
    } finally { await reopened.close(); }
    expect(walk).toHaveBeenCalledTimes(2);
  });
});
