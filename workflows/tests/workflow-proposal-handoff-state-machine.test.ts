import { describe, expect, it } from "vitest";
import {
  PROPOSAL_HANDOFF_POLICY_HASH,
  PROPOSAL_PROCESS_ROLES,
  createProposalCommandAttempt,
  createProposalFailure,
  createProposalFinalInspection,
  createProposalMessage,
  createProposalObservedInventory,
  createProposalPathState,
  createProposalPhysicalObjectReceipt,
  createProposalProcessAbsenceEvidence,
  createProposalProtectedSet,
  createProposalPublicationManifest,
  createProposalPublicationReceipt,
  createProposalReceiverAcknowledgement,
  createProposalSelectionRevision,
  createProposalTransitionCommand,
  createProposalTransitionReservation,
  createProposalVerificationResult,
  type ProposalCommandKind,
  type ProposalCommandPayloads,
} from "../src/proposals/handoff-contract.js";
import {
  assertAcceptedProposalState,
  classifyProposalRecovery,
  createProposalTransitionState,
  normalizeProposalTransitionState,
  reduceProposalTransition,
} from "../src/proposals/handoff-state-machine.js";
import type {
  ProposalCommandAttempt,
  ProposalPhysicalAuthority,
  ProposalPhysicalObservation,
  ProposalTransitionState,
} from "../src/proposals/handoff-types.js";

const at = "2026-08-01T12:00:00.000Z";
const hash = (scalar: string): string =>
  `sha256:${scalar.repeat(64).slice(0, 64)}`;

interface Lifecycle {
  initial: ProposalTransitionState;
  proposalReady: ProposalTransitionState;
  inventoryReady: ProposalTransitionState;
  selected: ProposalTransitionState;
  candidateReady: ProposalTransitionState;
  published: ProposalTransitionState;
  finalReady: ProposalTransitionState;
  inspected: ProposalTransitionState;
  verified: ProposalTransitionState;
  evidenceComplete: ProposalTransitionState;
  physicalReady: ProposalTransitionState;
  accepted: ProposalTransitionState;
  staleAttemptIds: string[];
}

