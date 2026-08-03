import { describe, expect, it } from "vitest";
import {
  PROPOSAL_HANDOFF_LIMITS,
  PROPOSAL_HANDOFF_POLICY,
  PROPOSAL_HANDOFF_POLICY_FIELDS,
  PROPOSAL_HANDOFF_POLICY_HASH,
  PROPOSAL_STATUS_TRANSITIONS,
  assertProposalPath,
  canTransitionProposalStatus,
  createProposalMessage,
  createProposalObservedInventory,
  createProposalPathState,
  createProposalProtectedSet,
  createProposalSelectionRevision,
  createProposalTransitionReservation,
  deriveProposalClarificationId,
  deriveProposalObjectBinding,
  isGitAuthorityProposalPath,
  normalizeProposalMessage,
  normalizeProposalObservedInventory,
  normalizeProposalSelectionRevision,
  type ProposalTransitionStatus,
} from "../src/proposals/handoff-contract.js";

const at = "2026-08-01T12:00:00.000Z";
const hash = (scalar: string): string =>
  `sha256:${scalar.repeat(64).slice(0, 64)}`;
const source = {
  role: "Q" as const,
  objectId: "obj_11111111111111111111111111111111",
  receiptHash: hash("1"),
  authorityHash: hash("2"),
  acceptedLineageHash: hash("3"),
  readOnly: true as const,
};

function reservation() {
  return createProposalTransitionReservation({
    transitionId: "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    source,
    producerTaskId: "task:test",
    producerSessionId: "session:test-producer",
    reservedAt: at,
  });
}

function inventoryFixture() {
  const transition = reservation();
  const absent = createProposalPathState({ kind: "absent" });
  const file = createProposalPathState({
    kind: "file",
    mode: 0o644,
    bytes: 2,
    contentHash: hash("4"),
    metadataHash: hash("5"),
    linkCount: 1,
    sparse: false,
  });
  const inventory = createProposalObservedInventory({
    transitionId: transition.transitionId,
    sourceObjectId: transition.source.objectId,
    proposalObjectId: transition.proposalObject.objectId,
    collectorReceiptHash: hash("6"),
    parserReceiptHash: hash("7"),
    comparisonReceiptHash: hash("8"),
    entries: [
      { path: "src/main.ts", before: absent, after: file },
      { path: ".git/config", before: absent, after: file },
    ],
    createdAt: at,
  });
  const git = inventory.entries.find(entry => entry.path === ".git/config")!;
  const protectedSet = createProposalProtectedSet({
    inventory,
    entries: [{
      changeId: git.changeId,
      reasons: ["private-git-state"],
    }],
    createdAt: at,
  });
  return { transition, inventory, protectedSet };
}

