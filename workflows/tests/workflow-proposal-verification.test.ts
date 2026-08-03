import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SandboxedCommandExecutor,
  type HostCommandExecutorDescriptor,
} from "../src/commands/executor.js";
import type { SafetyConfiguration } from "../src/runtime/durable-types.js";
import {
  WorkflowProposalDatabase,
} from "../src/persistence/run-database.js";
import {
  PROPOSAL_HANDOFF_POLICY_HASH,
  PROPOSAL_PROCESS_ROLES,
  createProposalCommandAttempt,
  createProposalFinalInspection,
  createProposalMessage,
  createProposalObservedInventory,
  createProposalPathState,
  createProposalPhysicalObjectReceipt,
  createProposalProtectedSet,
  createProposalPublicationManifest,
  createProposalPublicationReceipt,
  createProposalSelectionRevision,
  createProposalTransitionCommand,
  createProposalTransitionReservation,
  type ProposalCommandKind,
  type ProposalCommandPayloads,
  type ProposalObservedInventory,
  type ProposalPhysicalAuthority,
  type ProposalSelectionRevision,
  type ProposalTransitionState,
} from "../src/proposals/handoff-contract.js";
import {
  WorkflowProposalVerificationService,
  type ProposalProcessAbsenceProbe,
} from "../src/proposals/verification-service.js";
import {
  WorkflowProposalCommandVerifier,
} from "../src/proposals/verification-executor.js";
import {
  createProposalVerificationPlan,
  proposalVerificationExecutorHash,
  type ProposalCleanVerificationExecutor,
  type ProposalVerificationExecution,
} from "../src/proposals/verification.js";
import {
  PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION,
  PROPOSAL_VERIFICATION_POLICY_HASH,
} from "../src/proposals/verification-policy.js";
import {
  createProposalReceiverVerificationTools,
} from "../src/agents/proposal-verification-tools.js";
import {
  normalizeVerificationProfile,
  type VerificationProfileSnapshot,
} from "../src/verification/profiles.js";
import {
  proposalPhysicalAuthorityHash,
} from "../src/workspaces/btrfs-object-store.js";
import { sha256, stableHash } from "../src/utils/hashes.js";

const BASE_TIME = Date.parse("2026-08-05T12:00:00.000Z");
const roots: string[] = [];
const databases: WorkflowProposalDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("clean verification policy and command boundary", () => {
  it("pins one verification policy and derives profile authority from the exact executor", async () => {
    const fixture = await ProposalFixture.create("policy");
    expect(PROPOSAL_VERIFICATION_POLICY_HASH).toBe(
      "sha256:6b9991155d11eeef7b1dfcffd141b24b09f606d0cb3656137826e412f3b24d08",
    );
    const descriptor = fixture.verifier.describe();
    const plan = createProposalVerificationPlan({
      state: fixture.state,
      profile: fixture.profile,
      executor: descriptor,
      verificationAttemptId:
        "verification_attempt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      createdAt: fixture.time(),
    });
    expect(plan).toMatchObject({
      finalObjectId: fixture.final.binding.objectId,
      finalObjectReceiptHash: fixture.final.receipt.receiptHash,
      cleanSource: "fresh-f-derivative",
      sourceProfileHash: fixture.profile.hash,
      executorHash: proposalVerificationExecutorHash(descriptor),
    });
    expect(plan.profileBindingHash).not.toBe(fixture.profile.hash);
    expect(plan.checks.map(check => check.name)).toEqual([
      "tests:unit",
      "diagnostics:typecheck",
    ]);
  });

  it("runs real verification in fresh temporary views without exposing P or retaining writes", async () => {
    const fixture = await ProposalFixture.create("real-command");
    const secret = path.join(fixture.root, "proposal-secret");
    await fs.promises.writeFile(secret, "must not be visible\n");
    const profile = verificationProfile({
      tests: [{
        id: "clean-write",
        argv: [
          "/usr/bin/sh",
          "-c",
          `test ! -e '${secret}' && printf temporary > verification.tmp`,
        ],
        timeoutMs: 10_000,
      }],
      diagnostics: [{
        id: "source",
        argv: ["/usr/bin/test", "-f", "src/main.ts"],
        timeoutMs: 10_000,
      }],
    });
    const verifierEvidence = path.join(fixture.evidence, "real");
    await fs.promises.mkdir(verifierEvidence, { mode: 0o700 });
    const commandVerifier = new WorkflowProposalCommandVerifier(
      fixture.runDirectory,
      new SandboxedCommandExecutor(),
      safety(),
      fixture.clock,
    );
    const plan = createProposalVerificationPlan({
      state: fixture.state,
      profile,
      executor: commandVerifier.describe(),
      verificationAttemptId:
        "verification_attempt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      createdAt: fixture.time(),
    });
    const execution = await commandVerifier.verify({
      plan,
      profile,
      final: {
        objectId: fixture.final.binding.objectId,
        path: fixture.final.path,
        receiptHash: fixture.final.receipt.receiptHash,
        readOnly: true,
      },
      evidenceDirectory: verifierEvidence,
    });
    expect(execution.checks.map(check => check.outcome))
      .toEqual(["passed", "passed"]);
    expect(execution).toMatchObject({
      proposalExposed: false,
      verificationWritesDiscarded: true,
      verifierAbsent: true,
    });
    await expect(fs.promises.lstat(
      path.join(fixture.final.path, "verification.tmp"),
    )).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.promises.readFile(secret, "utf8"))
      .resolves.toBe("must not be visible\n");
    expect(execution.units).toHaveLength(2);
  }, 30_000);
});

