import type {
  WorkflowProposalDatabase,
} from "../persistence/run-database.js";
import type {
  ProposalCommandAttempt,
  ProposalTransitionReservation,
  ProposalTransitionState,
} from "./handoff-types.js";
import type {
  WorkflowProposalStartupObservation,
} from "../persistence/run-database-types.js";

/**
 * Stateless coordinator facade for the proposal reducer and store.
 *
 * Every semantic delivery is reduced from durable state inside one SQLite
 * transaction. Startup recovery receives only exact physical observations;
 * process memory is never a checkpoint authority.
 */
export class WorkflowProposalHandoffRuntime {
  constructor(readonly database: WorkflowProposalDatabase) {}

  registerManagedProject(input: Parameters<
    WorkflowProposalDatabase["registerManagedProject"]
  >[0]) {
    return this.database.registerManagedProject(input);
  }

  reserve(reservation: ProposalTransitionReservation) {
    return this.database.reserveProposalTransition(reservation);
  }

  stageInventory(input: Parameters<
    WorkflowProposalDatabase["stageProposalInventoryArtifacts"]
  >[0]) {
    return this.database.stageProposalInventoryArtifacts(input);
  }

  deliver(
    attempt: ProposalCommandAttempt,
    inventoryArtifacts?: ReturnType<
      WorkflowProposalDatabase["stageProposalInventoryArtifacts"]
    >,
  ) {
    return this.database.applyProposalCommand({
      attempt,
      ...(inventoryArtifacts ? { inventoryArtifacts } : {}),
    });
  }

  recordMessageDelivery(input: Parameters<
    WorkflowProposalDatabase["recordProposalMessageDelivery"]
  >[0]) {
    return this.database.recordProposalMessageDelivery(input);
  }

  state(transitionId: string): ProposalTransitionState | undefined {
    return this.database.readProposalTransition(transitionId);
  }

  async reconcileStartup(
    observer: {
      observe(input: {
        snapshot: ReturnType<
          WorkflowProposalDatabase["snapshotProposalDatabase"]
        >;
        signal?: AbortSignal;
      }): Promise<WorkflowProposalStartupObservation>;
    },
    classifiedAt: string,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const snapshot = this.database.snapshotProposalDatabase();
    const observation = await observer.observe({
      snapshot,
      ...(signal ? { signal } : {}),
    });
    signal?.throwIfAborted();
    return this.database.reconcileProposalStartup(observation, classifiedAt);
  }
}
