import fs from "node:fs";
import path from "node:path";
import {
  WorkflowRunDatabase,
  WorkflowRunDatabaseRevisionConflictError,
} from "../persistence/run-database.js";
import { SqliteChangeWaiter } from "../persistence/sqlite-change-waiter.js";
import {
  assertCurrentCoordinatorProcessIdentity,
  coordinatorUnitNameForAuthority,
} from "./coordinator-identity.js";
import { COORDINATOR_TELEMETRY_LIMITS } from "./agent-progress-limits.js";
import { executePreparedWorkflowRun } from "./prepared-workflow-run.js";
import {
  assertCurrentWorkflowPrivilegedRunBinding,
} from "./privileged-run-binding.js";
import {
  workflowProposalAuthority,
} from "../proposals/workflow-authority.js";

const SETTLED = new Set(["waiting", "paused", "completed", "failed", "stopped"]);

export interface WorkflowRunCoordinatorOptions {
  processIdentityCheck?: false | ((
    runId: string,
    authority: ReturnType<typeof workflowProposalAuthority>,
  ) => void | Promise<void>);
  execute?: (database: WorkflowRunDatabase, signal: AbortSignal) => Promise<unknown>;
  inbox?: false | {
    recordRunDirectory(runDirectory: string): Promise<number>;
  };
}

/** Short-lived owner. Control requests are durable; systemd owns process lifetime. */
export class WorkflowRunCoordinator {
  readonly runDir: string;
  private readonly identityCheck: WorkflowRunCoordinatorOptions["processIdentityCheck"];
  private readonly execute: NonNullable<WorkflowRunCoordinatorOptions["execute"]>;
  private readonly inbox:
    | {
        recordRunDirectory(runDirectory: string): Promise<number>;
      }
    | undefined;

  constructor(runDir: string, options: WorkflowRunCoordinatorOptions = {}) {
    this.runDir = path.resolve(runDir);
    this.identityCheck = options.processIdentityCheck === undefined
      ? async (runId, authority) => {
          await assertCurrentCoordinatorProcessIdentity(runId, authority);
        }
      : options.processIdentityCheck;
    this.execute = options.execute ?? (async (database, signal) =>
      await executePreparedWorkflowRun(this.runDir, database, signal));
    this.inbox = options.inbox === false
      ? undefined
      : options.inbox;
  }

  async run(signal?: AbortSignal): Promise<{ runId: string; status: string; processed: number }> {
    await assertRunDirectory(this.runDir);
    const databasePath = path.join(this.runDir, "run.sqlite");
    const database = WorkflowRunDatabase.open(databasePath);
    let changes: SqliteChangeWaiter;
    try {
      changes = new SqliteChangeWaiter(databasePath);
    } catch (error) {
      database.close();
      throw error;
    }
    let processed = 0;
    let observation: { unit: string; pid: number } | undefined;
    try {
      const initial = database.readRun();
      const proposalAuthority = workflowProposalAuthority(
        initial.capabilities,
      );
      if (path.basename(this.runDir) !== initial.runId) throw new Error("Coordinator run directory and database identity differ");
      if (proposalAuthority !== "ordinary") {
        await assertCurrentWorkflowPrivilegedRunBinding(
          this.runDir,
          initial,
        );
      } else if ((process.geteuid?.() ?? -1) === 0) {
        throw new Error(
          "Root coordinator may execute only workflows with reviewed workspace authority",
        );
      }
      if (this.identityCheck) {
        await this.identityCheck(initial.runId, proposalAuthority);
      }
      const coordinator = {
        unit: coordinatorUnitNameForAuthority(
          initial.runId,
          proposalAuthority,
        ),
        pid: process.pid,
      };
      try {
        database.startCoordinatorTelemetry({
          ...coordinator,
          at: new Date().toISOString(),
        });
        observation = coordinator;
      } catch { /* health evidence never controls workflow execution */ }
      let observedDataVersion = database.dataVersion();
      const initialDrain = await drainUntilStable(
        database,
        observedDataVersion,
      );
      processed += initialDrain.processed;
      observedDataVersion = initialDrain.dataVersion;
      let current = database.readRun();
      if (SETTLED.has(current.status)) {
        await this.publishAttention();
        return {
          runId: current.runId,
          status: current.status,
          processed,
        };
      }

      const execution = new AbortController();
      const external = () => execution.abort(signal?.reason ?? new Error("Coordinator received a signal"));
      signal?.addEventListener("abort", external, { once: true });
      if (signal?.aborted) external();
      let pumping = true;
      let nextHeartbeat = Date.now()
        + COORDINATOR_TELEMETRY_LIMITS.heartbeatMs;
      let pumpFailure: unknown;
      const pump = (async () => {
        while (pumping && !execution.signal.aborted) {
          const remaining = Math.max(1, nextHeartbeat - Date.now());
          const wake = await changes.waitForCommit(
            database,
            observedDataVersion,
            {
              timeoutMs: remaining,
              signal: execution.signal,
            },
          );
          if (wake.kind === "aborted"
            || !pumping
            || execution.signal.aborted) {
            break;
          }
          if (wake.kind === "changed") {
            observedDataVersion = wake.dataVersion;
          }
          if (Date.now() >= nextHeartbeat) {
            try {
              if (observation) {
                database.heartbeatCoordinatorTelemetry({
                  ...observation,
                  at: new Date().toISOString(),
                });
              }
            } catch {
              observation = undefined;
            }
            nextHeartbeat = Date.now()
              + COORDINATOR_TELEMETRY_LIMITS.heartbeatMs;
          }
          const drained = await drainUntilStable(
            database,
            observedDataVersion,
          );
          observedDataVersion = drained.dataVersion;
          processed += drained.processed;
          if (drained.processed > 0) {
            const status = database.readRun().status;
            if (status === "paused" || status === "stopped") execution.abort(new Error(`Workflow control set ${status}`));
          }
        }
      })().catch(error => {
        pumpFailure = error;
        execution.abort(error);
      });
      try {
        try {
          await this.execute(database, execution.signal);
        } catch (error) {
          const currentAfterFailure = database.readRun();
          if (!signal?.aborted && !SETTLED.has(currentAfterFailure.status)) {
            await failRun(database, error);
          } else if (signal?.aborted) {
            throw error;
          }
        }
      } finally {
        pumping = false;
        if (!execution.signal.aborted) execution.abort();
        await pump;
        signal?.removeEventListener("abort", external);
      }
      if (pumpFailure) throw pumpFailure;
      const finalDrain = await drainUntilStable(
        database,
        observedDataVersion,
      );
      processed += finalDrain.processed;
      current = database.readRun();
      await this.publishAttention();
      return { runId: current.runId, status: current.status, processed };
    } finally {
      if (observation) {
        try {
          const status = database.readRun().status;
          database.finishCoordinatorTelemetry({
            ...observation,
            state: SETTLED.has(status) ? "settled" : "exited",
            at: new Date().toISOString(),
          });
        } catch { /* health evidence must never replace the execution outcome */ }
      }
      changes.close();
      database.close();
    }
  }

