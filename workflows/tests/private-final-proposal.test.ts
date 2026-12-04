import { expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PrivateScopeCustody } from "../src/runtime/private-scope-custody.js";
import { privateFinalProposalPlan, preparePrivateFinalProposal } from "../src/runtime/private-final-plan.js";
import type { BtrfsImmutablePathState, BtrfsDirectoryPathState } from "../src/workspaces/btrfs-native.js";
import { stableHash } from "../src/utils/hashes.js";
import * as treeInspection from "../src/runtime/private-measurement-tree.js";
import { modelRootFileCustody } from "./fixtures/root-file-custody.js";

const id = (name: string) => `scope_${stableHash(name).slice(7, 39)}`;
const rootState: BtrfsDirectoryPathState = {
  format: "pi-workflow-btrfs-path-state", kind: "directory", mode: 0o700,
  uid: "1000", gid: "1000", linkCount: "1", statxAttributes: "0",
  statxAttributeMask: "0", xattrVisibility: "caller", xattrs: [],
  inodeFlags: "0", fsxFlags: "0", projectId: "0", extentSizeHint: "0", cowExtentSizeHint: "0",
};
function file(value: string): BtrfsImmutablePathState {
  return { ...rootState, kind: "file", mode: 0o600, bytes: String(value.length), sha256: stableHash(value), sparse: false };
}
function tree(states: Record<string, BtrfsImmutablePathState>, root = rootState) {
  return { root, states, hash: stableHash({ root, states }) };
}
function fixture(fail?: "intent" | "snapshot" | "complete") {
  const root = { objectName: "original", files: new Map([["value", "10"]]) };
  const records: any[] = [], snapshots: any[] = [];
  const owner = new PrivateScopeCustody(id("root"), root, {
    async record(value) {
      if (value.kind === "proposal-intent" && fail === "intent"
        || value.kind === "proposal-captured" && fail === "complete") throw new Error("Interrupted proposal record");
      records.push(value);
    },
    async snapshot(source, input) {
      if (input.role === "proposal" && fail === "snapshot") throw new Error("Interrupted proposal snapshot");
      const target = { objectName: `copy-${snapshots.length}`, files: new Map(source.files) };
      snapshots.push({ source, input, target });
      return target;
    },
  });
  return { root, owner, records, snapshots };
}

it("seals actual root W, not the most recent branch checkpoint, without merging", async () => {
  const { root, owner, records, snapshots } = fixture();
  await owner.fork(id("root"), id("fork"), [id("child")]);
  const worker = owner.acquire(id("child"), id("worker"));
  worker.tree.files.set("branch.log", "unpublished");
  const checkpoint = await owner.capture(worker, async () => {});
  await owner.completeLane(id("child"), { operationId: id("fork"), terminalKey: stableHash("done"), outcome: "success" });
  await owner.join(id("root"), id("fork"));
  const result = await owner.sealProposal();
  expect(result.source).toBe(root);
  expect(result.proposal).not.toBe(checkpoint);
  expect(result.proposal.files.has("branch.log")).toBe(false);
  expect(snapshots.at(-1).input).toMatchObject({ role: "proposal", readOnly: true });
  expect(records.at(-1)).toMatchObject({ kind: "proposal-captured", source: "original", disposition: "captured-not-accepted" });
  expect(() => owner.acquire(id("root"), id("late"))).toThrow();
  expect(() => owner.measure(id("root"), id("late"))).toThrow();
  expect(() => owner.fork(id("root"), id("late"), [])).toThrow();
  expect(() => owner.sealProposal()).toThrow("consumed");
  owner.assertComplete(); await owner.close();
});

it("final proposal follows the replacement root W after exact rejection rollback", async () => {
  const { root, owner } = fixture();
  const best = await owner.measure(id("root"), id("baseline"));
  await owner.settleExperiment(best, id("baseline-accepted"));
  const writer = owner.acquire(id("root"), id("writer"));
  writer.tree.files.set("value", "20"); writer.tree.files.set("rejected", "yes");
  await owner.capture(writer, async () => {});
  const pending = await owner.measure(id("root"), id("regression"));
  const replacement = await owner.settleExperiment(pending, id("rejected"), best.tree);
  const sealed = await owner.sealProposal();
  expect(sealed.source).toBe(replacement);
  expect(sealed.source).not.toBe(root);
  expect([...sealed.proposal.files]).toEqual([["value", "10"]]);
  expect(root.files.has("rejected")).toBe(true);
  await owner.close();
});

it("refuses final capture while an SDK, command, measurement or join remains outstanding", async () => {
  const { owner } = fixture();
  const worker = owner.acquire(id("root"), id("worker"));
  expect(() => owner.sealProposal()).toThrow("unfinished");
  await owner.capture(worker, async () => {});
  await owner.command(id("root"), id("command"), false, async () => {
    expect(() => owner.sealProposal()).toThrow("unfinished");
  });
  const pending = await owner.measure(id("root"), id("measurement"));
  expect(() => owner.sealProposal()).toThrow("unfinished");
  await owner.settleExperiment(pending, id("accepted"));
  await owner.fork(id("root"), id("fork"), []);
  expect(() => owner.sealProposal()).toThrow("unfinished");
  await owner.join(id("root"), id("fork"));
  await owner.sealProposal(); await owner.close();
  expect(() => owner.sealProposal()).toThrow("reconciliation");
});

