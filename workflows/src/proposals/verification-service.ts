import fs from "node:fs";
import path from "node:path";
import {
  WorkflowProposalDatabase,
  WorkflowProposalDatabaseStateError,
} from "../persistence/run-database.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import type { VerificationProfileSnapshot } from "../verification/profiles.js";
import {
  PROPOSAL_HANDOFF_LIMITS,
  PROPOSAL_HANDOFF_POLICY_HASH,
  PROPOSAL_PROCESS_ROLES,
  createProposalCommandAttempt,
  createProposalFailure,
  createProposalMessage,
  createProposalProcessAbsenceEvidence,
  createProposalReceiverAcknowledgement,
  createProposalTransitionCommand,
  createProposalVerificationResult,
  normalizeProposalPhysicalObjectBinding,
  normalizeProposalPhysicalObjectReceipt,
  type ProposalCommandKind,
  type ProposalCommandPayloads,
  type ProposalFailureRecord,
  type ProposalMessageRecord,
  type ProposalPhysicalObjectBinding,
  type ProposalPhysicalObjectReceipt,
  type ProposalReceiverAcknowledgement,
  type ProposalTransitionState,
  type ProposalVerificationResult,
} from "./handoff-contract.js";
import {
  assertProposalVerificationSummary,
  createProposalReceiverVerificationReview,
  createProposalVerificationBoundary,
  createProposalVerificationPlan,
  normalizeProposalVerificationBoundary,
  normalizeProposalVerificationProfile,
  proposalVerificationProfileBindingHash,
  proposalVerificationResultFromBoundary,
  type ProposalCleanVerificationExecutor,
  type ProposalProcessAbsenceProbeResult,
  type ProposalReceiverVerificationReview,
  type ProposalVerificationBoundaryEvidence,
  type ProposalVerificationPlan,
} from "./verification.js";
import {
  PROPOSAL_VERIFICATION_LIMITS,
} from "./verification-policy.js";

export interface ProposalFinalObjectValidator {
  objectPath(objectId: string): string;
  validateObject(
    input: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
    },
    signal?: AbortSignal,
  ): Promise<unknown>;
}

export interface ProposalProcessAbsenceProbe {
  inspect(input: {
    state: ProposalTransitionState;
    verification: ProposalVerificationResult;
    final: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
      path: string;
      workspacePath?: string;
    };
    evidenceDirectory: string;
    signal?: AbortSignal;
  }): Promise<ProposalProcessAbsenceProbeResult>;
}

export interface WorkflowProposalVerificationResult {
  transitionId: string;
  selectionId: string;
  verificationAttemptId: string | null;
  verification: ProposalVerificationResult;
  boundaryEvidence?: ProposalVerificationBoundaryEvidence;
  review: ProposalReceiverVerificationReview;
  state: ProposalTransitionState;
  replayedVerification: boolean;
}

export type ProposalReceiverDispositionResult =
  | {
      kind: "acknowledgement";
      acknowledgement: ProposalReceiverAcknowledgement;
      state: ProposalTransitionState;
      replayed: boolean;
    }
  | {
      kind: "revision-request";
      message: ProposalMessageRecord<"receiver-note">;
      state: ProposalTransitionState;
      replayed: boolean;
    }
  | {
      kind: "rejection";
      failure: ProposalFailureRecord;
      state: ProposalTransitionState;
      replayed: boolean;
    };

/**
 * Verification coordinator. It receives an exact F path but has no P path parameter.
 * Verification evidence commits before receiver disposition. Settlement is
 * intentionally absent.
 */
export class WorkflowProposalVerificationService {
  constructor(
    readonly database: WorkflowProposalDatabase,
    readonly objects: ProposalFinalObjectValidator,
    readonly executor: ProposalCleanVerificationExecutor,
    readonly processAbsence: ProposalProcessAbsenceProbe,
    private readonly now: () => Date = () => new Date(),
    private readonly projectRelative: string = ".",
  ) {}