describe("proposal handoff executable contract", () => {
  it("pins every policy-hash field, transition, and initial bound", () => {
    expect(PROPOSAL_HANDOFF_POLICY_HASH).toBe(
      "sha256:ab93ea5e36583180f63a71b3887cb4022fd71ec2fef5f46df25adcfb457e078d",
    );
    expect(Object.keys(PROPOSAL_HANDOFF_POLICY as object).sort()).toEqual(
      [...PROPOSAL_HANDOFF_POLICY_FIELDS].sort(),
    );
    expect(PROPOSAL_HANDOFF_POLICY).toMatchObject({
      formatVersion: 1,
      productionAdmission: false,
      inventoryPolicy: { partialInventory: "never-materialized-as-O" },
      selectionPolicy: {
        completeCoverageRequired: true,
        protectedPromotionForbidden: true,
      },
      settlementPolicy: {
        currentAcknowledgementRequired: true,
        cleanVerificationRequired: true,
        completeProcessAbsenceRequired: true,
      },
    });
    expect(PROPOSAL_HANDOFF_LIMITS).toMatchObject({
      path: {
        maximumBytes: 4_096,
        maximumInventoryEntries: 10_000,
      },
      stream: {
        maximumBytes: 256 * 1024 * 1024,
        protocolVersion: 1,
        noFileData: true,
      },
      file: { maximumBytes: 512 * 1024 * 1024 },
      message: { maximumBytes: 128 * 1024 },
      diff: { maximumBytes: 2 * 1024 * 1024 },
      read: { maximumBytesPerCall: 256 * 1024 },
      prompt: { maximumBytes: 256 * 1024 },
      retention: {
        automaticDeletion: false,
        onLimit: "block-new-mutations",
      },
    });
    expect(deeplyFrozen(PROPOSAL_HANDOFF_POLICY)).toBe(true);
    expect(deeplyFrozen(PROPOSAL_HANDOFF_LIMITS)).toBe(true);

    const statuses = Object.keys(
      PROPOSAL_STATUS_TRANSITIONS,
    ) as ProposalTransitionStatus[];
    for (const from of statuses) {
      for (const to of statuses) {
        expect(canTransitionProposalStatus(from, to)).toBe(
          from === to || PROPOSAL_STATUS_TRANSITIONS[from].includes(to),
        );
      }
    }
  });

  it("reserves deterministic W/P and revision-scoped C/F identities", () => {
    const first = reservation();
    const second = reservation();
    expect(first).toEqual(second);
    expect(first.source).toMatchObject({ role: "Q", readOnly: true });
    expect(first.writableObject).toMatchObject({
      role: "W",
      sourceObjectId: source.objectId,
      expectedReadOnly: false,
    });
    expect(first.proposalObject).toMatchObject({
      role: "P",
      sourceObjectId: first.writableObject.objectId,
      expectedReadOnly: true,
    });
    expect([
      first.writableObject.objectId,
      first.proposalObject.objectId,
    ]).toEqual([
      "obj_02eb8dfc67e78eac639685ecb95cdbe3",
      "obj_ead2b3ee916d0c8d360aa7f39fc4f314",
    ]);

    const c1 = deriveProposalObjectBinding({
      transitionId: first.transitionId,
      role: "C",
      selectionRevision: 1,
      selectionId: "selection_11111111111111111111111111111111",
      sourceObjectId: source.objectId,
    });
    const f1 = deriveProposalObjectBinding({
      transitionId: first.transitionId,
      role: "F",
      selectionRevision: 1,
      selectionId: "selection_11111111111111111111111111111111",
      sourceObjectId: c1.objectId,
    });
    const c2 = deriveProposalObjectBinding({
      transitionId: first.transitionId,
      role: "C",
      selectionRevision: 2,
      selectionId: "selection_22222222222222222222222222222222",
      sourceObjectId: source.objectId,
    });
    expect(c1.objectId).toMatch(/^obj_[a-f0-9]{32}$/u);
    expect(f1.objectId).toMatch(/^obj_[a-f0-9]{32}$/u);
    expect([c1.objectId, f1.objectId]).toEqual([
      "obj_84c1fdce3bdd898fc926b19da6390f5a",
      "obj_ff5502af1d3bad3c6e1d0dbd746dd863",
    ]);
    expect(new Set([
      first.writableObject.objectId,
      first.proposalObject.objectId,
      c1.objectId,
      f1.objectId,
      c2.objectId,
    ]).size).toBe(5);
    expect(deriveProposalObjectBinding({
      transitionId: first.transitionId,
      role: "C",
      selectionRevision: 1,
      selectionId: "selection_11111111111111111111111111111111",
      sourceObjectId: source.objectId,
    })).toEqual(c1);
  });

  it("keeps valid .git state in O/H and rejects internal or noncanonical paths", () => {
    const { inventory, protectedSet } = inventoryFixture();
    expect(inventory.entries.map(entry => entry.path)).toEqual([
      ".git/config",
      "src/main.ts",
    ]);
    expect(protectedSet.entries).toHaveLength(1);
    expect(protectedSet.entries[0]).toMatchObject({
      path: ".git/config",
      reasons: ["private-git-state"],
    });
    expect(isGitAuthorityProposalPath(".git/config")).toBe(true);
    expect(isGitAuthorityProposalPath("nested/.git/HEAD")).toBe(true);
    expect(() => assertProposalPath("../escape")).toThrow();
    expect(() => assertProposalPath("a//b")).toThrow();

    const transition = reservation();
    expect(() => createProposalObservedInventory({
      transitionId: transition.transitionId,
      sourceObjectId: transition.source.objectId,
      proposalObjectId: transition.proposalObject.objectId,
      collectorReceiptHash: hash("6"),
      parserReceiptHash: hash("7"),
      comparisonReceiptHash: hash("8"),
      entries: [{
        path: ".pi-workflow-private/receipt",
        before: createProposalPathState({ kind: "absent" }),
        after: createProposalPathState({
          kind: "directory",
          mode: 0o755,
          metadataHash: hash("9"),
        }),
      }],
      createdAt: at,
    })).toThrow(/internal.*complete inventory/iu);

    const tampered = structuredClone(inventory) as unknown as {
      complete: boolean;
    };
    tampered.complete = false;
    expect(() => normalizeProposalObservedInventory(tampered))
      .toThrow(/complete format/iu);
  });

  it("requires complete, nonoverlapping decisions and forbids protected promotion", () => {
    const { inventory, protectedSet } = inventoryFixture();
    const sourceChange = inventory.entries.find(
      entry => entry.path === "src/main.ts",
    )!;
    const gitChange = inventory.entries.find(
      entry => entry.path === ".git/config",
    )!;
    const selection = createProposalSelectionRevision({
      inventory,
      protectedSet,
      revision: 1,
      parentSelectionId: null,
      receiverSessionId: "session:test-receiver",
      projectDecisions: [
        {
          action: "protected",
          scope: "exact",
          path: gitChange.path,
          changeIds: [gitChange.changeId],
          reason: "Private Git state is non-promotable.",
        },
        {
          action: "promote",
          scope: "exact",
          path: sourceChange.path,
          changeIds: [sourceChange.changeId],
          reason: "This is the intended source change.",
        },
      ],
      artifactSelections: [],
      createdAt: at,
    });
    expect(normalizeProposalSelectionRevision(
      structuredClone(selection),
      { inventory, protectedSet },
    )).toEqual(selection);

    expect(() => createProposalSelectionRevision({
      inventory,
      protectedSet,
      revision: 1,
      parentSelectionId: null,
      receiverSessionId: "session:test-receiver",
      projectDecisions: [{
        action: "promote",
        scope: "exact",
        path: gitChange.path,
        changeIds: [gitChange.changeId],
        reason: "Try to promote protected state.",
      }],
      artifactSelections: [],
      createdAt: at,
    })).toThrow(/protected selection|complete O/iu);
  });

  it("content-addresses producer and clarification messages", () => {
    const transition = reservation();
    const handoff = createProposalMessage({
      transitionId: transition.transitionId,
      proposalObjectId: transition.proposalObject.objectId,
      kind: "producer-handoff",
      senderRole: "producer",
      senderSessionId: transition.producerSessionId,
      causalParentIds: [],
      body: {
        summary: "Implemented the requested change.",
        details: "The source file changed and tests passed.",
        intendedPaths: [{ path: "src/main.ts", scope: "exact" }],
        artifactPaths: [],
        noisePaths: [],
        checks: [{
          label: "unit",
          command: "npm test",
          outcome: "passed",
        }],
        unresolvedQuestions: [],
      },
      createdAt: at,
    });
    expect(handoff.messageId).toMatch(/^message_[a-f0-9]{32}$/u);
    expect(normalizeProposalMessage(structuredClone(handoff))).toEqual(handoff);

    const clarificationId = deriveProposalClarificationId({
      transitionId: transition.transitionId,
      proposalObjectId: transition.proposalObject.objectId,
      receiverSessionId: "session:test-receiver",
      question: "Should the generated report survive?",
      paths: ["report.json"],
      changeIds: [],
    });
    const request = createProposalMessage({
      transitionId: transition.transitionId,
      proposalObjectId: transition.proposalObject.objectId,
      kind: "clarification-request",
      senderRole: "receiver",
      senderSessionId: "session:test-receiver",
      causalParentIds: [handoff.messageId],
      body: {
        clarificationId,
        question: "Should the generated report survive?",
        paths: ["report.json"],
        changeIds: [],
      },
      createdAt: at,
    });
    const answer = createProposalMessage({
      transitionId: transition.transitionId,
      proposalObjectId: transition.proposalObject.objectId,
      kind: "clarification-answer",
      senderRole: "producer",
      senderSessionId: "session:test-producer-recreated",
      causalParentIds: [request.messageId],
      body: {
        clarificationId,
        requestMessageId: request.messageId,
        answer: "Publish it as an artifact.",
        paths: ["report.json"],
        changeIds: [],
      },
      createdAt: at,
    });
    expect(normalizeProposalMessage(answer)).toEqual(answer);

    const stale = structuredClone(answer);
    stale.body.requestMessageId =
      "message_ffffffffffffffffffffffffffffffff";
    expect(() => normalizeProposalMessage(stale))
      .toThrow(/causally bind|hash changed/iu);
  });
});

function deeplyFrozen(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(deeplyFrozen);
}