describe("verification coordinator and receiver acknowledgement", () => {
  it("rejects a path-alias or stale F before verifier authority", async () => {
    const verifier = new ScriptedVerifier(["passed"]);
    const fixture = await ProposalFixture.create("stale-final", verifier);
    const substituted = path.join(
      fixture.root,
      "substituted",
      fixture.final.binding.objectId,
    );
    await fs.promises.mkdir(substituted, { recursive: true });
    await expect(fixture.service.verify({
      transitionId: fixture.transitionId,
      final: { ...fixture.final, path: substituted },
      profile: fixture.profile,
      evidenceDirectory: fixture.evidence,
    })).rejects.toThrow(/not current exact F/iu);
    expect(verifier.calls).toBe(0);
  });

  it("records clean verification, complete process absence, review, and exact acknowledgement without settlement", async () => {
    const fixture = await ProposalFixture.create("success");
    const result = await fixture.service.verify({
      transitionId: fixture.transitionId,
      final: fixture.final,
      profile: fixture.profile,
      evidenceDirectory: fixture.evidence,
      verificationAttemptId:
        "verification_attempt_cccccccccccccccccccccccccccccccc",
    });
    expect(result.state.status).toBe("physical-ready");
    expect(result.verification.outcome).toBe("passed");
    expect(result.state.processAbsenceEvidence).toHaveLength(1);
    expect(result.review).toMatchObject({
      selectionId: fixture.selection.selectionId,
      selectionRevision: 1,
      readyForAcknowledgement: true,
      allowedDispositions: ["acknowledge", "reject", "revise"],
      proposalPathExposed: false,
      fileContentsIncluded: false,
    });
    expect(result.review.projectedDelta.map(entry => entry.path))
      .toEqual(["src/main.ts"]);
    expect(stableJsonText(result.review)).not.toContain(fixture.proposalPath);
    expect(result.review.publisherEvidence).toMatchObject({
      publisherAbsent: true,
      synchronized: true,
    });

    const tools = createProposalReceiverVerificationTools({
      verification: fixture.service,
      review: result.review,
    });
    expect(tools.map(tool => tool.name)).toEqual([
      PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION.acknowledge,
      PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION.reject,
      PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION.revise,
    ]);
    const acknowledge = tools.find(tool =>
      tool.name
        === PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION.acknowledge)!;
    const toolResult = await acknowledge.execute(
      "tool:acknowledge",
      { summary: "Exact clean F and its evidence are accepted." },
      undefined,
      undefined,
      undefined as never,
    );
    expect(toolResult.terminate).toBe(true);
    let state = fixture.readState();
    expect(state.status).toBe("physical-ready");
    expect(state.acknowledgements).toHaveLength(1);
    expect(state.acknowledgements[0]).toMatchObject({
      disposition: "acknowledge",
      selectionId: fixture.selection.selectionId,
      verificationResultHash: result.verification.resultHash,
      processAbsenceHash:
        state.processAbsenceEvidence[0]!.processAbsenceHash,
    });
    expect(state.settlement).toBeNull();

    const replay = fixture.service.recordReceiverDisposition({
      transitionId: fixture.transitionId,
      receiverSessionId: result.review.receiverSessionId,
      toolCallId: "tool:acknowledge",
      expectedReviewHash: result.review.reviewHash,
      disposition: "acknowledge",
      summary: "Exact clean F and its evidence are accepted.",
    });
    expect(replay.replayed).toBe(true);
    state = fixture.readState();
    expect(state.acknowledgements).toHaveLength(1);
  });

  it("detects omitted clean dependencies, retains failed F, and verifies a revised F with new identities", async () => {
    const verifier = new DependencyVerifier();
    const fixture = await ProposalFixture.create("revision", verifier);
    await expect(fs.promises.readFile(
      path.join(fixture.proposalPath, "generated.json"),
      "utf8",
    )).resolves.toBe("{\"value\":2}\n");
    await expect(fs.promises.lstat(
      path.join(fixture.final.path, "generated.json"),
    )).rejects.toMatchObject({ code: "ENOENT" });
    const first = await fixture.service.verify({
      transitionId: fixture.transitionId,
      final: fixture.final,
      profile: fixture.profile,
      evidenceDirectory: fixture.evidence,
      verificationAttemptId:
        "verification_attempt_dddddddddddddddddddddddddddddddd",
    });
    expect(first.verification.outcome).toBe("failed");
    expect(first.state.status).toBe("curating");
    expect(first.review.readyForAcknowledgement).toBe(false);
    expect(first.review.allowedDispositions).toEqual(["reject", "revise"]);
    expect(() => fixture.service.recordReceiverDisposition({
      transitionId: fixture.transitionId,
      receiverSessionId: first.review.receiverSessionId,
      toolCallId: "tool:invalid-ack",
      expectedReviewHash: first.review.reviewHash,
      disposition: "acknowledge",
      summary: "This must fail.",
    })).toThrow(/stale|mismatched|cannot be acknowledged/iu);

    const revisionRequest = fixture.service.recordReceiverDisposition({
      transitionId: fixture.transitionId,
      receiverSessionId: first.review.receiverSessionId,
      toolCallId: "tool:revise",
      expectedReviewHash: first.review.reviewHash,
      disposition: "revise",
      summary: "Promote the generated dependency required by clean tests.",
    });
    expect(revisionRequest.kind).toBe("revision-request");
    fixture.refresh();
    const firstFinalId = fixture.final.binding.objectId;
    const secondSelection = fixture.createRevisedSelection();
    fixture.apply("record-selection", { selection: secondSelection });
    fixture.projectCurrentSelection(true);
    expect(fixture.final.binding.objectId).not.toBe(firstFinalId);
    expect(fixture.state.objectReceipts.filter(entry => entry.role === "F"))
      .toHaveLength(2);

    const second = await fixture.service.verify({
      transitionId: fixture.transitionId,
      final: fixture.final,
      profile: fixture.profile,
      evidenceDirectory: fixture.evidence,
      verificationAttemptId:
        "verification_attempt_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    });
    expect(second.verification.outcome).toBe("passed");
    expect(second.state.status).toBe("physical-ready");
    expect(second.review.selectionRevision).toBe(2);
    expect(second.review.projectedDelta.map(entry => entry.path)).toEqual([
      "generated.json",
      "src/main.ts",
    ]);
    expect(second.state.verifications.map(entry => entry.outcome))
      .toEqual(["failed", "passed"]);
    expect(new Set(second.state.verifications.map(entry => entry.verificationId)).size)
      .toBe(2);
    expect(() => fixture.service.recordReceiverDisposition({
      transitionId: fixture.transitionId,
      receiverSessionId: second.review.receiverSessionId,
      toolCallId: "tool:stale",
      expectedReviewHash: first.review.reviewHash,
      disposition: "acknowledge",
      summary: "Stale first selection.",
    })).toThrow(/stale|mismatched/iu);

    const accepted = fixture.service.recordReceiverDisposition({
      transitionId: fixture.transitionId,
      receiverSessionId: second.review.receiverSessionId,
      toolCallId: "tool:second-ack",
      expectedReviewHash: second.review.reviewHash,
      disposition: "acknowledge",
      summary: "The repaired clean selection now passes.",
    });
    expect(accepted.kind).toBe("acknowledgement");
    expect(accepted.state.settlement).toBeNull();
    expect(accepted.state.acknowledgements.at(-1)?.selectionRevision).toBe(2);
  });

  it("recovers after verifier and coordinator death without rerunning committed checks", async () => {
    const verifier = new ScriptedVerifier(["throw", "passed"]);
    const fixture = await ProposalFixture.create(
      "verifier-recovery",
      verifier,
    );
    const failedAttempt =
      "verification_attempt_ffffffffffffffffffffffffffffffff";
    await expect(fixture.service.verify({
      transitionId: fixture.transitionId,
      final: fixture.final,
      profile: fixture.profile,
      evidenceDirectory: fixture.evidence,
      verificationAttemptId: failedAttempt,
    })).rejects.toThrow(/injected verifier death/iu);
    expect(fixture.readState().verifications).toEqual([]);
    await expect(fixture.service.verify({
      transitionId: fixture.transitionId,
      final: fixture.final,
      profile: fixture.profile,
      evidenceDirectory: fixture.evidence,
      verificationAttemptId: failedAttempt,
    })).rejects.toThrow(/retained verification|ENOENT/iu);

    fixture.absence.failOnce = true;
    await expect(fixture.service.verify({
      transitionId: fixture.transitionId,
      final: fixture.final,
      profile: fixture.profile,
      evidenceDirectory: fixture.evidence,
      verificationAttemptId:
        "verification_attempt_11111111111111111111111111111111",
    })).rejects.toThrow(/injected process-absence death/iu);
    expect(fixture.readState().verifications).toHaveLength(1);
    expect(fixture.readState().processAbsenceEvidence).toEqual([]);
    expect(verifier.calls).toBe(2);

    fixture.reopen();
    const resumed = await fixture.service.verify({
      transitionId: fixture.transitionId,
      final: fixture.final,
      profile: fixture.profile,
      evidenceDirectory: fixture.evidence,
      verificationAttemptId:
        "verification_attempt_22222222222222222222222222222222",
    });
    expect(resumed.replayedVerification).toBe(true);
    expect(resumed.verificationAttemptId).toBeNull();
    expect(resumed.state.status).toBe("physical-ready");
    expect(verifier.calls).toBe(2);

    const input = {
      transitionId: fixture.transitionId,
      receiverSessionId: resumed.review.receiverSessionId,
      toolCallId: "tool:death-boundary",
      expectedReviewHash: resumed.review.reviewHash,
      disposition: "acknowledge" as const,
      summary: "Acknowledge after restart.",
    };
    const acknowledged = fixture.service.recordReceiverDisposition(input);
    fixture.reopen();
    const replayed = fixture.service.recordReceiverDisposition(input);
    expect(acknowledged.kind).toBe("acknowledgement");
    expect(replayed.replayed).toBe(true);
    expect(fixture.readState().acknowledgements).toHaveLength(1);
  });

  it("binds receiver authority and supports exact reject and revise dispositions", async () => {
    const passing = await ProposalFixture.create("dispositions-pass");
    const verified = await passing.service.verify({
      transitionId: passing.transitionId,
      final: passing.final,
      profile: passing.profile,
      evidenceDirectory: passing.evidence,
    });
    expect(() => passing.service.recordReceiverDisposition({
      transitionId: passing.transitionId,
      receiverSessionId: "session:stale",
      toolCallId: "tool:wrong-session",
      expectedReviewHash: verified.review.reviewHash,
      disposition: "reject",
      summary: "Wrong receiver.",
    })).toThrow(/stale|mismatched/iu);
    const revised = passing.service.recordReceiverDisposition({
      transitionId: passing.transitionId,
      receiverSessionId: verified.review.receiverSessionId,
      toolCallId: "tool:passing-revise",
      expectedReviewHash: verified.review.reviewHash,
      disposition: "revise",
      summary: "Revise despite passing checks.",
    });
    expect(revised.kind).toBe("acknowledgement");
    expect(revised.state.status).toBe("curating");
    expect(revised.state.acknowledgements[0]?.disposition).toBe("revise");

    const failing = await ProposalFixture.create(
      "dispositions-fail",
      new ScriptedVerifier(["failed"]),
    );
    const failed = await failing.service.verify({
      transitionId: failing.transitionId,
      final: failing.final,
      profile: failing.profile,
      evidenceDirectory: failing.evidence,
    });
    const rejected = failing.service.recordReceiverDisposition({
      transitionId: failing.transitionId,
      receiverSessionId: failed.review.receiverSessionId,
      toolCallId: "tool:failed-reject",
      expectedReviewHash: failed.review.reviewHash,
      disposition: "reject",
      summary: "Reject the clean verification failure.",
    });
    expect(rejected.kind).toBe("rejection");
    expect(rejected.state.status).toBe("rejected");
    expect(rejected.state.settlement).toBeNull();
  });
});

class ProposalFixture {
  readonly transitionId =
    "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  readonly projectId = "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  readonly receiverSessionId = "session:receiver";
  database: WorkflowProposalDatabase;
  service: WorkflowProposalVerificationService;
  state: ProposalTransitionState;
  final!: {
    binding: ProposalTransitionState["selectionObjects"][number]["finalObject"];
    receipt: ReturnType<typeof createProposalPhysicalObjectReceipt>;
    path: string;
  };
  selection!: ProposalSelectionRevision;
  readonly profile = verificationProfile();
  readonly verifier: ProposalCleanVerificationExecutor;
  readonly absence: TestAbsenceProbe;
  readonly validator: TestFinalValidator;
  private sequence = 0;
  private clockTick = 0;

  private constructor(
    readonly root: string,
    readonly databasePath: string,
    database: WorkflowProposalDatabase,
    verifier: ProposalCleanVerificationExecutor,
    absence: TestAbsenceProbe,
    state: ProposalTransitionState,
    readonly evidence: string,
    readonly runDirectory: string,
    readonly objectsDirectory: string,
    readonly proposalPath: string,
    readonly inventory: ProposalObservedInventory,
    readonly protectedSet: ReturnType<typeof createProposalProtectedSet>,
  ) {
    this.database = database;
    this.verifier = verifier;
    this.absence = absence;
    this.validator = new TestFinalValidator(objectsDirectory);
    this.state = state;
    this.service = this.makeService();
  }

  static async create(
    label: string,
    verifier: ProposalCleanVerificationExecutor = new ScriptedVerifier([
      "passed",
    ]),
  ): Promise<ProposalFixture> {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), `proposal-verification-${label}-`),
    );
    roots.push(root);
    const evidence = path.join(root, "evidence");
    const runDirectory = path.join(root, "run");
    const objectsDirectory = path.join(root, "objects");
    const proposalPath = path.join(root, "proposal", "P");
    await Promise.all([
      fs.promises.mkdir(evidence, { mode: 0o700 }),
      fs.promises.mkdir(runDirectory, { mode: 0o700 }),
      fs.promises.mkdir(objectsDirectory),
      fs.promises.mkdir(path.join(proposalPath, "src"), {
        recursive: true,
      }),
    ]);
    await Promise.all([
      fs.promises.writeFile(
        path.join(proposalPath, "src/main.ts"),
        "export const value = 2;\n",
      ),
      fs.promises.writeFile(
        path.join(proposalPath, "generated.json"),
        "{\"value\":2}\n",
      ),
      fs.promises.mkdir(path.join(proposalPath, "cache")),
      fs.promises.mkdir(path.join(proposalPath, ".git")),
    ]);
    await Promise.all([
      fs.promises.writeFile(
        path.join(proposalPath, "cache/noise"),
        "noise\n",
      ),
      fs.promises.writeFile(
        path.join(proposalPath, ".git/config"),
        "private\n",
      ),
    ]);
    const databasePath = path.join(root, "proposal.sqlite");
    const database = WorkflowProposalDatabase.create(databasePath, {
      createdAt: new Date(BASE_TIME).toISOString(),
    });
    databases.push(database);
    database.registerManagedProject({
      projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      initialSource: source(),
      registeredAt: new Date(BASE_TIME).toISOString(),
    });
    let state = database.reserveProposalTransition(
      createProposalTransitionReservation({
        transitionId:
          "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        source: source(),
        producerTaskId: "task:proposal-verification",
        producerSessionId: "session:producer",
        reservedAt: new Date(BASE_TIME).toISOString(),
      }),
    );
    const absent = createProposalPathState({ kind: "absent" });
    const before = fileState("export const value = 1;\n");
    const after = fileState("export const value = 2;\n");
    const generated = fileState("{\"value\":2}\n");
    const noise = fileState("noise\n");
    const git = fileState("private\n");
    const inventory = createProposalObservedInventory({
      transitionId: state.reservation.transitionId,
      sourceObjectId: state.reservation.source.objectId,
      proposalObjectId: state.reservation.proposalObject.objectId,
      collectorReceiptHash: hash("1"),
      parserReceiptHash: hash("2"),
      comparisonReceiptHash: hash("3"),
      entries: [
        { path: "src/main.ts", before, after },
        { path: "generated.json", before: absent, after: generated },
        { path: "cache/noise", before: absent, after: noise },
        { path: ".git/config", before: absent, after: git },
      ],
      createdAt: new Date(BASE_TIME).toISOString(),
    });
    const gitChange = inventory.entries.find(entry =>
      entry.path === ".git/config")!;
    const protectedSet = createProposalProtectedSet({
      inventory,
      entries: [{
        changeId: gitChange.changeId,
        reasons: ["private-git-state"],
      }],
      createdAt: new Date(BASE_TIME).toISOString(),
    });
    const fixture = new ProposalFixture(
      root,
      databasePath,
      database,
      verifier,
      new TestAbsenceProbe(),
      state,
      evidence,
      runDirectory,
      objectsDirectory,
      proposalPath,
      inventory,
      protectedSet,
    );
    fixture.apply("record-message", {
      message: createProposalMessage({
        transitionId: fixture.transitionId,
        proposalObjectId: state.reservation.proposalObject.objectId,
        kind: "producer-handoff",
        senderRole: "producer",
        senderSessionId: state.reservation.producerSessionId,
        causalParentIds: [],
        body: {
          summary: "Implement the source change.",
          details: "Generated output may be needed by clean checks.",
          intendedPaths: [{ path: "src/main.ts", scope: "exact" }],
          artifactPaths: [],
          noisePaths: [{ path: "cache", scope: "prefix" }],
          checks: [],
          unresolvedQuestions: [],
        },
        createdAt: fixture.time(),
      }),
    });
    fixture.apply("record-object", {
      receipt: createProposalPhysicalObjectReceipt({
        binding: fixture.state.reservation.proposalObject,
        authority: authority("2", "20"),
        readOnly: true,
        inspectionHash: hash("4"),
        createdAt: fixture.time(),
      }),
    });
    const staged = fixture.database.stageProposalInventoryArtifacts({
      inventory,
      protectedSet,
      createdAt: fixture.time(),
    });
    fixture.apply(
      "record-inventory",
      { inventory, protectedSet },
      staged,
    );
    fixture.selection = fixture.createInitialSelection();
    fixture.apply("record-selection", { selection: fixture.selection });
    fixture.projectCurrentSelection(false);
    return fixture;
  }

  readonly clock = (): Date =>
    new Date(BASE_TIME + this.clockTick++ * 1_000);

  time(): string {
    return this.clock().toISOString();
  }

  apply<K extends ProposalCommandKind>(
    kind: K,
    payload: ProposalCommandPayloads[K],
    inventoryArtifacts?: ReturnType<
      WorkflowProposalDatabase["stageProposalInventoryArtifacts"]
    >,
  ): void {
    this.sequence++;
    const issuedAt = this.time();
    const application = this.database.applyProposalCommand({
      attempt: createProposalCommandAttempt({
        attemptId:
          `attempt_${this.sequence.toString(16).padStart(32, "0")}`,
        command: createProposalTransitionCommand({
          commandId:
            `command_${this.sequence.toString(16).padStart(32, "0")}`,
          transitionId: this.transitionId,
          expectedRevision: this.state.revision,
          kind,
          payload,
          issuedAt,
        }),
        attemptedAt: issuedAt,
      }),
      ...(inventoryArtifacts ? { inventoryArtifacts } : {}),
    });
    if (application.attempt.outcome !== "applied") {
      throw new Error(
        `Fixture ${kind} failed: ${application.attempt.failureClass}`,
      );
    }
    this.state = application.state;
  }

  refresh(): void {
    this.state = this.readState();
  }

  readState(): ProposalTransitionState {
    return this.database.readProposalTransition(this.transitionId)!;
  }

  reopen(): void {
    const index = databases.indexOf(this.database);
    this.database.close();
    if (index >= 0) databases.splice(index, 1);
    this.database = WorkflowProposalDatabase.open(this.databasePath);
    databases.push(this.database);
    this.state = this.readState();
    this.service = this.makeService();
  }

  createInitialSelection(): ProposalSelectionRevision {
    const byPath = new Map(
      this.inventory.entries.map(entry => [entry.path, entry]),
    );
    return createProposalSelectionRevision({
      inventory: this.inventory,
      protectedSet: this.protectedSet,
      revision: 1,
      parentSelectionId: null,
      receiverSessionId: this.receiverSessionId,
      projectDecisions: [
        decision("promote", byPath.get("src/main.ts")!),
        decision("discard", byPath.get("generated.json")!),
        decision("discard", byPath.get("cache/noise")!),
        decision("protected", byPath.get(".git/config")!),
      ],
      artifactSelections: [],
      createdAt: this.time(),
    });
  }

  createRevisedSelection(): ProposalSelectionRevision {
    const current = this.state.selections.at(-1)!;
    const byPath = new Map(
      this.inventory.entries.map(entry => [entry.path, entry]),
    );
    return createProposalSelectionRevision({
      inventory: this.inventory,
      protectedSet: this.protectedSet,
      revision: current.revision + 1,
      parentSelectionId: current.selectionId,
      receiverSessionId: this.receiverSessionId,
      projectDecisions: [
        decision("promote", byPath.get("generated.json")!),
        decision("promote", byPath.get("src/main.ts")!),
        decision("discard", byPath.get("cache/noise")!),
        decision("protected", byPath.get(".git/config")!),
      ],
      artifactSelections: [],
      createdAt: this.time(),
    });
  }

  projectCurrentSelection(includeGenerated: boolean): void {
    const selection = this.state.selections.at(-1)!;
    const objects = this.state.selectionObjects.find(entry =>
      entry.selectionId === selection.selectionId)!;
    const candidateReceipt = createProposalPhysicalObjectReceipt({
      binding: objects.candidateObject,
      authority: authority(
        selection.revision === 1 ? "3" : "6",
        String(30 + selection.revision),
      ),
      readOnly: false,
      inspectionHash: hash(selection.revision === 1 ? "5" : "6"),
      createdAt: this.time(),
    });
    this.apply("record-object", { receipt: candidateReceipt });
    const manifest = createProposalPublicationManifest({
      selection,
      inventory: this.inventory,
      candidateObject: objects.candidateObject,
      finalObject: objects.finalObject,
      sourceObjectId: this.state.reservation.source.objectId,
      createdAt: this.time(),
    });
    const changes = new Map(
      this.inventory.entries.map(entry => [entry.changeId, entry]),
    );
    const publication = createProposalPublicationReceipt({
      publicationAttemptId:
        `publication_${selection.revision.toString(16).padStart(32, "0")}`,
      manifest,
      publisherExecutableHash: hash("7"),
      candidateAuthorityHash: candidateReceipt.authorityHash,
      entries: manifest.entries.map(entry => {
        const change = changes.get(entry.changeId)!;
        return {
          path: entry.path,
          changeId: entry.changeId,
          beforeStateHash: entry.beforeStateHash,
          sourceStateHash: entry.proposalStateHash,
          resultStateHash: entry.proposalStateHash,
          bytesCopied: change.after.kind === "file"
            ? change.after.bytes : 0,
          mode: "mode" in change.after ? change.after.mode : null,
        };
      }),
      processEvidenceHash: hash("8"),
      completedAt: this.time(),
    });
    this.apply("record-publication", {
      manifest,
      receipt: publication,
    });
    const receipt = createProposalPhysicalObjectReceipt({
      binding: objects.finalObject,
      authority: authority(
        selection.revision === 1 ? "4" : "8",
        String(40 + selection.revision),
      ),
      readOnly: true,
      inspectionHash: hash(selection.revision === 1 ? "9" : "a"),
      createdAt: this.time(),
    });
    const finalPath = path.join(this.objectsDirectory, receipt.objectId);
    fs.mkdirSync(path.join(finalPath, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(finalPath, "src/main.ts"),
      "export const value = 2;\n",
    );
    if (includeGenerated) {
      fs.writeFileSync(
        path.join(finalPath, "generated.json"),
        "{\"value\":2}\n",
      );
    }
    this.apply("record-object", { receipt });
    const inspection = createProposalFinalInspection({
      transitionId: this.transitionId,
      selectionId: selection.selectionId,
      finalObjectId: receipt.objectId,
      finalObjectReceiptHash: receipt.receiptHash,
      manifestHash: manifest.manifestHash,
      publicationReceiptHash: publication.receiptHash,
      policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
      inspectorExecutableHash: hash("b"),
      outcome: "passed",
      selectedStatesMatch: true,
      unselectedProposalStateAbsent: true,
      globalTopologySupported: true,
      evidenceArtifactHash: hash("c"),
      inspectedAt: this.time(),
    });
    this.apply("record-final-inspection", { inspection });
    this.selection = selection;
    this.final = {
      binding: objects.finalObject,
      receipt,
      path: finalPath,
    };
  }

  private makeService(): WorkflowProposalVerificationService {
    return new WorkflowProposalVerificationService(
      this.database,
      this.validator,
      this.verifier,
      this.absence,
      this.clock,
    );
  }
}

