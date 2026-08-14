import fs from "node:fs";
import path from "node:path";
import {
  WorkflowProposalDatabase,
  WorkflowProposalDatabaseStateError,
} from "../persistence/run-database.js";
import {
  createProposalSettlementAttempt,
  createProposalSettlementCommand,
  normalizeProposalPhysicalObjectReceipt,
  type ProposalSettlementCommandKind,
  type ProposalSettlementCommandPayloads,
  type ProposalPhysicalObjectBinding,
  type ProposalPhysicalObjectReceipt,
  type ProposalPublicationManifest,
  type ProposalPublicationReceipt,
  type ProposalSettlementState,
} from "./settlement-contract.js";
import {
  WorkflowProposalBtrfsObjectStore,
  type WorkflowProposalBtrfsObject,
  type WorkflowProposalBtrfsSourceObject,
} from "../workspaces/btrfs-object-store.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  createProposalProjectionPlan,
  inspectProposalProjection,
  mintPublicationAttemptId,
  projectionObjectView,
  projectionSourceView,
  publicationReceiptFromExecution,
  type ProposalFinalInspectionEvidence,
  type ProposalProjectionInspector,
  type ProposalProjectionPlan,
  type ProposalPublisher,
  type ProposalPublisherBoundaryEvidence,
} from "./projection.js";

export interface WorkflowProposalProjectionResult {
  transitionId: string;
  selectionId: string;
  publicationAttemptId: string;
  manifest: ProposalPublicationManifest;
  plan: ProposalProjectionPlan;
  curated: WorkflowProposalBtrfsObject;
  publicationReceipt: ProposalPublicationReceipt;
  final: WorkflowProposalBtrfsObject;
  finalInspection: ProposalSettlementState["finalInspections"][number];
  finalInspectionEvidence: ProposalFinalInspectionEvidence;
  boundaryEvidence: ProposalPublisherBoundaryEvidence;
  state: ProposalSettlementState;
}

/**
 * Physical projection coordinator.
 *
 * It deliberately stops after final inspection. Verification,
 * physical readiness, settlement, and live apply belong to
 * later lifecycle steps.
 */
