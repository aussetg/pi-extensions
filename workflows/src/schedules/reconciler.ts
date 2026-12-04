import path from "node:path";
import {
  workflowRunRoot,
  workflowScheduleRoot,
  workflowScheduleInboxRoot,
} from "../persistence/paths.js";
import {
  WorkflowScheduleInboxService,
  type WorkflowScheduleInboxReconciliationReport,
} from "../inbox/service.js";
import { WorkflowRunCatalog } from "../persistence/run-catalog.js";
import { WorkflowRunDatabaseReader } from "../persistence/run-database.js";
import {
  WorkflowCoordinatorAlreadyRunningError,
  WorkflowCoordinatorService,
} from "../runtime/coordinator-service.js";
import { stableJson } from "../utils/stable-json.js";
import {
  WorkflowScheduleDeploymentManager,
} from "./deployment.js";
import {
  assertCurrentWorkflowScheduleReconcilerProcessIdentity,
} from "./reconciler-identity.js";
import {
  WorkflowScheduleRunner,
  type WorkflowScheduleAuthorityValidator,
  type WorkflowScheduleCoordinator,
  type WorkflowScheduleRecoveryKind,
  type WorkflowScheduleRecoveryResult,
} from "./runner.js";
import {
  createStandaloneWorkflowScheduleAuthority,
} from "./standalone-authority.js";
import {
  assertCanonicalWorkflowScheduleDirectory,
} from "./entry-paths.js";
import { mapWithBoundedConcurrency } from "./bounded-concurrency.js";
import { workflowScheduleErrorMessage } from "./errors.js";
import {
  WorkflowScheduleStore,
  type WorkflowScheduleCatalogEntry,
} from "./store.js";
import type {
  WorkflowScheduleId,
} from "./types.js";
import {
  WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY,
} from "./types.js";

export interface WorkflowScheduleDeploymentRuntime {
  reconcile(scheduleId: WorkflowScheduleId): Promise<unknown>;
  recoverDeletions?(): Promise<readonly WorkflowScheduleDeletionReconciliationItem[]>;
}

export interface WorkflowScheduleRecoveryRuntime {
  recover(
    scheduleId: WorkflowScheduleId,
    authority: WorkflowScheduleAuthorityValidator,
  ): Promise<WorkflowScheduleRecoveryResult>;
}

export interface WorkflowScheduleReconciliationItem {
  scheduleId: WorkflowScheduleId;
  status: "reconciled" | "failed";
  recovery?: WorkflowScheduleRecoveryKind;
  runId?: string;
  error?: string;
}

export interface WorkflowScheduleReconciliationReport {
  inbox?: WorkflowScheduleInboxReconciliationItem;
  deletions: readonly WorkflowScheduleDeletionReconciliationItem[];
  schedules: readonly WorkflowScheduleReconciliationItem[];
  orphanedRuns: readonly WorkflowScheduleOrphanedRunReconciliationItem[];
  reconciled: number;
  failed: number;
}

export interface WorkflowScheduleInboxReconciliationItem {
  status: "reconciled" | "failed";
  report?: WorkflowScheduleInboxReconciliationReport;
  error?: string;
}

export interface WorkflowScheduleDeletionReconciliationItem {
  scheduleId: WorkflowScheduleId;
  status: "deleted" | "failed";
  error?: string;
}

export interface WorkflowScheduleOrphanedRunReconciliationItem {
  runId: string;
  scheduleId: WorkflowScheduleId;
  status: "reconciled" | "failed";
  recovery?: "coordinator-launched" | "coordinator-already-running";
  error?: string;
}

export interface WorkflowScheduleStartupReconcilerOptions {
  store: WorkflowScheduleStore;
  deployment: WorkflowScheduleDeploymentRuntime;
  runner: WorkflowScheduleRecoveryRuntime;
  authority: WorkflowScheduleAuthorityValidator;
  catalog: WorkflowRunCatalog;
  coordinator: WorkflowScheduleCoordinator;
  inbox?: {
    reconcile(): Promise<WorkflowScheduleInboxReconciliationReport>;
  };
}

/**
 * Reconciles every independently valid schedule. One corrupt schedule does
 * not prevent other projections or admitted runs from recovering.
 */
export class WorkflowScheduleStartupReconciler {
  readonly store: WorkflowScheduleStore;
  readonly deployment: WorkflowScheduleDeploymentRuntime;
  readonly runner: WorkflowScheduleRecoveryRuntime;
  readonly authority: WorkflowScheduleAuthorityValidator;
  readonly catalog: WorkflowRunCatalog;
  readonly coordinator: WorkflowScheduleCoordinator;
  readonly inbox: WorkflowScheduleStartupReconcilerOptions["inbox"];

