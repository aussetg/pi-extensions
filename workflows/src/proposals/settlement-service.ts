import crypto from "node:crypto";
import {
  WorkflowProposalDatabase,
  WorkflowProposalDatabaseStateError,
} from "../persistence/run-database.js";
import type {
  WorkflowProposalDatabaseSnapshot,
  WorkflowProposalSettlementApplication,
  WorkflowProposalStartupObservation,
  WorkflowProposalStartupReconciliation,
} from "../persistence/run-database-types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  createProposalCommandAttempt,
  createProposalTransitionCommand,
} from "./handoff-contract.js";
import type { ProposalPublishedArtifacts } from "./projection.js";
import {
  normalizePublishedArtifactsForSettlement,
} from "./settlement.js";

export interface WorkflowProposalSettlementObserver {
  observe(input: {
    snapshot: WorkflowProposalDatabaseSnapshot;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalStartupObservation>;
}

export interface WorkflowProposalSettlementResult
extends WorkflowProposalSettlementApplication {
  replayed: boolean;
}

/**
 * The only production-facing settlement entry point.
 *
 * Physical inspection completes before SQLite starts. Immutable F and the
 * complete role-absence evidence make that bounded check stable while the
 * one immediate transaction binds all semantic evidence and accepted lineage.
 */
export class WorkflowProposalSettlementService {
  constructor(
    readonly database: WorkflowProposalDatabase,
    readonly observer: WorkflowProposalSettlementObserver,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async settle(input: {
    transitionId: string;
    publishedArtifacts: ProposalPublishedArtifacts;
    commandId?: string;
    attemptId?: string;
    settledAt?: string;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalSettlementResult> {
    input.signal?.throwIfAborted();
    const state = this.database.readProposalTransition(input.transitionId);
    if (!state) {
      throw new WorkflowProposalDatabaseStateError(
        `Unknown proposal transition ${input.transitionId}`,
      );
    }
    const existing = this.database.readProposalWorkflowSettlement(
      input.transitionId,
    );
    if (existing) {
      const storedArtifacts = this.database.readProposalPublishedArtifacts(
        input.transitionId,
      );
      const proposed = normalizePublishedArtifactsForSettlement(
        input.publishedArtifacts,
        state,
      );
      if (
        !storedArtifacts
        || stableJson(storedArtifacts) !== stableJson(proposed)
      ) {
        throw new WorkflowProposalDatabaseStateError(
          "Successful settlement replay changed published artifact evidence",
        );
      }
      const attempt = this.database.listProposalCommandAttempts(
        input.transitionId,
        { kind: "settle", limit: 1_024 },
      ).find(entry => entry.result.outcome === "applied");
      if (!attempt) {
        throw new WorkflowProposalDatabaseStateError(
          "Successful settlement lost its command attempt",
        );
      }
      return {
        application: {
          state,
          attempt: attempt.result,
          replayedAttempt: true,
        },
        workflowSettlement: existing,
        replayed: true,
      };
    }
    if (state.status !== "physical-ready") {
      throw new WorkflowProposalDatabaseStateError(
        `Cannot settle proposal while ${state.status}`,
      );
    }
    normalizePublishedArtifactsForSettlement(
      input.publishedArtifacts,
      state,
    );
    const snapshot = this.database.snapshotProposalDatabase();
    const observation = await this.observer.observe({
      snapshot,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    input.signal?.throwIfAborted();
    const physicalObjects = observation.transitions.find(entry =>
      entry.transitionId === input.transitionId)?.objects;
    const acceptedSource = observation.acceptedObjects?.find(entry =>
      entry.projectId === state.reservation.projectId
      && entry.objectId === state.reservation.source.objectId);
    if (!physicalObjects || !acceptedSource || !observation.storage) {
      throw new WorkflowProposalDatabaseStateError(
        "Atomic settlement lacks exact physical or storage observation",
      );
    }
    const settledAt = exactTimestamp(
      input.settledAt ?? this.now().toISOString(),
    );
    const acknowledgement = [...state.acknowledgements].reverse().find(
      entry => entry.disposition === "acknowledge",
    );
    if (!acknowledgement) {
      throw new WorkflowProposalDatabaseStateError(
        "Atomic settlement lacks receiver acknowledgement",
      );
    }
    const commandIdentity = stableHash({
      format: "pi-workflow-atomic-settlement-command",
      transitionId: state.reservation.transitionId,
      stateHash: state.stateHash,
      acknowledgementHash: acknowledgement.acknowledgementHash,
      publishedArtifactsHash: input.publishedArtifacts.publicationHash,
    });
    const commandId =
      input.commandId ?? `command_${commandIdentity.slice(7, 39)}`;
    const attemptId =
      input.attemptId
      ?? `attempt_${crypto.randomBytes(16).toString("hex")}`;
    const attempt = createProposalCommandAttempt({
      attemptId,
      command: createProposalTransitionCommand({
        commandId,
        transitionId: state.reservation.transitionId,
        expectedRevision: state.revision,
        kind: "settle",
        payload: { settledAt },
        issuedAt: settledAt,
      }),
      attemptedAt: settledAt,
    });
    const result = this.database.settleProposalTransition({
      attempt,
      physicalObjects,
      acceptedSource,
      storage: observation.storage,
      publishedArtifacts: input.publishedArtifacts,
    });
    return { ...result, replayed: false };
  }

  async reconcileStartup(input: {
    classifiedAt?: string;
    signal?: AbortSignal;
  } = {}): Promise<WorkflowProposalStartupReconciliation> {
    input.signal?.throwIfAborted();
    const snapshot = this.database.snapshotProposalDatabase();
    const observation = await this.observer.observe({
      snapshot,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    input.signal?.throwIfAborted();
    return this.database.reconcileProposalStartup(
      observation,
      exactTimestamp(input.classifiedAt ?? this.now().toISOString()),
    );
  }
}

function exactTimestamp(value: string): string {
  const milliseconds = Date.parse(value);
  if (
    !Number.isFinite(milliseconds)
    || new Date(milliseconds).toISOString() !== value
  ) {
    throw new TypeError("Invalid atomic settlement time");
  }
  return value;
}
