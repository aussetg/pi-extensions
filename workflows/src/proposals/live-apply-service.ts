import type {
  WorkflowProposalDatabase,
} from "../persistence/run-database.js";
import type {
  ProposalPathState,
  ProposalPublicationManifestEntry,
  ProposalSettlementState,
} from "./settlement-types.js";
import {
  PROPOSAL_LIVE_APPLY_POLICY_HASH,
  type ProposalLiveApplyConflict,
  type WorkflowProposalLiveApplicationRecord,
} from "./live-apply.js";
import { stableHash } from "../utils/hashes.js";
import type {
  WorkflowProposalBtrfsObjectStore,
} from "../workspaces/btrfs-object-store.js";
import { withWorkflowApplyLock } from "../workspaces/apply-lock.js";

export interface ProposalLiveApplyBackend {
  inspectLive(path: string, signal: AbortSignal): Promise<ProposalPathState>;
  inspectFinal(path: string, signal: AbortSignal): Promise<ProposalPathState>;
  publish(
    entry: ProposalPublicationManifestEntry,
    before: ProposalPathState,
    final: ProposalPathState,
    signal: AbortSignal,
  ): Promise<ProposalPathState>;
}

export interface ProposalLiveApplyServiceOptions {
  database: WorkflowProposalDatabase;
  objects: WorkflowProposalBtrfsObjectStore;
  projectRoot: string;
  backend: ProposalLiveApplyBackend;
  now?: () => Date;
  withLock?: typeof withWorkflowApplyLock;
}

/**
 * Publish an already accepted F to the current host tree.
 *
 * This operation does not alter accepted lineage. It first classifies every
 * selected live path as exact Q, exact F, or a third state. A third state is
 * never overwritten and becomes a durable conflict. Interrupted publication
 * is replayable because each path accepts only its exact Q/F states.
 */
export class ProposalLiveApplyService {
  private readonly now: () => Date;
  private readonly withLock: typeof withWorkflowApplyLock;

  constructor(private readonly options: ProposalLiveApplyServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.withLock = options.withLock ?? withWorkflowApplyLock;
  }

  async apply(
    transitionId: string,
    signal: AbortSignal,
  ): Promise<WorkflowProposalLiveApplicationRecord> {
    signal.throwIfAborted();
    return this.withLock(
      this.options.projectRoot,
      signal,
      async () => this.applyLocked(transitionId, signal),
    );
  }

  private async applyLocked(
    transitionId: string,
    signal: AbortSignal,
  ): Promise<WorkflowProposalLiveApplicationRecord> {
    const state = this.options.database.readProposalSettlement(transitionId);
    const authority = acceptedAuthority(
      this.options.database,
      state,
      transitionId,
    );
    await this.options.objects.validateObject({
      binding: authority.finalBinding,
      receipt: authority.finalReceipt,
    }, signal);
    let application = this.options.database.ensureProposalLiveApplication({
      transitionId,
      acceptedLineageHash: authority.acceptedLineageHash,
      finalObjectId: authority.finalBinding.objectId,
      finalObjectReceiptHash: authority.finalReceipt.receiptHash,
      selectionId: authority.manifest.selectionId,
      manifestHash: authority.manifest.manifestHash,
      changedPaths: authority.manifest.entries.map(entry => entry.path),
      createdAt: this.now().toISOString(),
    });
    if (application.status === "applied") return application;

    const inventoryByChange = new Map(
      state!.inventory!.entries.map(entry => [entry.changeId, entry]),
    );
    const states = new Map<string, {
      entry: ProposalPublicationManifestEntry;
      before: ProposalPathState;
      final: ProposalPathState;
      live: ProposalPathState;
    }>();
    const conflicts: Array<Omit<ProposalLiveApplyConflict, "conflictHash">> = [];
    const appliedPaths: string[] = [];
    for (const entry of authority.manifest.entries) {
      signal.throwIfAborted();
      const observed = inventoryByChange.get(entry.changeId);
      if (
        !observed
        || observed.path !== entry.path
        || observed.before.stateHash !== entry.beforeStateHash
        || observed.after.stateHash !== entry.proposalStateHash
      ) {
        throw new ProposalLiveApplyAuthorityError(
          `Manifest path ${entry.path} lost inventory authority`,
        );
      }
      const [final, live] = await Promise.all([
        this.options.backend.inspectFinal(entry.path, signal),
        this.options.backend.inspectLive(entry.path, signal),
      ]);
      if (final.stateHash !== observed.after.stateHash) {
        throw new ProposalLiveApplyAuthorityError(
          `Immutable F path ${entry.path} changed selected state`,
        );
      }
      states.set(entry.path, {
        entry,
        before: observed.before,
        final,
        live,
      });
      if (live.stateHash === final.stateHash) {
        appliedPaths.push(entry.path);
      } else if (live.stateHash !== observed.before.stateHash) {
        conflicts.push(conflict(entry.path, observed.before, live, final));
      }
    }
    if (conflicts.length > 0) {
      return this.settleConflict(
        application,
        appliedPaths,
        conflicts,
        signal,
      );
    }
    if (application.status === "conflicted") {
      application = this.options.database.resumeProposalLiveApplication({
        transitionId,
        expectedRecordHash: application.recordHash,
        updatedAt: this.now().toISOString(),
      });
    }

    for (const current of publicationOrder([...states.values()])) {
      signal.throwIfAborted();
      const live = await this.options.backend.inspectLive(
        current.entry.path,
        signal,
      );
      if (
        live.stateHash !== current.final.stateHash
        && live.stateHash !== current.before.stateHash
      ) {
        return this.settleConflict(
          application,
          appliedPaths,
          [conflict(
            current.entry.path,
            current.before,
            live,
            current.final,
          )],
          signal,
        );
      }
      const result = await this.options.backend.publish(
        current.entry,
        current.before,
        current.final,
        signal,
      );
      if (result.stateHash !== current.final.stateHash) {
        if (result.stateHash !== current.before.stateHash) {
          return this.settleConflict(
            application,
            appliedPaths,
            [conflict(
              current.entry.path,
              current.before,
              result,
              current.final,
            )],
            signal,
          );
        }
        throw new ProposalLiveApplyAuthorityError(
          `Live publication did not advance ${current.entry.path}`,
        );
      }
      if (!appliedPaths.includes(current.entry.path)) {
        appliedPaths.push(current.entry.path);
      }
    }

    const canonicalApplied = [...appliedPaths].sort(compareUtf8);
    for (const entry of authority.manifest.entries) {
      const final = states.get(entry.path)!.final;
      const live = await this.options.backend.inspectLive(entry.path, signal);
      if (live.stateHash !== final.stateHash) {
        return this.settleConflict(
          application,
          canonicalApplied.filter(path => path !== entry.path),
          [conflict(
            entry.path,
            states.get(entry.path)!.before,
            live,
            final,
          )],
          signal,
        );
      }
    }
    const completedAt = this.now().toISOString();
    const receiptHash = stableHash({
      format: "pi-workflow-proposal-live-apply-receipt",
      formatVersion: 1,
      applicationId: application.applicationId,
      acceptedLineageHash: application.acceptedLineageHash,
      manifestHash: application.manifestHash,
      paths: application.changedPaths,
      policyHash: PROPOSAL_LIVE_APPLY_POLICY_HASH,
      completedAt,
    });
    return this.options.database.settleProposalLiveApplication({
      transitionId,
      expectedRecordHash: application.recordHash,
      status: "applied",
      appliedPaths: application.changedPaths,
      receiptHash,
      updatedAt: completedAt,
    });
  }

