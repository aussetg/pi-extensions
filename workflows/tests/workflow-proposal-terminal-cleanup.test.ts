import { describe, expect, it } from "vitest";
import {
  normalizeWorkflowProposalTerminalCleanupReceipt,
  normalizeWorkflowProposalTerminalEvidence,
} from "../src/runtime/proposal-terminal-cleanup.js";
import {
  proposalPhysicalAuthorityHash,
} from "../src/workspaces/btrfs-object-store.js";
import { stableHash } from "../src/utils/hashes.js";

const hash = (label: string) => stableHash({ label });

function terminalEvidence() {
  const authority = {
    filesystemUuid: "11111111-1111-1111-1111-111111111111",
    metadataUuid: "22222222-2222-2222-2222-222222222222",
    subvolumeUuid: "33333333-3333-3333-3333-333333333333",
    parentUuid: "44444444-4444-4444-4444-444444444444",
    receivedUuid: "00000000-0000-0000-0000-000000000000",
    subvolumeId: "256",
    generation: "7",
  };
  const objectBody = {
    semanticRoot: "." as const,
    objectId: "obj_0123456789abcdef0123456789abcdef",
    role: "Q" as const,
    bindingHash: null,
    receiptHash: hash("receipt"),
    authority,
    authorityHash: proposalPhysicalAuthorityHash(authority),
    inspectionHash: hash("inspection"),
    readOnly: true,
  };
  const object = {
    ...objectBody,
    objectHash: stableHash({
      format: "pi-workflow-proposal-terminal-object",
      value: objectBody,
    }),
  };
  const pathBody = {
    path: "value.txt",
    changeId: "change_0123456789abcdef0123456789abcdef",
    operation: "replace" as const,
    beforeStateHash: hash("before"),
    proposalStateHash: hash("after"),
    resultStateHash: hash("after"),
    finalState: {
      kind: "absent" as const,
      stateHash: hash("after"),
    },
    bytesCopied: 0,
    mode: null,
    manifestEntryHash: hash("manifest-entry"),
    publicationEntryReceiptHash: hash("publication-entry"),
    retainedBody: null,
  };
  const selectedPath = {
    ...pathBody,
    pathEvidenceHash: stableHash({
      format: "pi-workflow-proposal-terminal-selected-path",
      value: pathBody,
    }),
  };
  const body = {
    format: "pi-workflow-proposal-terminal-evidence" as const,
    formatVersion: 2 as const,
    runId: "flow_0123456789abcdef0123456789abcdef",
    proposalContextHash: hash("context"),
    sourceReceiptHash: hash("source"),
    projectId: "project_0123456789abcdef0123456789abcdef",
    transitionId: "transition_0123456789abcdef0123456789abcdef",
    outcome: "applied" as const,
    runTerminalKey: "root-terminal",
    runResultHash: hash("result"),
    runEndedAt: "2026-08-05T00:00:00.000Z",
    proposalStateHash: hash("state"),
    inventoryHash: hash("inventory"),
    protectedSetHash: hash("protected"),
    settlementHash: hash("settlement"),
    workflowSettlementHash: hash("workflow-settlement"),
    liveApplicationHash: hash("application"),
    rejectionAcknowledgementHash: null,
    failureHashes: [] as string[],
    selectedPaths: [selectedPath],
    objects: [object],
    recordedAt: "2026-08-05T00:00:00.000Z",
  };
  return {
    ...body,
    evidenceHash: stableHash(body),
  };
}

describe("proposal terminal cleanup evidence", () => {
  it("normalizes bounded terminal state and rejects changed object evidence", () => {
    const evidence = terminalEvidence();
    expect(normalizeWorkflowProposalTerminalEvidence(evidence))
      .toEqual(evidence);
    expect(() => normalizeWorkflowProposalTerminalEvidence({
      ...evidence,
      objects: [{
        ...evidence.objects[0],
        receiptHash: hash("changed"),
      }],
    })).toThrow("object evidence changed hash");
  });

  it("binds conflicted selected content to a bounded retained body", () => {
    const evidence = terminalEvidence();
    const contentHash = hash("retained-content");
    const selectedBody = {
      ...evidence.selectedPaths[0]!,
      retainedBody: {
        bodyName: `${contentHash.slice("sha256:".length)}.body`,
        bytes: 7,
        contentHash,
      },
    };
    const { pathEvidenceHash: _pathHash, ...pathBody } = selectedBody;
    const selected = {
      ...pathBody,
      pathEvidenceHash: stableHash({
        format: "pi-workflow-proposal-terminal-selected-path",
        value: pathBody,
      }),
    };
    const { evidenceHash: _evidenceHash, ...evidenceBody } = evidence;
    const body = {
      ...evidenceBody,
      outcome: "conflicted" as const,
      selectedPaths: [selected],
    };
    const conflicted = {
      ...body,
      evidenceHash: stableHash(body),
    };
    expect(normalizeWorkflowProposalTerminalEvidence(conflicted))
      .toEqual(conflicted);
    expect(() => normalizeWorkflowProposalTerminalEvidence({
      ...conflicted,
      selectedPaths: [{
        ...selected,
        retainedBody: { ...selected.retainedBody, bytes: 8 },
      }],
    })).toThrow("selected-path evidence changed hash");
  });

  it("binds completion to exact object keys and storage roots", () => {
    const evidence = terminalEvidence();
    const body = {
      format: "pi-workflow-proposal-terminal-cleanup" as const,
      formatVersion: 1 as const,
      runId: evidence.runId,
      evidenceHash: evidence.evidenceHash,
      retiredObjectKeys: [
        `.\u0000${evidence.objects[0]!.objectId}`,
      ],
      removedStorageRoots: [
        `/home/.pi-workflow-store/runs/${evidence.runId}`,
      ],
      completedAt: "2026-08-05T00:00:01.000Z",
    };
    const receipt = {
      ...body,
      cleanupHash: stableHash(body),
    };
    expect(normalizeWorkflowProposalTerminalCleanupReceipt(receipt))
      .toEqual(receipt);
    expect(() => normalizeWorkflowProposalTerminalCleanupReceipt({
      ...receipt,
      completedAt: "not-a-time",
    })).toThrow("changed shape");
  });
});