class ScriptedVerifier implements ProposalCleanVerificationExecutor {
  calls = 0;

  constructor(
    private readonly outcomes:
    Array<"passed" | "failed" | "error" | "throw">,
  ) {}

  describe(): HostCommandExecutorDescriptor {
    return {
      id: "proposal-scripted-verifier",
      sandbox: "fake",
    };
  }

  async verify(
    input: Parameters<ProposalCleanVerificationExecutor["verify"]>[0],
  ): Promise<ProposalVerificationExecution> {
    const outcome = this.outcomes[Math.min(
      this.calls,
      this.outcomes.length - 1,
    )]!;
    this.calls++;
    if (outcome === "throw") throw new Error("injected verifier death");
    const startedAt = new Date(
      BASE_TIME + 500_000 + this.calls * 1_000,
    ).toISOString();
    const checks = input.plan.checks.map((check, index) => {
      const body = {
        name: check.name,
        outcome: index === 0 ? outcome : "passed" as const,
        exitCode: index === 0 && outcome === "failed" ? 1 : 0,
        evidenceArtifactHash: hash(
          String((this.calls + index) % 10),
        ),
        unit:
          `pi-workflow-verification-${String(index + 1).padStart(32, "0")}.service`,
        startedAt,
        completedAt: startedAt,
      };
      return {
        ...body,
        executionHash: stableHash({
          format:
            "pi-workflow-proposal-verification-check-execution-hash",
          value: body,
        }),
      };
    });
    return {
      verificationAttemptId: input.plan.verificationAttemptId,
      transitionId: input.plan.transitionId,
      selectionId: input.plan.selectionId,
      finalObjectId: input.plan.finalObjectId,
      finalObjectReceiptHash: input.plan.finalObjectReceiptHash,
      profileBindingHash: input.plan.profileBindingHash,
      executorHash: input.plan.executorHash,
      cleanSource: "fresh-f-derivative",
      proposalExposed: false,
      verificationWritesDiscarded: true,
      checks,
      units: checks.map(check => check.unit!).sort(),
      verifierAbsent: true,
      startedAt,
      completedAt: startedAt,
    };
  }
}

