import type {
  WorkflowProposalDatabase,
} from "../persistence/run-database.js";
import { stableHash } from "../utils/hashes.js";
import type {
  WorkflowProposalBtrfsSourceObject,
  WorkflowProposalBtrfsObject,
} from "../workspaces/btrfs-object-store.js";
import type {
  AgentWorkspaceHandle,
} from "../agents/executor.js";
import {
  createProposalSettlementAttempt,
  createProposalFailure,
  createProposalSettlementCommand,
  createProposalSettlementReservation,
  newProposalSettlementId,
  type ProposalSettlementCommandKind,
  type ProposalSettlementCommandPayloads,
} from "./settlement-contract.js";
import type {
  ProposalObservedInventory,
  ProposalProtectedSet,
  ProposalSettlementState,
} from "./settlement-types.js";
import type {
  WorkflowProposalProjectContext,
} from "./project-service.js";
import type {
  ProposalSettlementReview,
} from "./verification.js";

export interface ProposalCodingCaptureResult {
  proposal: WorkflowProposalBtrfsObject;
}

export interface ProposalCodingInventoryResult {
  inventory: ProposalObservedInventory;
  protectedSet: ProposalProtectedSet;
}

export interface ProposalCodingReviewedResult {
  review: ProposalSettlementReview;
}

export interface ProposalCodingApplicationResult {
  status: "applied" | "conflicted";
  changedPaths: string[];
  receiptHash: string;
  conflicts: Array<{
    path: string;
    beforeStateHash: string;
    observedStateHash: string;
    finalStateHash: string;
  }>;
}

export interface ProposalCodingWorkspaceRuntime {
  workspace: Extract<AgentWorkspaceHandle, { mode: "read-write" }>;
}

/**
 * Physical proposal boundaries. This interface keeps restart ordering
 * testable without weakening any physical service contract.
 */
