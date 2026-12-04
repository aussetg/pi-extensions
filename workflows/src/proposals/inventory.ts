import { createProposalPathState, isGitAuthorityProposalPath } from "./settlement-contract.js";
import type { ProposalPathState, ProposalProtectionReason } from "./settlement-types.js";
import { validateBtrfsImmutablePathState, type BtrfsImmutablePathState } from "../workspaces/btrfs-native.js";
import { sha256, stableHash } from "../utils/hashes.js";

export function proposalPathStateFromBtrfs(
  state: BtrfsImmutablePathState,
): ProposalPathState {
  const value = validateBtrfsImmutablePathState(state);
  if (value.kind === "absent") {
    return createProposalPathState({ kind: "absent" });
  }
  const metadataHash = stableHash(metadataProjection(value));
  if (value.kind === "directory") {
    return createProposalPathState({
      kind: "directory",
      mode: value.mode,
      metadataHash,
    });
  }
  if (value.kind === "file") {
    return createProposalPathState({
      kind: "file",
      mode: value.mode,
      bytes: Number(value.bytes),
      contentHash: value.sha256,
      metadataHash,
      linkCount: Number(value.linkCount),
      sparse: value.sparse,
    });
  }
  if (value.kind === "symlink") {
    const target = Buffer.from(value.targetBase64, "base64");
    return createProposalPathState({
      kind: "symlink",
      mode: value.mode,
      targetBytes: target.length,
      targetHash: sha256(target),
      metadataHash,
      linkCount: Number(value.linkCount),
    });
  }
  return createProposalPathState({
    kind: "unsupported",
    objectType: value.fileType === "other" ? "unknown" : value.fileType,
    mode: value.mode,
    metadataHash,
  });
}

function metadataProjection(
  state: Exclude<BtrfsImmutablePathState, { kind: "absent" }>,
): Record<string, unknown> {
  const common: Record<string, unknown> = {
    format: "pi-workflow-proposal-comparable-metadata",
    kind: state.kind,
    mode: state.mode,
    uid: state.uid,
    gid: state.gid,
    linkCount: state.linkCount,
    statxAttributes: state.statxAttributes,
    statxAttributeMask: state.statxAttributeMask,
    xattrs: state.xattrs,
  };
  if (state.kind === "file" || state.kind === "directory") {
    Object.assign(common, {
      inodeFlags: state.inodeFlags,
      fsxFlags: state.fsxFlags,
      projectId: state.projectId,
      extentSizeHint: state.extentSizeHint,
      cowExtentSizeHint: state.cowExtentSizeHint,
    });
  } else if (state.kind === "unsupported") {
    Object.assign(common, {
      fileType: state.fileType,
      rdevMajor: state.rdevMajor,
      rdevMinor: state.rdevMinor,
    });
  }
  return common;
}

/** Shared mechanical protection, not semantic relevance or curation. */
export function proposalProtectionReasons(
  entry: { path: string; before: BtrfsImmutablePathState; after: BtrfsImmutablePathState },
): ProposalProtectionReason[] {
  const reasons = new Set<ProposalProtectionReason>();
  if (isGitAuthorityProposalPath(entry.path)) {
    reasons.add("host-git-authority");
    reasons.add("private-git-state");
  }
  for (const state of [entry.before, entry.after]) {
    if (state.kind === "absent") continue;
    if (state.kind === "unsupported") {
      reasons.add("unsupported-type");
      if (state.fileType === "subvolume") reasons.add("nested-subvolume");
    }
    if (
      (state.kind === "file" || state.kind === "symlink")
      && state.linkCount !== "1"
    ) {
      reasons.add("hard-link");
    }
    if ((state.mode & 0o7000) !== 0) reasons.add("unsupported-mode");
    if (state.xattrs.length > 0) reasons.add("xattr");
    for (const xattr of state.xattrs) {
      const name = Buffer.from(xattr.nameBase64, "base64").toString("utf8");
      if (
        name === "system.posix_acl_access"
        || name === "system.posix_acl_default"
      ) reasons.add("acl");
      if (name === "security.capability") reasons.add("file-capability");
    }
    if (
      state.statxAttributes !== "0"
      || (
        (state.kind === "file" || state.kind === "directory")
        && (
          state.inodeFlags !== "0"
          || state.fsxFlags !== "0"
          || state.projectId !== "0"
          || state.extentSizeHint !== "0"
          || state.cowExtentSizeHint !== "0"
        )
      )
      || (state.kind === "file" && state.sparse)
    ) {
      reasons.add("unsupported-inode-property");
    }
    if (state.kind === "symlink" && !safeSymlink(entry.path, state)) {
      reasons.add("unsafe-symlink");
    }
  }
  return [...reasons].sort();
}

function safeSymlink(
  semanticPath: string,
  state: Extract<BtrfsImmutablePathState, { kind: "symlink" }>,
): boolean {
  const targetBytes = Buffer.from(state.targetBase64, "base64");
  let target: string;
  try {
    target = new TextDecoder("utf-8", { fatal: true }).decode(targetBytes);
  } catch {
    return false;
  }
  if (
    target.startsWith("/")
    || target.endsWith("/")
    || target.includes("\\")
    || /[\u0000-\u001f\u007f]/u.test(target)
  ) return false;
  const parent = semanticPath.split("/").slice(0, -1);
  for (const component of target.split("/")) {
    if (component === "..") {
      if (parent.length === 0) return false;
      parent.pop();
    } else if (!component || component === ".") {
      return false;
    } else {
      parent.push(component);
    }
  }
  return parent.length > 0
    && !parent.some(component =>
      component === ".git" || component.startsWith(".pi-workflow-"));
}