class DependencyVerifier extends ScriptedVerifier {
  constructor() {
    super(["passed"]);
  }

  override async verify(
    input: Parameters<ProposalCleanVerificationExecutor["verify"]>[0],
  ): Promise<ProposalVerificationExecution> {
    const present = fs.existsSync(
      path.join(input.final.path, "generated.json"),
    );
    const scripted = new ScriptedVerifier([
      present ? "passed" : "failed",
    ]);
    const result = await scripted.verify(input);
    this.calls++;
    return result;
  }
}

class TestFinalValidator {
  calls = 0;

  constructor(readonly root: string) {}

  objectPath(objectId: string): string {
    return path.join(this.root, objectId);
  }

  async validateObject(input: {
    binding: ProposalTransitionState["selectionObjects"][number]["finalObject"];
    receipt: ReturnType<typeof createProposalPhysicalObjectReceipt>;
  }): Promise<void> {
    this.calls++;
    expect(input.binding.objectId).toBe(input.receipt.objectId);
    expect(input.receipt.readOnly).toBe(true);
  }
}

class TestAbsenceProbe implements ProposalProcessAbsenceProbe {
  calls = 0;
  failOnce = false;

  async inspect(
    input: Parameters<ProposalProcessAbsenceProbe["inspect"]>[0],
  ) {
    this.calls++;
    if (this.failOnce) {
      this.failOnce = false;
      throw new Error("injected process-absence death");
    }
    return {
      entries: PROPOSAL_PROCESS_ROLES.map(role => ({
        role,
        units: role === "publisher"
          ? [`pi-workflow-publisher-${input.state.reservation.transitionId.slice(11)}.service`]
          : [],
        residentPids: [],
        absent: true,
      })),
      evidenceArtifactHash: hash("d"),
      checkedAt: new Date(BASE_TIME + 900_000 + this.calls * 1_000)
        .toISOString(),
    };
  }
}