export interface ProposalCodingPhysicalBoundary {
  prepareMutation(input: {
    state: ProposalSettlementState;
    signal: AbortSignal;
  }): Promise<void>;
  prepareWorkspace(input: {
    state: ProposalSettlementState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<ProposalCodingWorkspaceRuntime>;
  createWorkspace(input: {
    state: ProposalSettlementState;
    source: WorkflowProposalBtrfsSourceObject;
    signal: AbortSignal;
  }): Promise<WorkflowProposalBtrfsObject>;
  capture(input: {
    state: ProposalSettlementState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<ProposalCodingCaptureResult>;
  inventory(input: {
    state: ProposalSettlementState;
    proposal: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<ProposalCodingInventoryResult>;
  recoverWorkspaceGraph?(input: {
    state: ProposalSettlementState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<void>;
  projectAndVerify(input: {
    state: ProposalSettlementState;
    signal: AbortSignal;
  }): Promise<ProposalCodingReviewedResult>;
  settleAndApply(input: {
    state: ProposalSettlementState;
    signal: AbortSignal;
  }): Promise<ProposalCodingApplicationResult>;
  close?(): Promise<void>;
}

export interface WorkflowProposalCodingLifecycleOptions {
  runId: string;
  project: WorkflowProposalProjectContext;
  physical: ProposalCodingPhysicalBoundary;
  now?: () => Date;
}

/**
 * One proposal-native coding session.
 *
 * The runtime captures the final workspace, applies one fixed selection
 * policy, verifies exact projection evidence, and settles before semantic
 * workflow completion. Every stage first consults durable proposal state.
 */
export class WorkflowProposalCodingLifecycle {
  private readonly now: () => Date;
  private transitionId?: string;
  private writable?: WorkflowProposalBtrfsObject;
  private proposal?: WorkflowProposalBtrfsObject;
  private workspaceRuntime?: ProposalCodingWorkspaceRuntime;

  constructor(readonly options: WorkflowProposalCodingLifecycleOptions) {
    if (!/^flow_[a-f0-9]{32}$/u.test(options.runId)) {
      throw new TypeError("Proposal coding run id is invalid");
    }
    this.now = options.now ?? (() => new Date());
  }

  async initialize(signal: AbortSignal): Promise<ProposalSettlementState> {
    signal.throwIfAborted();
    let state = this.currentOpenTransition();
    if (!state) {
      const lineage = this.options.project.database.readAcceptedLineage(
        this.options.project.projectId,
      );
      if (
        !lineage
        || lineage.acceptedObjectId
          !== this.options.project.accepted.objectId
        || lineage.acceptedObjectReceiptHash
          !== this.options.project.accepted.receiptHash
        || lineage.acceptedAuthorityHash
          !== this.options.project.accepted.authorityHash
      ) {
        throw new Error("Proposal coding launch source is no longer accepted");
      }
      const reservation = createProposalSettlementReservation({
        transitionId: newProposalSettlementId(),
        projectId: this.options.project.projectId,
        source: {
          role: "Q",
          objectId: lineage.acceptedObjectId,
          receiptHash: lineage.acceptedObjectReceiptHash,
          authorityHash: lineage.acceptedAuthorityHash,
          acceptedLineageHash: lineage.lineageHash,
          readOnly: true,
        },
        runId: this.options.runId,
        reservedAt: this.timestamp(),
      });
      state = this.options.project.database.reserveProposalSettlement(
        reservation,
      );
    } else if (
      state.reservation.runId !== this.options.runId
    ) {
      throw new Error(
        `Project settlement ${state.reservation.transitionId} belongs to another run`,
      );
    }
    if (!state) throw new Error("Proposal settlement reservation failed");
    this.transitionId = state.reservation.transitionId;
    if (state.status === "accepted" || state.status === "rejected") {
      return state;
    }
    await this.options.physical.prepareMutation({ state, signal });

    const writableObjectId = state.reservation.writableObject.objectId;
    const writableReceipt = state.objectReceipts.find(entry =>
      entry.objectId === writableObjectId);
    if (!writableReceipt) {
      this.writable = await this.options.physical.createWorkspace({
        state,
        source: this.options.project.accepted,
        signal,
      });
      state = this.apply(
        state,
        "record-object",
        { receipt: this.writable.receipt },
        this.writable.receipt.receiptHash,
      );
    } else {
      this.writable = await objectFromReceipt(
        this.options.project,
        state.reservation.writableObject,
        writableReceipt,
        signal,
      );
    }
    return state;
  }

  async prepareWorkspace(
    signal: AbortSignal,
  ): Promise<ProposalCodingWorkspaceRuntime> {
    const state = await this.initialize(signal);
    if (!this.workspaceRuntime) {
      this.workspaceRuntime = await this.options.physical.prepareWorkspace({
        state,
        writable: this.writable!,
        signal,
      });
      if (
        this.workspaceRuntime.workspace.workspace.objectId
          !== state.reservation.writableObject.objectId
      ) {
        throw new Error("Prepared workspace changed writable authority");
      }
    }
    return this.workspaceRuntime;
  }

  async writableObject(
    signal: AbortSignal,
  ): Promise<WorkflowProposalBtrfsObject> {
    await this.initialize(signal);
    if (!this.writable) {
      throw new Error("Proposal lifecycle lacks writable W");
    }
    return this.writable;
  }

  /**
   * Fixed host-owned settlement policy. Filesystem evidence has already
   * crossed the agent boundary, so workflow source does not author a
   * semantic agent merely to transport it.
   */
  async settleAutomatically(
    signal: AbortSignal,
  ): Promise<ProposalCodingApplicationResult> {
    let state = await this.ensureInventory(signal);
    if (state.status === "accepted") {
      return await this.options.physical.settleAndApply({
        state,
        signal,
      });
    }
    if (state.status === "rejected") {
      throw new Error("Automatic settlement found a rejected proposal");
    }
    await this.options.physical.recoverWorkspaceGraph?.({
      state,
      writable: this.writable!,
      signal,
    });
    const reviewed = await this.options.physical.projectAndVerify({
      state,
      signal,
    });
    if (!reviewed.review.readyForSettlement) {
      throw new Error(
        "Automatic settlement verification did not produce admissible evidence",
      );
    }
    return await this.options.physical.settleAndApply({
      state: this.state(),
      signal,
    });
  }

  /** Close a read-only run's private W without projecting it into the project. */
  async discardAutomatically(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const state = this.state();
    if (state.status === "rejected") return;
    if (state.status === "accepted") {
      throw new Error("Read-only workflow already accepted a proposal");
    }
    const evidenceHash = stableHash({
      format: "pi-workflow-read-only-discard",
      runId: this.options.runId,
      transitionId: state.reservation.transitionId,
    });
    const commandHash = stableHash({
      format: "pi-workflow-proposal-coding-command",
      transitionId: state.reservation.transitionId,
      kind: "reject",
      evidenceHash,
    });
    const commandId = `command_${commandHash.slice(7, 39)}`;
    const attemptId = `attempt_${stableHash({
      format: "pi-workflow-proposal-coding-attempt",
      commandId,
      evidenceHash,
    }).slice(7, 39)}`;
    const occurredAt = this.timestamp();
    this.apply(
      state,
      "reject",
      {
        failure: createProposalFailure({
          transitionId: state.reservation.transitionId,
          attemptId,
          failureClass: "read-only-discard",
          retryable: false,
          summary: "Read-only workflow workspace was intentionally discarded",
          details: { runId: this.options.runId },
          occurredAt,
        }),
      },
      evidenceHash,
    );
  }

  state(): ProposalSettlementState {
    if (!this.transitionId) {
      throw new Error("Proposal coding lifecycle is not initialized");
    }
    const state = this.options.project.database.readProposalSettlement(
      this.transitionId,
    );
    if (!state) throw new Error("Proposal coding transition disappeared");
    return state;
  }

  private async captureAndInventory(
    signal: AbortSignal,
  ): Promise<ProposalSettlementState> {
    let state = this.state();
    await this.options.physical.recoverWorkspaceGraph?.({
      state,
      writable: this.writable!,
      signal,
    });
    // A checkpoint replacement invalidates every cached W view and physical
    // receipt. Capture resolves current W through the workspace graph.
    this.workspaceRuntime = undefined;
    const proposalReceipt = state.objectReceipts.find(entry =>
      entry.objectId === state.reservation.proposalObject.objectId);
    if (!proposalReceipt) {
      const captured = await this.options.physical.capture({
        state,
        writable: this.writable!,
        signal,
      });
      if (
        captured.proposal.binding.bindingHash
          !== state.reservation.proposalObject.bindingHash
        || !captured.proposal.readOnly
      ) {
        throw new Error("Proposal capture returned another immutable P");
      }
      this.proposal = captured.proposal;
      state = this.apply(
        state,
        "record-object",
        { receipt: captured.proposal.receipt },
        captured.proposal.receipt.receiptHash,
      );
    } else {
      this.proposal = await objectFromReceipt(
        this.options.project,
        state.reservation.proposalObject,
        proposalReceipt,
        signal,
      );
    }
    if (!state.inventory || !state.protectedSet) {
      const observed = await this.options.physical.inventory({
        state,
        proposal: this.proposal,
        signal,
      });
      const artifacts = this.options.project.database
        .stageProposalInventoryArtifacts({
          inventory: observed.inventory,
          protectedSet: observed.protectedSet,
          createdAt: this.timestamp(),
        });
      state = this.apply(
        state,
        "record-inventory",
        {
          inventory: observed.inventory,
          protectedSet: observed.protectedSet,
        },
        stableHash({
          inventory: observed.inventory.inventoryHash,
          protectedSet: observed.protectedSet.protectedSetHash,
        }),
        artifacts,
      );
    }
    const inventory = state.inventory;
    if (!inventory) {
      throw new Error("Proposal capture lost host inventory");
    }
    return state;
  }

  private async ensureInventory(
    signal: AbortSignal,
  ): Promise<ProposalSettlementState> {
    const state = await this.initialize(signal);
    if (state.inventory && state.protectedSet) return state;
    return await this.captureAndInventory(signal);
  }

  private currentOpenTransition(): ProposalSettlementState | undefined {
    const transitions = this.options.project.database.listProposalSettlements({
      projectId: this.options.project.projectId,
      limit: 1_024,
    });
    const matching = transitions.filter(state =>
      state.reservation.runId === this.options.runId);
    if (matching.length > 1) {
      throw new Error("Workflow run has multiple proposal transitions");
    }
    if (matching[0]) return matching[0];
    const open = transitions.filter(state => [
      "preparing",
      "proposal-ready",
      "projecting",
      "physical-ready",
    ].includes(state.status));
    if (open.length > 1) {
      throw new Error("Project has multiple open settlements");
    }
    return open[0];
  }

  private apply<K extends ProposalSettlementCommandKind>(
    state: ProposalSettlementState,
    kind: K,
    payload: ProposalSettlementCommandPayloads[K],
    evidenceHash: string,
    inventoryArtifacts?: ReturnType<
      WorkflowProposalDatabase["stageProposalInventoryArtifacts"]
    >,
  ): ProposalSettlementState {
    const issuedAt = this.timestamp();
    const commandHash = stableHash({
      format: "pi-workflow-proposal-coding-command",
      transitionId: state.reservation.transitionId,
      kind,
      evidenceHash,
    });
    const commandId = `command_${commandHash.slice(7, 39)}`;
    const attemptId = `attempt_${stableHash({
      format: "pi-workflow-proposal-coding-attempt",
      commandId,
      evidenceHash,
    }).slice(7, 39)}`;
    const application = this.options.project.database.applyProposalSettlementCommand({
      attempt: createProposalSettlementAttempt({
        attemptId,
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
      ...(inventoryArtifacts ? { inventoryArtifacts } : {}),
    });
    if (
      application.attempt.outcome !== "applied"
      && application.attempt.outcome !== "duplicate"
    ) {
      throw new Error(
        `Proposal coding ${kind} was rejected: ${
          application.attempt.failureClass
            ?? application.attempt.outcome
        }`,
      );
    }
    return application.state;
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

async function objectFromReceipt(
  project: WorkflowProposalProjectContext,
  binding: ProposalSettlementState["reservation"]["writableObject"],
  receipt: ProposalSettlementState["objectReceipts"][number],
  signal: AbortSignal,
): Promise<WorkflowProposalBtrfsObject> {
  const inspection = await project.storage.objects.validateObject({
    binding,
    receipt,
  }, signal);
  return {
    objectId: binding.objectId,
    role: binding.role as Exclude<typeof binding.role, "Q">,
    authority: receipt.authority,
    authorityHash: receipt.authorityHash,
    receiptHash: receipt.receiptHash,
    readOnly: receipt.readOnly,
    binding,
    receipt,
    inspection,
    snapshotIoctlErrno: 17,
    path: project.storage.objects.objectPath(binding.objectId),
  };
}
