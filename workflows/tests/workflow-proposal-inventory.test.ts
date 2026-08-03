import { describe, expect, it } from "vitest";
import {
  createBtrfsNoDataSendRequest,
} from "../src/proposals/btrfs-send-request.js";
import {
  createProposalCollectorReceipt,
  type ProposalCollectorReadyEvidence,
  type ProposalNativeCollectionReceipt,
} from "../src/proposals/inventory-collection.js";
import {
  createProposalInventoryEvidence,
} from "../src/proposals/inventory.js";
import {
  PROPOSAL_INVENTORY_POLICY,
  PROPOSAL_INVENTORY_POLICY_HASH,
} from "../src/proposals/inventory-policy.js";
import {
  normalizeBtrfsSendDelta,
  type BtrfsComparablePathState,
} from "../src/proposals/btrfs-send-delta.js";
import type {
  BtrfsNoDataSendParserReceipt,
  BtrfsNoDataSendStreamEvidence,
} from "../src/proposals/btrfs-send-stream.js";
import type {
  BtrfsDirectoryPathState,
} from "../src/workspaces/btrfs-native.js";
import { stableHash } from "../src/utils/hashes.js";

const transitionId = "transition_0123456789abcdef0123456789abcdef";
const sourceObjectId = "obj_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const proposalObjectId = "obj_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const streamSha256 = `sha256:${"5".repeat(64)}`;
const stateReader = {
  format: "pi-workflow-btrfs-native-state-reader" as const,
  helperSha256: `sha256:${"e".repeat(64)}`,
};

