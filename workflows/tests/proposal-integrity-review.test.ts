import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { proposalProtectionReasons } from "../src/proposals/inventory.js";
import { privateFinalProposalPlan } from "../src/runtime/private-final-plan.js";
import { normalizeVerificationProfile, VerificationProfileRegistry } from "../src/verification/profiles.js";
import type { BtrfsDirectoryPathState, BtrfsImmutablePathState } from "../src/workspaces/btrfs-native.js";
import { sha256, stableHash } from "../src/utils/hashes.js";

const directory: BtrfsDirectoryPathState = {
  format: "pi-workflow-btrfs-path-state", kind: "directory", mode: 0o700,
  uid: "1000", gid: "1000", linkCount: "1", statxAttributes: "0", statxAttributeMask: "0",
  xattrVisibility: "caller", xattrs: [], inodeFlags: "0", fsxFlags: "0",
  projectId: "0", extentSizeHint: "0", cowExtentSizeHint: "0",
};
const file = (body: string): BtrfsImmutablePathState => ({
  ...directory, kind: "file", mode: 0o600, bytes: String(Buffer.byteLength(body)),
  sha256: sha256(Buffer.from(body)), sparse: false,
});
const tree = (states: Record<string, BtrfsImmutablePathState>) =>
  ({ root: directory, states, hash: stableHash({ root: directory, states }) });

describe("proposal completeness and fixed selection", () => {
  it("complete private trees capture descendants when explicit directory paths compare equal", () => {
    const plan = privateFinalProposalPlan(tree({ a: directory, "a/item": file("A"), b: directory, "b/item": file("B") }),
      tree({ a: directory, "a/item": file("B"), b: directory, "b/item": file("A") }));
    expect(plan.entries.map(e => e.path)).toEqual(["a/item", "b/item"]);
    expect(plan.emptyProposal).toBe(false);
  });

  it.each([".git/config", "vendor/repo/.git/config", "aux/vendor/.git/config"])("protects Git authority at every component: %s", name => {
    expect(proposalProtectionReasons({ path: name, before: file("Q"), after: file("P") }))
      .toEqual(["host-git-authority", "private-git-state"]);
  });
  it.each([".Git/config", "vendor/git/config", "vendor/.github/config"])("does not protect case-distinct ordinary path %s", name => {
    expect(proposalProtectionReasons({ path: name, before: file("Q"), after: file("P") })).toEqual([]);
  });

  it("excludes protected paths from the private selection without dropping ordinary changes", () => {
    const baseline = tree({});
    const plan = privateFinalProposalPlan(baseline, tree({ ".git": directory, ".git/config": file("P"), fix: file("F") }));
    expect(plan.entries.map(e => [e.path, e.action])).toEqual([[".git", "exclude"], [".git/config", "exclude"], ["fix", "select"]]);
    expect(plan.selectedTreeHash).toBe(stableHash({ root: directory, states: { fix: file("F") } }));
    expect(privateFinalProposalPlan(baseline, tree({ ".git": directory, ".git/config": file("P") })).entries
      .every(e => e.action === "exclude")).toBe(true);
  });
});

describe("command-only verification contract", () => {
  const profile = { name: "coding", description: "Only configured commands",
    tests: [{ id: "test", argv: ["/usr/bin/true"], timeoutMs: 1000 }],
    diagnostics: { notApplicable: "No diagnostic command" } };
  it.each(["diffInspection", "adversarialReview", "scratchPaths"])("rejects unsupported %s instead of silently promising it", field => {
    expect(() => normalizeVerificationProfile({ ...profile, [field]: {} })).toThrow();
  });
  it("discovers tests and diagnostics without a reviewer or secret-screening claim", async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "verification-contract-"));
    try {
      await fs.promises.writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "true", typecheck: "true" } }));
      const registry = new VerificationProfileRegistry();
      await registry.refresh(root, { userDir: path.join(root, "no-user-profiles") });
      expect(registry.resolve("builtin:coding")).toMatchObject({
        tests: [{ argv: ["/usr/bin/npm", "test"] }], diagnostics: [{ argv: ["/usr/bin/npm", "run", "typecheck"] }],
      });
      const discovered = registry.resolve("builtin:coding");
      expect(discovered).not.toHaveProperty("diffInspection");
      expect(discovered).not.toHaveProperty("adversarialReview");
      expect(discovered.description).toBe("Conservatively discovered project test and diagnostic commands.");
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  });
});
