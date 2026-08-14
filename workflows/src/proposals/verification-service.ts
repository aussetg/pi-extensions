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
  PROPOSAL_PROCESS_ROLES,
  createProposalSettlementAttempt,
  createProposalProcessAbsenceEvidence,
  createProposalSettlementCommand,
  createProposalVerificationResult,
  normalizeProposalPhysicalObjectBinding,
  normalizeProposalPhysicalObjectReceipt,
  type ProposalSettlementCommandKind,
  type ProposalSettlementCommandPayloads,
  type ProposalPhysicalObjectBinding,
  type ProposalPhysicalObjectReceipt,
  type ProposalSettlementState,
  type ProposalVerificationResult,
} from "./settlement-contract.js";
import {
  createProposalSettlementReview,
  createProposalVerificationBoundary,
  createProposalVerificationPlan,
  normalizeProposalVerificationBoundary,
  normalizeProposalVerificationProfile,
  proposalVerificationProfileBindingHash,
  proposalVerificationResultFromBoundary,
  type ProposalCleanVerificationExecutor,
  type ProposalProcessAbsenceProbeResult,
  type ProposalSettlementReview,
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
    state: ProposalSettlementState;
    verification: ProposalVerificationResult;
    final: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
      path: string;
      workspacePath?: string;
      workspaceCwd?: string;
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
  review: ProposalSettlementReview;
  state: ProposalSettlementState;
  replayedVerification: boolean;
}

/**
 * Verification coordinator. It receives an exact F path but has no P path parameter.
 * Verification commits complete host-owned settlement evidence. Settlement is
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
      workspaceCwd?: string;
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
    const selection = state.selection!;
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
      if (state.status !== "projecting") {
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

    if (
      verification.outcome === "passed"
      && !["projecting", "physical-ready"].includes(state.status)
    ) {
      throw new WorkflowProposalDatabaseStateError(
        "Reviewed selection is no longer current verification authority",
      );
    }
    if (verification.outcome === "passed" && state.status === "projecting") {
      state = await this.completePhysicalEvidence({
        state,
        verification,
        final: exactFinal,
        evidenceDirectory: input.evidenceDirectory,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    }
    const review = createProposalSettlementReview(state);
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

  private async executeOrRecover(input: {
    state: ProposalSettlementState;
    final: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
      path: string;
      workspacePath?: string;
      workspaceCwd?: string;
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
        cwd: input.final.workspaceCwd
          ?? input.final.workspacePath
          ?? input.final.path,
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
    state: ProposalSettlementState;
    verification: ProposalVerificationResult;
    final: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
      path: string;
    };
    evidenceDirectory: string;
    signal?: AbortSignal;
  }): Promise<ProposalSettlementState> {
    let state = input.state;
    const selection = state.selection!;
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
    if (state.status === "projecting") {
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
    state: ProposalSettlementState,
    input: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
      path: string;
      workspacePath?: string;
      workspaceCwd?: string;
    },
  ): {
    binding: ProposalPhysicalObjectBinding;
    receipt: ProposalPhysicalObjectReceipt;
    path: string;
    workspacePath?: string;
    workspaceCwd?: string;
  } {
    const binding = normalizeProposalPhysicalObjectBinding(input.binding);
    const receipt = normalizeProposalPhysicalObjectReceipt(
      input.receipt,
      binding,
    );
    const selection = state.selection;
    const objects = state.selectionObjects ?? undefined;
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
      ...(input.workspaceCwd
        ? { workspaceCwd: path.resolve(input.workspaceCwd) }
        : {}),
    };
  }

  private apply<K extends ProposalSettlementCommandKind>(
    state: ProposalSettlementState,
    kind: K,
    payload: ProposalSettlementCommandPayloads[K],
    issuedAt: string,
    evidenceHash: string,
  ): ProposalSettlementState {
    const commandHash = stableHash({
      format: "pi-workflow-proposal-verification-command-identity",
      transitionId: state.reservation.transitionId,
      selectionId: state.selection?.selectionId ?? null,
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

  private applyCommand<K extends ProposalSettlementCommandKind>(input: {
    state: ProposalSettlementState;
    commandId: string;
    attemptId?: string;
    kind: K;
    payload: ProposalSettlementCommandPayloads[K];
    issuedAt: string;
    evidenceHash: string;
  }) {
    const attemptId = input.attemptId ?? proposalCommandAttemptId(
      input.commandId,
      input.evidenceHash,
    );
    const application = this.database.applyProposalSettlementCommand({
      attempt: createProposalSettlementAttempt({
        attemptId,
        command: createProposalSettlementCommand({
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

  private requiredState(transitionId: string): ProposalSettlementState {
    const state = this.database.readProposalSettlement(transitionId);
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

function proposalCommandAttemptId(
  commandId: string,
  evidenceHash: string,
): string {
  const hash = stableHash({
    format: "pi-workflow-proposal-settlement-command-attempt",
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
  review: ProposalSettlementReview,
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
        "Retained settlement review changed",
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
