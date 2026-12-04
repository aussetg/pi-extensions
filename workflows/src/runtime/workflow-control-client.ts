import crypto from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WorkflowRunCatalog, type WorkflowRunCatalogEntry } from "../persistence/run-catalog.js";
import {
  WorkflowRunDatabase,
  WorkflowRunDatabaseReader,
} from "../persistence/run-database.js";
import { SqliteChangeWaiter } from "../persistence/sqlite-change-waiter.js";
import type { JsonValue } from "../types.js";
import type { WorkflowRunRecord } from "../persistence/run-database-types.js";
import {
  WorkflowCoordinatorAlreadyRunningError,
  WorkflowPrivilegedLaunchRejectedError,
  type WorkflowCoordinatorRuntime,
} from "./coordinator-service.js";
import type { WorkflowHumanChallenge, WorkflowRunSummary } from "./named-workflow-types.js";
import { workflowUsesPrivilegedWorkspace } from "../proposals/workflow-authority.js";

const CONTROL_WAIT_TIMEOUT_MS = 10_000;
/** A graceful private stop cancels lanes and drains their groups. */
const PRIVATE_STOP_WAIT_MS = 30_000;
/** Reconciliation may re-measure trees and finish a live application. */
const PRIVATE_RECONCILE_WAIT_MS = 120_000;
const TERMINAL = new Set(["completed", "failed", "stopped"]);

export class WorkflowControlClient {
  constructor(
    readonly catalog: WorkflowRunCatalog,
    readonly coordinator: WorkflowCoordinatorRuntime,
  ) {}

  pause(runRef: string, ctx: ExtensionContext) { return this.simple(runRef, "pause", ctx); }
  resume(runRef: string, ctx: ExtensionContext) { return this.simple(runRef, "resume", ctx); }
  stop(runRef: string, ctx: ExtensionContext) { return this.simple(runRef, "stop", ctx); }

  /** Conclude a private run whose owner is gone. Root starts a fresh run-ID
   * owner that delivers, recovers or fails it; nothing is relaunched. */
  async reconcile(runRef: string, ctx: ExtensionContext): Promise<WorkflowRunSummary> {
    const entry = await this.catalog.resolve(runRef);
    if (!isPrivate(entry)) throw new Error(`Workflow run ${entry.runId} is not private; only private runs are reconciled`);
    let status;
    try { status = await this.coordinator.reconcile(entry.paths.root); }
    catch (error) {
      if (error instanceof WorkflowPrivilegedLaunchRejectedError && error.code === "run-not-admitted") {
        throw new Error(`Private workflow run ${entry.runId} was never admitted; there is nothing to reconcile`);
      }
      if (error instanceof WorkflowPrivilegedLaunchRejectedError && error.code === "launch-failed") {
        throw new Error(`Could not start an owner to reconcile ${entry.runId}. If the run was wedged, its stuck `
          + `tasks still hold the unit until they exit; /flow open ${entry.runId} lists them`);
      }
      throw error;
    }
    if (status === "already-active") {
      throw new Error(`Private workflow run ${entry.runId} still has a live owner; stop it with /flow stop first`);
    }
    if (status === "reconcile-started") {
      await this.coordinator.waitForInactive(entry.paths.root, PRIVATE_RECONCILE_WAIT_MS, ctx.signal);
    }
    const summary = await this.summary(entry);
    if (!TERMINAL.has(summary.status)) {
      throw new Error(`Reconciliation did not conclude ${entry.runId} (still ${summary.status}); `
        + `journalctl -u pi-workflow-proposal-coordinator-${entry.runId.slice(5)}.service shows why`);
    }
    return summary;
  }

  async stopEffect(runRef: string, operationRef: string, ctx: ExtensionContext): Promise<WorkflowRunSummary> {
    const entry = await this.catalog.resolve(runRef);
    refusePrivate(entry, "stop-effect");
    const database = WorkflowRunDatabase.open(entry.paths.database);
    let requestId: string;
    try {
      const operation = resolveOperation(database, operationRef);
      requestId = this.enqueue(database, "stop-effect", ctx, { targetId: operation.operationId });
    } finally { database.close(); }
    await this.awaitControlRequest(entry, requestId, ctx.signal);
    return await this.summary(entry);
  }