describe("production proposal physical inventory", () => {
  it("pins one direct collector mechanism with admission closed", () => {
    expect(PROPOSAL_INVENTORY_POLICY).toMatchObject({
      collector: {
        mechanism: "direct-systemd-dedicated-uid",
        uid: 2_000,
        gid: 2_000,
        supplementaryGroups: "primary-only",
        capabilities: "all-five-empty",
        tasksMax: 4,
      },
      send: {
        noFileData: true,
        flags: 9,
        protocolVersion: 1,
        pipeCapacityBytes: 1024 * 1024,
        maximumBytes: 256 * 1024 * 1024,
      },
      productionAdmission: false,
    });
    expect(PROPOSAL_INVENTORY_POLICY_HASH)
      .toBe("sha256:36632a17e267cac9f769df1eccbdb4ed5098639c55a9ad8bc029ffa520714634");
  });

  it("creates complete O/H from exact changed paths and dependencies", async () => {
    const request = sendRequest();
    const collectorReceipt = collectionReceipt(request);
    const paths = [
      ".git/config",
      "fifo",
      "link",
      "new",
      "old",
    ];
    const binding = parserBinding(request, paths);
    binding.evidence.commands = [
      {
        index: 1,
        streamOffset: 17,
        encodedBytes: 32,
        id: 9,
        name: "rename",
        attributes: [],
        paths: [
          { kind: "semantic", role: "path", path: "old" },
          { kind: "semantic", role: "path-to", path: "new" },
        ],
      },
      {
        index: 2,
        streamOffset: 49,
        encodedBytes: 32,
        id: 8,
        name: "symlink",
        attributes: [],
        paths: [
          { kind: "semantic", role: "path", path: "link" },
        ],
        symlinkTarget: {
          linkPath: "link",
          target: "/outside",
          resolvedTarget: null,
        },
      },
    ];
    binding.evidence.resourceTotals.commandCount = 2;
    binding.receipt.commandCount = 2;
    binding.receipt.evidenceHash = stableHash(binding.evidence);
    rehashReceipt(binding.receipt);

    const source = new Map<string, BtrfsComparablePathState>([
      [".git/config", state("file", {
        bytes: "6",
        sha256: `sha256:${"1".repeat(64)}`,
      })],
      ["old", state("file", {
        bytes: "4",
        sha256: `sha256:${"2".repeat(64)}`,
      })],
    ]);
    const proposal = new Map<string, BtrfsComparablePathState>([
      [".git/config", state("file", {
        bytes: "7",
        sha256: `sha256:${"3".repeat(64)}`,
        xattrs: [{
          nameBase64: Buffer.from("user.private").toString("base64"),
          valueBase64: Buffer.from("yes").toString("base64"),
        }],
      })],
      ["fifo", state("unsupported", { fileType: "fifo" })],
      ["link", state("symlink", {
        targetBase64: Buffer.from("/outside").toString("base64"),
      })],
      ["new", state("file", {
        bytes: "4",
        linkCount: "2",
        sha256: `sha256:${"2".repeat(64)}`,
      })],
    ]);
    const delta = await normalizeBtrfsSendDelta({
      evidence: binding.evidence,
      parserReceipt: binding.receipt,
      stateReader,
      async readState(side, semanticPath) {
        return (side === "source" ? source : proposal).get(semanticPath)
          ?? state("absent");
      },
    });
    const evidence = createProposalInventoryEvidence({
      request,
      collectorReceipt,
      streamEvidence: binding.evidence,
      parserReceipt: binding.receipt,
      delta,
      sourceRoot: rootState("2"),
      proposalRoot: rootState("4"),
      comparedAt: "2026-08-02T10:00:00.000Z",
    });

    expect(evidence.inventory.complete).toBe(true);
    expect(evidence.inventory.entries.map(entry =>
      [entry.path, entry.operation])).toEqual([
      [".git/config", "replace"],
      ["fifo", "create"],
      ["link", "create"],
      ["new", "create"],
      ["old", "delete"],
    ]);
    const entries = new Map(
      evidence.inventory.entries.map(entry => [entry.path, entry]),
    );
    expect(entries.get("new")?.dependencyPaths).toEqual(["old"]);
    expect(entries.get("old")?.dependencyPaths).toEqual(["new"]);
    expect(entries.get("fifo")?.after).toMatchObject({
      kind: "unsupported",
      objectType: "fifo",
    });
    const protectedByPath = new Map(
      evidence.protectedSet.entries.map(entry =>
        [entry.path, entry.reasons]),
    );
    expect(protectedByPath.get(".git/config")).toEqual([
      "host-git-authority",
      "private-git-state",
      "xattr",
    ]);
    expect(protectedByPath.get("fifo")).toEqual(["unsupported-type"]);
    expect(protectedByPath.get("link")).toEqual(["unsafe-symlink"]);
    expect(protectedByPath.get("new")).toEqual(["hard-link"]);
    expect(protectedByPath.has("old")).toBe(false);
    expect(evidence.comparisonReceipt).toMatchObject({
      complete: true,
      rootSemanticsEqual: true,
      inventoryEntryCount: 5,
      productionAdmission: false,
    });
  });

  it("fails before O when root semantics changed", async () => {
    const request = sendRequest();
    const binding = parserBinding(request, []);
    const delta = await normalizeBtrfsSendDelta({
      evidence: binding.evidence,
      parserReceipt: binding.receipt,
      stateReader,
      async readState() {
        return state("absent");
      },
    });
    expect(() => createProposalInventoryEvidence({
      request,
      collectorReceipt: collectionReceipt(request),
      streamEvidence: binding.evidence,
      parserReceipt: binding.receipt,
      delta,
      sourceRoot: rootState("2"),
      proposalRoot: rootState("2", 0o750),
      comparedAt: "2026-08-02T10:00:00.000Z",
    })).toThrow("root semantics changed");
  });

  it("rejects native collection descriptor and policy substitution", () => {
    const request = sendRequest();
    expect(() => collectionReceipt(request, {
      pipeInode: "999",
    })).toThrow("native collection receipt is invalid");
    expect(() => collectionReceipt({
      ...request,
      policyHash: `sha256:${"f".repeat(64)}`,
    })).toThrow("request is invalid");
  });
});

function sendRequest() {
  const authority = {
    format: "pi-workflow-btrfs-physical-authority" as const,
    filesystemUuid: "33333333-3333-4333-8333-333333333333",
    metadataUuid: "44444444-4444-4444-8444-444444444444",
    receivedUuid: "00000000-0000-0000-0000-000000000000",
    readOnly: true,
  };
  return createBtrfsNoDataSendRequest({
    transitionId,
    sourceObjectId,
    proposalObjectId,
    sourceAuthority: {
      ...authority,
      subvolumeUuid: "11111111-1111-4111-8111-111111111111",
      parentUuid: "55555555-5555-4555-8555-555555555555",
    },
    proposalAuthority: {
      ...authority,
      subvolumeUuid: "22222222-2222-4222-8222-222222222222",
      parentUuid: "66666666-6666-4666-8666-666666666666",
    },
    sourceReceiptHash: `sha256:${"a".repeat(64)}`,
    proposalReceiptHash: `sha256:${"b".repeat(64)}`,
    maximumStreamBytes: 64 * 1024,
    deadlineMilliseconds: 1_000,
  });
}