it.each(["intent", "snapshot", "complete"] as const)("poisons final capture after %s failure instead of retrying", async fail => {
  const { owner, snapshots } = fixture(fail);
  const task = owner.sealProposal();
  expect(() => owner.acquire(id("root"), id("raced"))).toThrow();
  await expect(task).rejects.toThrow("Interrupted proposal");
  expect(() => owner.sealProposal()).toThrow("reconciliation");
  expect(() => owner.acquire(id("root"), id("retry"))).toThrow("reconciliation");
  expect(snapshots.length).toBe(fail === "complete" ? 1 : 0);
  await expect(owner.close()).rejects.toThrow("Interrupted proposal");
});

it("requires original writer admission and root for physical preparation", async () => {
  await expect(preparePrivateFinalProposal({ requiresSettlement: false } as never, {} as never, {} as never, async () => {}))
    .rejects.toThrow("original writer admission");
});

it("selects all final-root changes, including logs, but protects root and nested Git authority", () => {
  const q = tree({ old: file("remove"), src: rootState, ".git": file("old"), "src/.git": file("old") });
  const p = tree({ src: rootState, "src/fix.ts": file("new"), "debug.log": file("log"),
    ".git": file("changed"), "src/.git": file("changed") });
  const plan = privateFinalProposalPlan(q, p);
  expect(plan.entries.filter(e => e.action === "select").map(e => e.path)).toEqual(["debug.log", "old", "src/fix.ts"]);
  expect(plan.entries.filter(e => e.action === "exclude").map(e => e.path)).toEqual([".git", "src/.git"]);
  expect(plan.entries.find(e => e.path === "old")?.after.kind).toBe("absent");
  expect(plan.disposition).toBe("preflight-not-settlement");
  expect(plan.emptyProposal).toBe(false);
});

it("preserves exact special object-property filenames in selected tree hashing", () => {
  const states = Object.fromEntries([["__proto__", file("prototype")], ["constructor", file("constructor")]]);
  const p = tree(states), plan = privateFinalProposalPlan(tree({}), p);
  expect(plan.entries).toHaveLength(2);
  expect(plan.selectedTreeHash).toBe(p.hash);
});

it("does not call a protected-only proposal empty and does not silently omit internal state", () => {
  const q = tree({ ".git": file("old") });
  expect(privateFinalProposalPlan(q, q).emptyProposal).toBe(true);
  const protectedOnly = privateFinalProposalPlan(q, tree({ ".git": file("changed") }));
  expect(protectedOnly.emptyProposal).toBe(false);
  expect(protectedOnly.selectedTreeHash).toBe(q.hash);
  expect(() => privateFinalProposalPlan(tree({}), tree({ ".pi-workflow-secret": file("x") }))).toThrow("workflow-internal");
});

it("refuses incoherent ancestor selections and root metadata changes", () => {
  expect(() => privateFinalProposalPlan(tree({}), tree({
    dir: { ...rootState, mode: 0o1700 }, "dir/child": file("new"),
  }))).toThrow("incompatible parent");
  expect(() => privateFinalProposalPlan(tree({}), tree({}, { ...rootState, mode: 0o755 }))).toThrow("root metadata");
});

it("publishes a complete plan beyond the lifecycle-record limit with an exact small completion", async () => {
  // Real bounded artifact publication; model only root metadata and Btrfs.
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-final-plan-"));
  const states = Object.fromEntries(Array.from({ length: 200 }, (_, n) => [`file-${n}`, file("new")]));
  const q = tree({}), p = tree(states);
  const inspection = {
    format: "pi-workflow-btrfs-inspection", subvolumeId: "256", generation: "1",
    changeTransaction: "1", creationTransaction: "1", rootItemFlags: "1",
    filesystemUuid: "11111111-1111-1111-1111-111111111111",
    metadataUuid: "11111111-1111-1111-1111-111111111111",
    subvolumeUuid: "22222222-2222-2222-2222-222222222222",
    parentUuid: "33333333-3333-3333-3333-333333333333",
    receivedUuid: "00000000-0000-0000-0000-000000000000", readOnly: true,
  };
  modelRootFileCustody(directory);
  const handle = await fs.promises.open(directory, "r");
  const check = vi.fn(async () => {});
  vi.spyOn(treeInspection, "privateMeasurementTree").mockResolvedValueOnce(q).mockResolvedValueOnce(p);
  try {
    await preparePrivateFinalProposal({
      requiresSettlement: true, runId: `flow_${"a".repeat(32)}`, rootScopeId: id("root"),
      launch: { objectId: "baseline" }, workspace: { directory: handle, q: handle, admissionHash: stableHash("admitted") },
    } as never, {
      sealProposal: async () => ({
        source: { objectName: "working", inspection: { ...inspection, readOnly: false } },
        proposal: { objectName: "proposal", inspection },
      }),
    } as never, { inspect: async () => inspection } as never, check);
    const bytes = await fs.promises.readFile(path.join(directory, "final-proposal-plan.json"));
    expect(bytes.length).toBeGreaterThan(65_536);
    const envelope = JSON.parse(bytes.toString());
    expect(envelope.plan.entries).toHaveLength(200);
    expect(JSON.parse(await fs.promises.readFile(path.join(directory, "final-proposal-complete.json"), "utf8")))
      .toMatchObject({ planHash: stableHash(envelope), proposalObjectName: "proposal", disposition: "preflight-not-settlement" });
    expect(check).toHaveBeenCalledTimes(2);
  } finally {
    await handle.close(); vi.restoreAllMocks();
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});
