import fs from "node:fs";
import { BtrfsNativeHelper, btrfsPhysicalAuthority, type BtrfsImmutablePathState } from "../workspaces/btrfs-native.js";
import type { PrivateHeldScopeTree } from "./private-scope-workspace.js";
import { stableHash } from "../utils/hashes.js";
import { STORAGE_UID } from "./identities.js";
import type { ProjectIgnorePolicy } from "../workspaces/project-ignore-policy.js";
import { listTreeIgnoredPaths } from "../workspaces/project-ignore.js";

export interface PrivateMeasurementTree {
  root: BtrfsImmutablePathState;
  states: Record<string, BtrfsImmutablePathState>;
  hash: string;
}

/** Held immutable objects never change while their inspection is unchanged,
 * so each object is walked once. Later reads cost one subvolume inspection. */
const walked = new WeakMap<fs.promises.FileHandle, { key: string; tree: PrivateMeasurementTree }>();

/** Complete filesystem comparison of one held immutable tree, minus the
 * admitted ignore policy. Rules come only from admission, never project files
 * in this tree. One native helper process hashes the non-ignored entries. */
export async function privateMeasurementTree(
  tree: PrivateHeldScopeTree, helper: BtrfsNativeHelper, ignored: readonly string[],
  ignorePolicy: ProjectIgnorePolicy | null,
): Promise<PrivateMeasurementTree> {
  if (!tree.inspection.readOnly) throw new Error(`Private measurement of ${tree.objectName} requires immutable input`);
  const key = stableHash({ inspection: tree.inspection, ignored, ignorePolicy });
  const unchanged = async () => {
    if (stableHash(await helper.inspect(tree.handle)) !== stableHash(tree.inspection)) {
      throw new Error(`Private measurement input ${tree.objectName} changed`);
    }
  };
  const cached = walked.get(tree.handle);
  if (cached?.key === key) {
    await unchanged();
    return cached.tree;
  }
  const exclude = await listTreeIgnoredPaths(tree.handle, ignored, ignorePolicy);
  const { root, states } = await helper.inspectImmutableTree({
    rootPath: tree.handle, expectedRoot: btrfsPhysicalAuthority(tree.inspection), exclude,
  });
  for (const [name, state] of Object.entries(states)) {
    if (!["file", "directory", "symlink"].includes(state.kind) || state.uid !== String(STORAGE_UID) || state.gid !== String(STORAGE_UID)
      || (Number(state.mode) & 0o7000) || (state.xattrs as unknown[]).length
      || state.kind === "file" && state.linkCount !== "1") {
      throw new Error(`Private measurement of ${tree.objectName} has unsupported metadata at ${name}`);
    }
  }
  await unchanged();
  const result = { root, states, hash: stableHash({ root, states }) };
  walked.set(tree.handle, { key, tree: result });
  return result;
}

export function privateMeasurementChanges(baseline: PrivateMeasurementTree, candidate: PrivateMeasurementTree) {
  if (stableHash(baseline.root) !== stableHash(candidate.root)) throw new Error("Private measurement root metadata changed");
  return [...new Set([...Object.keys(baseline.states), ...Object.keys(candidate.states)])]
    .filter(p => stableHash(Object.hasOwn(baseline.states, p) ? baseline.states[p] : null)
      !== stableHash(Object.hasOwn(candidate.states, p) ? candidate.states[p] : null))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}
