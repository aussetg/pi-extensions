import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WorkflowRunCatalog, workflowShortRunIds, type WorkflowRunCatalogEntry } from "../persistence/run-catalog.js";
import {
  WorkflowRunDatabase,
  WorkflowRunDatabaseReader,
} from "../persistence/run-database.js";
import { SqliteChangeWaiter } from "../persistence/sqlite-change-waiter.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import {
  WorkflowCoordinatorAlreadyRunningError,
  type WorkflowCoordinatorRuntime,
} from "./coordinator-service.js";
import type { WorkflowDeletionChallenge, WorkflowHumanChallenge, WorkflowRunSummary } from "./named-workflow-types.js";
import {
  WorkflowPrivilegedPhysicalClient,
} from "./privileged-physical-client.js";
import type {
  BtrfsSubvolumeInspection,
} from "../workspaces/btrfs-native.js";
import {
  workflowUsesPrivilegedWorkspace,
} from "../proposals/workflow-authority.js";
import {
  deleteWorkflowPrivilegedEvidence,
} from "./privileged-launch-client.js";
import {
  inspectWorkflowStorageReserve,
  WorkflowStorageExhaustionError,
} from "../workspaces/storage-policy.js";

const CONTROL_WAIT_TIMEOUT_MS = 10_000;

export class WorkflowControlClient {
  constructor(
    readonly catalog: WorkflowRunCatalog,
    readonly coordinator: WorkflowCoordinatorRuntime,
  ) {}

  pause(runRef: string, ctx: ExtensionContext) { return this.simple(runRef, "pause", ctx); }
  resume(runRef: string, ctx: ExtensionContext) { return this.simple(runRef, "resume", ctx); }
  stop(runRef: string, ctx: ExtensionContext) { return this.simple(runRef, "stop", ctx); }

