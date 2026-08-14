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
import {
  createProposalSettlementAttempt,
  createProposalSettlementCommand,
} from "./settlement-contract.js";

export interface WorkflowProposalSettlementObserver {
  observe(input: {
    snapshot: WorkflowProposalDatabaseSnapshot;
    activeWorkspace?: {
      objectId: string;
      inspection: import("../workspaces/btrfs-native.js")
        .BtrfsSubvolumeInspection;
      originalReceiptHash?: string;
      generationId?: string;
      authorityHash?: string;
      sourceCheckpointId?: string;
    };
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
    private readonly activeWorkspace?: {
      objectId: string;
      inspection: import("../workspaces/btrfs-native.js")
        .BtrfsSubvolumeInspection;
      originalReceiptHash?: string;
      generationId?: string;
      authorityHash?: string;
      sourceCheckpointId?: string;
    },
  ) {}

  async settle(input: {
    transitionId: string;
    commandId?: string;
    attemptId?: string;
    settledAt?: string;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalSettlementResult> {
    input.signal?.throwIfAborted();
    const state = this.database.readProposalSettlement(input.transitionId);
    if (!state) {
      throw new WorkflowProposalDatabaseStateError(
        `Unknown proposal transition ${input.transitionId}`,
      );
    }
    const existing = this.database.readProposalWorkflowSettlement(
      input.transitionId,
    );
    if (existing) {
      const attempt = this.database.listProposalSettlementCommands(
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
    const snapshot = this.database.snapshotProposalDatabase();
    const observation = await this.observer.observe({
      snapshot,
      ...(this.activeWorkspace
        ? { activeWorkspace: this.activeWorkspace }
        : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    input.signal?.throwIfAborted();
    const physicalObjects = observation.settlements.find(entry =>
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
    const commandIdentity = stableHash({
      format: "pi-workflow-atomic-settlement-command",
      transitionId: state.reservation.transitionId,
      stateHash: state.stateHash,
    });
    const commandId =
      input.commandId ?? `command_${commandIdentity.slice(7, 39)}`;
    const attemptId =
      input.attemptId
      ?? `attempt_${crypto.randomBytes(16).toString("hex")}`;
    const attempt = createProposalSettlementAttempt({
      attemptId,
      command: createProposalSettlementCommand({
        commandId,
        transitionId: state.reservation.transitionId,
        expectedRevision: state.revision,
        kind: "settle",
        payload: { settledAt },
        issuedAt: settledAt,
      }),
      attemptedAt: settledAt,
    });
    const result = this.database.commitProposalSettlement({
      attempt,
      physicalObjects,
      acceptedSource,
      storage: observation.storage,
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