  private settleConflict(
    application: WorkflowProposalLiveApplicationRecord,
    appliedPaths: string[],
    conflicts: Array<Omit<ProposalLiveApplyConflict, "conflictHash">>,
    signal: AbortSignal,
  ): WorkflowProposalLiveApplicationRecord {
    signal.throwIfAborted();
    const updatedAt = this.now().toISOString();
    const canonical = [...conflicts].sort((left, right) =>
      compareUtf8(left.path, right.path));
    const receiptHash = stableHash({
      format: "pi-workflow-proposal-live-apply-conflict-receipt",
      formatVersion: 1,
      applicationId: application.applicationId,
      acceptedLineageHash: application.acceptedLineageHash,
      manifestHash: application.manifestHash,
      conflicts: canonical,
      policyHash: PROPOSAL_LIVE_APPLY_POLICY_HASH,
      recordedAt: updatedAt,
    });
    return this.options.database.settleProposalLiveApplication({
      transitionId: application.transitionId,
      expectedRecordHash: application.recordHash,
      status: "conflicted",
      appliedPaths,
      conflicts: canonical,
      receiptHash,
      updatedAt,
    });
  }
}

export class ProposalLiveApplyAuthorityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalLiveApplyAuthorityError";
  }
}

function acceptedAuthority(
  database: WorkflowProposalDatabase,
  state: ProposalSettlementState | undefined,
  transitionId: string,
) {
  if (
    !state
    || state.status !== "accepted"
    || !state.inventory
    || !state.settlement
  ) {
    throw new ProposalLiveApplyAuthorityError(
      `Transition ${transitionId} is not accepted`,
    );
  }
  const accepted = database.readAcceptedLineage(state.reservation.projectId);
  const selection = state.selection;
  const manifest = selection
    ? state.publicationManifests.find(entry =>
        entry.selectionId === selection.selectionId)
    : undefined;
  const objectBindings = state.selectionObjects;
  const finalBinding = objectBindings
    && objectBindings.selectionId === selection?.selectionId
    ? objectBindings.finalObject
    : undefined;
  const finalReceipt = state.objectReceipts.find(receipt =>
    receipt.objectId === state.settlement!.acceptedObjectId);
  if (
    !accepted
    || accepted.sourceTransitionId !== transitionId
    || accepted.acceptedObjectId !== state.settlement.acceptedObjectId
    || !selection
    || !manifest
    || !finalBinding
    || !finalReceipt
    || finalReceipt.role !== "F"
    || !finalReceipt.readOnly
    || finalReceipt.receiptHash !== accepted.acceptedObjectReceiptHash
  ) {
    throw new ProposalLiveApplyAuthorityError(
      "Accepted transition lacks exact current F authority",
    );
  }
  return {
    acceptedLineageHash: accepted.lineageHash,
    manifest,
    finalBinding,
    finalReceipt,
  };
}

function conflict(
  path: string,
  before: ProposalPathState,
  observed: ProposalPathState,
  final: ProposalPathState,
): Omit<ProposalLiveApplyConflict, "conflictHash"> {
  return {
    path,
    beforeStateHash: before.stateHash,
    observedStateHash: observed.stateHash,
    finalStateHash: final.stateHash,
  };
}

function publicationOrder<T extends {
  entry: ProposalPublicationManifestEntry;
  final: ProposalPathState;
}>(entries: T[]): T[] {
  return [...entries].sort((left, right) => {
    const leftDelete = left.entry.operation === "delete";
    const rightDelete = right.entry.operation === "delete";
    if (leftDelete !== rightDelete) return leftDelete ? 1 : -1;
    const depth = (value: T) => value.entry.path.split("/").length;
    const depthDifference = leftDelete
      ? depth(right) - depth(left)
      : depth(left) - depth(right);
    if (depthDifference !== 0) return depthDifference;
    return compareUtf8(left.entry.path, right.entry.path);
  });
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}