  async humanChallenge(runRef: string, kind: "ask", _ctx: ExtensionContext): Promise<WorkflowHumanChallenge> {
    const entry = await this.catalog.resolve(runRef);
    refusePrivate(entry, "respond");
    const database = WorkflowRunDatabase.open(entry.paths.database);
    try {
      const interactions = database.listWaitingHumanInteractions().filter(value => value.kind === kind);
      if (interactions.length !== 1) throw new Error(`There is no unambiguous waiting workflow ${kind}`);
      const interaction = interactions[0]!;
      return {
        summary: await this.summaryFrom(database),
        interactionId: interaction.interactionId,
        operationId: interaction.operationId,
        kind,
        token: interaction.challengeHash,
        request: structuredClone(interaction.request),
      };
    } finally { database.close(); }
  }

  async respond(
    runRef: string,
    interactionId: string | undefined,
    challenge: string,
    value: JsonValue,
    ctx: ExtensionContext,
  ): Promise<WorkflowRunSummary> {
    const entry = await this.catalog.resolve(runRef);
    refusePrivate(entry, "respond");
    const database = WorkflowRunDatabase.open(entry.paths.database);
    let requestId: string;
    try {
      const interaction = interactionId
        ? database.readHumanInteraction(interactionId)
        : database.listWaitingHumanInteractions().find(item => item.kind === "ask");
      if (!interaction || interaction.kind !== "ask" || interaction.status !== "waiting") throw new Error("There is no matching waiting workflow ask");
      if (interaction.challengeHash !== challenge) throw new Error("Workflow ask challenge is stale");
      requestId = this.enqueue(database, "ask-response", ctx, {
        targetId: interaction.interactionId, challengeHash: challenge, value,
      });
    } finally { database.close(); }
    await this.awaitControlRequest(entry, requestId, ctx.signal);
    return await this.summary(entry);
  }

  private async simple(runRef: string, kind: "pause" | "resume" | "stop", ctx: ExtensionContext) {
    const entry = await this.catalog.resolve(runRef);
    if (kind === "stop" && isPrivate(entry)) return await this.stopPrivate(entry, ctx.signal);
    refusePrivate(entry, kind);
    const database = WorkflowRunDatabase.open(entry.paths.database);
    let requestId: string;
    try { requestId = this.enqueue(database, kind, ctx); } finally { database.close(); }
    await this.awaitControlRequest(entry, requestId, ctx.signal);
    return await this.summary(entry);
  }

  /** The private owner commits `stopped` itself; this only asks systemd to
   * deliver the request and waits a bounded time for the unit to drain. Its
   * run.sqlite is the admitted image and is never written. */
  private async stopPrivate(entry: WorkflowRunCatalogEntry, signal?: AbortSignal): Promise<WorkflowRunSummary> {
    if (await this.coordinator.stop(entry.paths.root) === "stop-requested") {
      await this.coordinator.waitForInactive(entry.paths.root, PRIVATE_STOP_WAIT_MS, signal);
      return await this.summary(entry);
    }
    const run = (await this.catalog.read(entry.runId)).run;
    if (run && ["completed", "failed", "stopped"].includes(run.status)) {
      throw new Error(`Workflow run is already ${run.status}`);
    }
    throw new Error(run?.status === "queued"
      ? "Private workflow run was never admitted; there is no live run to stop"
      : `Private workflow run has no live owner; its retained state needs reconciliation: /flow reconcile ${entry.runId}`);
  }

  private enqueue(
    database: WorkflowRunDatabase,
    kind: Parameters<WorkflowRunDatabase["enqueueControlRequest"]>[0]["kind"],
    ctx: ExtensionContext,
    fields: { targetId?: string; challengeHash?: string; value?: JsonValue } = {},
  ): string {
    const run = database.readRun();
    const requestId = `request_${crypto.randomBytes(16).toString("hex")}`;
    database.enqueueControlRequest({
      requestId,
      runId: run.runId,
      kind,
      ...fields,
      actor: `human:${safeActor(ctx.sessionManager.getSessionId() ?? "primary-session")}`,
      status: "pending",
      requestedAt: new Date().toISOString(),
    });
    return requestId;
  }