function completeLifecycle(options: { injectRollbacks?: boolean } = {}): Lifecycle {
  let sequence = 0;
  let state = createProposalTransitionState(
    createProposalTransitionReservation({
      transitionId: "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      source: {
        role: "Q",
        objectId: "obj_11111111111111111111111111111111",
        receiptHash: hash("1"),
        authorityHash: hash("2"),
        acceptedLineageHash: hash("3"),
        readOnly: true,
      },
      producerTaskId: "task:test",
      producerSessionId: "session:test-producer",
      reservedAt: at,
    }),
  );
  const initial = state;
  const staleAttemptIds: string[] = [];

  const nextId = (prefix: "command" | "attempt"): string =>
    `${prefix}_${(++sequence).toString(16).padStart(32, "0")}`;
  const deliver = <K extends ProposalCommandKind>(
    kind: K,
    payload: ProposalCommandPayloads[K],
  ): { command: ReturnType<typeof createProposalTransitionCommand<K>>;
    attempt: ProposalCommandAttempt } => {
    if (options.injectRollbacks) {
      const staleCommand = createProposalTransitionCommand({
        commandId: nextId("command"),
        transitionId: state.reservation.transitionId,
        expectedRevision: state.revision + 1,
        kind,
        payload,
        issuedAt: at,
      });
      const staleAttempt = createProposalCommandAttempt({
        attemptId: nextId("attempt"),
        command: staleCommand,
        attemptedAt: at,
      });
      const semanticBefore = semanticState(state);
      const rejected = reduceProposalTransition(state, staleAttempt);
      expect(rejected.attempt).toMatchObject({
        outcome: "rejected",
        failureClass: "stale-revision",
        observedRevision: state.revision,
        resultRevision: state.revision,
      });
      expect(semanticState(rejected.state)).toEqual(semanticBefore);
      staleAttemptIds.push(staleAttempt.attemptId);
      state = rejected.state;
    }
    const command = createProposalTransitionCommand({
      commandId: nextId("command"),
      transitionId: state.reservation.transitionId,
      expectedRevision: state.revision,
      kind,
      payload,
      issuedAt: at,
    });
    const attempt = createProposalCommandAttempt({
      attemptId: nextId("attempt"),
      command,
      attemptedAt: at,
    });
    const applied = reduceProposalTransition(state, attempt);
    expect(applied.attempt.outcome).toBe("applied");
    state = applied.state;
    return { command, attempt };
  };

  const handoff = createProposalMessage({
    transitionId: state.reservation.transitionId,
    proposalObjectId: state.reservation.proposalObject.objectId,
    kind: "producer-handoff",
    senderRole: "producer",
    senderSessionId: state.reservation.producerSessionId,
    causalParentIds: [],
    body: {
      summary: "Implemented the source change.",
      details: "The source file is the useful result.",
      intendedPaths: [{ path: "src/main.ts", scope: "exact" }],
      artifactPaths: [],
      noisePaths: [{ path: ".git", scope: "prefix" }],
      checks: [{
        label: "unit",
        command: "npm test",
        outcome: "passed",
      }],
      unresolvedQuestions: [],
    },
    createdAt: at,
  });
  deliver("record-message", { message: handoff });

  const proposalReceipt = createProposalPhysicalObjectReceipt({
    binding: state.reservation.proposalObject,
    authority: authority("4", "10"),
    readOnly: true,
    inspectionHash: hash("5"),
    createdAt: at,
  });
  const proposalDelivery = deliver("record-object", {
    receipt: proposalReceipt,
  });
  const proposalReady = state;

  // Same command and attempt are an idempotent replay. A fresh delivery
  // attempt of the committed command is a visible duplicate, not a write.
  const replay = reduceProposalTransition(state, proposalDelivery.attempt);
  expect(replay.replayedAttempt).toBe(true);
  expect(replay.state).toEqual(state);
  const duplicate = reduceProposalTransition(
    state,
    createProposalCommandAttempt({
      attemptId: nextId("attempt"),
      command: proposalDelivery.command,
      attemptedAt: at,
    }),
  );
  expect(duplicate.attempt.outcome).toBe("duplicate");
  expect(duplicate.state.revision).toBe(state.revision);
  state = duplicate.state;

  const absent = createProposalPathState({ kind: "absent" });
  const sourceFile = createProposalPathState({
    kind: "file",
    mode: 0o644,
    bytes: 2,
    contentHash: hash("6"),
    metadataHash: hash("7"),
    linkCount: 1,
    sparse: false,
  });
  const inventory = createProposalObservedInventory({
    transitionId: state.reservation.transitionId,
    sourceObjectId: state.reservation.source.objectId,
    proposalObjectId: state.reservation.proposalObject.objectId,
    collectorReceiptHash: hash("8"),
    parserReceiptHash: hash("9"),
    comparisonReceiptHash: hash("a"),
    entries: [
      { path: "src/main.ts", before: absent, after: sourceFile },
      { path: ".git/config", before: absent, after: sourceFile },
    ],
    createdAt: at,
  });
  const sourceChange = inventory.entries.find(
    entry => entry.path === "src/main.ts",
  )!;
  const gitChange = inventory.entries.find(
    entry => entry.path === ".git/config",
  )!;
  const protectedSet = createProposalProtectedSet({
    inventory,
    entries: [{
      changeId: gitChange.changeId,
      reasons: ["private-git-state"],
    }],
    createdAt: at,
  });
  deliver("record-inventory", { inventory, protectedSet });
  const inventoryReady = state;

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
        reason: "Private Git state cannot be promoted.",
      },
      {
        action: "promote",
        scope: "exact",
        path: sourceChange.path,
        changeIds: [sourceChange.changeId],
        reason: "This is the intended source edit.",
      },
    ],
    artifactSelections: [],
    createdAt: at,
  });
  deliver("record-selection", { selection });
  const selected = state;
  const objects = state.selectionObjects.at(-1)!;

  const candidateReceipt = createProposalPhysicalObjectReceipt({
    binding: objects.candidateObject,
    authority: authority("b", "11"),
    readOnly: false,
    inspectionHash: hash("c"),
    createdAt: at,
  });
  deliver("record-object", { receipt: candidateReceipt });
  const candidateReady = state;

  const manifest = createProposalPublicationManifest({
    selection,
    inventory,
    candidateObject: objects.candidateObject,
    finalObject: objects.finalObject,
    sourceObjectId: state.reservation.source.objectId,
    createdAt: at,
  });
  const publicationReceipt = createProposalPublicationReceipt({
    publicationAttemptId: "publication_dddddddddddddddddddddddddddddddd",
    manifest,
    publisherExecutableHash: hash("d"),
    candidateAuthorityHash: candidateReceipt.authorityHash,
    entries: [{
      path: sourceChange.path,
      changeId: sourceChange.changeId,
      beforeStateHash: sourceChange.before.stateHash,
      sourceStateHash: sourceChange.after.stateHash,
      resultStateHash: sourceChange.after.stateHash,
      bytesCopied: 2,
      mode: 0o644,
    }],
    processEvidenceHash: hash("e"),
    completedAt: at,
  });
  deliver("record-publication", {
    manifest,
    receipt: publicationReceipt,
  });
  const published = state;

  const finalReceipt = createProposalPhysicalObjectReceipt({
    binding: objects.finalObject,
    authority: authority("f", "12"),
    readOnly: true,
    inspectionHash: hash("1"),
    createdAt: at,
  });
  deliver("record-object", { receipt: finalReceipt });
  const finalReady = state;

  const inspection = createProposalFinalInspection({
    transitionId: state.reservation.transitionId,
    selectionId: selection.selectionId,
    finalObjectId: objects.finalObject.objectId,
    finalObjectReceiptHash: finalReceipt.receiptHash,
    manifestHash: manifest.manifestHash,
    publicationReceiptHash: publicationReceipt.receiptHash,
    policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    inspectorExecutableHash: hash("2"),
    outcome: "passed",
    selectedStatesMatch: true,
    unselectedProposalStateAbsent: true,
    globalTopologySupported: true,
    evidenceArtifactHash: hash("3"),
    inspectedAt: at,
  });
  deliver("record-final-inspection", { inspection });
  const inspected = state;

  const verification = createProposalVerificationResult({
    transitionId: state.reservation.transitionId,
    selectionId: selection.selectionId,
    finalObjectId: objects.finalObject.objectId,
    finalObjectReceiptHash: finalReceipt.receiptHash,
    policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    profileHash: hash("4"),
    cleanSource: "immutable-f",
    verificationWritesDiscarded: true,
    outcome: "passed",
    checks: [{
      name: "unit tests",
      outcome: "passed",
      exitCode: 0,
      evidenceArtifactHash: hash("5"),
    }],
    startedAt: at,
    completedAt: at,
  });
  deliver("record-verification", { verification });
  const verified = state;

  const processAbsence = createProposalProcessAbsenceEvidence({
    transitionId: state.reservation.transitionId,
    selectionId: selection.selectionId,
    finalObjectId: objects.finalObject.objectId,
    entries: PROPOSAL_PROCESS_ROLES.map(role => ({
      role,
      units: [],
      residentPids: [],
      absent: true,
    })),
    evidenceArtifactHash: hash("6"),
    checkedAt: at,
  });
  deliver("record-process-absence", { evidence: processAbsence });
  const evidenceComplete = state;

  deliver("mark-physical-ready", {});
  const physicalReady = state;

  const acknowledgement = createProposalReceiverAcknowledgement({
    transitionId: state.reservation.transitionId,
    selectionId: selection.selectionId,
    selectionRevision: selection.revision,
    finalObjectId: objects.finalObject.objectId,
    finalObjectReceiptHash: finalReceipt.receiptHash,
    policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    finalInspectionHash: inspection.inspectionHash,
    verificationResultHash: verification.resultHash,
    processAbsenceHash: processAbsence.processAbsenceHash,
    receiverSessionId: selection.receiverSessionId,
    disposition: "acknowledge",
    summary: "The exact clean result is accepted.",
    acknowledgedAt: at,
  });
  deliver("record-acknowledgement", { acknowledgement });
  deliver("settle", { settledAt: at });
  const accepted = state;

  return {
    initial,
    proposalReady,
    inventoryReady,
    selected,
    candidateReady,
    published,
    finalReady,
    inspected,
    verified,
    evidenceComplete,
    physicalReady,
    accepted,
    staleAttemptIds,
  };
}

