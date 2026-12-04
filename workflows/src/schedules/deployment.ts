import fs from "node:fs";
import path from "node:path";
import type {
  WorkflowScheduleUnitInspection,
  WorkflowScheduleUnitProjection,
} from "../systemd/schedule-units.js";
import {
  WorkflowScheduleUnitManager,
} from "../systemd/schedule-units.js";
import { stableJson } from "../utils/stable-json.js";
import { removeScheduleStorage } from "./remove-storage.js";
import { mapWithBoundedConcurrency } from "./bounded-concurrency.js";
import {
  clearWorkflowScheduleDeletionIntent,
  listWorkflowScheduleDeletionIntents,
  readWorkflowScheduleDeletionIntent,
  workflowScheduleDeletionIntentFor,
  workflowScheduleDeletionIntentPath,
  writeWorkflowScheduleDeletionIntent,
  type WorkflowScheduleDeletionIntent,
} from "./deletion-intent.js";
import {
  WorkflowScheduleStore,
  type StoredWorkflowSchedule,
} from "./store.js";
import type {
  WorkflowScheduleDeleteChallengeBody,
  WorkflowScheduleDefinition,
  WorkflowScheduleId,
  WorkflowScheduleUnitProjectionIntent,
} from "./types.js";
import {
  WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY,
} from "./types.js";
import {
  clearWorkflowScheduleUnitProjectionIntent,
  readWorkflowScheduleUnitProjectionIntent,
  workflowScheduleUnitProjectionIntentFor,
  writeWorkflowScheduleUnitProjectionIntent,
} from "./unit-projection-intent.js";

export type WorkflowScheduleDeploymentFaultPoint =
  | "after-intent"
  | "after-install"
  | "after-timer-state"
  | "after-intent-clear"
  | "delete-after-intent"
  | "delete-after-unit-removal"
  | "delete-after-detach"
  | "delete-during-storage-removal"
  | "delete-after-storage-removal";

export interface WorkflowScheduleDeletionRecovery {
  scheduleId: WorkflowScheduleId;
  status: "deleted" | "failed";
  error?: string;
}

export interface WorkflowScheduleUnitController {
  readonly scheduleRoot: string;
  bootstrap(): Promise<void>;
  projection(
    definition: WorkflowScheduleDefinition,
  ): Pick<
    WorkflowScheduleUnitProjection,
    "scheduleId" | "definitionHash" | "projectionHash"
  >;
  install(
    definition: WorkflowScheduleDefinition,
  ): Promise<WorkflowScheduleUnitInspection>;
  inspect(
    definition: WorkflowScheduleDefinition,
  ): Promise<WorkflowScheduleUnitInspection>;
  enable(
    definition: WorkflowScheduleDefinition,
  ): Promise<WorkflowScheduleUnitInspection>;
  disable(scheduleId: WorkflowScheduleId): Promise<void>;
  remove(scheduleId: WorkflowScheduleId): Promise<void>;
}

export interface WorkflowScheduleDeploymentManagerOptions {
  store?: WorkflowScheduleStore;
  units?: WorkflowScheduleUnitController;
  fault?: (
    point: WorkflowScheduleDeploymentFaultPoint,
  ) => void | Promise<void>;
}

/**
 * Reconciles one durable schedule state into its systemd projection. The
 * intent marker makes the SQLite/filesystem/systemd boundary fail closed:
 * ordinary timer admission refuses a schedule until this transaction clears.
 */
export class WorkflowScheduleDeploymentManager {
  readonly store: WorkflowScheduleStore;
  readonly units: WorkflowScheduleUnitController;
  private readonly fault?: WorkflowScheduleDeploymentManagerOptions["fault"];

  constructor(options: WorkflowScheduleDeploymentManagerOptions = {}) {
    this.store = options.store ?? new WorkflowScheduleStore();
    this.units = options.units ?? new WorkflowScheduleUnitManager({
      scheduleRoot: this.store.root,
    });
    if (path.resolve(this.units.scheduleRoot) !== this.store.root) {
      throw new TypeError(
        "Workflow schedule unit controller and store roots differ",
      );
    }
    this.fault = options.fault;
  }