  async verify(input: {
    transitionId: string;
    final: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
      path: string;
      workspacePath?: string;
    };
    profile: VerificationProfileSnapshot;
    evidenceDirectory: string;
    verificationAttemptId?: string;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalVerificationResult> {
    input.signal?.throwIfAborted();
    await assertPrivateDirectory(
      input.evidenceDirectory,
      "proposal verification evidence directory",
    );
    const profile = normalizeProposalVerificationProfile(input.profile);
    let state = this.requiredState(input.transitionId);
    const exactFinal = this.assertCurrentFinal(state, input.final);
    await this.objects.validateObject(
      {
        binding: exactFinal.binding,
        receipt: exactFinal.receipt,
      },
      input.signal,
    );
    const selection = state.selections.at(-1)!;
    const expectedProfileHash = proposalVerificationProfileBindingHash(
      profile,
      this.executor.describe(),
    );
    let verification = state.verifications.find(entry =>
      entry.selectionId === selection.selectionId);
    let verificationAttemptId: string | null = null;
    let boundaryEvidence: ProposalVerificationBoundaryEvidence | undefined;
    let replayedVerification = Boolean(verification);

    if (verification) {
      if (
        verification.profileHash !== expectedProfileHash
        || verification.finalObjectId !== exactFinal.binding.objectId
        || verification.finalObjectReceiptHash
          !== exactFinal.receipt.receiptHash
      ) {
        throw new WorkflowProposalDatabaseStateError(
          "Existing clean verification uses another exact authority",
        );
      }
    } else {
      if (state.status !== "curating") {
        throw new WorkflowProposalDatabaseStateError(
          `Cannot start clean verification while proposal is ${state.status}`,
        );
      }
      const recovered = await this.executeOrRecover({
        state,
        final: exactFinal,
        profile,
        evidenceDirectory: input.evidenceDirectory,
        ...(input.verificationAttemptId
          ? { verificationAttemptId: input.verificationAttemptId }
          : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      verificationAttemptId = recovered.plan.verificationAttemptId;
      boundaryEvidence = recovered.boundary;
      verification = createProposalVerificationResult(
        proposalVerificationResultFromBoundary({
          plan: recovered.plan,
          boundary: recovered.boundary,
        }),
      );
      state = this.apply(
        state,
        "record-verification",
        { verification },
        verification.completedAt,
        verification.resultHash,
      );
      replayedVerification = false;
    }

    const acknowledgement = state.acknowledgements.find(entry =>
      entry.selectionId === selection.selectionId);
    if (
      acknowledgement
      && (
        acknowledgement.disposition !== "acknowledge"
        || state.status !== "physical-ready"
      )
    ) {
      throw new WorkflowProposalDatabaseStateError(
        "Reviewed selection is no longer current verification authority",
      );
    }
    if (verification.outcome === "passed" && !acknowledgement) {
      state = await this.completePhysicalEvidence({
        state,
        verification,
        final: exactFinal,
        evidenceDirectory: input.evidenceDirectory,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    }
    const review = createProposalReceiverVerificationReview(state);
    await writeOrVerifyReview(input.evidenceDirectory, review);
    return {
      transitionId: state.reservation.transitionId,
      selectionId: selection.selectionId,
      verificationAttemptId,
      verification,
      ...(boundaryEvidence ? { boundaryEvidence } : {}),
      review,
      state,
      replayedVerification,
    };
  }

  review(
    transitionId: string,
    selectionId?: string,
  ): ProposalReceiverVerificationReview {
    return createProposalReceiverVerificationReview(
      this.requiredState(transitionId),
      selectionId,
    );
  }

  recordReceiverDisposition(input: {
    transitionId: string;
    receiverSessionId: string;
    toolCallId: string;
    expectedReviewHash: string;
    disposition: "acknowledge" | "reject" | "revise";
    summary: string;
  }): ProposalReceiverDispositionResult {
    const summary = assertProposalVerificationSummary(input.summary);
    const commandId = receiverDispositionCommandId(input);
    const existing = this.existingDisposition(
      input.transitionId,
      commandId,
    );
    if (existing) {
      return this.replayDisposition(existing, {
        ...input,
        summary,
      });
    }
    const state = this.requiredState(input.transitionId);
    const review = createProposalReceiverVerificationReview(state);
    if (
      review.reviewHash !== input.expectedReviewHash
      || review.receiverSessionId !== input.receiverSessionId
      || !review.allowedDispositions.includes(input.disposition)
    ) {
      throw new WorkflowProposalDatabaseStateError(
        "Receiver disposition uses stale or mismatched review authority",
      );
    }
    if (review.readyForAcknowledgement) {
      if (state.status !== "physical-ready" || !review.processAbsence) {
        throw new WorkflowProposalDatabaseStateError(
          "Receiver acknowledgement requires physical-ready evidence",
        );
      }
      const acknowledgement = createProposalReceiverAcknowledgement({
        transitionId: review.transitionId,
        selectionId: review.selectionId,
        selectionRevision: review.selectionRevision,
        finalObjectId: review.finalObject.objectId,
        finalObjectReceiptHash: review.finalObject.receiptHash,
        policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
        finalInspectionHash: review.finalPolicy.inspectionHash,
        verificationResultHash: review.verification.resultHash,
        processAbsenceHash: review.processAbsence.processAbsenceHash,
        receiverSessionId: review.receiverSessionId,
        disposition: input.disposition,
        summary,
        acknowledgedAt: this.timestamp(),
      });
      const application = this.applyCommand({
        state,
        commandId,
        kind: "record-acknowledgement",
        payload: { acknowledgement },
        issuedAt: acknowledgement.acknowledgedAt,
        evidenceHash: review.reviewHash,
      });
      return {
        kind: "acknowledgement",
        acknowledgement,
        state: application.state,
        replayed: false,
      };
    }
    if (input.disposition === "acknowledge") {
      throw new WorkflowProposalDatabaseStateError(
        "Failed clean verification cannot be acknowledged",
      );
    }
    if (input.disposition === "revise") {
      const message = createProposalMessage({
        transitionId: review.transitionId,
        proposalObjectId: review.proposalObjectId,
        kind: "receiver-note",
        senderRole: "receiver",
        senderSessionId: review.receiverSessionId,
        causalParentIds: state.messages
          .slice(-PROPOSAL_HANDOFF_LIMITS.message.maximumCausalParents)
          .map(entry => entry.messageId),
        body: {
          summary,
          selectionId: review.selectionId,
          changeIds: [],
          unresolvedQuestions: [
            `Revise selection against verification review ${review.reviewHash}.`,
          ],
        },
        createdAt: this.timestamp(),
      });
      const application = this.applyCommand({
        state,
        commandId,
        kind: "record-message",
        payload: { message },
        issuedAt: message.createdAt,
        evidenceHash: review.reviewHash,
      });
      return {
        kind: "revision-request",
        message,
        state: application.state,
        replayed: false,
      };
    }
    const attemptId = receiverDispositionAttemptId(
      commandId,
      review.reviewHash,
    );
    const occurredAt = this.timestamp();
    const failure = createProposalFailure({
      transitionId: review.transitionId,
      attemptId,
      failureClass: "verification-failure",
      retryable: false,
      summary,
      details: {
        disposition: "reject",
        receiverSessionId: review.receiverSessionId,
        selectionId: review.selectionId,
        selectionRevision: review.selectionRevision,
        verificationResultHash: review.verification.resultHash,
        reviewHash: review.reviewHash,
      },
      occurredAt,
    });
    const application = this.applyCommand({
      state,
      commandId,
      attemptId,
      kind: "reject",
      payload: { failure },
      issuedAt: occurredAt,
      evidenceHash: review.reviewHash,
    });
    return {
      kind: "rejection",
      failure,
      state: application.state,
      replayed: false,
    };
  }

  private async executeOrRecover(input: {
    state: ProposalTransitionState;
    final: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
      path: string;
      workspacePath?: string;
    };
    profile: VerificationProfileSnapshot;
    evidenceDirectory: string;
    verificationAttemptId?: string;
    signal?: AbortSignal;
  }): Promise<{
    plan: ProposalVerificationPlan;
    boundary: ProposalVerificationBoundaryEvidence;
  }> {
    const verificationAttemptId = input.verificationAttemptId;
    const attemptDirectory = verificationAttemptId
      ? path.join(input.evidenceDirectory, verificationAttemptId)
      : undefined;
    if (attemptDirectory && await exists(attemptDirectory)) {
      await assertPrivateDirectory(
        attemptDirectory,
        "proposal verification attempt directory",
      );
      const storedPlan = await readJsonFile(
        path.join(attemptDirectory, "plan.json"),
      ) as ProposalVerificationPlan;
      const expected = createProposalVerificationPlan({
        state: input.state,
        profile: input.profile,
        executor: this.executor.describe(),
        verificationAttemptId,
        createdAt: storedPlan.createdAt,
      });
      if (stableJson(expected) !== stableJson(storedPlan)) {
        throw new WorkflowProposalDatabaseStateError(
          "Retained verification attempt changed plan authority",
        );
      }
      const boundary = normalizeProposalVerificationBoundary(
        await readJsonFile(path.join(attemptDirectory, "boundary.json")),
        expected,
      );
      return { plan: expected, boundary };
    }

    const plan = createProposalVerificationPlan({
      state: input.state,
      profile: input.profile,
      executor: this.executor.describe(),
      ...(verificationAttemptId ? { verificationAttemptId } : {}),
      createdAt: this.timestamp(),
    });
    const directory = path.join(
      input.evidenceDirectory,
      plan.verificationAttemptId,
    );
    await createPrivateDirectory(directory);
    await writeExactFile(
      path.join(directory, "plan.json"),
      Buffer.from(`${stableJson(plan)}\n`, "utf8"),
    );
    const execution = await this.executor.verify({
      plan,
      profile: input.profile,
      final: {
        objectId: input.final.binding.objectId,
        path: input.final.workspacePath ?? input.final.path,
        receiptHash: input.final.receipt.receiptHash,
        readOnly: true,
      },
      evidenceDirectory: directory,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    await this.objects.validateObject(
      {
        binding: input.final.binding,
        receipt: input.final.receipt,
      },
      input.signal,
    );
    const boundary = createProposalVerificationBoundary({
      plan,
      execution,
      finalRevalidatedBefore: true,
      finalRevalidatedAfter: true,
    });
    await writeExactFile(
      path.join(directory, "boundary.json"),
      Buffer.from(`${stableJson(boundary)}\n`, "utf8"),
    );
    return { plan, boundary };
  }

  private async completePhysicalEvidence(input: {
    state: ProposalTransitionState;
    verification: ProposalVerificationResult;
    final: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
      path: string;
    };
    evidenceDirectory: string;
    signal?: AbortSignal;
  }): Promise<ProposalTransitionState> {
    let state = input.state;
    const selection = state.selections.at(-1)!;
    let processAbsence = state.processAbsenceEvidence.find(entry =>
      entry.selectionId === selection.selectionId);
    if (!processAbsence) {
      const probed = await this.processAbsence.inspect({
        state,
        verification: input.verification,
        final: input.final,
        evidenceDirectory: input.evidenceDirectory,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (
        probed.entries.length !== PROPOSAL_PROCESS_ROLES.length
        || probed.entries.some(entry =>
          !entry.absent
          || entry.residentPids.length !== 0
          || entry.units.length
            > PROPOSAL_VERIFICATION_LIMITS.maximumUnitsPerRole
          || entry.residentPids.length
            > PROPOSAL_VERIFICATION_LIMITS.maximumResidentPidsPerRole)
      ) {
        throw new WorkflowProposalDatabaseStateError(
          "Verification process-absence probe is incomplete",
        );
      }
      processAbsence = createProposalProcessAbsenceEvidence({
        transitionId: state.reservation.transitionId,
        selectionId: selection.selectionId,
        finalObjectId: input.final.binding.objectId,
        entries: probed.entries,
        evidenceArtifactHash: probed.evidenceArtifactHash,
        checkedAt: probed.checkedAt,
      });
      state = this.apply(
        state,
        "record-process-absence",
        { evidence: processAbsence },
        processAbsence.checkedAt,
        processAbsence.processAbsenceHash,
      );
    }
    if (state.status === "curating") {
      state = this.apply(
        state,
        "mark-physical-ready",
        {},
        this.timestamp(),
        processAbsence.processAbsenceHash,
      );
    }
    if (state.status !== "physical-ready") {
      throw new WorkflowProposalDatabaseStateError(
        `Passing verification left proposal ${state.status}`,
      );
    }
    return state;
  }

  private assertCurrentFinal(
    state: ProposalTransitionState,
    input: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
      path: string;
      workspacePath?: string;
    },
  ): {
    binding: ProposalPhysicalObjectBinding;
    receipt: ProposalPhysicalObjectReceipt;
    path: string;
    workspacePath?: string;
  } {
    const binding = normalizeProposalPhysicalObjectBinding(input.binding);
    const receipt = normalizeProposalPhysicalObjectReceipt(
      input.receipt,
      binding,
    );
    const selection = state.selections.at(-1);
    const objects = selection
      ? state.selectionObjects.find(entry =>
          entry.selectionId === selection.selectionId)
      : undefined;
    const stored = state.objectReceipts.find(entry =>
      entry.objectId === binding.objectId);
    const inspection = selection
      ? state.finalInspections.find(entry =>
          entry.selectionId === selection.selectionId)
      : undefined;
    if (
      !selection
      || !objects
      || binding.role !== "F"
      || binding.bindingHash !== objects.finalObject.bindingHash
      || !receipt.readOnly
      || !stored
      || stableJson(stored) !== stableJson(receipt)
      || !inspection
      || inspection.outcome !== "passed"
      || inspection.finalObjectReceiptHash !== receipt.receiptHash
      || path.resolve(input.path)
        !== semanticRoot(
          this.objects.objectPath(binding.objectId),
          this.projectRelative,
        )
    ) {
      throw new WorkflowProposalDatabaseStateError(
        "Clean verification input is not current exact F",
      );
    }
    return {
      binding,
      receipt,
      path: path.resolve(input.path),
      ...(input.workspacePath
        ? { workspacePath: path.resolve(input.workspacePath) }
        : {}),
    };
  }

  private apply<K extends ProposalCommandKind>(
    state: ProposalTransitionState,
    kind: K,
    payload: ProposalCommandPayloads[K],
    issuedAt: string,
    evidenceHash: string,
  ): ProposalTransitionState {
    const commandHash = stableHash({
      format: "pi-workflow-proposal-verification-command-identity",
      transitionId: state.reservation.transitionId,
      selectionId: state.selections.at(-1)?.selectionId ?? null,
      kind,
      evidenceHash,
    });
    return this.applyCommand({
      state,
      commandId: `command_${commandHash.slice(7, 39)}`,
      kind,
      payload,
      issuedAt,
      evidenceHash,
    }).state;
  }

  private applyCommand<K extends ProposalCommandKind>(input: {
    state: ProposalTransitionState;
    commandId: string;
    attemptId?: string;
    kind: K;
    payload: ProposalCommandPayloads[K];
    issuedAt: string;
    evidenceHash: string;
  }) {
    const attemptId = input.attemptId ?? receiverDispositionAttemptId(
      input.commandId,
      input.evidenceHash,
    );
    const application = this.database.applyProposalCommand({
      attempt: createProposalCommandAttempt({
        attemptId,
        command: createProposalTransitionCommand({
          commandId: input.commandId,
          transitionId: input.state.reservation.transitionId,
          expectedRevision: input.state.revision,
          kind: input.kind,
          payload: input.payload,
          issuedAt: input.issuedAt,
        }),
        attemptedAt: input.issuedAt,
      }),
    });
    if (
      application.attempt.outcome !== "applied"
      && application.attempt.outcome !== "duplicate"
    ) {
      throw new WorkflowProposalDatabaseStateError(
        `Proposal verification ${input.kind} was rejected: ${
          application.attempt.failureClass ?? application.attempt.outcome
        }`,
      );
    }
    return application;
  }

  private existingDisposition(
    transitionId: string,
    commandId: string,
  ) {
    for (const kind of [
      "record-acknowledgement",
      "record-message",
      "reject",
    ] as const) {
      const existing = this.database.listProposalCommandAttempts(
        transitionId,
        { kind, limit: 1_024 },
      ).find(entry => entry.attempt.command.commandId === commandId);
      if (existing) return existing;
    }
    return undefined;
  }

  private replayDisposition(
    existing: NonNullable<
      ReturnType<WorkflowProposalVerificationService["existingDisposition"]>
    >,
    input: {
      transitionId: string;
      receiverSessionId: string;
      toolCallId: string;
      expectedReviewHash: string;
      disposition: "acknowledge" | "reject" | "revise";
      summary: string;
    },
  ): ProposalReceiverDispositionResult {
    const state = this.requiredState(input.transitionId);
    const command = existing.attempt.command;
    if (command.kind === "record-acknowledgement") {
      const acknowledgement = command.payload.acknowledgement;
      const review = createProposalReceiverVerificationReview(
        state,
        acknowledgement.selectionId,
      );
      if (
        review.reviewHash !== input.expectedReviewHash
        || acknowledgement.receiverSessionId !== input.receiverSessionId
        || acknowledgement.disposition !== input.disposition
        || acknowledgement.summary !== input.summary
      ) {
        throw new WorkflowProposalDatabaseStateError(
          "Receiver disposition tool call changed identity",
        );
      }
      return {
        kind: "acknowledgement",
        acknowledgement,
        state,
        replayed: true,
      };
    }
    if (command.kind === "record-message") {
      const message = command.payload.message;
      const review = message.kind === "receiver-note"
        && message.body.selectionId
        ? createProposalReceiverVerificationReview(
            state,
            message.body.selectionId,
          )
        : undefined;
      if (
        message.kind !== "receiver-note"
        || !review
        || review.reviewHash !== input.expectedReviewHash
        || message.senderSessionId !== input.receiverSessionId
        || input.disposition !== "revise"
        || message.body.summary !== input.summary
      ) {
        throw new WorkflowProposalDatabaseStateError(
          "Receiver revision tool call changed identity",
        );
      }
      return {
        kind: "revision-request",
        message,
        state,
        replayed: true,
      };
    }
    if (command.kind === "reject") {
      const failure = command.payload.failure;
      const details = failure.details;
      if (
        details.reviewHash !== input.expectedReviewHash
        || details.receiverSessionId !== input.receiverSessionId
        || input.disposition !== "reject"
        || failure.summary !== input.summary
      ) {
        throw new WorkflowProposalDatabaseStateError(
          "Receiver rejection tool call changed identity",
        );
      }
      return {
        kind: "rejection",
        failure,
        state,
        replayed: true,
      };
    }
    throw new WorkflowProposalDatabaseStateError(
      "Receiver disposition command changed kind",
    );
  }

  private requiredState(transitionId: string): ProposalTransitionState {
    const state = this.database.readProposalTransition(transitionId);
    if (!state) {
      throw new WorkflowProposalDatabaseStateError(
        `Unknown proposal transition ${transitionId}`,
      );
    }
    return state;
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

function semanticRoot(root: string, relative: string): string {
  if (
    relative !== "."
    && (
      !relative
      || relative.startsWith("/")
      || relative.includes("\\")
      || relative.includes("//")
      || relative.split("/").some(component =>
        component === "." || component === "..")
    )
  ) {
    throw new TypeError("Verification project prefix is unsafe");
  }
  return relative === "."
    ? path.resolve(root)
    : path.resolve(root, ...relative.split("/"));
}

function receiverDispositionCommandId(input: {
  transitionId: string;
  receiverSessionId: string;
  toolCallId: string;
}): string {
  const hash = stableHash({
    format: "pi-workflow-proposal-receiver-disposition-command",
    transitionId: input.transitionId,
    receiverSessionId: input.receiverSessionId,
    toolCallId: input.toolCallId,
  });
  return `command_${hash.slice(7, 39)}`;
}

function receiverDispositionAttemptId(
  commandId: string,
  evidenceHash: string,
): string {
  const hash = stableHash({
    format: "pi-workflow-proposal-receiver-disposition-attempt",
    commandId,
    evidenceHash,
  });
  return `attempt_${hash.slice(7, 39)}`;
}

async function assertPrivateDirectory(
  directoryInput: string,
  label: string,
): Promise<void> {
  const directory = path.resolve(directoryInput);
  const [status, real] = await Promise.all([
    fs.promises.lstat(directory),
    fs.promises.realpath(directory),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== directory
    || status.uid !== (process.getuid?.() ?? status.uid)
    || status.gid !== (process.getgid?.() ?? status.gid)
    || (status.mode & 0o777) !== 0o700
  ) {
    throw new WorkflowProposalDatabaseStateError(`${label} is not private`);
  }
}

async function createPrivateDirectory(directory: string): Promise<void> {
  await fs.promises.mkdir(directory, { mode: 0o700 });
  await assertPrivateDirectory(
    directory,
    "proposal verification attempt directory",
  );
  const parent = await fs.promises.open(path.dirname(directory), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

async function writeExactFile(target: string, bytes: Buffer): Promise<void> {
  const handle = await fs.promises.open(
    target,
    fs.constants.O_WRONLY
      | fs.constants.O_CREAT
      | fs.constants.O_EXCL
      | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.chmod(0o400);
  } finally {
    await handle.close();
  }
  const parent = await fs.promises.open(path.dirname(target), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

async function writeOrVerifyReview(
  evidenceDirectory: string,
  review: ProposalReceiverVerificationReview,
): Promise<void> {
  const target = path.join(
    evidenceDirectory,
    `review-${review.selectionId}.json`,
  );
  const bytes = Buffer.from(`${stableJson(review)}\n`, "utf8");
  try {
    await writeExactFile(target, bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await fs.promises.readFile(target);
    if (!existing.equals(bytes)) {
      throw new WorkflowProposalDatabaseStateError(
        "Retained receiver verification review changed",
      );
    }
  }
}

async function readJsonFile(target: string): Promise<unknown> {
  const status = await fs.promises.lstat(target);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || (status.mode & 0o777) !== 0o400
    || status.size > 64 * 1024 * 1024
  ) {
    throw new WorkflowProposalDatabaseStateError(
      "Retained proposal verification evidence is unsafe",
    );
  }
  return JSON.parse(await fs.promises.readFile(target, "utf8"));
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