  async stopEffect(runRef: string, operationRef: string, ctx: ExtensionContext): Promise<WorkflowRunSummary> {
    const entry = await this.catalog.resolve(runRef);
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

  async deletionChallenge(runRef: string, _ctx: ExtensionContext): Promise<WorkflowDeletionChallenge> {
    const entry = await this.catalog.resolve(runRef);
    const database = WorkflowRunDatabase.open(entry.paths.database);
    try {
      const summary = await this.summaryFrom(database);
      if (!new Set(["completed", "failed", "stopped"]).has(summary.status)) throw new Error("Workflow run is not terminal");
      return { summary, token: stableHash({ kind: "run-deletion", runId: summary.runId, revision: summary.revision }) };
    } finally { database.close(); }
  }

  async deleteRun(runRef: string, challenge: string, ctx: ExtensionContext): Promise<void> {
    const prepared = await this.deletionChallenge(runRef, ctx);
    if (prepared.token !== challenge) throw new Error("Workflow deletion challenge is stale");
    const entry = await this.catalog.resolve(prepared.summary.runId);
    const state = await this.coordinator.inspect(entry.paths.root);
    if (["active", "activating", "deactivating", "reloading"].includes(state.activeState)) throw new Error("Workflow coordinator is active");
    await this.catalog.assertNotRetained(prepared.summary.runId);
    const reader = WorkflowRunDatabaseReader.open(entry.paths.database);
    const proposalNative = (() => {
      try {
        return workflowUsesPrivilegedWorkspace(
          reader.readRun().capabilities,
        );
      } finally {
        reader.close();
      }
    })();
    if (proposalNative) {
      await deleteWorkflowPrivilegedEvidence(prepared.summary.runId);
    } else {
      await retireRunPhysicalAuthority(entry, ctx.signal);
    }
    await this.catalog.delete(prepared.summary.runId);
  }

  private async simple(runRef: string, kind: "pause" | "resume" | "stop", ctx: ExtensionContext) {
    const entry = await this.catalog.resolve(runRef);
    const database = WorkflowRunDatabase.open(entry.paths.database);
    let requestId: string;
    try { requestId = this.enqueue(database, kind, ctx); } finally { database.close(); }
    await this.awaitControlRequest(entry, requestId, ctx.signal);
    return await this.summary(entry);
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
    const database = WorkflowRunDatabase.open(entry.paths.database);
    try { return await this.summaryFrom(database); } finally { database.close(); }
  }

  private async summaryFrom(database: WorkflowRunDatabase): Promise<WorkflowRunSummary> {
    const run = database.readRun();
    const ids = (await this.catalog.list()).map(entry => entry.runId);
    return {
      runId: run.runId,
      shortRunId: workflowShortRunIds(ids).get(run.runId) ?? run.runId.slice(5, 13),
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

async function retireRunPhysicalAuthority(
  entry: WorkflowRunCatalogEntry,
  signal?: AbortSignal,
): Promise<void> {
  const database = WorkflowRunDatabase.open(entry.paths.database);
  try {
    const run = database.readRun();
    const objects = new Map<string, {
      parent: string;
      objectId: string;
      inspection: BtrfsSubvolumeInspection;
    }>();
    const add = (
      parent: string,
      objectId: string,
      inspection: BtrfsSubvolumeInspection,
    ) => {
      const key = path.join(parent, objectId);
      const prior = objects.get(key);
      if (
        prior
        && prior.inspection.subvolumeUuid !== inspection.subvolumeUuid
      ) {
        throw new Error(
          `Workflow deletion found conflicting physical authority at ${key}`,
        );
      }
      objects.set(key, { parent, objectId, inspection });
    };
    for (const checkpoint of database.listPhysicalWorkspaceCheckpoints()) {
      for (const root of checkpoint.roots) {
        add(
          root.objectParent,
          checkpoint.objectId,
          root.inspection as unknown as BtrfsSubvolumeInspection,
        );
      }
    }
    for (const generation of database.listWorkspaceGenerations()) {
      for (const root of generation.roots) {
        add(
          root.objectParent,
          generation.storageName,
          root.inspection as unknown as BtrfsSubvolumeInspection,
        );
      }
    }
    for (const object of database.listSubvolumeObjects()) {
      add(
        entry.paths.trees,
        object.storageName,
        object.inspection as BtrfsSubvolumeInspection,
      );
    }
    if (!objects.size && !database.listRunStorageQuotas().length) return;
    const physical = await WorkflowPrivilegedPhysicalClient.open(
      physicalReleaseRoot(),
      {
        requireRootOwnership: Boolean(
          process.env.PI_WORKFLOW_RELEASE_ROOT,
        ),
      },
    );
    const quotaRoots = new Map<string, string>();
    for (const object of [...objects.values()].sort((left, right) =>
      Number(left.inspection.readOnly)
        - Number(right.inspection.readOnly))) {
      signal?.throwIfAborted();
      quotaRoots.set(object.inspection.filesystemUuid, object.parent);
      const target = path.join(object.parent, object.objectId);
      if (await pathExists(target)) {
        await physical.retireSubvolume({
          ...object,
          ...(signal ? { signal } : {}),
        });
      }
      database.retireRunStorageQuotaMember({
        filesystemUuid: object.inspection.filesystemUuid,
        subvolumeUuid: object.inspection.subvolumeUuid,
        at: new Date().toISOString(),
      });
    }
    for (const durableQuota of database.listRunStorageQuotas()) {
      if (durableQuota.state === "removed") continue;
      let quota = durableQuota;
      const root = quotaRoots.get(quota.filesystemUuid);
      if (!root || !await pathExists(root)) {
        throw new Error(
          `Workflow deletion lost quota root ${quota.filesystemUuid}`,
        );
      }
      if (quota.state !== "cleanup-pending") {
        try {
          const current = await physical.inspectRunQuota({
            root,
            runId: run.runId,
            filesystemUuid: quota.filesystemUuid,
            metadataUuid: quota.metadataUuid,
            ...(signal ? { signal } : {}),
          });
          const observedAt = new Date().toISOString();
          quota = database.recordRunStorageQuota({
            filesystemUuid: quota.filesystemUuid,
            metadataUuid: quota.metadataUuid,
            qgroupId: current.qgroupId,
            statusFlags: current.statusFlags,
            referencedBytes: current.referencedBytes,
            exclusiveBytes: current.exclusiveBytes,
            maximumExclusiveBytes: current.maximumExclusiveBytes,
            receiptHash: stableHash({
              format: "pi-workflow-run-quota-cleanup-observation",
              runId: run.runId,
              ...current,
              observedAt,
            }),
            observedAt,
          });
        } catch (error) {
          if (
            !(error instanceof WorkflowStorageExhaustionError)
            || error.kind !== "quota"
          ) {
            throw error;
          }
          quota = database.markRunStorageQuotaExceeded({
            filesystemUuid: quota.filesystemUuid,
            at: new Date().toISOString(),
          });
        }
        const reserve = await inspectWorkflowStorageReserve(
          root,
          "mutation",
        );
        const observedAt = new Date().toISOString();
        database.recordRunStorageObservation({
          filesystemUuid: quota.filesystemUuid,
          kind: "cleanup",
          capacityBytes: reserve.capacityBytes,
          availableBytes: reserve.availableBytes,
          requiredReserveBytes: reserve.requiredBytes,
          ...(quota.referencedBytes
            ? { referencedBytes: quota.referencedBytes }
            : {}),
          ...(quota.exclusiveBytes
            ? { exclusiveBytes: quota.exclusiveBytes }
            : {}),
          observedAt,
        });
        quota = database.beginRunStorageQuotaCleanup({
          filesystemUuid: quota.filesystemUuid,
          at: observedAt,
        });
      }
      await physical.removeRunQuota({
        root,
        runId: run.runId,
        filesystemUuid: quota.filesystemUuid,
        metadataUuid: quota.metadataUuid,
        ...(signal ? { signal } : {}),
      });
      database.completeRunStorageQuotaCleanup({
        filesystemUuid: quota.filesystemUuid,
        at: new Date().toISOString(),
      });
    }
  } finally {
    database.close();
  }
}

function physicalReleaseRoot(): string {
  const configured = process.env.PI_WORKFLOW_RELEASE_ROOT;
  if (
    configured
    && path.isAbsolute(configured)
    && path.resolve(configured) === configured
  ) {
    return configured;
  }
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../..",
  );
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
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