  constructor(options: WorkflowScheduleStartupReconcilerOptions) {
    this.store = options.store;
    this.deployment = options.deployment;
    this.runner = options.runner;
    this.authority = options.authority;
    this.catalog = options.catalog;
    this.coordinator = options.coordinator;
    this.inbox = options.inbox;
  }

  async reconcile(): Promise<WorkflowScheduleReconciliationReport> {
    let inbox: WorkflowScheduleInboxReconciliationItem | undefined;
    if (this.inbox) {
      try {
        const report = await this.inbox.reconcile();
        inbox = report.failures.length === 0
          ? Object.freeze({ status: "reconciled", report })
          : Object.freeze({
              status: "failed",
              report,
              error: `${
                report.failures.length
              } workflow schedule inbox source(s) failed reconciliation`,
            });
      } catch (error) {
        inbox = Object.freeze({
          status: "failed",
          error: workflowScheduleErrorMessage(error),
        });
      }
    }
    const deletions = Object.freeze([
      ...(await this.deployment.recoverDeletions?.() ?? []),
    ]);
    const failedDeletionIds = new Set(
      deletions
        .filter(item => item.status === "failed")
        .map(item => item.scheduleId),
    );
    await this.store.recoverDefinitions();
    const entries = (await this.store.list({
      allowPendingUnitProjection: true,
    })).filter(entry => !failedDeletionIds.has(entry.scheduleId));
    const knownScheduleIds = new Set(
      [
        ...entries.map(entry => entry.scheduleId),
        ...failedDeletionIds,
      ],
    );
    const schedules = await mapWithBoundedConcurrency(
      entries,
      WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY,
      async entry => await this.reconcileSchedule(entry),
    );

    const orphanedRuns =
      await this.reconcileOrphanedScheduledRuns(knownScheduleIds);
    const reconciled = schedules.filter(
      item => item.status === "reconciled",
    ).length + orphanedRuns.filter(
      item => item.status === "reconciled",
    ).length + deletions.filter(
      item => item.status === "deleted",
    ).length;
    return Object.freeze({
      ...(inbox ? { inbox } : {}),
      deletions,
      schedules: Object.freeze(schedules),
      orphanedRuns: Object.freeze(orphanedRuns),
      reconciled,
      failed: schedules.filter(item => item.status === "failed").length
        + orphanedRuns.filter(item => item.status === "failed").length
        + deletions.filter(item => item.status === "failed").length
        + (inbox?.status === "failed" ? 1 : 0),
    });
  }

  private async reconcileSchedule(
    entry: WorkflowScheduleCatalogEntry,
  ): Promise<WorkflowScheduleReconciliationItem> {
    if (entry.error || !entry.state || !entry.definition) {
      return Object.freeze({
        scheduleId: entry.scheduleId,
        status: "failed",
        error: entry.error
          ?? "Workflow schedule catalog entry is incomplete",
      });
    }

    try {
      // Clear or repair an interrupted projection before timer admission.
      await this.deployment.reconcile(entry.scheduleId);
    } catch (error) {
      return failedItem(entry.scheduleId, error);
    }

    let recovery: WorkflowScheduleRecoveryResult | undefined;
    let recoveryError: unknown;
    try {
      recovery = await this.runner.recover(
        entry.scheduleId,
        this.authority,
      );
    } catch (error) {
      recoveryError = error;
    }

    // Recovery may expire a consumed lease or trip the circuit breaker.
    // Project that resulting durable state before reporting completion.
    try {
      await this.deployment.reconcile(entry.scheduleId);
    } catch (error) {
      recoveryError ??= error;
    }
    if (recoveryError) {
      return failedItem(entry.scheduleId, recoveryError);
    }
    return Object.freeze({
      scheduleId: entry.scheduleId,
      status: "reconciled",
      recovery: recovery?.recovery ?? "idle",
      ...(recovery?.run ? { runId: recovery.run.runId } : {}),
    });
  }

  private async reconcileOrphanedScheduledRuns(
    knownScheduleIds: ReadonlySet<WorkflowScheduleId>,
  ): Promise<WorkflowScheduleOrphanedRunReconciliationItem[]> {
    const candidates = (await this.catalog.list()).filter(entry => {
      const run = entry.run;
      return Boolean(run
        && run.origin.kind === "schedule"
        && (run.status === "queued" || run.status === "running")
        && !knownScheduleIds.has(run.origin.scheduleId));
    });
    return await mapWithBoundedConcurrency(
      candidates,
      WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY,
      async entry => {
        const run = entry.run;
        if (!run || run.origin.kind !== "schedule") {
          throw new Error(
            "Scheduled run catalog changed during reconciliation",
          );
        }
        try {
          const reader = WorkflowRunDatabaseReader.open(
            entry.paths.database,
          );
          try {
            reader.validateIntegrity();
            const validated = await this.catalog.present(reader.readRun());
            if (validated.runId !== entry.runId
              || validated.origin.kind !== "schedule"
              || validated.origin.scheduleId !== run.origin.scheduleId
              || validated.status !== run.status) {
              throw new Error(
                "Orphaned scheduled run changed during reconciliation",
              );
            }
          } finally {
            reader.close();
          }
          let recovery:
            | "coordinator-launched"
            | "coordinator-already-running";
          try {
            await this.coordinator.launch(entry.paths.root);
            recovery = "coordinator-launched";
          } catch (error) {
            if (!(error instanceof WorkflowCoordinatorAlreadyRunningError)) {
              throw error;
            }
            recovery = "coordinator-already-running";
          }
          return Object.freeze({
            runId: entry.runId,
            scheduleId: run.origin.scheduleId,
            status: "reconciled",
            recovery,
          });
        } catch (error) {
          return Object.freeze({
            runId: entry.runId,
            scheduleId: run.origin.scheduleId,
            status: "failed",
            error: workflowScheduleErrorMessage(error),
          });
        }
      },
    );
  }
}

