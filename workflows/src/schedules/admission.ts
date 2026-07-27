import fs from "node:fs";
import type { WorkflowRunStatus } from "../persistence/run-database-types.js";
import { WorkflowRunCatalog } from "../persistence/run-catalog.js";
import { WorkflowScheduleStore } from "./store.js";

const RUN_DIRECTORY = /^flow_[a-f0-9]{32}$/u;

export interface WorkflowScheduleGlobalAdmission {
  limit: number;
  used: number;
  available: number;
  nonterminalRuns: number;
  preparingOccurrences: number;
}

export function isNonterminalScheduledWorkflowRun(
  status: WorkflowRunStatus,
): boolean {
  return status === "queued"
    || status === "running"
    || status === "waiting"
    || status === "paused";
}

export function normalizeWorkflowScheduleGlobalAdmissionLimit(
  value: number,
): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 64) {
    throw new TypeError(
      "Global scheduled workflow admission limit must be 1–64",
    );
  }
  return value;
}

/**
 * Count durable machine-global scheduled work. Callers admitting or
 * recovering occurrences hold the schedule-root admission lock while this
 * scan and any resulting publication are in flight.
 */
export async function inspectWorkflowScheduleGlobalAdmission(input: {
  store: WorkflowScheduleStore;
  catalog: WorkflowRunCatalog;
  limit: number;
}): Promise<WorkflowScheduleGlobalAdmission> {
  const limit = normalizeWorkflowScheduleGlobalAdmissionLimit(input.limit);
  await assertNoUnsafeRunDirectories(input.catalog.root);
  // Scan reservations first. Recovery publishes a run before it clears the
  // preparing occurrence, so this order cannot observe a gap between them.
  const preparing = await input.store.listPreparingOccurrences();
  const activeRunIds = new Set<string>();
  for (const entry of await input.catalog.list()) {
    if (entry.error || !entry.run) {
      throw new Error(
        `Global scheduled workflow admission cannot inspect run ${
          entry.runId
        }: ${entry.error ?? "run record is unavailable"}`,
      );
    }
    if (entry.run.origin.kind === "schedule"
      && isNonterminalScheduledWorkflowRun(entry.run.status)) {
      activeRunIds.add(entry.runId);
    }
  }

  let preparingOccurrences = 0;
  for (const occurrence of preparing) {
    if (!occurrence.runId || !activeRunIds.has(occurrence.runId)) {
      preparingOccurrences++;
    }
  }
  const used = activeRunIds.size + preparingOccurrences;
  return Object.freeze({
    limit,
    used,
    available: Math.max(0, limit - used),
    nonterminalRuns: activeRunIds.size,
    preparingOccurrences,
  });
}

async function assertNoUnsafeRunDirectories(root: string): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const unsafe = entries.find(entry =>
    RUN_DIRECTORY.test(entry.name)
    && (!entry.isDirectory() || entry.isSymbolicLink()));
  if (unsafe) {
    throw new Error(
      `Global scheduled workflow admission found unsafe run storage ${
        unsafe.name
      }`,
    );
  }
}