  /**
   * Produce the marker that can be published atomically with new schedule
   * storage, closing the gap before the first unit projection is written.
   */
  initialIntent(
    definition: WorkflowScheduleDefinition,
    status: "enabled" | "paused",
  ): WorkflowScheduleUnitProjectionIntent {
    const projection = this.units.projection(definition);
    if (projection.scheduleId !== definition.scheduleId
      || projection.definitionHash !== definition.definitionHash) {
      throw new Error(
        "Workflow schedule unit projection has inconsistent authority",
      );
    }
    return workflowScheduleUnitProjectionIntentFor({
      scheduleId: definition.scheduleId,
      definitionHash: definition.definitionHash,
      revision: 1,
      status,
      launchedRuns: 0,
      consecutiveFailures: 0,
      createdAt: definition.createdAt,
      updatedAt: definition.createdAt,
    }, projection.projectionHash);
  }

  /**
   * Install the definition-independent worker and startup recovery services.
   * Schedule creation calls this before publishing its first durable marker,
   * so every later crash boundary has a persistent recovery owner.
   */
  async bootstrap(): Promise<void> {
    await this.store.ensureRoot();
    await this.units.bootstrap();
  }

  /** Prevent the old calendar from firing while authority is replaced. */
  async quiesce(scheduleId: WorkflowScheduleId): Promise<void> {
    await this.store.withScheduleLock(scheduleId, async () => {
      await this.store.inspect(scheduleId);
      await this.units.disable(scheduleId);
    });
  }

  async deleteSchedule(
    challenge: WorkflowScheduleDeleteChallengeBody & {
      challengeHash: string;
    },
  ): Promise<void> {
    const intent = workflowScheduleDeletionIntentFor(challenge);
    await this.store.ensureRoot();
    const intentPath = workflowScheduleDeletionIntentPath(
      this.store.root,
      challenge.scheduleId,
    );
    const existing = await readWorkflowScheduleDeletionIntent(intentPath);
    if (!existing) {
      await this.store.withScheduleLock(challenge.scheduleId, async () => {
        const stored = await this.store.inspect(challenge.scheduleId);
        assertDeletionChallenge(stored, challenge);
        await writeWorkflowScheduleDeletionIntent(intentPath, intent);
      });
      await this.fault?.("delete-after-intent");
    } else if (stableJson(existing) !== stableJson(intent)) {
      throw new Error(
        "Pending workflow schedule deletion differs from its challenge",
      );
    }
    await this.finishDeletion(intent);
  }