describe("proposal handoff deterministic state machine", () => {
  it("settles only the exact inspected, verified, acknowledged F", () => {
    const lifecycle = completeLifecycle();
    expect(lifecycle.initial.status).toBe("preparing");
    expect(lifecycle.proposalReady.status).toBe("proposal-ready");
    expect(lifecycle.selected.status).toBe("curating");
    expect(lifecycle.physicalReady.status).toBe("physical-ready");
    expect(lifecycle.accepted.status).toBe("accepted");
    expect(lifecycle.accepted.settlement).toMatchObject({
      priorAcceptedObjectId:
        lifecycle.accepted.reservation.source.objectId,
      acceptedObjectId:
        lifecycle.accepted.selectionObjects.at(-1)!.finalObject.objectId,
      classification: "committed",
      policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    });
    expect(() => assertAcceptedProposalState(lifecycle.accepted)).not.toThrow();
    expect(normalizeProposalTransitionState(
      structuredClone(lifecycle.accepted),
    )).toEqual(lifecycle.accepted);
    expect(Object.isFrozen(lifecycle.accepted)).toBe(true);
  });

  it("rolls back every semantic write and gives each retry a distinct identity", () => {
    const lifecycle = completeLifecycle({ injectRollbacks: true });
    expect(lifecycle.accepted.status).toBe("accepted");
    expect(lifecycle.staleAttemptIds.length).toBeGreaterThanOrEqual(13);
    expect(new Set(lifecycle.staleAttemptIds).size)
      .toBe(lifecycle.staleAttemptIds.length);
    const rejected = lifecycle.accepted.attempts.filter(
      attempt => attempt.outcome === "rejected",
    );
    expect(rejected).toHaveLength(lifecycle.staleAttemptIds.length);
    expect(rejected.every(
      attempt => attempt.failureClass === "stale-revision",
    )).toBe(true);
  });

  it("cannot become physical-ready or accepted with one required proof missing", () => {
    const lifecycle = completeLifecycle();
    expect(markReadyAttempt(lifecycle.selected)).toBe("publisher-failure");
    expect(markReadyAttempt(lifecycle.candidateReady)).toBe("publisher-failure");
    expect(markReadyAttempt(lifecycle.published)).toBe("final-policy-failure");
    expect(markReadyAttempt(lifecycle.finalReady)).toBe("final-policy-failure");
    expect(markReadyAttempt(lifecycle.inspected)).toBe("verification-failure");
    expect(markReadyAttempt(lifecycle.verified))
      .toBe("process-absence-failure");

    const command = createProposalTransitionCommand({
      commandId: "command_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      transitionId: lifecycle.physicalReady.reservation.transitionId,
      expectedRevision: lifecycle.physicalReady.revision,
      kind: "settle",
      payload: { settledAt: at },
      issuedAt: at,
    });
    const result = reduceProposalTransition(
      lifecycle.physicalReady,
      createProposalCommandAttempt({
        attemptId: "attempt_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        command,
        attemptedAt: at,
      }),
    );
    expect(result.attempt).toMatchObject({
      outcome: "rejected",
      failureClass: "stale-acknowledgement",
    });
    expect(result.state.status).toBe("physical-ready");
  });

  it("rejects stale selection and stale acknowledgement records", () => {
    const lifecycle = completeLifecycle();
    const selected = lifecycle.selected.selections.at(-1)!;
    const staleSelection = {
      ...selected,
      // The record itself remains valid revision 1; the reducer now expects 2.
    };
    const selectionCommand = createProposalTransitionCommand({
      commandId: "command_cccccccccccccccccccccccccccccccc",
      transitionId: lifecycle.selected.reservation.transitionId,
      expectedRevision: lifecycle.selected.revision,
      kind: "record-selection",
      payload: { selection: staleSelection },
      issuedAt: at,
    });
    const selectionResult = reduceProposalTransition(
      lifecycle.selected,
      createProposalCommandAttempt({
        attemptId: "attempt_cccccccccccccccccccccccccccccccc",
        command: selectionCommand,
        attemptedAt: at,
      }),
    );
    expect(selectionResult.attempt.failureClass).toBe("stale-selection");

    const acceptedAck = lifecycle.accepted.acknowledgements.at(-1)!;
    const staleAck = createProposalReceiverAcknowledgement({
      transitionId: acceptedAck.transitionId,
      selectionId: acceptedAck.selectionId,
      selectionRevision: acceptedAck.selectionRevision + 1,
      finalObjectId: acceptedAck.finalObjectId,
      finalObjectReceiptHash: acceptedAck.finalObjectReceiptHash,
      policyHash: acceptedAck.policyHash,
      finalInspectionHash: acceptedAck.finalInspectionHash,
      verificationResultHash: acceptedAck.verificationResultHash,
      processAbsenceHash: acceptedAck.processAbsenceHash,
      receiverSessionId: acceptedAck.receiverSessionId,
      disposition: acceptedAck.disposition,
      summary: acceptedAck.summary,
      acknowledgedAt: acceptedAck.acknowledgedAt,
    });
    const ackCommand = createProposalTransitionCommand({
      commandId: "command_dddddddddddddddddddddddddddddddd",
      transitionId: lifecycle.physicalReady.reservation.transitionId,
      expectedRevision: lifecycle.physicalReady.revision,
      kind: "record-acknowledgement",
      payload: { acknowledgement: staleAck },
      issuedAt: at,
    });
    const ackResult = reduceProposalTransition(
      lifecycle.physicalReady,
      createProposalCommandAttempt({
        attemptId: "attempt_dddddddddddddddddddddddddddddddd",
        command: ackCommand,
        attemptedAt: at,
      }),
    );
    expect(ackResult.attempt.failureClass).toBe("stale-acknowledgement");
  });

  it("classifies every durable boundary and physical mismatch deterministically", () => {
    const lifecycle = completeLifecycle();
    const cases: Array<[ProposalTransitionState, string]> = [
      [lifecycle.initial, "resume-preparing"],
      [lifecycle.proposalReady, "proposal-unresolved"],
      [lifecycle.inventoryReady, "resume-curating"],
      [lifecycle.selected, "resume-curating"],
      [lifecycle.candidateReady, "resume-curating"],
      [lifecycle.published, "resume-curating"],
      [lifecycle.finalReady, "resume-curating"],
      [lifecycle.inspected, "resume-curating"],
      [lifecycle.verified, "resume-curating"],
      [lifecycle.evidenceComplete, "resume-curating"],
      [lifecycle.physicalReady, "resume-settlement"],
      [lifecycle.accepted, "accepted"],
    ];
    for (const [state, classification] of cases) {
      const first = classifyProposalRecovery({
        state,
        physicalObjects: physicalObservations(state),
        classifiedAt: at,
      });
      const second = classifyProposalRecovery({
        state,
        physicalObjects: physicalObservations(state),
        classifiedAt: at,
      });
      expect(first).toEqual(second);
      expect(first.classification).toBe(classification);
    }

    expect(classifyProposalRecovery({
      state: null,
      physicalObjects: [],
      classifiedAt: at,
    }).classification).toBe("absent");
    expect(classifyProposalRecovery({
      state: null,
      physicalObjects: [{
        transitionId: "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        objectId: "obj_99999999999999999999999999999999",
        bindingHash: hash("9"),
        exists: true,
        readOnly: true,
        receiptHash: hash("8"),
      }],
      classifiedAt: at,
    }).classification).toBe("orphaned-physical-object");

    const unresolved = physicalObservations(lifecycle.initial);
    unresolved[0] = {
      ...unresolved[0]!,
      exists: true,
      readOnly: false,
      receiptHash: hash("7"),
    };
    expect(classifyProposalRecovery({
      state: lifecycle.initial,
      physicalObjects: unresolved,
      classifiedAt: at,
    }).classification).toBe("unresolved-physical-work");

    const partialCandidate = physicalObservations(lifecycle.selected);
    const candidateId = lifecycle.selected.selectionObjects.at(-1)!
      .candidateObject.objectId;
    const candidateIndex = partialCandidate.findIndex(entry =>
      entry.objectId === candidateId);
    partialCandidate[candidateIndex] = {
      ...partialCandidate[candidateIndex]!,
      exists: true,
      readOnly: false,
      receiptHash: hash("7"),
    };
    expect(classifyProposalRecovery({
      state: lifecycle.selected,
      physicalObjects: partialCandidate,
      classifiedAt: at,
    }).classification).toBe("unresolved-physical-work");
  });

  it("makes explicit rejection terminal and recovery-visible", () => {
    const reservation = createProposalTransitionReservation({
      transitionId: "transition_99999999999999999999999999999999",
      projectId: "project_88888888888888888888888888888888",
      source: {
        role: "Q",
        objectId: "obj_77777777777777777777777777777777",
        receiptHash: hash("1"),
        authorityHash: hash("2"),
        acceptedLineageHash: hash("3"),
        readOnly: true,
      },
      producerTaskId: "task:reject",
      producerSessionId: "session:reject",
      reservedAt: at,
    });
    const state = createProposalTransitionState(reservation);
    const attemptId = "attempt_66666666666666666666666666666666";
    const failure = createProposalFailure({
      transitionId: reservation.transitionId,
      attemptId,
      failureClass: "incomplete-inventory",
      retryable: false,
      summary: "The proposal cannot produce complete O.",
      occurredAt: at,
    });
    const command = createProposalTransitionCommand({
      commandId: "command_66666666666666666666666666666666",
      transitionId: reservation.transitionId,
      expectedRevision: 0,
      kind: "reject",
      payload: { failure },
      issuedAt: at,
    });
    const rejected = reduceProposalTransition(
      state,
      createProposalCommandAttempt({
        attemptId,
        command,
        attemptedAt: at,
      }),
    ).state;
    expect(rejected.status).toBe("rejected");
    expect(classifyProposalRecovery({
      state: rejected,
      physicalObjects: physicalObservations(rejected),
      classifiedAt: at,
    }).classification).toBe("retained-rejected");
  });
});

