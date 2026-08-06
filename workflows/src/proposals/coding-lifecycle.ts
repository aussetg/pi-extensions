import type {
  WorkflowProposalDatabase,
} from "../persistence/run-database.js";
import { stableHash } from "../utils/hashes.js";
import type {
  WorkflowProposalBtrfsObject,
} from "../workspaces/btrfs-object-store.js";
import type {
  AgentWorkspaceHandle,
} from "../agents/executor.js";
import {
  createProposalCommandAttempt,
  createProposalTransitionCommand,
  createProposalTransitionReservation,
  newProposalTransitionId,
  type ProposalCommandKind,
  type ProposalCommandPayloads,
} from "./handoff-contract.js";
import type {
  ProposalObservedInventory,
  ProposalProtectedSet,
  ProposalTransitionState,
} from "./handoff-types.js";
import {
  WorkflowProposalCuration,
} from "./curation.js";
import type {
  WorkflowProposalProjectContext,
} from "./project-service.js";
import type {
  ProposalReceiverVerificationReview,
} from "./verification.js";

export interface ProposalCodingCaptureResult {
  proposal: WorkflowProposalBtrfsObject;
  semanticRoot?: string;
}

export interface ProposalCodingInventoryResult {
  inventory: ProposalObservedInventory;
  protectedSet: ProposalProtectedSet;
}

