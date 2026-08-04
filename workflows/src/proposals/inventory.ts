import {
  createProposalObservedInventory,
  createProposalPathState,
  createProposalProtectedSet,
} from "./handoff-contract.js";
import type {
  ProposalObservedInventory,
  ProposalPathState,
  ProposalProtectedChange,
  ProposalProtectedSet,
  ProposalProtectionReason,
} from "./handoff-types.js";
import {
  validateBtrfsNormalizedDelta,
  type BtrfsNormalizedDelta,
  type BtrfsNormalizedDeltaEntry,
} from "./btrfs-send-delta.js";
import type {
  BtrfsNoDataSendParserReceipt,
  BtrfsNoDataSendStreamEvidence,
  BtrfsSendCommandEvidence,
} from "./btrfs-send-stream.js";
import {
  normalizeProposalCollectorReceipt,
  type ProposalCollectorReceipt,
} from "./inventory-collection.js";
import {
  validateBtrfsNoDataSendRequest,
  type BtrfsNoDataSendRequest,
} from "./btrfs-send-request.js";
import {
  PROPOSAL_INVENTORY_POLICY_HASH,
} from "./inventory-policy.js";
import {
  validateBtrfsImmutablePathState,
  type BtrfsDirectoryPathState,
  type BtrfsImmutablePathState,
} from "../workspaces/btrfs-native.js";
import { sha256, stableHash } from "../utils/hashes.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;

export interface ProposalComparisonReceipt {
  format: "pi-workflow-proposal-comparison-receipt";
  formatVersion: 1;
  transitionId: string;
  sourceObjectId: string;
  proposalObjectId: string;
  policyHash: string;
  collectorReceiptHash: string;
  parserReceiptHash: string;
  stateReaderSha256: string;
  deltaHash: string;
  comparisonHash: string;
  rootSourceHash: string;
  rootProposalHash: string;
  rootSemanticsEqual: true;
  candidatePathCount: number;
  inventoryEntryCount: number;
  dependencyGraphHash: string;
  complete: true;
  comparedAt: string;
  productionAdmission: false;
  receiptHash: string;
}

export interface ProposalInventoryEvidence {
  inventory: ProposalObservedInventory;
  protectedSet: ProposalProtectedSet;
  comparisonReceipt: ProposalComparisonReceipt;
}

/**
 * Converts complete parser/comparison evidence into the durable handoff O/H
 * records. Any root semantic difference or incomplete binding throws before
 * O exists.
 */
