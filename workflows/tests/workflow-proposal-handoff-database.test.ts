import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  PROPOSAL_HANDOFF_POLICY_HASH,
  PROPOSAL_PROCESS_ROLES,
  createProposalCommandAttempt,
  createProposalFinalInspection,
  createProposalMessage,
  createProposalMessageDelivery,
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
import type {
  ProposalCommandAttempt,
  ProposalMessageRecord,
  ProposalPhysicalAuthority,
  ProposalPhysicalObservation,
  ProposalTransitionState,
} from "../src/proposals/handoff-types.js";
import {
  WorkflowProposalDatabase,
  WorkflowProposalDatabaseCorruptionError,
  WorkflowProposalDatabaseFormatError,
  WorkflowProposalMutationPausedError,
  WorkflowProposalStorageExhaustedError,
  type WorkflowProposalDatabaseFaultPoint,
} from "../src/persistence/run-database.js";
import { DatabaseSync } from "../src/persistence/sqlite.js";
import {
  WorkflowProposalHandoffRuntime,
} from "../src/proposals/handoff-runtime.js";
import {
  createWorkflowProposalStorageObservation,
} from "../src/proposals/settlement.js";
import type {
  ProposalPublishedArtifacts,
} from "../src/proposals/projection.js";
import { stableHash } from "../src/utils/hashes.js";
import {
  WorkflowProposalSettlementService,
} from "../src/proposals/settlement-service.js";
import {
  PROPOSAL_SETTLEMENT_POLICY_HASH,
} from "../src/proposals/settlement-policy.js";
import {
  createWorkflowProposalPhysicalAccounting,
} from "../src/proposals/settlement.js";
import type {
  WorkflowProposalStartupObservation,
} from "../src/persistence/run-database-types.js";
import {
  PROPOSAL_LIVE_APPLY_POLICY_HASH,
} from "../src/proposals/live-apply.js";
import {
  ProposalLiveApplyService,
  type ProposalLiveApplyBackend,
} from "../src/proposals/live-apply-service.js";

const at = "2026-08-01T12:00:00.000Z";
const later = "2026-08-01T12:00:01.000Z";
const hash = (scalar: string): string =>
  `sha256:${scalar.repeat(64).slice(0, 64)}`;
const roots = new Set<string>();

