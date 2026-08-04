import { describe, expect, it } from "vitest";
import {
  confineBtrfsNormalizedDelta,
  normalizeBtrfsSendDelta,
  validateBtrfsNormalizedDelta,
  type BtrfsComparablePathState,
} from "../src/proposals/btrfs-send-delta.js";
import type {
  BtrfsNoDataSendParserReceipt,
  BtrfsNoDataSendStreamEvidence,
} from "../src/proposals/btrfs-send-stream.js";
import { stableHash } from "../src/utils/hashes.js";

const actualProbePaths = [
  "fixture",
  "fixture/message-link",
  "fixture/message.txt",
  "fixture/tool.sh",
  "o257-110661-0",
  "o258-110661-0",
  "o259-110661-0",
  "o260-110661-0",
];
const stateReader = {
  format: "pi-workflow-btrfs-native-state-reader" as const,
  helperSha256: `sha256:${"e".repeat(64)}`,
};

describe("Btrfs send path compaction", () => {
  it("compacts the real probe shape without recognizing temporary-name syntax", async () => {
    const { evidence, receipt } = parserBinding(actualProbePaths, 1);
    const final = new Map<string, BtrfsComparablePathState>([
      ["fixture", state("directory", { mode: 0o755 })],
      ["fixture/message-link", state("symlink", {
        targetBase64: Buffer.from("message.txt").toString("base64"),
      })],
      ["fixture/message.txt", state("file", {
        bytes: "29",
        sha256: `sha256:${"1".repeat(64)}`,
      })],
      ["fixture/tool.sh", state("file", {
        bytes: "44",
        mode: 0o755,
        sha256: `sha256:${"2".repeat(64)}`,
      })],
    ]);
    const reads: string[] = [];
    const delta = await normalizeBtrfsSendDelta({
      evidence,
      parserReceipt: receipt,
      stateReader,
      async readState(side, semanticPath) {
        reads.push(`${side}:${semanticPath}`);
        return side === "source"
          ? state("absent")
          : final.get(semanticPath) ?? state("absent");
      },
    });

    expect(delta).toMatchObject({
      format: "pi-workflow-btrfs-normalized-delta",
      candidatePathCount: 8,
      discardedPathCount: 4,
      streamRootReferenceCount: 1,
      inspectedPathStateCount: 16,
      hashedRegularFileBytes: "73",
      inspectedXattrBytes: "0",
      comparisonHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
    expect(delta.entries.map(entry => [entry.path, entry.operation])).toEqual([
      ["fixture", "create"],
      ["fixture/message-link", "create"],
      ["fixture/message.txt", "create"],
      ["fixture/tool.sh", "create"],
    ]);
    expect(reads).toHaveLength(16);
    expect(reads.some(read => read.endsWith(":"))).toBe(false);
    expect(validateBtrfsNormalizedDelta(delta, {
      evidence,
      parserReceipt: receipt,
    })).toEqual(delta);
  });

  it("treats timestamp-only physical drift as an empty semantic delta", async () => {
    const { evidence, receipt } = parserBinding(["file.txt"], 1);
    const physical = {
      source: { mtimeNs: "1", ctimeNs: "2" },
      target: { mtimeNs: "3", ctimeNs: "4" },
    };
    const delta = await normalizeBtrfsSendDelta({
      evidence,
      parserReceipt: receipt,
      stateReader,
      async readState(side) {
        expect(physical[side].mtimeNs).not.toBe(
          physical[side === "source" ? "target" : "source"].mtimeNs,
        );
        return state("file", {
          bytes: "4",
          mode: 0o644,
          sha256: `sha256:${"3".repeat(64)}`,
        });
      },
    });

    expect(delta.entries).toEqual([]);
    expect(delta.discardedPathCount).toBe(1);
    expect(delta.streamRootReferenceCount).toBe(1);
  });

  it("retains a persistent path that resembles a kernel temporary name", async () => {
    const semanticPath = "o257-110661-0";
    const { evidence, receipt } = parserBinding([semanticPath], 0);
    const delta = await normalizeBtrfsSendDelta({
      evidence,
      parserReceipt: receipt,
      stateReader,
      async readState(side) {
        return side === "source"
          ? state("absent")
          : state("file", {
            bytes: "1",
            sha256: `sha256:${"4".repeat(64)}`,
          });
      },
    });

    expect(delta.entries).toHaveLength(1);
    expect(delta.entries[0]).toMatchObject({
      path: semanticPath,
      operation: "create",
    });
  });

  it("strips the project prefix after discarding Btrfs temporary paths", async () => {
    const binding = parserBinding([
      "lab/project/value.txt",
      "o257-110661-0",
    ], 0);
    const physical = await normalizeBtrfsSendDelta({
      evidence: binding.evidence,
      parserReceipt: binding.receipt,
      stateReader,
      async readState(side, semanticPath) {
        if (semanticPath === "o257-110661-0") return state("absent");
        return side === "source"
          ? state("file", {
              bytes: "7",
              sha256: `sha256:${"1".repeat(64)}`,
            })
          : state("file", {
              bytes: "6",
              sha256: `sha256:${"2".repeat(64)}`,
            });
      },
    });
    const confined = confineBtrfsNormalizedDelta(physical, {
      ...binding,
      parserReceipt: binding.receipt,
      projectRelative: "lab/project",
    });
    expect(confined.entries.map(entry => entry.path)).toEqual([
      "value.txt",
    ]);
    expect(confined.discardedPathCount).toBe(1);
  });

  it("rejects exact changed state outside the project prefix", async () => {
    const binding = parserBinding(["lab/sibling/value.txt"], 0);
    const physical = await normalizeBtrfsSendDelta({
      evidence: binding.evidence,
      parserReceipt: binding.receipt,
      stateReader,
      async readState(side) {
        return side === "source"
          ? state("absent")
          : state("file", {
              bytes: "1",
              sha256: `sha256:${"3".repeat(64)}`,
            });
      },
    });
    expect(() => confineBtrfsNormalizedDelta(physical, {
      ...binding,
      parserReceipt: binding.receipt,
      projectRelative: "lab/project",
    })).toThrow(/outside project prefix/iu);
  });

  it("rejects unsorted paths and tampered canonical receipts", async () => {
    const unsorted = parserBinding(["z", "a"], 0);
    await expect(normalizeBtrfsSendDelta({
      evidence: unsorted.evidence,
      parserReceipt: unsorted.receipt,
      stateReader,
      async readState() {
        return state("absent");
      },
    })).rejects.toThrow("not canonical");

    const binding = parserBinding(["a"], 0);
    const delta = await normalizeBtrfsSendDelta({
      ...binding,
      parserReceipt: binding.receipt,
      stateReader,
      async readState(side) {
        return side === "source" ? state("absent") : state("directory");
      },
    });
    expect(() => validateBtrfsNormalizedDelta({
      ...delta,
      discardedPathCount: delta.discardedPathCount + 1,
    }, {
      evidence: binding.evidence,
      parserReceipt: binding.receipt,
    })).toThrow("invalid");
    expect(() => validateBtrfsNormalizedDelta({
      ...delta,
      stateReader: {
        ...delta.stateReader,
        helperSha256: `sha256:${"f".repeat(64)}`,
      },
    }, {
      evidence: binding.evidence,
      parserReceipt: binding.receipt,
    })).toThrow("hash changed");
  });
});

function state(
  kind: string,
  fields: Record<string, unknown> = {},
): BtrfsComparablePathState {
  if (kind === "absent") {
    return {
      format: "pi-workflow-btrfs-path-state",
      kind: "absent",
    };
  }
  const common = {
    format: "pi-workflow-btrfs-path-state",
    kind,
    mode: 0o644,
    uid: "1000",
    gid: "1000",
    linkCount: "1",
    statxAttributes: "0",
    statxAttributeMask: "2109556",
    xattrVisibility: "caller",
    xattrs: [],
  };
  if (kind === "symlink") {
    return {
      ...common,
      mode: 0o777,
      targetBase64: "",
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

function parserBinding(
  semanticPaths: string[],
  streamRootReferenceCount: number,
): {
  evidence: BtrfsNoDataSendStreamEvidence;
  receipt: BtrfsNoDataSendParserReceipt;
} {
  const evidence: BtrfsNoDataSendStreamEvidence = {
    format: "pi-workflow-btrfs-send-stream-evidence",
    parser: "pi-workflow-btrfs-send-parser",
    limits: {
      maximumStreamBytes: 1_024,
      maximumCommandBytes: 1_024,
      maximumCommands: 100,
      maximumAttributes: 100,
      maximumAttributesPerCommand: 24,
      maximumAggregateAttributeBytes: 1_024,
      maximumPathBytes: 4_096,
      maximumPathComponentBytes: 255,
      maximumAggregatePathBytes: 4_096,
      maximumUniqueSemanticPaths: 100,
      maximumRetainedCommandEvidenceBytes: 4_096,
      maximumXattrNameBytes: 255,
      maximumSymlinkTargetBytes: 4_096,
    },
    rawStream: {
      bytes: 128,
      sha256: `sha256:${"5".repeat(64)}`,
    },
    root: {
      targetStorageName: "obj_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      targetUuid: "22222222-2222-4222-8222-222222222222",
      targetCreationTransaction: "2",
      sourceUuid: "11111111-1111-4111-8111-111111111111",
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
        (total, semanticPath) =>
          total + Buffer.byteLength(semanticPath, "utf8"),
        0,
      ),
      maximumCommandBytesObserved: 0,
      streamRootReferenceCount,
      uniqueSemanticPathCount: semanticPaths.length,
      symlinkTargetCount: 0,
      retainedCommandEvidenceBytes: 0,
    },
  };
  const body: Omit<BtrfsNoDataSendParserReceipt, "receiptHash"> = {
    format: "pi-workflow-btrfs-send-parser-receipt",
    parser: "pi-workflow-btrfs-send-parser",
    requestHash: `sha256:${"6".repeat(64)}`,
    lineageHash: `sha256:${"7".repeat(64)}`,
    sourceObjectName: "obj_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    sourceAuthorityHash: `sha256:${"8".repeat(64)}`,
    targetObjectName: "obj_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    targetAuthorityHash: `sha256:${"9".repeat(64)}`,
    protocolVersion: 1,
    forcedFlags: 9,
    brokerSourceRootId: "256",
    brokerTargetRootId: "257",
    rawStreamBytes: evidence.rawStream.bytes,
    rawStreamSha256: evidence.rawStream.sha256,
    commandCount: evidence.resourceTotals.commandCount,
    attributeCount: evidence.resourceTotals.attributeCount,
    semanticPathCount: semanticPaths.length,
    streamRootReferenceCount,
    aggregatePathBytes: evidence.resourceTotals.aggregatePathBytes,
    parserLimitsHash: stableHash({
      format: "pi-workflow-btrfs-send-parser-limits",
      limits: evidence.limits,
    }),
    evidenceHash: stableHash(evidence),
  };
  return {
    evidence,
    receipt: {
      ...body,
      receiptHash: stableHash(body),
    },
  };
}