export interface WorkflowScheduleReconcilerMainDependencies {
  environment?: NodeJS.ProcessEnv;
  reconciler?: Pick<WorkflowScheduleStartupReconciler, "reconcile">;
  processIdentityCheck?: () => Promise<string>;
  output?: (line: string) => void;
}

export async function workflowScheduleReconcilerMain(
  args: readonly string[],
  dependencies: WorkflowScheduleReconcilerMainDependencies = {},
): Promise<number> {
  const configuration = parseConfiguration(
    args,
    dependencies.environment ?? process.env,
  );
  await (
    dependencies.processIdentityCheck
      ?? assertCurrentWorkflowScheduleReconcilerProcessIdentity
  )();
  await assertReconcilerDirectories(configuration);

  const reconciler = dependencies.reconciler
    ?? defaultReconciler(configuration);
  const report = await reconciler.reconcile();
  (dependencies.output ?? defaultOutput)(stableJson(report));
  return report.failed === 0 ? 0 : 1;
}

interface ReconcilerConfiguration {
  agentDir: string;
  scheduleRoot: string;
}

function defaultReconciler(
  configuration: ReconcilerConfiguration,
): WorkflowScheduleStartupReconciler {
  const store = new WorkflowScheduleStore({
    root: configuration.scheduleRoot,
  });
  const deployment = new WorkflowScheduleDeploymentManager({ store });
  const catalog = new WorkflowRunCatalog(
    workflowRunRoot(configuration.agentDir),
  );
  const coordinator = new WorkflowCoordinatorService();
  const runner = new WorkflowScheduleRunner({
    store,
    catalog,
    coordinator,
  });
  const inbox = new WorkflowScheduleInboxService({
    root: workflowScheduleInboxRoot(configuration.agentDir),
    catalog,
    schedules: store,
  });
  return new WorkflowScheduleStartupReconciler({
    store,
    deployment,
    runner,
    catalog,
    coordinator,
    inbox,
    authority: createStandaloneWorkflowScheduleAuthority(
      configuration.agentDir,
    ),
  });
}

function parseConfiguration(
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): ReconcilerConfiguration {
  if (args.length !== 2
    || args[0] !== "--schedule-root"
    || !args[1]
    || !path.isAbsolute(args[1])) {
    throw new Error(
      "Usage: reconcile-entry.js --schedule-root ABSOLUTE_SCHEDULE_ROOT",
    );
  }
  const agentDirInput = environment.PI_CODING_AGENT_DIR;
  if (!agentDirInput || !path.isAbsolute(agentDirInput)) {
    throw new Error(
      "Workflow schedule reconciler requires an absolute PI_CODING_AGENT_DIR",
    );
  }
  const agentDir = path.resolve(agentDirInput);
  const scheduleRoot = path.resolve(args[1]);
  if (scheduleRoot !== workflowScheduleRoot(agentDir)) {
    throw new Error(
      "Workflow schedule reconciler root differs from its agent directory",
    );
  }
  return Object.freeze({ agentDir, scheduleRoot });
}

async function assertReconcilerDirectories(
  configuration: ReconcilerConfiguration,
): Promise<void> {
  await Promise.all([
    assertCanonicalWorkflowScheduleDirectory(
      configuration.agentDir,
      "Workflow schedule reconciler agent directory",
    ),
    assertCanonicalWorkflowScheduleDirectory(
      configuration.scheduleRoot,
      "Workflow schedule reconciler schedule root",
    ),
  ]);
}

function failedItem(
  scheduleId: WorkflowScheduleId,
  error: unknown,
): WorkflowScheduleReconciliationItem {
  return Object.freeze({
    scheduleId,
    status: "failed",
    error: workflowScheduleErrorMessage(error),
  });
}

function defaultOutput(line: string): void {
  process.stdout.write(`${line}\n`);
}