export function createProposalInventoryEvidence(input: {
  request: BtrfsNoDataSendRequest;
  collectorReceipt: ProposalCollectorReceipt;
  streamEvidence: BtrfsNoDataSendStreamEvidence;
  parserReceipt: BtrfsNoDataSendParserReceipt;
  delta: BtrfsNormalizedDelta;
  sourceRoot: BtrfsDirectoryPathState;
  proposalRoot: BtrfsDirectoryPathState;
  comparedAt: string;
}): ProposalInventoryEvidence {
  const request = validateBtrfsNoDataSendRequest(input.request);
  const collector = normalizeProposalCollectorReceipt(
    input.collectorReceipt,
    request,
  );
  const delta = validateBtrfsNormalizedDelta(input.delta, {
    evidence: input.streamEvidence,
    parserReceipt: input.parserReceipt,
  });
  if (
    input.parserReceipt.requestHash !== request.requestHash
    || String(input.parserReceipt.rawStreamBytes) !== collector.streamBytes
    || input.parserReceipt.rawStreamSha256 !== collector.streamSha256
    || delta.sourceAuthorityHash !== request.sourceAuthorityHash
    || delta.targetAuthorityHash !== request.targetAuthorityHash
  ) {
    throw new TypeError("Proposal inventory evidence changed lineage");
  }
  const sourceRoot = validateRoot(input.sourceRoot, "source");
  const proposalRoot = validateRoot(input.proposalRoot, "proposal");
  const rootSourceHash = stableHash(rootSemanticProjection(sourceRoot));
  const rootProposalHash = stableHash(rootSemanticProjection(proposalRoot));
  if (rootSourceHash !== rootProposalHash) {
    throw new TypeError(
      "Proposal root semantics changed outside representable path inventory",
    );
  }
  const dependencyGraph = createDependencyGraph(
    input.streamEvidence.commands,
    request.projectRelative,
  );
  const entries = delta.entries.map(entry => ({
    path: entry.path,
    before: proposalPathStateFromBtrfs(entry.before),
    after: proposalPathStateFromBtrfs(entry.after),
    dependencyPaths: dependencyGraph.get(entry.path) ?? [],
  }));
  const comparisonBody = {
    format: "pi-workflow-proposal-comparison-receipt" as const,
    formatVersion: 1 as const,
    transitionId: request.transitionId,
    sourceObjectId: request.sourceObjectName,
    proposalObjectId: request.targetObjectName,
    policyHash: PROPOSAL_INVENTORY_POLICY_HASH,
    collectorReceiptHash: collector.receiptHash,
    parserReceiptHash: input.parserReceipt.receiptHash,
    stateReaderSha256: delta.stateReader.helperSha256,
    deltaHash: delta.deltaHash,
    comparisonHash: delta.comparisonHash,
    rootSourceHash,
    rootProposalHash,
    rootSemanticsEqual: true as const,
    candidatePathCount: delta.candidatePathCount,
    inventoryEntryCount: entries.length,
    dependencyGraphHash: stableHash(
      Object.fromEntries([...dependencyGraph.entries()]),
    ),
    complete: true as const,
    comparedAt: exactTime(input.comparedAt),
    productionAdmission: false as const,
  };
  const comparisonReceipt: ProposalComparisonReceipt = {
    ...comparisonBody,
    receiptHash: stableHash(comparisonBody),
  };
  const inventory = createProposalObservedInventory({
    transitionId: request.transitionId,
    sourceObjectId: request.sourceObjectName,
    proposalObjectId: request.targetObjectName,
    collectorReceiptHash: collector.receiptHash,
    parserReceiptHash: input.parserReceipt.receiptHash,
    comparisonReceiptHash: comparisonReceipt.receiptHash,
    entries,
    createdAt: input.comparedAt,
  });
  const protectedEntries: Array<{
    changeId: string;
    reasons: ProposalProtectedChange["reasons"];
  }> = [];
  for (let index = 0; index < delta.entries.length; index++) {
    const reasons = protectionReasons(delta.entries[index]!);
    if (reasons.length > 0) {
      protectedEntries.push({
        changeId: inventory.entries[index]!.changeId,
        reasons,
      });
    }
  }
  return {
    inventory,
    protectedSet: createProposalProtectedSet({
      inventory,
      entries: protectedEntries,
      createdAt: input.comparedAt,
    }),
    comparisonReceipt,
  };
}

export function validateProposalComparisonReceipt(
  input: unknown,
  binding: {
    request: BtrfsNoDataSendRequest;
    collectorReceipt: ProposalCollectorReceipt;
    parserReceipt: BtrfsNoDataSendParserReceipt;
    delta: BtrfsNormalizedDelta;
  },
): ProposalComparisonReceipt {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Proposal comparison receipt is invalid");
  }
  const value = input as ProposalComparisonReceipt;
  const request = validateBtrfsNoDataSendRequest(binding.request);
  const collector = normalizeProposalCollectorReceipt(
    binding.collectorReceipt,
    request,
  );
  const keys = [
    "candidatePathCount",
    "collectorReceiptHash",
    "comparedAt",
    "comparisonHash",
    "complete",
    "deltaHash",
    "dependencyGraphHash",
    "format",
    "formatVersion",
    "inventoryEntryCount",
    "parserReceiptHash",
    "policyHash",
    "productionAdmission",
    "proposalObjectId",
    "receiptHash",
    "rootProposalHash",
    "rootSemanticsEqual",
    "rootSourceHash",
    "sourceObjectId",
    "stateReaderSha256",
    "transitionId",
  ];
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-proposal-comparison-receipt"
    || value.formatVersion !== 1
    || value.transitionId !== request.transitionId
    || value.sourceObjectId !== request.sourceObjectName
    || value.proposalObjectId !== request.targetObjectName
    || value.policyHash !== PROPOSAL_INVENTORY_POLICY_HASH
    || value.collectorReceiptHash !== collector.receiptHash
    || value.parserReceiptHash !== binding.parserReceipt.receiptHash
    || value.stateReaderSha256 !== binding.delta.stateReader.helperSha256
    || value.deltaHash !== binding.delta.deltaHash
    || value.comparisonHash !== binding.delta.comparisonHash
    || !HASH.test(value.rootSourceHash)
    || value.rootSourceHash !== value.rootProposalHash
    || value.rootSemanticsEqual !== true
    || value.candidatePathCount !== binding.delta.candidatePathCount
    || value.inventoryEntryCount !== binding.delta.entries.length
    || !HASH.test(value.dependencyGraphHash)
    || value.complete !== true
    || value.productionAdmission !== false
    || !HASH.test(value.receiptHash)
  ) {
    throw new TypeError("Proposal comparison receipt changed");
  }
  exactTime(value.comparedAt);
  const { receiptHash, ...body } = value;
  if (receiptHash !== stableHash(body)) {
    throw new TypeError("Proposal comparison receipt hash changed");
  }
  return structuredClone(value);
}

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