  private async publishAttention(): Promise<void> {
    await this.inbox?.recordRunDirectory(this.runDir)
      .catch(() => undefined);
  }
}

async function failRun(database: WorkflowRunDatabase, error: unknown): Promise<void> {
  const summary = Array.from(error instanceof Error ? error.message : String(error)).slice(0, 2_000).join("")
    || "Workflow coordinator setup failed";
  for (let attempt = 0; attempt < 16; attempt++) {
    const current = database.readRun();
    if (SETTLED.has(current.status)) return;
    try {
      database.transitionRun(current.revision, {
        status: "failed",
        reason: { category: "infrastructure", code: "coordinator-setup-failed", summary, retryable: false },
        at: new Date().toISOString(),
      });
      return;
    } catch (failure) {
      if (failure instanceof WorkflowRunDatabaseRevisionConflictError) continue;
      throw failure;
    }
  }
  throw new Error("Could not settle coordinator setup failure after revision races");
}

export async function workflowCoordinatorMain(
  args: readonly string[],
  options: Pick<WorkflowRunCoordinatorOptions, "inbox"> = {},
): Promise<number> {
  const runDir = parseRunDirectory(args);
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await new WorkflowRunCoordinator(runDir, options).run(abort.signal);
    return 0;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

async function drain(database: WorkflowRunDatabase): Promise<number> {
  let processed = 0;
  for (;;) {
    const request = database.listPendingControlRequests(1)[0];
    if (!request) return processed;
    try {
      database.processControlRequest(request.requestId, new Date().toISOString());
      processed++;
    } catch (error) {
      if (error instanceof WorkflowRunDatabaseRevisionConflictError) continue;
      throw error;
    }
  }
}

async function drainUntilStable(
  database: WorkflowRunDatabase,
  observedDataVersion: number,
): Promise<{ processed: number; dataVersion: number }> {
  let processed = 0;
  let dataVersion = observedDataVersion;
  for (;;) {
    processed += await drain(database);
    const current = database.dataVersion();
    if (current === dataVersion) return { processed, dataVersion };
    dataVersion = current;
  }
}

async function assertRunDirectory(runDir: string): Promise<void> {
  const databasePath = path.join(runDir, "run.sqlite");
  const [root, database, real] = await Promise.all([
    fs.promises.lstat(runDir), fs.promises.lstat(databasePath), fs.promises.realpath(runDir),
  ]);
  if (!root.isDirectory() || root.isSymbolicLink() || real !== runDir) throw new Error("Unsafe coordinator run directory");
  if (!database.isFile() || database.isSymbolicLink()) throw new Error("Unsafe coordinator run database");
}

function parseRunDirectory(args: readonly string[]): string {
  if (args.length !== 2 || args[0] !== "--run-dir" || !args[1] || !path.isAbsolute(args[1])) {
    throw new Error("Usage: coordinator-entry.js --run-dir ABSOLUTE_RUN_DIRECTORY");
  }
  return path.resolve(args[1]);
}