  async recoverDeletions(): Promise<WorkflowScheduleDeletionRecovery[]> {
    return await mapWithBoundedConcurrency(
      await listWorkflowScheduleDeletionIntents(this.store.root),
      WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY,
      async entry => {
        if (!entry.intent) {
          return {
            scheduleId: entry.scheduleId,
            status: "failed",
            error: entry.error
              ?? "Workflow schedule deletion intent is unavailable",
          };
        }
        try {
          await this.finishDeletion(entry.intent);
          return {
            scheduleId: entry.scheduleId,
            status: "deleted",
          };
        } catch (error) {
          return {
            scheduleId: entry.scheduleId,
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
  }

  /**
   * Idempotently install and activate/deactivate the exact projection implied
   * by current durable state.
   */
  async reconcile(
    scheduleId: WorkflowScheduleId,
  ): Promise<StoredWorkflowSchedule> {
    return await this.store.withScheduleLock(scheduleId, async () => {
      const stored = await this.store.inspect(scheduleId, {
        allowPendingUnitProjection: true,
      });
      const projection = this.units.projection(stored.definition);
      if (projection.scheduleId !== stored.definition.scheduleId
        || projection.definitionHash
          !== stored.definition.definitionHash) {
        throw new Error(
          "Workflow schedule unit projection has inconsistent authority",
        );
      }
      const expected = workflowScheduleUnitProjectionIntentFor(
        stored.state,
        projection.projectionHash,
      );
      const pending = stored.pendingUnitProjection
        ?? await readWorkflowScheduleUnitProjectionIntent(
          stored.paths.pendingUnitProjection,
        );
      if (pending && stableJson(pending) !== stableJson(expected)) {
        throw new Error(
          "Pending workflow schedule unit projection differs from durable state",
        );
      }
      await writeWorkflowScheduleUnitProjectionIntent(
        stored.paths.pendingUnitProjection,
        expected,
      );
      await this.fault?.("after-intent");

      await this.units.install(stored.definition);
      await this.fault?.("after-install");

      if (expected.desiredTimerState === "enabled") {
        await this.units.enable(stored.definition);
      } else {
        await this.units.disable(stored.definition.scheduleId);
      }
      await this.fault?.("after-timer-state");

      const inspection = await this.units.inspect(stored.definition);
      assertAppliedProjection(inspection, expected);
      const current = await this.store.inspect(scheduleId, {
        allowPendingUnitProjection: true,
      });
      if (current.state.revision !== stored.state.revision
        || current.state.definitionHash !== stored.state.definitionHash
        || current.state.status !== stored.state.status) {
        throw new Error(
          "Workflow schedule changed while applying its unit projection",
        );
      }
      await clearWorkflowScheduleUnitProjectionIntent(
        stored.paths.pendingUnitProjection,
        expected.intentHash,
      );
      await this.fault?.("after-intent-clear");
      return await this.store.inspect(scheduleId);
    });
  }

  private async finishDeletion(
    intent: WorkflowScheduleDeletionIntent,
  ): Promise<void> {
    const scheduleId = intent.challenge.scheduleId;
    await this.store.withScheduleLock(scheduleId, async () => {
      const intentPath = workflowScheduleDeletionIntentPath(this.store.root, scheduleId);
      const current = await readWorkflowScheduleDeletionIntent(intentPath);
      if (!current) return; // another recovery completed under the same lock
      if (current.intentHash !== intent.intentHash) throw new Error("Schedule deletion intent changed");
      const live = path.join(this.store.root, scheduleId);
      const detached = path.join(this.store.root, `${scheduleId}.deleting`);
      await this.units.remove(scheduleId);
      await this.fault?.("delete-after-unit-removal");
      const exists = async (file: string) => {
        try { await fs.promises.lstat(file); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
      };
      if (await exists(live)) {
        if (await exists(detached)) throw new Error("Schedule deletion has both live and detached storage");
        const stored = await this.store.inspect(scheduleId, { allowPendingDeletion: true });
        assertDeletionChallenge(stored, intent.challenge);
        await fs.promises.rename(live, detached);
        await syncDirectory(this.store.root);
        await this.fault?.("delete-after-detach");
      }
      if (await exists(detached)) {
        await removeScheduleStorage(detached, () => this.fault?.("delete-during-storage-removal"));
        await syncDirectory(this.store.root);
      }
      await this.fault?.("delete-after-storage-removal");
      await clearWorkflowScheduleDeletionIntent(intentPath, intent.intentHash);
    });
  }
}

function assertDeletionChallenge(
  stored: StoredWorkflowSchedule,
  challenge: WorkflowScheduleDeleteChallengeBody & {
    challengeHash: string;
  },
): void {
  if (stored.state.scheduleId !== challenge.scheduleId
    || stored.state.definitionHash !== challenge.definitionHash
    || stored.state.revision !== challenge.stateRevision
    || stored.state.status !== challenge.stateStatus
    || stored.state.launchedRuns !== challenge.launchedRuns) {
    throw new Error(
      "Workflow schedule changed after its deletion challenge",
    );
  }
}

function assertAppliedProjection(
  inspection: WorkflowScheduleUnitInspection,
  intent: WorkflowScheduleUnitProjectionIntent,
): void {
  if (!inspection.exact
    || !inspection.reconcilerEnabled
    || inspection.projection.scheduleId !== intent.scheduleId
    || inspection.projection.definitionHash !== intent.definitionHash
    || inspection.projection.projectionHash !== intent.projectionHash) {
    throw new Error(
      "Workflow schedule unit projection does not match its durable intent",
    );
  }
  if (intent.desiredTimerState === "enabled") {
    if (!inspection.enabled || !inspection.active) {
      throw new Error(
        "Workflow schedule timer did not reach its enabled state",
      );
    }
  } else if (inspection.enabled || inspection.active) {
    throw new Error(
      "Workflow schedule timer did not reach its disabled state",
    );
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(
    directory,
    fs.constants.O_RDONLY,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