  private async awaitControlRequest(
    entry: WorkflowRunCatalogEntry,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + CONTROL_WAIT_TIMEOUT_MS;
    const changes = new SqliteChangeWaiter(entry.paths.database);
    let database: WorkflowRunDatabaseReader;
    try {
      database = WorkflowRunDatabaseReader.open(entry.paths.database);
    } catch (error) {
      changes.close();
      throw error;
    }
    let dataVersion = database.dataVersion();
    try {
      let launched = false;
      for (;;) {
        const request = database.readControlRequest(requestId);
        if (!request) {
          throw new Error(
            `Workflow control request ${requestId} disappeared`,
          );
        }
        if (request.status === "processed") return;
        if (request.status === "rejected") {
          throw new Error(
            typeof request.reason?.summary === "string"
              ? request.reason.summary
              : `Workflow ${request.kind} request was rejected`,
          );
        }
        if (signal?.aborted) {
          throw signal.reason
            ?? new Error("Workflow control wait aborted");
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `Workflow ${request.kind} request did not settle`,
          );
        }
        if (!launched) {
          await this.wake(entry);
          launched = true;
          continue;
        }

        const controller = new AbortController();
        const abort = () => controller.abort(
          signal?.reason ?? new Error("Workflow control wait aborted"),
        );
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        let progress:
          | {
              kind: "database";
              wait: Awaited<
                ReturnType<SqliteChangeWaiter["waitForCommit"]>
              >;
            }
          | {
              kind: "coordinator";
              inactive: Awaited<
                ReturnType<WorkflowCoordinatorRuntime["waitForInactive"]>
              >;
            };
        try {
          progress = await Promise.race([
            changes.waitForCommit(database, dataVersion, {
              timeoutMs: remaining,
              signal: controller.signal,
            }).then(wait => ({ kind: "database" as const, wait })),
            this.coordinator.waitForInactive(
              entry.paths.root,
              remaining,
              controller.signal,
            ).then(inactive => ({
              kind: "coordinator" as const,
              inactive,
            })),
          ]);
        } finally {
          controller.abort();
          signal?.removeEventListener("abort", abort);
        }
        if (signal?.aborted) {
          throw signal.reason
            ?? new Error("Workflow control wait aborted");
        }
        if (progress.kind === "database") {
          if (progress.wait.kind === "changed") {
            dataVersion = progress.wait.dataVersion;
            continue;
          }
          if (progress.wait.kind === "aborted") {
            throw new Error("Workflow control wait aborted");
          }
          throw new Error(
            `Workflow ${request.kind} request did not settle`,
          );
        }
        if (!progress.inactive) {
          throw new Error(
            `Workflow ${request.kind} request did not settle`,
          );
        }
        await this.wake(entry);
      }
    } finally {
      database.close();
      changes.close();
    }
  }

  private async wake(entry: WorkflowRunCatalogEntry): Promise<void> {
    try { await this.coordinator.launch(entry.paths.root); }
    catch (error) { if (!(error instanceof WorkflowCoordinatorAlreadyRunningError)) throw error; }
  }

  private async summary(entry: WorkflowRunCatalogEntry): Promise<WorkflowRunSummary> {
    const current = await this.catalog.read(entry.runId);
    if (!current.run) throw new Error(current.error ?? `Workflow run ${entry.runId} is unreadable`);
    return await this.summaryOf(current.run);
  }

  private async summaryFrom(database: WorkflowRunDatabase): Promise<WorkflowRunSummary> {
    return await this.summaryOf(database.readRun());
  }

  private async summaryOf(run: WorkflowRunRecord): Promise<WorkflowRunSummary> {
    return {
      runId: run.runId,
      shortRunId: await this.catalog.shortId(run.runId),
      workflowId: run.workflow.id,
      workflowName: run.workflow.name,
      status: run.status,
      revision: run.revision,
      ...(run.reason ? { reason: structuredClone(run.reason) } : {}),
      ...(run.currentOperationId ? { currentOperationId: run.currentOperationId } : {}),
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    };
  }
}

function isPrivate(entry: WorkflowRunCatalogEntry): boolean {
  return Boolean(entry.run && workflowUsesPrivilegedWorkspace(entry.run.capabilities));
}

/** Private agent runs have one control: a graceful stop. Their engine runs on
 * a private database that public control requests never reach. */
function refusePrivate(entry: WorkflowRunCatalogEntry, kind: string): void {
  if (isPrivate(entry)) {
    throw new Error(`Private agent runs support only stop and reconcile; ${kind} is unavailable for ${entry.runId}`);
  }
}

function resolveOperation(database: WorkflowRunDatabase, reference: string) {
  const exact = reference.startsWith("operation_") ? database.readOperation(reference) : undefined;
  if (exact) return exact;
  const matches = database.listOperations({ limit: 10_000 }).filter(operation =>
    operation.operationId.startsWith(reference) || operation.path === reference);
  if (matches.length !== 1) throw new Error(matches.length ? "Operation reference is ambiguous" : "Unknown operation reference");
  return matches[0]!;
}

function safeActor(value: string): string {
  return Array.from(value.replace(/[^A-Za-z0-9._:@+-]/gu, "-")).slice(0, 128).join("") || "primary-session";
}