function collectionReceipt(
  request: ReturnType<typeof sendRequest>,
  substitutions: Partial<ProposalNativeCollectionReceipt> = {},
) {
  const ready: ProposalCollectorReadyEvidence = {
    event: "ready",
    format: "pi-workflow-proposal-collector-ready",
    formatVersion: 1,
    transitionId,
    sourceObjectId,
    proposalObjectId,
    policyHash: PROPOSAL_INVENTORY_POLICY_HASH,
    namespacePid: "1",
    uid: "2000",
    gid: "2000",
    groups: ["2000"],
    capabilities: "all-five-empty",
    noNewPrivileges: true,
    pipeDevice: "16",
    pipeInode: "200",
    pipeCapacity: 1024 * 1024,
    outputDevice: "52",
    outputInode: "300",
    maximumStreamBytes: 64 * 1024,
    productionAdmission: false,
  };
  const native: ProposalNativeCollectionReceipt = {
    format: "pi-workflow-proposal-native-collection",
    formatVersion: 1,
    transitionId,
    sourceObjectId,
    proposalObjectId,
    policyHash: PROPOSAL_INVENTORY_POLICY_HASH,
    collectorMechanism: "direct-systemd-dedicated-uid",
    unit: "pi-workflow-collector-0123456789abcdef0123456789abcdef.service",
    runnerPid: "100",
    brokerPid: "101",
    pipeDevice: "16",
    pipeInode: "200",
    pipeCapacity: 1024 * 1024,
    outputDevice: "52",
    outputInode: "300",
    streamBytes: "128",
    streamSha256,
    broker: {
      ok: true,
      operation: "send-no-data-pipe",
      errno: 0,
      flags: 9,
      protocolVersion: 1,
      durationNanoseconds: "1000",
      maximumStreamBytes: String(64 * 1024),
      pipeCapacity: String(1024 * 1024),
      pipeDevice: "16",
      pipeInode: "200",
      sourceRootId: "256",
      targetRootId: "257",
    },
    collectorComplete: true,
    outputSynchronized: true,
    productionAdmission: false,
    ...substitutions,
  };
  return createProposalCollectorReceipt({
    request,
    ready,
    nativeReceipt: native,
    boundaryEvidenceHash: `sha256:${"9".repeat(64)}`,
    credentialEvidenceHash: `sha256:${"c".repeat(64)}`,
    populationEvidenceHash: `sha256:${"d".repeat(64)}`,
    processAbsence: {
      format: "pi-workflow-proposal-collection-process-absence",
      transitionId,
      unit: native.unit,
      runnerPid: native.runnerPid,
      brokerPid: native.brokerPid,
      collectorHostPid: "102",
      runnerAbsent: true,
      brokerAbsent: true,
      collectorAbsent: true,
      unitCollected: true,
      checkedAt: "2026-08-02T10:00:00.000Z",
    },
    collectedAt: "2026-08-02T10:00:00.000Z",
  });
}