function verificationProfile(
  patch: Partial<{
    tests: Array<{ id: string; argv: string[]; timeoutMs: number }>;
    diagnostics: Array<{ id: string; argv: string[]; timeoutMs: number }>;
  }> = {},
): VerificationProfileSnapshot {
  const definition = normalizeVerificationProfile({
    name: "proposal-verification",
    description: "Clean proposal verification fixture.",
    tests: patch.tests ?? [{
      id: "unit",
      argv: ["/usr/bin/true"],
      timeoutMs: 10_000,
    }],
    diagnostics: patch.diagnostics ?? [{
      id: "typecheck",
      argv: ["/usr/bin/true"],
      timeoutMs: 10_000,
    }],
    diffInspection: {
      requireChanges: true,
      maximumChangedPaths: 10_000,
      maximumFileBytes: 512 * 1024 * 1024,
      forbidSecrets: true,
      paths: "all-semantic-project-paths",
    },
    adversarialReview: {
      notApplicable: "The proposal receiver performs exact verification review.",
    },
  }, "<builtin:proposal-verification>");
  const namespace = "builtin" as const;
  return {
    ...definition,
    id: "builtin:proposal-verification",
    namespace,
    path: "<builtin:proposal-verification>",
    hash: stableHash({ namespace, definition }),
  };
}