export interface ProposalCodingReviewedResult {
  review: ProposalReceiverVerificationReview;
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

export interface ProposalCodingProducerRuntime {
  workspace: Extract<AgentWorkspaceHandle, { mode: "read-write" }>;
}

/**
 * Physical proposal boundaries. This interface keeps restart ordering
 * testable without weakening any physical service contract.
 */
export interface ProposalCodingPhysicalBoundary {
  prepareMutation(input: {
    state: ProposalTransitionState;
    signal: AbortSignal;
  }): Promise<void>;
  prepareProducer(input: {
    state: ProposalTransitionState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<ProposalCodingProducerRuntime>;
  capture(input: {
    state: ProposalTransitionState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<ProposalCodingCaptureResult>;
  inventory(input: {
    state: ProposalTransitionState;
    proposal: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<ProposalCodingInventoryResult>;
  proposalRoot?(input: {
    state: ProposalTransitionState;
    proposal: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<string>;
  recoverWorkspaceGraph?(input: {
    state: ProposalTransitionState;
    writable: WorkflowProposalBtrfsObject;
    signal: AbortSignal;
  }): Promise<void>;
  projectAndVerify(input: {
    state: ProposalTransitionState;
    signal: AbortSignal;
  }): Promise<ProposalCodingReviewedResult>;
  recordDisposition(input: {
    state: ProposalTransitionState;
    review: ProposalReceiverVerificationReview;
    toolCallId: string;
    disposition: "acknowledge" | "reject" | "revise";
    summary: string;
    signal: AbortSignal;
  }): Promise<ProposalTransitionState>;
  settleAndApply(input: {
    state: ProposalTransitionState;
    signal: AbortSignal;
  }): Promise<ProposalCodingApplicationResult>;
  close?(): Promise<void>;
}

export interface WorkflowProposalCodingLifecycleOptions {
  runId: string;
  objective: string;
  project: WorkflowProposalProjectContext;
  physical: ProposalCodingPhysicalBoundary;
  now?: () => Date;
}

/**
 * One proposal-native coding session.
 *
 * The runtime captures the final workspace, applies one fixed curation
 * policy, verifies exact projection evidence, and settles before semantic
 * workflow completion. Every stage first consults durable proposal state.
 */
export class WorkflowProposalCodingLifecycle {
  readonly producerSessionId: string;
  readonly receiverSessionId: string;
  readonly producerTaskId: string;
  private readonly now: () => Date;
  private transitionId?: string;
  private writable?: WorkflowProposalBtrfsObject;
  private proposal?: WorkflowProposalBtrfsObject;
  private proposalSemanticRoot?: string;
  private producerRuntime?: ProposalCodingProducerRuntime;

  constructor(readonly options: WorkflowProposalCodingLifecycleOptions) {
    if (!/^flow_[a-f0-9]{32}$/u.test(options.runId)) {
      throw new TypeError("Proposal coding run id is invalid");
    }
    this.now = options.now ?? (() => new Date());
    const identity = stableHash({
      format: "pi-workflow-proposal-coding-roles",
      runId: options.runId,
      projectId: options.project.projectId,
      objective: options.objective,
    });
    this.producerTaskId = `task:${options.runId}`;
    this.producerSessionId = `session:producer:${identity.slice(7, 39)}`;
    this.receiverSessionId = `session:receiver:${identity.slice(39, 71)}`;
  }

  async initialize(signal: AbortSignal): Promise<ProposalTransitionState> {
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
      const reservation = createProposalTransitionReservation({
        transitionId: newProposalTransitionId(),
        projectId: this.options.project.projectId,
        source: {
          role: "Q",
          objectId: lineage.acceptedObjectId,
          receiptHash: lineage.acceptedObjectReceiptHash,
          authorityHash: lineage.acceptedAuthorityHash,
          acceptedLineageHash: lineage.lineageHash,
          readOnly: true,
        },
        producerTaskId: this.producerTaskId,
        producerSessionId: this.producerSessionId,
        reservedAt: this.timestamp(),
      });
      state = this.options.project.database.reserveProposalTransition(
        reservation,
      );
    } else if (
      state.reservation.producerTaskId !== this.producerTaskId
      || state.reservation.producerSessionId !== this.producerSessionId
    ) {
      throw new Error(
        `Project mutation epoch ${state.reservation.transitionId} belongs to another run`,
      );
    }
    if (!state) throw new Error("Proposal mutation reservation failed");
    this.transitionId = state.reservation.transitionId;
    if (state.status === "accepted" || state.status === "rejected") {
      return state;
    }
    await this.options.physical.prepareMutation({ state, signal });

    const writableObjectId = state.reservation.writableObject.objectId;
    const writableReceipt = state.objectReceipts.find(entry =>
      entry.objectId === writableObjectId);
    if (!writableReceipt) {
      this.writable = await this.options.project.storage.objects
        .createSnapshot({
          binding: state.reservation.writableObject,
          source: this.options.project.accepted,
          createdAt: this.timestamp(),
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

  async prepareProducer(
    signal: AbortSignal,
  ): Promise<ProposalCodingProducerRuntime> {
    const state = await this.initialize(signal);
    if (!this.producerRuntime) {
      this.producerRuntime = await this.options.physical.prepareProducer({
        state,
        writable: this.writable!,
        signal,
      });
      if (
        this.producerRuntime.workspace.workspace.objectId
          !== state.reservation.writableObject.objectId
      ) {
        throw new Error("Prepared producer changed writable authority");
      }
    }
    return this.producerRuntime;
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
   * receiver merely to transport it.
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
    const curation = this.curation(state);
    const binding = curation.createReceiverBinding(
      state.reservation.transitionId,
      this.receiverSessionId,
    );
    const protectedIds = new Set(
      state.protectedSet!.entries.map(entry => entry.changeId),
    );
    const actorTurnId = `turn:${this.options.runId}:automatic-settlement`;
    for (const entry of state.inventory!.entries) {
      if (protectedIds.has(entry.changeId)) continue;
      await curation.executeTool({
        binding,
        actorTurnId,
        toolCallId: `automatic-promote:${entry.changeId}`,
        toolName: "changes.promote",
        params: {
          path: entry.path,
          scope: "exact",
          reason:
            "Selected by the fixed automatic filesystem settlement policy.",
        },
        signal,
      });
    }
    curation.finalizeSelection({
      binding,
      actorTurnId,
      toolCallId: `automatic-finalize:${this.options.runId}`,
    });
    const reviewed = await this.options.physical.projectAndVerify({
      state: this.state(),
      signal,
    });
    if (!reviewed.review.allowedDispositions.includes("acknowledge")) {
      throw new Error(
        "Automatic settlement verification did not permit acknowledgement",
      );
    }
    state = await this.options.physical.recordDisposition({
      state: this.state(),
      review: reviewed.review,
      toolCallId: `automatic-acknowledge:${this.options.runId}`,
      disposition: "acknowledge",
      summary:
        "Automatically acknowledged exact clean verification evidence.",
      signal,
    });
    return await this.options.physical.settleAndApply({
      state,
      signal,
    });
  }

  state(): ProposalTransitionState {
    if (!this.transitionId) {
      throw new Error("Proposal coding lifecycle is not initialized");
    }
    const state = this.options.project.database.readProposalTransition(
      this.transitionId,
    );
    if (!state) throw new Error("Proposal coding transition disappeared");
    return state;
  }

  private async captureAndInventory(
    signal: AbortSignal,
  ): Promise<ProposalTransitionState> {
    let state = this.state();
    await this.options.physical.recoverWorkspaceGraph?.({
      state,
      writable: this.writable!,
      signal,
    });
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
        throw new Error("Producer capture returned another immutable P");
      }
      this.proposal = captured.proposal;
      this.proposalSemanticRoot = captured.semanticRoot;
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
    this.proposalSemanticRoot = await this.options.physical.proposalRoot?.({
      state,
      proposal: this.proposal,
      signal,
    }) ?? this.proposalSemanticRoot;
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
      throw new Error("Producer capture lost host inventory");
    }
    return state;
  }

  private async ensureInventory(
    signal: AbortSignal,
  ): Promise<ProposalTransitionState> {
    const state = await this.initialize(signal);
    if (state.inventory && state.protectedSet) return state;
    return await this.captureAndInventory(signal);
  }

  private currentOpenTransition(): ProposalTransitionState | undefined {
    const transitions = this.options.project.database.listProposalTransitions({
      projectId: this.options.project.projectId,
      limit: 1_024,
    });
    const matching = transitions.filter(state =>
      state.reservation.producerTaskId === this.producerTaskId);
    if (matching.length > 1) {
      throw new Error("Workflow run has multiple proposal transitions");
    }
    if (matching[0]) return matching[0];
    const open = transitions.filter(state => [
      "preparing",
      "proposal-ready",
      "curating",
      "physical-ready",
    ].includes(state.status));
    if (open.length > 1) {
      throw new Error("Project has multiple open mutation epochs");
    }
    return open[0];
  }

  private curation(state: ProposalTransitionState): WorkflowProposalCuration {
    return new WorkflowProposalCuration(
      this.options.project.database,
      {
        source: {
          objectId: state.reservation.source.objectId,
          rootPath: this.options.project.storage.objects.objectPath(
            state.reservation.source.objectId,
          ),
          validate: async signal => {
            signal?.throwIfAborted();
          },
        },
        proposal: {
          objectId: state.reservation.proposalObject.objectId,
          rootPath: this.proposalSemanticRoot
            ?? this.options.project.storage.objects.objectPath(
              state.reservation.proposalObject.objectId,
            ),
          validate: async signal => {
            signal?.throwIfAborted();
          },
        },
      },
      this.now,
    );
  }

  private apply<K extends ProposalCommandKind>(
    state: ProposalTransitionState,
    kind: K,
    payload: ProposalCommandPayloads[K],
    evidenceHash: string,
    inventoryArtifacts?: ReturnType<
      WorkflowProposalDatabase["stageProposalInventoryArtifacts"]
    >,
  ): ProposalTransitionState {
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
    const application = this.options.project.database.applyProposalCommand({
      attempt: createProposalCommandAttempt({
        attemptId,
        command: createProposalTransitionCommand({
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
  binding: ProposalTransitionState["reservation"]["writableObject"],
  receipt: ProposalTransitionState["objectReceipts"][number],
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