function parserBinding(
  request: ReturnType<typeof sendRequest>,
  semanticPaths: string[],
): {
  evidence: BtrfsNoDataSendStreamEvidence;
  receipt: BtrfsNoDataSendParserReceipt;
} {
  const evidence: BtrfsNoDataSendStreamEvidence = {
    format: "pi-workflow-btrfs-send-stream-evidence",
    parser: "pi-workflow-btrfs-send-parser",
    limits: {
      maximumStreamBytes: 64 * 1024,
      maximumCommandBytes: 64 * 1024,
      maximumCommands: 100_000,
      maximumAttributes: 1_000_000,
      maximumAttributesPerCommand: 24,
      maximumAggregateAttributeBytes: 128 * 1024 * 1024,
      maximumPathBytes: 4_096,
      maximumPathComponentBytes: 255,
      maximumAggregatePathBytes: 64 * 1024 * 1024,
      maximumUniqueSemanticPaths: 100_000,
      maximumRetainedCommandEvidenceBytes: 64 * 1024 * 1024,
      maximumXattrNameBytes: 255,
      maximumSymlinkTargetBytes: 4_096,
    },
    rawStream: { bytes: 128, sha256: streamSha256 },
    root: {
      targetStorageName: proposalObjectId,
      targetUuid: request.targetAuthority.subvolumeUuid,
      targetCreationTransaction: "2",
      sourceUuid: request.sourceAuthority.subvolumeUuid,
      sourceCreationTransaction: "1",
    },
    commands: [],
    semanticPaths,
    symlinkTargets: [],
    resourceTotals: {
      streamBytes: 128,
      commandCount: 0,
      attributeCount: 0,
      aggregateAttributeBytes: 0,
      aggregatePathBytes: semanticPaths.reduce(
        (total, value) => total + Buffer.byteLength(value),
        0,
      ),
      maximumCommandBytesObserved: 0,
      streamRootReferenceCount: 1,
      uniqueSemanticPathCount: semanticPaths.length,
      symlinkTargetCount: 0,
      retainedCommandEvidenceBytes: 0,
    },
  };
  const body: Omit<BtrfsNoDataSendParserReceipt, "receiptHash"> = {
    format: "pi-workflow-btrfs-send-parser-receipt",
    parser: "pi-workflow-btrfs-send-parser",
    requestHash: request.requestHash,
    lineageHash: request.lineageHash,
    sourceObjectName: sourceObjectId,
    sourceAuthorityHash: request.sourceAuthorityHash,
    targetObjectName: proposalObjectId,
    targetAuthorityHash: request.targetAuthorityHash,
    protocolVersion: 1,
    forcedFlags: 9,
    brokerSourceRootId: "256",
    brokerTargetRootId: "257",
    rawStreamBytes: 128,
    rawStreamSha256: streamSha256,
    commandCount: 0,
    attributeCount: 0,
    semanticPathCount: semanticPaths.length,
    streamRootReferenceCount: 1,
    aggregatePathBytes: evidence.resourceTotals.aggregatePathBytes,
    parserLimitsHash: stableHash({
      format: "pi-workflow-btrfs-send-parser-limits",
      limits: evidence.limits,
    }),
    evidenceHash: stableHash(evidence),
  };
  return {
    evidence,
    receipt: { ...body, receiptHash: stableHash(body) },
  };
}

function rehashReceipt(receipt: BtrfsNoDataSendParserReceipt): void {
  const { receiptHash: _receiptHash, ...body } = receipt;
  receipt.receiptHash = stableHash(body);
}

function state(
  kind: BtrfsComparablePathState["kind"],
  fields: Record<string, unknown> = {},
): BtrfsComparablePathState {
  if (kind === "absent") {
    return { format: "pi-workflow-btrfs-path-state", kind: "absent" };
  }
  const common = {
    format: "pi-workflow-btrfs-path-state" as const,
    kind,
    mode: 0o644,
    uid: "1000",
    gid: "1000",
    linkCount: "1",
    statxAttributes: "0",
    statxAttributeMask: "2109556",
    xattrVisibility: "caller" as const,
    xattrs: [],
  };
  if (kind === "symlink") {
    return {
      ...common,
      mode: 0o777,
      targetBase64: Buffer.from("target").toString("base64"),
      ...fields,
    } as BtrfsComparablePathState;
  }
  if (kind === "unsupported") {
    return {
      ...common,
      fileType: "other",
      rdevMajor: "0",
      rdevMinor: "0",
      ...fields,
    } as BtrfsComparablePathState;
  }
  return {
    ...common,
    inodeFlags: "0",
    fsxFlags: "0",
    projectId: "0",
    extentSizeHint: "0",
    cowExtentSizeHint: "0",
    ...(kind === "file"
      ? {
        bytes: "0",
        sha256: `sha256:${"0".repeat(64)}`,
        sparse: false,
      }
      : {}),
    ...fields,
  } as BtrfsComparablePathState;
}

function rootState(
  linkCount: string,
  mode = 0o755,
): BtrfsDirectoryPathState {
  return state("directory", { linkCount, mode }) as BtrfsDirectoryPathState;
}