function authority(seed: string, subvolumeId: string): ProposalPhysicalAuthority {
  return {
    filesystemUuid: `${seed.repeat(8)}-${seed.repeat(4)}-${seed.repeat(4)}-${seed.repeat(4)}-${seed.repeat(12)}`,
    metadataUuid: "11111111-1111-1111-1111-111111111111",
    subvolumeUuid: "22222222-2222-2222-2222-222222222222",
    parentUuid: "33333333-3333-3333-3333-333333333333",
    receivedUuid: "00000000-0000-0000-0000-000000000000",
    subvolumeId,
    generation: "1",
  };
}

function semanticState(state: ProposalTransitionState): unknown {
  const {
    attempts: _attempts,
    failures: _failures,
    stateHash: _stateHash,
    ...semantic
  } = state;
  return semantic;
}

function markReadyAttempt(
  state: ProposalTransitionState,
): string | null {
  const command = createProposalTransitionCommand({
    commandId: "command_ffffffffffffffffffffffffffffffff",
    transitionId: state.reservation.transitionId,
    expectedRevision: state.revision,
    kind: "mark-physical-ready",
    payload: {},
    issuedAt: at,
  });
  return reduceProposalTransition(
    state,
    createProposalCommandAttempt({
      attemptId: "attempt_ffffffffffffffffffffffffffffffff",
      command,
      attemptedAt: at,
    }),
  ).attempt.failureClass;
}

function physicalObservations(
  state: ProposalTransitionState,
): ProposalPhysicalObservation[] {
  const bindings = [
    state.reservation.writableObject,
    state.reservation.proposalObject,
    ...state.selectionObjects.flatMap(entry => [
      entry.candidateObject,
      entry.finalObject,
    ]),
  ];
  return bindings.map(binding => {
    const receipt = state.objectReceipts.find(
      entry => entry.objectId === binding.objectId,
    );
    return {
      transitionId: state.reservation.transitionId,
      objectId: binding.objectId,
      bindingHash: binding.bindingHash,
      exists: Boolean(receipt),
      readOnly: receipt?.readOnly ?? null,
      receiptHash: receipt?.receiptHash ?? null,
    };
  });
}