function rootSemanticProjection(
  state: BtrfsDirectoryPathState,
): Record<string, unknown> {
  const projected = metadataProjection(state);
  /* Namespace operations legitimately change root directory link count. */
  delete projected.linkCount;
  return projected;
}

function protectionReasons(
  entry: BtrfsNormalizedDeltaEntry,
): ProposalProtectionReason[] {
  const reasons = new Set<ProposalProtectionReason>();
  if (
    entry.path === ".git"
    || entry.path.startsWith(".git/")
  ) {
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

function createDependencyGraph(
  commands: readonly BtrfsSendCommandEvidence[],
  projectRelative: string,
): Map<string, string[]> {
  const graph = new Map<string, Set<string>>();
  const add = (from: string, to: string): void => {
    if (from === to) return;
    const values = graph.get(from) ?? new Set<string>();
    values.add(to);
    graph.set(from, values);
  };
  for (const command of commands) {
    const paths = command.paths
      .filter(pathEvidence => pathEvidence.kind === "semantic")
      .map(pathEvidence => confinedEvidencePath(
        pathEvidence.path,
        projectRelative,
      ))
      .filter((value): value is string => value !== undefined);
    if (["rename", "link", "clone"].includes(command.name)) {
      for (const from of paths) {
        for (const to of paths) add(from, to);
      }
    }
    const symlink = command.symlinkTarget;
    const linkPath = symlink
      ? confinedEvidencePath(symlink.linkPath, projectRelative)
      : undefined;
    const resolvedTarget = symlink?.resolvedTarget
      ? confinedEvidencePath(symlink.resolvedTarget, projectRelative)
      : undefined;
    if (linkPath && resolvedTarget && resolvedTarget !== ".") {
      const components = resolvedTarget.split("/");
      for (let index = 1; index <= components.length; index++) {
        add(linkPath, components.slice(0, index).join("/"));
      }
    }
  }
  return new Map([...graph.entries()]
    .sort(([left], [right]) => utf8Compare(left, right))
    .map(([key, values]) => [
      key,
      [...values].sort(utf8Compare),
    ]));
}

function confinedEvidencePath(
  value: string,
  projectRelative: string,
): string | undefined {
  if (projectRelative === ".") return value;
  if (value === projectRelative) return ".";
  const prefix = `${projectRelative}/`;
  return value.startsWith(prefix)
    ? value.slice(prefix.length)
    : undefined;
}

function validateRoot(
  input: BtrfsDirectoryPathState,
  side: string,
): BtrfsDirectoryPathState {
  const value = validateBtrfsImmutablePathState(input);
  if (value.kind !== "directory") {
    throw new TypeError(`Proposal ${side} root is not a directory`);
  }
  return value;
}

function exactTime(value: string): string {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError("Invalid proposal comparison time");
  }
  return value;
}

function utf8Compare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}