afterAll(() => {
  for (const root of roots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

class DatabaseFixture {
  readonly root: string;
  readonly databasePath: string;
  database: WorkflowProposalDatabase;
  runtime: WorkflowProposalHandoffRuntime;
  private armed: WorkflowProposalDatabaseFaultPoint | null = null;

  constructor(name: string) {
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
    roots.add(this.root);
    this.databasePath = path.join(this.root, "proposals.sqlite");
    this.database = WorkflowProposalDatabase.create(this.databasePath, {
      createdAt: at,
      faultInjector: point => {
        if (this.armed !== point) return;
        this.armed = null;
        throw new Error(`injected proposal fault ${point}`);
      },
    });
    this.runtime = new WorkflowProposalHandoffRuntime(this.database);
  }

  arm(point: WorkflowProposalDatabaseFaultPoint): void {
    this.armed = point;
  }

  reopen(): void {
    this.database.close();
    this.database = WorkflowProposalDatabase.open(this.databasePath, {
      faultInjector: point => {
        if (this.armed !== point) return;
        this.armed = null;
        throw new Error(`injected proposal fault ${point}`);
      },
    });
    this.runtime = new WorkflowProposalHandoffRuntime(this.database);
  }
}

class LifecycleDriver {
  state: ProposalTransitionState;
  private sequence = 0;

  constructor(
    readonly fixture: DatabaseFixture,
    private readonly duplicateEveryCommand = false,
  ) {
    fixture.runtime.registerManagedProject({
      projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      initialSource: source(),
      registeredAt: at,
    });
    this.state = fixture.runtime.reserve(createProposalTransitionReservation({
      transitionId: "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      source: source(),
      producerTaskId: "task:test",
      producerSessionId: "session:test-producer",
      reservedAt: at,
    }));
  }

  nextId(prefix: "command" | "attempt"): string {
    return `${prefix}_${(++this.sequence).toString(16).padStart(32, "0")}`;
  }

  prepare<K extends ProposalCommandKind>(
    kind: K,
    payload: ProposalCommandPayloads[K],
    options: {
      expectedRevision?: number;
      commandId?: string;
      attemptId?: string;
    } = {},
  ): ProposalCommandAttempt {
    const command = createProposalTransitionCommand({
      commandId: options.commandId ?? this.nextId("command"),
      transitionId: this.state.reservation.transitionId,
      expectedRevision: options.expectedRevision ?? this.state.revision,
      kind,
      payload,
      issuedAt: at,
    });
    return createProposalCommandAttempt({
      attemptId: options.attemptId ?? this.nextId("attempt"),
      command,
      attemptedAt: at,
    });
  }

  deliver<K extends ProposalCommandKind>(
    kind: K,
    payload: ProposalCommandPayloads[K],
    inventoryArtifacts?: ReturnType<
      WorkflowProposalHandoffRuntime["stageInventory"]
    >,
  ): ProposalCommandAttempt {
    const attempt = this.prepare(kind, payload);
    const result = this.fixture.runtime.deliver(
      attempt,
      inventoryArtifacts,
    );
    expect(result.attempt.outcome).toBe("applied");
    this.state = result.state;
    if (this.duplicateEveryCommand) {
      const replay = this.fixture.runtime.deliver(attempt);
      expect(replay.replayedAttempt).toBe(true);
      expect(replay.state).toEqual(this.state);
      const duplicate = createProposalCommandAttempt({
        attemptId: this.nextId("attempt"),
        command: attempt.command,
        attemptedAt: at,
      });
      const duplicateResult = this.fixture.runtime.deliver(duplicate);
      expect(duplicateResult.attempt.outcome).toBe("duplicate");
      this.state = duplicateResult.state;
    }
    return attempt;
  }

  refresh(): void {
    this.state = this.fixture.runtime.state(
      this.state.reservation.transitionId,
    )!;
  }
}

interface PhysicalReadyFixture {
  driver: LifecycleDriver;
  handoff: ProposalMessageRecord<"producer-handoff">;
  selection: ReturnType<typeof createProposalSelectionRevision>;
  finalReceipt: ReturnType<typeof createProposalPhysicalObjectReceipt>;
  inspection: ReturnType<typeof createProposalFinalInspection>;
  verification: ReturnType<typeof createProposalVerificationResult>;
  processAbsence: ReturnType<typeof createProposalProcessAbsenceEvidence>;
}

function advanceToPhysicalReady(
  fixture: DatabaseFixture,
  options: {
    duplicateEveryCommand?: boolean;
    reopenAtDurableBoundaries?: boolean;
  } = {},
): PhysicalReadyFixture {
  const driver = new LifecycleDriver(
    fixture,
    options.duplicateEveryCommand ?? false,
  );
  const handoff = createProposalMessage({
    transitionId: driver.state.reservation.transitionId,
    proposalObjectId: driver.state.reservation.proposalObject.objectId,
    kind: "producer-handoff",
    senderRole: "producer",
    senderSessionId: driver.state.reservation.producerSessionId,
    causalParentIds: [],
    body: {
      summary: "Implemented source and generated a report.",
      details: "Promote the source; publish the report separately.",
      intendedPaths: [{ path: "src/main.ts", scope: "exact" }],
      artifactPaths: [{ path: "report.json", scope: "exact" }],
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
  driver.deliver("record-message", { message: handoff });

  const pending = createProposalMessageDelivery({
    messageId: handoff.messageId,
    recipientRole: "receiver",
    recipientSessionId: "session:test-receiver",
    status: "pending",
    attemptId: "attempt_dddddddddddddddddddddddddddddddd",
    failureHash: null,
    recordedAt: at,
  });
  fixture.runtime.recordMessageDelivery({
    transitionId: driver.state.reservation.transitionId,
    delivery: pending,
  });
  expect(fixture.runtime.recordMessageDelivery({
    transitionId: driver.state.reservation.transitionId,
    delivery: pending,
  })).toEqual(pending);
  const delivered = createProposalMessageDelivery({
    messageId: handoff.messageId,
    recipientRole: "receiver",
    recipientSessionId: "session:test-receiver",
    status: "delivered",
    attemptId: pending.attemptId,
    failureHash: null,
    recordedAt: later,
  });
  fixture.runtime.recordMessageDelivery({
    transitionId: driver.state.reservation.transitionId,
    delivery: delivered,
  });
  expect(fixture.runtime.recordMessageDelivery({
    transitionId: driver.state.reservation.transitionId,
    delivery: delivered,
  })).toEqual(delivered);

  const proposalReceipt = createProposalPhysicalObjectReceipt({
    binding: driver.state.reservation.proposalObject,
    authority: authority("4", "10"),
    readOnly: true,
    inspectionHash: hash("5"),
    createdAt: at,
  });
  driver.deliver("record-object", { receipt: proposalReceipt });

  const absent = createProposalPathState({ kind: "absent" });
  const file = createProposalPathState({
    kind: "file",
    mode: 0o644,
    bytes: 2,
    contentHash: hash("6"),
    metadataHash: hash("7"),
    linkCount: 1,
    sparse: false,
  });
  const inventory = createProposalObservedInventory({
    transitionId: driver.state.reservation.transitionId,
    sourceObjectId: driver.state.reservation.source.objectId,
    proposalObjectId: driver.state.reservation.proposalObject.objectId,
    collectorReceiptHash: hash("8"),
    parserReceiptHash: hash("9"),
    comparisonReceiptHash: hash("a"),
    entries: [
      { path: "src/main.ts", before: absent, after: file },
      { path: "report.json", before: absent, after: file },
      { path: ".git/config", before: absent, after: file },
    ],
    createdAt: at,
  });
  const sourceChange = inventory.entries.find(
    entry => entry.path === "src/main.ts",
  )!;
  const reportChange = inventory.entries.find(
    entry => entry.path === "report.json",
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
  const artifacts = fixture.runtime.stageInventory({
    inventory,
    protectedSet,
    createdAt: at,
  });
  expect(fixture.database.listUnreferencedProposalArtifacts()).toHaveLength(2);
  driver.deliver(
    "record-inventory",
    { inventory, protectedSet },
    artifacts,
  );
  expect(fixture.database.listUnreferencedProposalArtifacts()).toEqual([]);
  if (options.reopenAtDurableBoundaries) {
    fixture.reopen();
    driver.refresh();
  }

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
    artifactSelections: [{
      scope: "exact",
      path: reportChange.path,
      changeIds: [reportChange.changeId],
      name: "implementation-report",
      mediaType: "application/json",
      reason: "The report is useful outside project state.",
    }],
    createdAt: at,
  });
  driver.deliver("record-selection", { selection });
  if (options.reopenAtDurableBoundaries) {
    fixture.reopen();
    driver.refresh();
  }
  const objects = driver.state.selectionObjects.at(-1)!;

  const candidateReceipt = createProposalPhysicalObjectReceipt({
    binding: objects.candidateObject,
    authority: authority("b", "11"),
    readOnly: false,
    inspectionHash: hash("c"),
    createdAt: at,
  });
  driver.deliver("record-object", { receipt: candidateReceipt });
  const manifest = createProposalPublicationManifest({
    selection,
    inventory,
    candidateObject: objects.candidateObject,
    finalObject: objects.finalObject,
    sourceObjectId: driver.state.reservation.source.objectId,
    createdAt: at,
  });
  const publication = createProposalPublicationReceipt({
    publicationAttemptId:
      "publication_dddddddddddddddddddddddddddddddd",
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
  driver.deliver("record-publication", {
    manifest,
    receipt: publication,
  });

  const finalReceipt = createProposalPhysicalObjectReceipt({
    binding: objects.finalObject,
    authority: authority("f", "12"),
    readOnly: true,
    inspectionHash: hash("1"),
    createdAt: at,
  });
  driver.deliver("record-object", { receipt: finalReceipt });
  if (options.reopenAtDurableBoundaries) {
    fixture.reopen();
    driver.refresh();
  }
  const inspection = createProposalFinalInspection({
    transitionId: driver.state.reservation.transitionId,
    selectionId: selection.selectionId,
    finalObjectId: objects.finalObject.objectId,
    finalObjectReceiptHash: finalReceipt.receiptHash,
    manifestHash: manifest.manifestHash,
    publicationReceiptHash: publication.receiptHash,
    policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    inspectorExecutableHash: hash("2"),
    outcome: "passed",
    selectedStatesMatch: true,
    unselectedProposalStateAbsent: true,
    globalTopologySupported: true,
    evidenceArtifactHash: hash("3"),
    inspectedAt: at,
  });
  driver.deliver("record-final-inspection", { inspection });
  const verification = createProposalVerificationResult({
    transitionId: driver.state.reservation.transitionId,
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
  driver.deliver("record-verification", { verification });
  const processAbsence = createProposalProcessAbsenceEvidence({
    transitionId: driver.state.reservation.transitionId,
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
  driver.deliver("record-process-absence", { evidence: processAbsence });
  driver.deliver("mark-physical-ready", {});
  return {
    driver,
    handoff,
    selection,
    finalReceipt,
    inspection,
    verification,
    processAbsence,
  };
}

function acknowledge(input: PhysicalReadyFixture): void {
  const {
    driver,
    selection,
    finalReceipt,
    inspection,
    verification,
    processAbsence,
  } = input;
  const objects = driver.state.selectionObjects.at(-1)!;
  const acknowledgement = createProposalReceiverAcknowledgement({
    transitionId: driver.state.reservation.transitionId,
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
  driver.deliver("record-acknowledgement", { acknowledgement });
}

function acknowledgeAndSettle(input: PhysicalReadyFixture): void {
  acknowledge(input);
  settleLifecycle(input, input.driver.prepare("settle", { settledAt: at }));
}

function settleLifecycle(
  input: PhysicalReadyFixture,
  attempt: ProposalCommandAttempt,
): void {
  const { driver } = input;
  driver.state = driver.fixture.database.settleProposalTransition({
    attempt,
    physicalObjects: physicalObservations(driver.state),
    acceptedSource: startupObservation(driver.state, at)
      .acceptedObjects![0]!,
    storage: createWorkflowProposalStorageObservation({
      capacityBytes: String(1024 * 1024 * 1024),
      availableBytes: String(512 * 1024 * 1024),
      observedAt: at,
    }),
    publishedArtifacts: publishedArtifacts(driver.state),
  }).application.state;
}

describe("proposal-handoff SQLite semantic spine", () => {
  it("opens terminal evidence through a read-only proposal connection", () => {
    const fixture = new DatabaseFixture("proposal-read-only");
    fixture.database.close();
    fs.chmodSync(fixture.databasePath, 0o400);
    const reader = WorkflowProposalDatabase.openReadOnly(
      fixture.databasePath,
    );
    try {
      expect(reader.snapshotProposalDatabase()).toEqual({
        managedProjects: [],
        acceptedLineages: [],
        transitions: [],
        liveApplications: [],
      });
    } finally {
      reader.close();
    }
  });

  it("pins the selected live-apply policy", () => {
    expect(PROPOSAL_LIVE_APPLY_POLICY_HASH).toBe(
      "sha256:60fa1cfbe915459665a65f76438d9d811ad9a03597ca52a3a7e2367b95cc3835",
    );
  });

  it("pins the selected settlement policy", () => {
    expect(PROPOSAL_SETTLEMENT_POLICY_HASH).toBe(
      "sha256:5913cabdd232c58c097c318079ae81f9f74c68924c9aa37e161f49d24d2d5cfa",
    );
  });

  it("uses a clean format and refuses old databases without migration", () => {
    const fixture = new DatabaseFixture("proposal-format");
    const inspection = new DatabaseSync(fixture.databasePath, {
      readOnly: true,
      enableForeignKeyConstraints: true,
    });
    const names = (inspection.prepare(`
      SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name
    `).all() as Array<{ name: string }>).map(row => row.name);
    inspection.close();
    expect(names).toContain("managed_projects");
    expect(names).toContain("proposal_transitions");
    expect(names).not.toContain("candidates");
    expect(names).not.toContain("candidate_workspaces");
    expect(names).not.toContain("workspace_mutations");

    const oldPath = path.join(fixture.root, "old.sqlite");
    const old = new DatabaseSync(oldPath);
    old.prepare("PRAGMA journal_mode = WAL").get();
    old.exec("CREATE TABLE runs (id TEXT PRIMARY KEY) STRICT");
    old.close();
    fs.chmodSync(oldPath, 0o600);
    expect(() => WorkflowProposalDatabase.open(oldPath))
      .toThrow(WorkflowProposalDatabaseFormatError);
    expect(() => WorkflowProposalDatabase.create(fixture.databasePath))
      .toThrow();
  });

  it("persists exact O/H, messages, selections, evidence, and atomic accepted lineage", () => {
    const fixture = new DatabaseFixture("proposal-accepted");
    const lifecycle = advanceToPhysicalReady(fixture, {
      duplicateEveryCommand: true,
      reopenAtDurableBoundaries: true,
    });
    acknowledgeAndSettle(lifecycle);
    const accepted = lifecycle.driver.state;
    const lineage = fixture.database.readAcceptedLineage(
      accepted.reservation.projectId,
    )!;
    expect(accepted.status).toBe("accepted");
    expect(lineage).toMatchObject({
      revision: 1,
      acceptedObjectId: accepted.settlement!.acceptedObjectId,
      acceptedObjectReceiptHash:
        accepted.settlement!.acceptedObjectReceiptHash,
      sourceTransitionId: accepted.reservation.transitionId,
      policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    });
    expect(fixture.database.listAcceptedLineageHistory(
      accepted.reservation.projectId,
    )).toHaveLength(2);

    const first = fixture.database.listProposalInventory(
      accepted.reservation.transitionId,
      { limit: 2 },
    );
    expect(first.entries).toHaveLength(2);
    expect(first.nextOrdinal).toBeDefined();
    const second = fixture.database.listProposalInventory(
      accepted.reservation.transitionId,
      { afterOrdinal: first.nextOrdinal, limit: 2 },
    );
    expect([...first.entries, ...second.entries].map(entry => entry.path))
      .toEqual([".git/config", "report.json", "src/main.ts"]);
    expect(first.entries.find(entry => entry.path === ".git/config"))
      .toMatchObject({ protected: true });
    expect(fixture.database.listProposalInventory(
      accepted.reservation.transitionId,
      { prefix: "src", protected: false },
    ).entries.map(entry => entry.path)).toEqual(["src/main.ts"]);
    expect(fixture.database.listProposalSelectionDecisions(
      accepted.reservation.transitionId,
      1,
    ).map(decision => decision.kind)).toContain("artifact");
    expect(fixture.database.listProposalMessageDeliveries(
      accepted.reservation.transitionId,
    ).map(delivery => delivery.status)).toEqual(["pending", "delivered"]);
    for (const kind of [
      "record-publication",
      "record-verification",
      "record-acknowledgement",
    ] as const) {
      expect(fixture.database.listProposalCommandAttempts(
        accepted.reservation.transitionId,
        { kind },
      ).map(entry => entry.result.outcome)).toEqual([
        "applied",
        "duplicate",
      ]);
    }
    expect(fixture.database.listProposalCommandAttempts(
      accepted.reservation.transitionId,
      { kind: "settle" },
    ).map(entry => entry.result.outcome)).toEqual(["applied"]);

    fixture.reopen();
    expect(fixture.runtime.state(accepted.reservation.transitionId))
      .toEqual(accepted);
    expect(() => fixture.database.validateProposalIntegrity()).not.toThrow();
  });

  it("durably pauses mutation for accepted-but-unapplied and conflicted state", () => {
    const fixture = new DatabaseFixture("proposal-live-lane");
    const lifecycle = advanceToPhysicalReady(fixture);
    acknowledgeAndSettle(lifecycle);
    const state = lifecycle.driver.state;
    const lineage = fixture.database.readAcceptedLineage(
      state.reservation.projectId,
    )!;
    const manifest = state.publicationManifests.at(-1)!;
    const finalReceipt = state.objectReceipts.find(entry =>
      entry.objectId === state.settlement!.acceptedObjectId)!;
    expect(() => reserveNextMutation(fixture, state, lineage))
      .toThrow(WorkflowProposalMutationPausedError);

    const pending = fixture.database.ensureProposalLiveApplication({
      transitionId: state.reservation.transitionId,
      acceptedLineageHash: lineage.lineageHash,
      finalObjectId: lineage.acceptedObjectId,
      finalObjectReceiptHash: finalReceipt.receiptHash,
      selectionId: manifest.selectionId,
      manifestHash: manifest.manifestHash,
      changedPaths: manifest.entries.map(entry => entry.path),
      createdAt: later,
    });
    const selected = state.inventory!.entries.find(entry =>
      entry.changeId === manifest.entries[0]!.changeId)!;
    const conflicted = fixture.database.settleProposalLiveApplication({
      transitionId: state.reservation.transitionId,
      expectedRecordHash: pending.recordHash,
      status: "conflicted",
      appliedPaths: [],
      conflicts: [{
        path: selected.path,
        beforeStateHash: selected.before.stateHash,
        observedStateHash: hash("f"),
        finalStateHash: selected.after.stateHash,
      }],
      receiptHash: hash("e"),
      updatedAt: "2026-08-01T12:00:02.000Z",
    });
    expect(conflicted.status).toBe("conflicted");
    fixture.reopen();
    expect(fixture.database.readProjectProposalLiveApplication(
      state.reservation.projectId,
    )).toEqual(conflicted);
    expect(() => reserveNextMutation(fixture, state, lineage))
      .toThrow("live-apply conflict");

    const resumed = fixture.database.resumeProposalLiveApplication({
      transitionId: state.reservation.transitionId,
      expectedRecordHash: conflicted.recordHash,
      updatedAt: "2026-08-01T12:00:03.000Z",
    });
    const applied = fixture.database.settleProposalLiveApplication({
      transitionId: state.reservation.transitionId,
      expectedRecordHash: resumed.recordHash,
      status: "applied",
      appliedPaths: manifest.entries.map(entry => entry.path),
      receiptHash: hash("d"),
      updatedAt: "2026-08-01T12:00:04.000Z",
    });
    expect(applied.status).toBe("applied");
    expect(reserveNextMutation(fixture, state, lineage).status).toBe("preparing");
  });

  it("preserves third-state conflicts and replays exact Q/F live publication", async () => {
    const fixture = new DatabaseFixture("proposal-live-service");
    const lifecycle = advanceToPhysicalReady(fixture);
    acknowledgeAndSettle(lifecycle);
    const state = lifecycle.driver.state;
    const manifest = state.publicationManifests.at(-1)!;
    const selected = state.inventory!.entries.find(entry =>
      entry.changeId === manifest.entries[0]!.changeId)!;
    const thirdStates = ["f", "e", "d", "c", "b"].map(value =>
      createProposalPathState({
        kind: "file",
        mode: 0o644,
        bytes: 5,
        contentHash: hash(value),
        metadataHash: hash("7"),
        linkCount: 1,
        sparse: false,
      }));
    let live = thirdStates[0]!;
    let publications = 0;
    const backend: ProposalLiveApplyBackend = {
      inspectLive: async () => live,
      inspectFinal: async () => selected.after,
      publish: async (_entry, before, final) => {
        publications += 1;
        if (live.stateHash === before.stateHash) live = final;
        return live;
      },
    };
    const service = new ProposalLiveApplyService({
      database: fixture.database,
      objects: {
        validateObject: async () => ({
          readOnly: true,
        }),
      } as never,
      projectRoot: fixture.root,
      backend,
      now: clock([
        "2026-08-01T12:00:02.000Z",
        "2026-08-01T12:00:03.000Z",
        "2026-08-01T12:00:04.000Z",
        "2026-08-01T12:00:05.000Z",
      ]),
      withLock: async (_root, signal, body) => {
        signal.throwIfAborted();
        return body();
      },
    });
    const signal = new AbortController().signal;
    let preserved = 0;
    for (const third of thirdStates) {
      live = third;
      const conflict = await service.apply(
        state.reservation.transitionId,
        signal,
      );
      expect(conflict.status).toBe("conflicted");
      expect(conflict.conflicts[0]).toMatchObject({
        path: selected.path,
        observedStateHash: third.stateHash,
      });
      expect(live).toEqual(third);
      preserved += 1;
    }
    expect(preserved / thirdStates.length).toBe(1);
    expect(publications).toBe(0);

    live = selected.before;
    const applied = await service.apply(
      state.reservation.transitionId,
      signal,
    );
    expect(applied.status).toBe("applied");
    expect(live).toEqual(selected.after);
    expect(publications).toBe(1);
    expect(await service.apply(
      state.reservation.transitionId,
      signal,
    )).toEqual(applied);
  });

  it("recovers publication completed before its durable application settlement", async () => {
    const fixture = new DatabaseFixture("proposal-live-partial-publication");
    const lifecycle = advanceToPhysicalReady(fixture);
    acknowledgeAndSettle(lifecycle);
    const state = lifecycle.driver.state;
    const manifest = state.publicationManifests.at(-1)!;
    const selected = state.inventory!.entries.find(entry =>
      entry.changeId === manifest.entries[0]!.changeId)!;
    let live = selected.before;
    let publications = 0;
    let physicalMutations = 0;
    let failAfterPublication = true;
    const service = new ProposalLiveApplyService({
      database: fixture.database,
      objects: {
        validateObject: async () => ({ readOnly: true }),
      } as never,
      projectRoot: fixture.root,
      backend: {
        inspectLive: async () => live,
        inspectFinal: async () => selected.after,
        publish: async () => {
          publications++;
          if (live.stateHash === selected.before.stateHash) {
            physicalMutations++;
          }
          live = selected.after;
          if (failAfterPublication) {
            failAfterPublication = false;
            throw new Error("simulated coordinator death after publication");
          }
          return live;
        },
      },
      now: clock([
        "2026-08-01T12:00:02.000Z",
        "2026-08-01T12:00:03.000Z",
      ]),
      withLock: async (_root, signal, body) => {
        signal.throwIfAborted();
        return body();
      },
    });
    const signal = new AbortController().signal;
    await expect(service.apply(
      state.reservation.transitionId,
      signal,
    )).rejects.toThrow("simulated coordinator death");
    expect(fixture.database.readProposalLiveApplication(
      state.reservation.transitionId,
    )).toMatchObject({
      status: "pending",
      appliedPaths: [],
    });
    const recovered = await service.apply(
      state.reservation.transitionId,
      signal,
    );
    expect(recovered.status).toBe("applied");
    expect(recovered.appliedPaths).toEqual([selected.path]);
    expect(publications).toBe(2);
    expect(physicalMutations).toBe(1);
    expect(live).toEqual(selected.after);
  });

  it("rolls back durable boundaries and replays after coordinator death", () => {
    const fixture = new DatabaseFixture("proposal-rollback");
    fixture.arm("after-managed-project");
    expect(() => fixture.runtime.registerManagedProject({
      projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      initialSource: source(),
      registeredAt: at,
    })).toThrow(/injected proposal fault/u);
    expect(fixture.database.listManagedProjects()).toEqual([]);

    fixture.runtime.registerManagedProject({
      projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      initialSource: source(),
      registeredAt: at,
    });
    const reservation = createProposalTransitionReservation({
      transitionId: "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      source: source(),
      producerTaskId: "task:test",
      producerSessionId: "session:test-producer",
      reservedAt: at,
    });
    fixture.arm("after-transition-reservation");
    expect(() => fixture.runtime.reserve(reservation))
      .toThrow(/injected proposal fault/u);
    expect(fixture.database.listProposalTransitions()).toEqual([]);
    fixture.runtime.reserve(reservation);

    const state = fixture.runtime.state(reservation.transitionId)!;
    const handoff = createProposalMessage({
      transitionId: reservation.transitionId,
      proposalObjectId: reservation.proposalObject.objectId,
      kind: "producer-handoff",
      senderRole: "producer",
      senderSessionId: reservation.producerSessionId,
      causalParentIds: [],
      body: {
        summary: "Ready.",
        details: "One source edit.",
        intendedPaths: [{ path: "src/main.ts", scope: "exact" }],
        artifactPaths: [],
        noisePaths: [],
        checks: [],
        unresolvedQuestions: [],
      },
      createdAt: at,
    });
    const command = createProposalTransitionCommand({
      commandId: "command_11111111111111111111111111111111",
      transitionId: reservation.transitionId,
      expectedRevision: state.revision,
      kind: "record-message",
      payload: { message: handoff },
      issuedAt: at,
    });
    for (const [index, point] of ([
      "after-state-records",
      "after-command-attempt",
      "before-commit",
    ] as const).entries()) {
      const attemptSeed = ["a", "b", "c"][index]!;
      const failedAttempt = createProposalCommandAttempt({
        attemptId: `attempt_${attemptSeed.repeat(32)}`,
        command,
        attemptedAt: at,
      });
      fixture.arm(point);
      expect(() => fixture.runtime.deliver(failedAttempt))
        .toThrow(/injected proposal fault/u);
      expect(fixture.runtime.state(reservation.transitionId))
        .toEqual(state);
    }
    const successfulAttempt = createProposalCommandAttempt({
      attemptId: "attempt_dddddddddddddddddddddddddddddddd",
      command,
      attemptedAt: at,
    });
    fixture.runtime.deliver(successfulAttempt);
    fixture.reopen();
    expect(fixture.runtime.state(reservation.transitionId)?.messages)
      .toEqual([handoff]);
  });

  it("rolls back artifact, inventory, delivery, and recovery transactions without partial semantics", () => {
    const fixture = new DatabaseFixture("proposal-boundaries");
    const driver = new LifecycleDriver(fixture);
    const handoff = createProposalMessage({
      transitionId: driver.state.reservation.transitionId,
      proposalObjectId: driver.state.reservation.proposalObject.objectId,
      kind: "producer-handoff",
      senderRole: "producer",
      senderSessionId: driver.state.reservation.producerSessionId,
      causalParentIds: [],
      body: {
        summary: "Implemented one source edit.",
        details: "The source edit is ready for inventory.",
        intendedPaths: [{ path: "src/main.ts", scope: "exact" }],
        artifactPaths: [],
        noisePaths: [],
        checks: [],
        unresolvedQuestions: [],
      },
      createdAt: at,
    });
    driver.deliver("record-message", { message: handoff });

    const pending = createProposalMessageDelivery({
      messageId: handoff.messageId,
      recipientRole: "receiver",
      recipientSessionId: "session:test-receiver",
      status: "pending",
      attemptId: "attempt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      failureHash: null,
      recordedAt: at,
    });
    fixture.arm("after-message-delivery");
    expect(() => fixture.runtime.recordMessageDelivery({
      transitionId: driver.state.reservation.transitionId,
      delivery: pending,
    })).toThrow(/injected proposal fault/u);
    expect(fixture.database.listProposalMessageDeliveries(
      driver.state.reservation.transitionId,
    )).toEqual([]);
    fixture.runtime.recordMessageDelivery({
      transitionId: driver.state.reservation.transitionId,
      delivery: pending,
    });

    driver.deliver("record-object", {
      receipt: createProposalPhysicalObjectReceipt({
        binding: driver.state.reservation.proposalObject,
        authority: authority("4", "10"),
        readOnly: true,
        inspectionHash: hash("5"),
        createdAt: at,
      }),
    });
    const { inventory, protectedSet } = singleInventory(driver.state);
    const prematureInventory = driver.prepare("record-inventory", {
      inventory,
      protectedSet,
    });
    const beforeArtifactReference = driver.state;
    expect(() => fixture.runtime.deliver(prematureInventory))
      .toThrow(/verified immutable artifacts/u);
    expect(fixture.runtime.state(driver.state.reservation.transitionId))
      .toEqual(beforeArtifactReference);

    fixture.arm("after-artifact-registration");
    expect(() => fixture.runtime.stageInventory({
      inventory,
      protectedSet,
      createdAt: at,
    })).toThrow(/injected proposal fault/u);
    expect(fixture.database.listOrphanedProposalArtifactBodies())
      .toHaveLength(2);
    expect(fixture.database.listUnreferencedProposalArtifacts()).toEqual([]);

    const artifacts = fixture.runtime.stageInventory({
      inventory,
      protectedSet,
      createdAt: at,
    });
    expect(fixture.database.listOrphanedProposalArtifactBodies()).toEqual([]);
    const inventoryAttempt = driver.prepare("record-inventory", {
      inventory,
      protectedSet,
    });
    const beforeInventory = driver.state;
    fixture.arm("after-inventory-index");
    expect(() => fixture.runtime.deliver(inventoryAttempt, artifacts))
      .toThrow(/injected proposal fault/u);
    expect(fixture.runtime.state(driver.state.reservation.transitionId))
      .toEqual(beforeInventory);
    expect(fixture.database.listProposalInventory(
      driver.state.reservation.transitionId,
    ).entries).toEqual([]);
    const inventoryRetry = createProposalCommandAttempt({
      attemptId: "attempt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      command: inventoryAttempt.command,
      attemptedAt: at,
    });
    driver.state = fixture.runtime.deliver(
      inventoryRetry,
      artifacts,
    ).state;

    const observations = physicalObservations(driver.state);
    fixture.arm("after-recovery");
    expect(() => fixture.database.reconcileProposalStartup({
      transitions: [{
        transitionId: driver.state.reservation.transitionId,
        objects: observations,
      }],
      orphanedObjects: [],
    }, at)).toThrow(/injected proposal fault/u);
    expect(fixture.database.listProposalRecoveries()).toEqual([]);
    expect(fixture.database.listProposalRetention()).toEqual([]);
    fixture.database.reconcileProposalStartup({
      transitions: [{
        transitionId: driver.state.reservation.transitionId,
        objects: observations,
      }],
      orphanedObjects: [],
    }, at);
    expect(fixture.database.listProposalRecoveries()).toHaveLength(1);
  });

  it("rolls back accepted lineage and transition settlement together", () => {
    const fixture = new DatabaseFixture("proposal-settlement-rollback");
    const lifecycle = advanceToPhysicalReady(fixture);
    acknowledge(lifecycle);
    const driver = lifecycle.driver;
    const before = driver.state;
    const settle = driver.prepare("settle", { settledAt: at });
    fixture.arm("after-lineage-advance");
    expect(() => fixture.database.settleProposalTransition({
      attempt: settle,
      physicalObjects: physicalObservations(driver.state),
      acceptedSource: startupObservation(driver.state, at)
        .acceptedObjects![0]!,
      storage: createWorkflowProposalStorageObservation({
        capacityBytes: String(1024 * 1024 * 1024),
        availableBytes: String(512 * 1024 * 1024),
        observedAt: at,
      }),
      publishedArtifacts: publishedArtifacts(driver.state),
    }))
      .toThrow(/injected proposal fault/u);
    expect(fixture.runtime.state(before.reservation.transitionId))
      .toEqual(before);
    expect(fixture.database.readAcceptedLineage(
      before.reservation.projectId,
    )?.revision).toBe(0);
    expect(fixture.database.listProposalCommandAttempts(
      before.reservation.transitionId,
      { kind: "settle" },
    )).toEqual([]);

    const retry = createProposalCommandAttempt({
      attemptId: "attempt_ffffffffffffffffffffffffffffffff",
      command: settle.command,
      attemptedAt: at,
    });
    settleLifecycle(lifecycle, retry);
    expect(driver.state.status).toBe("accepted");
    expect(fixture.database.readAcceptedLineage(
      before.reservation.projectId,
    )?.revision).toBe(1);
  });

  it("uses one service boundary and rolls back every settlement write", async () => {
    const fixture = new DatabaseFixture("proposal-settlement-atomic");
    const lifecycle = advanceToPhysicalReady(fixture);
    acknowledge(lifecycle);
    const before = lifecycle.driver.state;
    let observations = 0;
    const observer = {
      observe: async () => {
        observations++;
        return startupObservation(lifecycle.driver.state, at);
      },
    };
    const service = new WorkflowProposalSettlementService(
      fixture.database,
      observer,
      () => new Date(at),
    );
    for (const [index, point] of ([
      "after-state-records",
      "after-command-attempt",
      "after-lineage-advance",
      "after-workflow-settlement",
      "before-commit",
    ] as const).entries()) {
      fixture.arm(point);
      await expect(service.settle({
        transitionId: before.reservation.transitionId,
        publishedArtifacts: publishedArtifacts(before),
        attemptId:
          `attempt_${(index + 1).toString(16).repeat(32).slice(0, 32)}`,
        settledAt: at,
      })).rejects.toThrow(/injected proposal fault/u);
      expect(fixture.runtime.state(before.reservation.transitionId))
        .toEqual(before);
      expect(fixture.database.readAcceptedLineage(
        before.reservation.projectId,
      )?.revision).toBe(0);
      expect(fixture.database.readProposalWorkflowSettlement(
        before.reservation.transitionId,
      )).toBeUndefined();
    }

    const settled = await service.settle({
      transitionId: before.reservation.transitionId,
      publishedArtifacts: publishedArtifacts(before),
      attemptId: "attempt_ffffffffffffffffffffffffffffffff",
      settledAt: at,
    });
    expect(settled.application.state.status).toBe("accepted");
    expect(settled.workflowSettlement).toMatchObject({
      outcome: "success",
      inventoryHash: before.inventory!.inventoryHash,
      protectedSetHash: before.protectedSet!.protectedSetHash,
      selectionHash: before.selections.at(-1)!.selectionHash,
      publishedArtifactsHash: publishedArtifacts(before).publicationHash,
      acknowledgementHash:
        before.acknowledgements.at(-1)!.acknowledgementHash,
    });
    const replayed = await service.settle({
      transitionId: before.reservation.transitionId,
      publishedArtifacts: publishedArtifacts(before),
    });
    expect(replayed.replayed).toBe(true);
    expect(replayed.workflowSettlement).toEqual(settled.workflowSettlement);
    expect(observations).toBe(6);
  });

  it("fails closed on exhausted storage and physical identity drift", async () => {
    const fixture = new DatabaseFixture("proposal-settlement-fail-closed");
    const lifecycle = advanceToPhysicalReady(fixture);
    acknowledge(lifecycle);
    const before = lifecycle.driver.state;
    let observation = startupObservation(before, at);
    const service = new WorkflowProposalSettlementService(
      fixture.database,
      { observe: async () => observation },
      () => new Date(at),
    );
    observation = {
      ...observation,
      storage: createWorkflowProposalStorageObservation({
        capacityBytes: String(1024 * 1024),
        availableBytes: "0",
        observedAt: at,
      }),
    };
    await expect(service.settle({
      transitionId: before.reservation.transitionId,
      publishedArtifacts: publishedArtifacts(before),
      settledAt: at,
    })).rejects.toBeInstanceOf(WorkflowProposalStorageExhaustedError);
    expect(fixture.runtime.state(before.reservation.transitionId))
      .toEqual(before);

    observation = startupObservation(before, at);
    const finalId = before.selectionObjects.at(-1)!.finalObject.objectId;
    observation = {
      ...observation,
      transitions: observation.transitions.map(group => ({
        ...group,
        objects: group.objects.map(entry =>
          entry.objectId === finalId
            ? { ...entry, receiptHash: hash("0") }
            : entry),
      })),
    };
    await expect(service.settle({
      transitionId: before.reservation.transitionId,
      publishedArtifacts: publishedArtifacts(before),
      settledAt: at,
    })).rejects.toThrow(/physical precondition is unresolved/u);
    observation = startupObservation(before, at);
    observation = {
      ...observation,
      acceptedObjects: observation.acceptedObjects!.map(entry => ({
        ...entry,
        authorityHash: hash("0"),
      })),
    };
    await expect(service.settle({
      transitionId: before.reservation.transitionId,
      publishedArtifacts: publishedArtifacts(before),
      settledAt: at,
    })).rejects.toThrow(/source Q is missing or changed/u);
    expect(fixture.database.readAcceptedLineage(
      before.reservation.projectId,
    )?.revision).toBe(0);
  });

  it("blocks a new mutation epoch after startup observes storage exhaustion", () => {
    const fixture = new DatabaseFixture("proposal-settlement-storage-admission");
    fixture.runtime.registerManagedProject({
      projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      initialSource: source(),
      registeredAt: at,
    });
    fixture.database.reconcileProposalStartup({
      transitions: [],
      orphanedObjects: [],
      accounting: [],
      storage: createWorkflowProposalStorageObservation({
        capacityBytes: String(1024 * 1024),
        availableBytes: "0",
        observedAt: at,
      }),
    }, at);
    expect(() => fixture.runtime.reserve(
      createProposalTransitionReservation({
        transitionId: "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        source: source(),
        producerTaskId: "task:storage-exhausted",
        producerSessionId: "session:storage-exhausted",
        reservedAt: later,
      }),
    )).toThrow(WorkflowProposalStorageExhaustedError);
    expect(fixture.database.listProposalTransitions()).toEqual([]);
  });

  it("reconciles repeatedly with visible retained identity, age, and size", async () => {
    const fixture = new DatabaseFixture("proposal-settlement-recovery");
    const lifecycle = advanceToPhysicalReady(fixture);
    acknowledgeAndSettle(lifecycle);
    const state = lifecycle.driver.state;
    const observer = {
      observe: async () => startupObservation(state, later),
    };
    const service = new WorkflowProposalSettlementService(
      fixture.database,
      observer,
      () => new Date(later),
    );
    const first = await service.reconcileStartup({ classifiedAt: later });
    fixture.reopen();
    const restarted = new WorkflowProposalSettlementService(
      fixture.database,
      observer,
      () => new Date(later),
    );
    const second = await restarted.reconcileStartup({ classifiedAt: later });
    expect(second).toEqual(first);
    expect(second.recoveries.map(entry => entry.classification))
      .toEqual(["accepted"]);
    expect(second.acceptedRecoveries.map(entry => entry.classification))
      .toEqual(["accepted"]);
    const retained = fixture.database.listProposalRetention();
    expect(retained).toHaveLength(3);
    expect(retained.every(entry =>
      entry.logicalBytes === "1"
      && entry.sizeComplete
      && entry.ageMilliseconds === 1_000)).toBe(true);
    expect(retained.find(entry =>
      entry.objectId === state.settlement!.acceptedObjectId))
      .toMatchObject({ role: "F", classification: "accepted" });
    expect(fixture.database.readLatestProposalStorageObservation())
      .toMatchObject({ exhausted: false });
  });

  it("deduplicates deliveries and persists stale revision, selection, and acknowledgement rejection", () => {
    const fixture = new DatabaseFixture("proposal-duplicates");
    const lifecycle = advanceToPhysicalReady(fixture);
    const driver = lifecycle.driver;
    const staleRevision = driver.prepare(
      "record-message",
      { message: lifecycle.handoff },
      { expectedRevision: driver.state.revision + 1 },
    );
    const staleRevisionResult = fixture.runtime.deliver(staleRevision);
    expect(staleRevisionResult.attempt).toMatchObject({
      outcome: "rejected",
      failureClass: "stale-revision",
    });
    driver.state = staleRevisionResult.state;

    const staleSelection = driver.prepare("record-selection", {
      selection: lifecycle.selection,
    });
    const staleSelectionResult = fixture.runtime.deliver(staleSelection);
    expect(staleSelectionResult.attempt).toMatchObject({
      outcome: "rejected",
      failureClass: "stale-selection",
    });
    driver.state = staleSelectionResult.state;

    const staleAcknowledgement = createProposalReceiverAcknowledgement({
      transitionId: driver.state.reservation.transitionId,
      selectionId: lifecycle.selection.selectionId,
      selectionRevision: lifecycle.selection.revision + 1,
      finalObjectId:
        driver.state.selectionObjects.at(-1)!.finalObject.objectId,
      finalObjectReceiptHash: lifecycle.finalReceipt.receiptHash,
      policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
      finalInspectionHash: lifecycle.inspection.inspectionHash,
      verificationResultHash: lifecycle.verification.resultHash,
      processAbsenceHash: lifecycle.processAbsence.processAbsenceHash,
      receiverSessionId: lifecycle.selection.receiverSessionId,
      disposition: "acknowledge",
      summary: "Stale evidence.",
      acknowledgedAt: at,
    });
    const staleAckResult = fixture.runtime.deliver(
      driver.prepare("record-acknowledgement", {
        acknowledgement: staleAcknowledgement,
      }),
    );
    expect(staleAckResult.attempt).toMatchObject({
      outcome: "rejected",
      failureClass: "stale-acknowledgement",
    });
    driver.state = staleAckResult.state;

    const duplicateAttempt = driver.prepare("record-message", {
      message: lifecycle.handoff,
    });
    const rejectedMessage = fixture.runtime.deliver(duplicateAttempt);
    expect(rejectedMessage.attempt).toMatchObject({
      outcome: "rejected",
      failureClass: "duplicate-delivery-conflict",
    });
    driver.state = rejectedMessage.state;
    const replay = fixture.runtime.deliver(duplicateAttempt);
    expect(replay.replayedAttempt).toBe(true);
    expect(replay.state).toEqual(driver.state);

    const originalApplied = fixture.database.listProposalCommandAttempts(
      driver.state.reservation.transitionId,
    )[0]!;
    const duplicateCommandAttempt = createProposalCommandAttempt({
      attemptId: "attempt_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      command: originalApplied.attempt.command,
      attemptedAt: at,
    });
    const duplicateCommand = fixture.runtime.deliver(duplicateCommandAttempt);
    expect(duplicateCommand.attempt.outcome).toBe("duplicate");
    driver.state = duplicateCommand.state;
    fixture.reopen();
    expect(fixture.runtime.state(driver.state.reservation.transitionId))
      .toEqual(driver.state);
  });

  it("classifies missing, mismatched, and orphaned physical evidence and rejects corrupt receipts", async () => {
    const fixture = new DatabaseFixture("proposal-recovery");
    const lifecycle = advanceToPhysicalReady(fixture);
    const state = lifecycle.driver.state;
    const observations = physicalObservations(state);
    const finalIndex = observations.findIndex(
      entry => entry.objectId === lifecycle.finalReceipt.objectId,
    );
    observations[finalIndex] = {
      ...observations[finalIndex]!,
      receiptHash: hash("0"),
    };
    const proposalIndex = observations.findIndex(
      entry =>
        entry.objectId === state.reservation.proposalObject.objectId,
    );
    observations[proposalIndex] = {
      ...observations[proposalIndex]!,
      exists: false,
      readOnly: null,
      receiptHash: null,
    };
    const writableIndex = observations.findIndex(
      entry =>
        entry.objectId === state.reservation.writableObject.objectId,
    );
    observations[writableIndex] = {
      ...observations[writableIndex]!,
      exists: true,
      readOnly: false,
      receiptHash: hash("7"),
    };
    const orphan: ProposalPhysicalObservation = {
      transitionId: "transition_99999999999999999999999999999999",
      objectId: "obj_99999999999999999999999999999999",
      bindingHash: hash("9"),
      exists: true,
      readOnly: true,
      receiptHash: hash("8"),
    };
    const reconciled = await fixture.runtime.reconcileStartup({
      observe: async ({ snapshot }) => {
        expect(snapshot.transitions.map(
          transition => transition.reservation.transitionId,
        )).toEqual([state.reservation.transitionId]);
        return {
          transitions: [{
            transitionId: state.reservation.transitionId,
            objects: observations,
          }],
          orphanedObjects: [orphan],
        };
      },
    }, at);
    expect(reconciled.recoveries.map(entry => entry.classification))
      .toEqual([
        "unresolved-physical-work",
        "orphaned-physical-object",
      ]);
    expect(reconciled.acceptedRecoveries.map(entry =>
      entry.classification)).toEqual(["unresolved"]);
    expect(fixture.database.listProposalRetention().map(
      entry => entry.classification,
    )).toContain("orphaned");
    expect(fixture.database.listProposalRetention().map(
      entry => entry.classification,
    )).toContain("unresolved");

    fixture.database.close();
    const corrupt = new DatabaseSync(fixture.databasePath, {
      enableForeignKeyConstraints: true,
    });
    corrupt.prepare(`
      UPDATE proposal_object_bindings
      SET receipt_json = json_set(receipt_json, '$.readOnly', 0)
      WHERE object_id = ?
    `).run(lifecycle.finalReceipt.objectId);
    corrupt.close();
    fixture.reopen();
    expect(() => fixture.runtime.state(state.reservation.transitionId))
      .toThrow(WorkflowProposalDatabaseCorruptionError);
  });

  it("cannot persist semantic inventory before verified P", () => {
    const fixture = new DatabaseFixture("proposal-reference-order");
    const driver = new LifecycleDriver(fixture);
    const absent = createProposalPathState({ kind: "absent" });
    const file = createProposalPathState({
      kind: "file",
      mode: 0o644,
      bytes: 1,
      contentHash: hash("1"),
      metadataHash: hash("2"),
      linkCount: 1,
      sparse: false,
    });
    const inventory = createProposalObservedInventory({
      transitionId: driver.state.reservation.transitionId,
      sourceObjectId: driver.state.reservation.source.objectId,
      proposalObjectId: driver.state.reservation.proposalObject.objectId,
      collectorReceiptHash: hash("3"),
      parserReceiptHash: hash("4"),
      comparisonReceiptHash: hash("5"),
      entries: [{ path: "src/main.ts", before: absent, after: file }],
      createdAt: at,
    });
    const protectedSet = createProposalProtectedSet({
      inventory,
      entries: [],
      createdAt: at,
    });
    const artifacts = fixture.runtime.stageInventory({
      inventory,
      protectedSet,
      createdAt: at,
    });
    const result = fixture.runtime.deliver(
      driver.prepare("record-inventory", { inventory, protectedSet }),
      artifacts,
    );
    expect(result.attempt).toMatchObject({
      outcome: "rejected",
      failureClass: "invalid-transition",
    });
    expect(result.state.inventory).toBeNull();
    expect(fixture.database.listProposalInventory(
      driver.state.reservation.transitionId,
    ).entries).toEqual([]);
  });
});

function source() {
  return {
    role: "Q" as const,
    objectId: "obj_11111111111111111111111111111111",
    receiptHash: hash("1"),
    authorityHash: hash("2"),
    acceptedLineageHash: hash("3"),
    readOnly: true as const,
  };
}

function reserveNextMutation(
  fixture: DatabaseFixture,
  state: ProposalTransitionState,
  lineage: NonNullable<
    ReturnType<WorkflowProposalDatabase["readAcceptedLineage"]>
  >,
): ProposalTransitionState {
  return fixture.runtime.reserve(createProposalTransitionReservation({
    transitionId: "transition_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    projectId: state.reservation.projectId,
    source: {
      role: "Q",
      objectId: lineage.acceptedObjectId,
      receiptHash: lineage.acceptedObjectReceiptHash,
      authorityHash: lineage.acceptedAuthorityHash,
      acceptedLineageHash: lineage.lineageHash,
      readOnly: true,
    },
    producerTaskId: "task:next",
    producerSessionId: "session:next-producer",
    reservedAt: "2026-08-01T12:00:05.000Z",
  }));
}

function clock(values: string[]): () => Date {
  let index = 0;
  return () => new Date(values[Math.min(index++, values.length - 1)]!);
}

function singleInventory(state: ProposalTransitionState) {
  const absent = createProposalPathState({ kind: "absent" });
  const file = createProposalPathState({
    kind: "file",
    mode: 0o644,
    bytes: 1,
    contentHash: hash("1"),
    metadataHash: hash("2"),
    linkCount: 1,
    sparse: false,
  });
  const inventory = createProposalObservedInventory({
    transitionId: state.reservation.transitionId,
    sourceObjectId: state.reservation.source.objectId,
    proposalObjectId: state.reservation.proposalObject.objectId,
    collectorReceiptHash: hash("3"),
    parserReceiptHash: hash("4"),
    comparisonReceiptHash: hash("5"),
    entries: [{ path: "src/main.ts", before: absent, after: file }],
    createdAt: at,
  });
  const protectedSet = createProposalProtectedSet({
    inventory,
    entries: [],
    createdAt: at,
  });
  return { inventory, protectedSet };
}

function authority(seed: string, subvolumeId: string): ProposalPhysicalAuthority {
  return {
    filesystemUuid:
      `${seed.repeat(8)}-${seed.repeat(4)}-${seed.repeat(4)}-${seed.repeat(4)}-${seed.repeat(12)}`,
    metadataUuid: "11111111-1111-1111-1111-111111111111",
    subvolumeUuid: "22222222-2222-2222-2222-222222222222",
    parentUuid: "33333333-3333-3333-3333-333333333333",
    receivedUuid: "00000000-0000-0000-0000-000000000000",
    subvolumeId,
    generation: "1",
  };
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

function publishedArtifacts(
  state: ProposalTransitionState,
): ProposalPublishedArtifacts {
  const selection = state.selections.at(-1)!;
  const inventory = state.inventory!;
  const entries = selection.artifactSelections.flatMap(selected =>
    selected.changeIds.map(changeId => {
      const change = inventory.entries.find(entry =>
        entry.changeId === changeId)!;
      if (change.after.kind !== "file") {
        throw new TypeError("Fixture artifact is not a file");
      }
      return {
        artifactSelectionId: selected.artifactSelectionId,
        selectionHash: selected.selectionHash,
        name: selected.name,
        path: change.path,
        changeId,
        mediaType: selected.mediaType,
        digest: change.after.contentHash,
        bytes: change.after.bytes,
        recordHash: hash("a"),
      };
    }));
  const body = {
    format: "pi-workflow-proposal-published-artifacts" as const,
    formatVersion: 1 as const,
    transitionId: state.reservation.transitionId,
    selectionId: selection.selectionId,
    proposalObjectId: selection.proposalObjectId,
    entries,
    publishedAt: at,
  };
  return {
    ...body,
    publicationHash: stableHash({
      format: "pi-workflow-proposal-published-artifacts-hash",
      value: body,
    }),
  };
}

function startupObservation(
  state: ProposalTransitionState,
  observedAt: string,
): WorkflowProposalStartupObservation {
  const objects = physicalObservations(state);
  const acceptedReceipt = state.status === "accepted"
    ? state.objectReceipts.find(entry =>
        entry.objectId === state.settlement!.acceptedObjectId)!
    : undefined;
  return {
    transitions: [{
      transitionId: state.reservation.transitionId,
      objects,
    }],
    orphanedObjects: [],
    acceptedObjects: [{
      projectId: state.reservation.projectId,
      objectId:
        acceptedReceipt?.objectId ?? state.reservation.source.objectId,
      exists: true,
      readOnly: true,
      receiptHash:
        acceptedReceipt?.receiptHash ?? state.reservation.source.receiptHash,
      authorityHash:
        acceptedReceipt?.authorityHash ?? state.reservation.source.authorityHash,
    }],
    accounting: objects.filter(entry => entry.exists).map(entry =>
      createWorkflowProposalPhysicalAccounting({
        objectId: entry.objectId,
        createdAt: at,
        logicalBytes: "1",
        sizeComplete: true,
        measuredAt: observedAt,
      })),
    storage: createWorkflowProposalStorageObservation({
      capacityBytes: String(1024 * 1024 * 1024),
      availableBytes: String(512 * 1024 * 1024),
      observedAt,
    }),
  };
}