export class WorkflowProposalProjectionService {
  constructor(
    readonly database: WorkflowProposalDatabase,
    readonly objects: WorkflowProposalBtrfsObjectStore,
    readonly publisher: ProposalPublisher,
    readonly inspector: ProposalProjectionInspector,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async project(input: {
    transitionId: string;
    source: WorkflowProposalBtrfsSourceObject & { path: string };
    projectRelative?: string;
    proposal: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
      path: string;
    };
    evidenceDirectory: string;
    publicationAttemptId?: string;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalProjectionResult> {
    input.signal?.throwIfAborted();
    await assertPrivateEvidenceDirectory(input.evidenceDirectory);
    let state = this.requiredState(input.transitionId);
    if (
      state.status !== "projecting"
      || !state.inventory
      || !state.protectedSet
    ) {
      throw new WorkflowProposalDatabaseStateError(
        "Projection requires a projecting proposal with complete O/H",
      );
    }
    const selection = state.selection;
    const selectionObjects = state.selectionObjects ?? undefined;
    if (!selection || !selectionObjects) {
      throw new WorkflowProposalDatabaseStateError(
        "Projection requires one current exact selection",
      );
    }
    if (
      state.publicationManifests.some(
        entry => entry.selectionId === selection.selectionId,
      )
      || state.finalInspections.some(
        entry => entry.selectionId === selection.selectionId,
      )
    ) {
      throw new WorkflowProposalDatabaseStateError(
        "Current selection already has projection evidence",
      );
    }
    const proposalReceipt = normalizeProposalPhysicalObjectReceipt(
      input.proposal.receipt,
      input.proposal.binding,
    );
    const storedProposal = state.objectReceipts.find(
      entry => entry.objectId === proposalReceipt.objectId,
    );
    if (
      input.source.objectId !== state.reservation.source.objectId
      || input.source.role !== "Q"
      || !input.source.readOnly
      || input.source.receiptHash !== state.reservation.source.receiptHash
      || input.source.authorityHash
        !== state.reservation.source.authorityHash
      || input.proposal.binding.objectId
        !== state.reservation.proposalObject.objectId
      || input.proposal.binding.role !== "P"
      || !storedProposal
      || stableJson(storedProposal) !== stableJson(proposalReceipt)
    ) {
      throw new WorkflowProposalDatabaseStateError(
        "Projection physical inputs changed exact Q/P authority",
      );
    }

    const createdAt = this.timestamp();
    const { manifest, plan, planBytes } = createProposalProjectionPlan({
      selection,
      inventory: state.inventory,
      protectedSet: state.protectedSet,
      curatedObject: selectionObjects.curatedObject,
      finalObject: selectionObjects.finalObject,
      sourceObjectId: state.reservation.source.objectId,
      createdAt,
    });
    const publicationAttemptId = input.publicationAttemptId
      ?? mintPublicationAttemptId({
        transitionId: state.reservation.transitionId,
        selectionId: selection.selectionId,
        planHash: plan.planHash,
        at: createdAt,
      });
    const attemptDirectory = path.join(
      input.evidenceDirectory,
      publicationAttemptId,
    );
    await createPrivateDirectory(attemptDirectory);
    await writeExactFile(
      path.join(attemptDirectory, "plan.wire"),
      planBytes,
      0o400,
    );
    await writeExactFile(
      path.join(attemptDirectory, "plan.json"),
      Buffer.from(`${stableJson(plan)}\n`, "utf8"),
      0o400,
    );

    const curated = await this.objects.createSnapshot({
      binding: selectionObjects.curatedObject,
      source: input.source,
      createdAt,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    state = this.apply(
      state,
      "record-object",
      { receipt: curated.receipt },
      createdAt,
      curated.receipt.receiptHash,
    );

    const execution = await this.publisher.publish({
      plan,
      planBytes,
      publicationAttemptId,
      proposal: input.proposal,
      curated,
      evidenceDirectory: attemptDirectory,
      completedAt: this.timestamp(),
      projectRelative: input.projectRelative ?? ".",
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const publicationReceipt = publicationReceiptFromExecution({
      publicationAttemptId,
      manifest,
      plan,
      curated,
      execution,
      completedAt: execution.boundaryEvidence.checkedAt,
    });
    state = this.apply(
      state,
      "record-publication",
      { manifest, receipt: publicationReceipt },
      publicationReceipt.completedAt,
      publicationReceipt.receiptHash,
    );

    const final = await this.objects.createSnapshot({
      binding: selectionObjects.finalObject,
      source: curated,
      createdAt: this.timestamp(),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    state = this.apply(
      state,
      "record-object",
      { receipt: final.receipt },
      final.receipt.createdAt,
      final.receipt.receiptHash,
    );

    const inspectionResult = await inspectProposalProjection({
      inspector: this.inspector,
      plan,
      inventory: state.inventory!,
      publicationReceipt,
      boundaryEvidence: execution.boundaryEvidence,
      source: projectionSourceView(
        input.source,
        input.projectRelative,
      ),
      proposal: {
        objectId: input.proposal.binding.objectId,
        path: input.proposal.path,
        projectRelative: input.projectRelative ?? ".",
        receipt: {
          authority: input.proposal.receipt.authority,
          receiptHash: input.proposal.receipt.receiptHash,
          authorityHash: input.proposal.receipt.authorityHash,
          readOnly: input.proposal.receipt.readOnly,
        },
      },
      curated: projectionObjectView(
        curated,
        input.projectRelative,
      ),
      final: projectionObjectView(final, input.projectRelative),
      evidencePath: path.join(attemptDirectory, "final-inspection.json"),
      inspectedAt: this.timestamp(),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    state = this.apply(
      state,
      "record-final-inspection",
      { inspection: inspectionResult.inspection },
      inspectionResult.inspection.inspectedAt,
      inspectionResult.inspection.inspectionHash,
    );
    return {
      transitionId: state.reservation.transitionId,
      selectionId: selection.selectionId,
      publicationAttemptId,
      manifest,
      plan,
      curated,
      publicationReceipt,
      final,
      finalInspection: inspectionResult.inspection,
      finalInspectionEvidence: inspectionResult.evidence,
      boundaryEvidence: execution.boundaryEvidence,
      state,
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
      format: "pi-workflow-projection-command-identity",
      transitionId: state.reservation.transitionId,
      selectionId: state.selection?.selectionId ?? null,
      kind,
      evidenceHash,
    });
    const commandId = `command_${commandHash.slice(7, 39)}`;
    const attemptHash = stableHash({
      format: "pi-workflow-projection-command-attempt-identity",
      commandId,
      evidenceHash,
    });
    const application = this.database.applyProposalSettlementCommand({
      attempt: createProposalSettlementAttempt({
        attemptId: `attempt_${attemptHash.slice(7, 39)}`,
        command: createProposalSettlementCommand({
          commandId,
          transitionId: state.reservation.transitionId,
          expectedRevision: state.revision,
          kind,
          payload,
          issuedAt,
        }),
        attemptedAt: issuedAt,
      }),
    });
    if (application.attempt.outcome !== "applied") {
      throw new WorkflowProposalDatabaseStateError(
        `Projection ${kind} was rejected: ${
          application.attempt.failureClass ?? application.attempt.outcome
        }`,
      );
    }
    return application.state;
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

async function assertPrivateEvidenceDirectory(directoryInput: string): Promise<void> {
  const directory = path.resolve(directoryInput);
  const [status, real] = await Promise.all([
    fs.promises.lstat(directory),
    fs.promises.realpath(directory),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== directory
    || status.uid !== 1_000
    || status.gid !== 1_000
    || (status.mode & 0o777) !== 0o700
  ) {
    throw new WorkflowProposalDatabaseStateError(
      "Projection evidence directory is not private",
    );
  }
}

async function createPrivateDirectory(directory: string): Promise<void> {
  await fs.promises.mkdir(directory, { mode: 0o700 });
  await fs.promises.chown(directory, 1_000, 1_000);
  await fs.promises.chmod(directory, 0o700);
  await assertPrivateEvidenceDirectory(directory);
  const parent = await fs.promises.open(path.dirname(directory), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

async function writeExactFile(
  target: string,
  bytes: Buffer,
  finalMode: number,
): Promise<void> {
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
    await handle.chown(1_000, 1_000);
    await handle.chmod(finalMode);
    await handle.sync();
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