function decision(
  action: "promote" | "discard" | "protected",
  change: ProposalObservedInventory["entries"][number],
) {
  return {
    action,
    scope: "exact" as const,
    path: change.path,
    changeIds: [change.changeId],
    reason: `${action} ${change.path}.`,
  };
}

function fileState(bytes: string) {
  const content = Buffer.from(bytes);
  return createProposalPathState({
    kind: "file",
    mode: 0o644,
    bytes: content.length,
    contentHash: sha256(content),
    metadataHash: stableHash({ mode: 0o644, bytes: content.length }),
    linkCount: 1,
    sparse: false,
  });
}

function source() {
  const physical = authority("1", "10");
  return {
    role: "Q" as const,
    objectId: "obj_11111111111111111111111111111111",
    receiptHash: hash("e"),
    authorityHash: proposalPhysicalAuthorityHash(physical),
    acceptedLineageHash: hash("f"),
    readOnly: true as const,
  };
}

function authority(
  scalar: string,
  subvolumeId: string,
): ProposalPhysicalAuthority {
  const uuid = (value: string) =>
    `${value.repeat(8)}-${value.repeat(4)}-${value.repeat(4)}-${value.repeat(4)}-${value.repeat(12)}`;
  return {
    filesystemUuid: uuid("a"),
    metadataUuid: uuid("b"),
    subvolumeUuid: uuid(scalar),
    parentUuid: uuid("0"),
    receivedUuid: "00000000-0000-0000-0000-000000000000",
    subvolumeId,
    generation: "1",
  };
}

function hash(scalar: string): string {
  return `sha256:${scalar.repeat(64).slice(0, 64)}`;
}

function safety(): SafetyConfiguration {
  return {
    concurrency: 2,
    maximumAgentLaunches: 10,
    memoryBytes: 1024 * 1024 * 1024,
    tasks: 128,
    cpuQuotaPercent: 200,
    cpuWeight: 100,
    outputBytes: 1024 * 1024,
    commandTimeoutMs: 20_000,
  };
}

function stableJsonText(value: unknown): string {
  return JSON.stringify(value);
}
