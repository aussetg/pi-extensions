import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkflowScheduleDefinition, createWorkflowScheduleChallenge } from "../src/schedules/contracts.js";
import { WorkflowScheduleStore } from "../src/schedules/store.js";
import { WorkflowScheduleDeploymentManager, type WorkflowScheduleUnitController } from "../src/schedules/deployment.js";
import { WorkflowScheduleDatabase, WorkflowScheduleDatabaseReader } from "../src/schedules/database.js";
import { WorkflowScheduleRunner } from "../src/schedules/runner.js";
import { WorkflowRunCatalog, workflowRunPaths } from "../src/persistence/run-catalog.js";
import { removeScheduleStorage } from "../src/schedules/remove-storage.js";
import { AT, EXPIRY, SCHEDULE_ID, scheduleFixture } from "./fixtures/schedule-review.js";

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await removeScheduleStorage(root); });
async function fixture(capsule = false) { const f = await scheduleFixture(capsule); roots.push(f.root); return f; }
const occurrenceId = `occurrence_${"2".repeat(32)}` as const, runId = `flow_${"3".repeat(32)}`;

describe("fresh schedule replacement recovery", () => {
  it.each(["replace-after-marker", "replace-after-revision", "replace-after-database"] as const)(
    "recovers accepted inputs at %s after the session and sources are gone", async point => {
      const f = await fixture(true);
      const { definitionHash: _hash, ...body } = f.definition;
      const replacement = createWorkflowScheduleDefinition({ ...body, name: "replacement" });
      const interrupted = new WorkflowScheduleStore({ root: f.store.root, fault: p => {
        if (p === point) throw new Error("interrupted replacement");
      } });
      await expect(interrupted.replaceDefinition({
        expectedStateRevision: 1, expectedDefinitionHash: f.definition.definitionHash,
        definition: replacement, template: f.template, at: AT,
      })).rejects.toThrow("interrupted replacement");
      await expect(f.store.inspect(SCHEDULE_ID)).rejects.toThrow("incomplete definition");
      // Recovery needs the complete stored capsule, never its original source.
      await fs.promises.rename(path.join(f.agentDir, "workflow/probe.flow.ts"), path.join(f.root, "removed-source"));
      const fresh = new WorkflowScheduleStore({ root: f.store.root });
      await fresh.recoverDefinitions();
      const recovered = await fresh.inspect(SCHEDULE_ID);
      expect(recovered.definition).toEqual(replacement);
      expect(recovered.state).toMatchObject({ status: "paused", revision: 2 });
      expect(recovered.definitions).toHaveLength(2);
      await fresh.recoverDefinitions();
      expect((await fresh.inspect(SCHEDULE_ID)).state).toEqual(recovered.state);
    },
  );

  it("refuses changed stored replacement input without removing its intent", async () => {
    const f = await fixture();
    const { definitionHash: _hash, ...body } = f.definition;
    const replacement = createWorkflowScheduleDefinition({ ...body, name: "replacement" });
    const store = new WorkflowScheduleStore({ root: f.store.root, fault: p => { if (p === "replace-after-marker") throw new Error("stop"); } });
    await expect(store.replaceDefinition({ expectedStateRevision: 1, expectedDefinitionHash: f.definition.definitionHash,
      definition: replacement, template: f.template, at: AT })).rejects.toThrow("stop");
    const directory = path.join(f.store.root, SCHEDULE_ID), marker = path.join(directory, "pending-definition.json");
    const before = await fs.promises.readFile(marker);
    await fs.promises.writeFile(path.join(directory, "definitions", `.revision-${replacement.definitionHash.slice(7)}-accepted`, "definition.json"), "{}\n");
    await expect(f.store.recoverDefinition(SCHEDULE_ID)).rejects.toThrow();
    expect(await fs.promises.readFile(marker)).toEqual(before);
    const reader = WorkflowScheduleDatabaseReader.open(path.join(directory, "schedule.sqlite"));
    try { expect(reader.readState().definitionHash).toBe(f.definition.definitionHash); } finally { reader.close(); }
  });
});

describe("serialized lease admission", () => {
  it.each([-1, 0, 1])("checks current time at expiry %+i ms after waiting for global admission", async offset => {
    const f = await fixture();
    let now = new Date(Date.parse(EXPIRY) - 1);
    const original = f.store.withAdmissionLock.bind(f.store);
    vi.spyOn(f.store, "withAdmissionLock").mockImplementation(body => original(async () => {
      now = new Date(Date.parse(EXPIRY) + offset);
      return body();
    }));
    const catalog = new WorkflowRunCatalog(path.join(f.agentDir, "workflow/runs"));
    const allocation = vi.fn(() => ({ runId, paths: workflowRunPaths(catalog.root, runId) }));
    vi.spyOn(catalog, "allocate").mockImplementation(allocation);
    // A failing authority retains proof of the committed, timely reservation.
    const validate = vi.fn().mockRejectedValue(new Error("fixture stops before materialization"));
    const runner = new WorkflowScheduleRunner({ store: f.store, catalog, now: () => now, inbox: false,
      occurrenceId: () => occurrenceId, coordinator: { launch: vi.fn() } });
    const result = await runner.runManual(SCHEDULE_ID, { validate });
    if (offset < 0) {
      expect(allocation).toHaveBeenCalledOnce();
      expect(result.occurrence).toMatchObject({ runId, status: "failed", createdAt: now.toISOString() });
    } else {
      expect(allocation).not.toHaveBeenCalled();
      expect(validate).not.toHaveBeenCalled();
      expect(result.state.status).toBe("expired");
      expect(result.occurrence).toMatchObject({ status: "skipped", reason: { code: "lease-expired" } });
      expect(result.occurrence.runId).toBeUndefined();
    }
  });

  it.each([-1, 0, 1])("enforces the lease again at SQLite reservation (%+i ms)", async offset => {
    const f = await fixture(), at = new Date(Date.parse(EXPIRY) + offset).toISOString();
    const db = WorkflowScheduleDatabase.open(path.join(f.store.root, SCHEDULE_ID, "schedule.sqlite"));
    const input = { expectedRevision: 1, occurrenceId, trigger: { kind: "manual" as const, triggeredAt: AT },
      runId, definition: f.definition, at };
    try {
      if (offset < 0) {
        const first = db.createOccurrence(input);
        expect(first.occurrence.createdAt).toBe(at);
        expect(db.createOccurrence(input)).toEqual(first);
      } else {
        expect(() => db.createOccurrence(input)).toThrow("expired");
        expect(db.readPreparingOccurrence()).toBeUndefined();
        expect(db.readState().revision).toBe(1);
      }
    } finally { db.close(); }
  });

  it("resumes a timely run-bearing reservation after expiry without allocating again", async () => {
    const f = await fixture(), at = new Date(Date.parse(EXPIRY) - 1).toISOString();
    const db = WorkflowScheduleDatabase.open(path.join(f.store.root, SCHEDULE_ID, "schedule.sqlite"));
    try { db.createOccurrence({ expectedRevision: 1, occurrenceId, runId, definition: f.definition,
      trigger: { kind: "manual", triggeredAt: AT }, at }); } finally { db.close(); }
    const catalog = new WorkflowRunCatalog(path.join(f.agentDir, "workflow/runs"));
    const allocate = vi.spyOn(catalog, "allocate");
    const validate = vi.fn().mockRejectedValue(new Error("recovery reached"));
    const runner = new WorkflowScheduleRunner({ store: f.store, catalog, inbox: false,
      now: () => new Date(Date.parse(EXPIRY) + 1000), coordinator: { launch: vi.fn() } });
    const result = await runner.recover(SCHEDULE_ID, { validate });
    expect(validate).toHaveBeenCalledOnce();
    expect(allocate).not.toHaveBeenCalled();
    expect(result.occurrence?.runId).toBe(runId);
  });
});

function units(root: string): WorkflowScheduleUnitController {
  return { scheduleRoot: root, remove: vi.fn(async () => {}), disable: vi.fn(async () => {}) } as unknown as WorkflowScheduleUnitController;
}
async function deletionChallenge(f: Awaited<ReturnType<typeof fixture>>) {
  const stored = await f.store.inspect(SCHEDULE_ID);
  return createWorkflowScheduleChallenge({ action: "delete", scheduleId: SCHEDULE_ID, definitionHash: stored.definition.definitionHash,
    stateRevision: stored.state.revision, stateStatus: stored.state.status, launchedRuns: stored.state.launchedRuns });
}
describe("revoked schedule storage removal", () => {
  it.each(["delete-after-intent", "delete-after-unit-removal", "delete-after-detach", "delete-after-storage-removal"] as const)(
    "recovers capsule deletion at %s in a fresh owner", async point => {
      const f = await fixture(true), challenge = await deletionChallenge(f);
      const controller = units(f.store.root);
      const deployment = new WorkflowScheduleDeploymentManager({ store: f.store, units: controller,
        fault: p => { if (p === point) throw new Error("interrupted deletion"); } });
      await expect(deployment.deleteSchedule(challenge as any)).rejects.toThrow("interrupted deletion");
      await expect(f.store.inspect(SCHEDULE_ID)).rejects.toThrow();
      const fresh = new WorkflowScheduleDeploymentManager({ store: new WorkflowScheduleStore({ root: f.store.root }), units: controller });
      expect(await fresh.recoverDeletions()).toEqual([{ scheduleId: SCHEDULE_ID, status: "deleted" }]);
      expect(await fresh.recoverDeletions()).toEqual([]);
      expect(await fs.promises.readdir(f.store.root)).toEqual([`${SCHEDULE_ID}.lock.flock`]);
      expect(await fs.promises.readFile(path.join(f.agentDir, "workflow/probe.flow.ts"), "utf8")).toContain("Schedule capsule fixture");
    },
  );

  it("recovers every individual unlink/rmdir interruption without requiring an intact template", async () => {
    const probe = await fixture();
    async function count(file: string): Promise<number> {
      const stat = await fs.promises.lstat(file);
      return 1 + (stat.isDirectory() ? (await Promise.all((await fs.promises.readdir(file)).map(n => count(path.join(file, n))))).reduce((a, b) => a + b, 0) : 0);
    }
    const total = await count(path.join(probe.store.root, SCHEDULE_ID));
    for (let ordinal = 1; ordinal <= total; ordinal++) {
      const store = new WorkflowScheduleStore({ root: path.join(probe.root, "removals", String(ordinal)) });
      await store.create({ definition: probe.definition, template: probe.template, initialStatus: "enabled" });
      const f = { ...probe, store }, challenge = await deletionChallenge(f);
      let removed = 0;
      const controller = units(f.store.root);
      const deployment = new WorkflowScheduleDeploymentManager({ store: f.store, units: controller, fault: p => {
        if (p === "delete-during-storage-removal" && ++removed === ordinal) throw new Error(`unlink ${ordinal}`);
      } });
      await expect(deployment.deleteSchedule(challenge as any)).rejects.toThrow(`unlink ${ordinal}`);
      const fresh = new WorkflowScheduleDeploymentManager({ store: new WorkflowScheduleStore({ root: f.store.root }), units: controller });
      expect(await fresh.recoverDeletions(), `unlink ${ordinal}`).toEqual([{ scheduleId: SCHEDULE_ID, status: "deleted" }]);
      expect(await fresh.store.list()).toEqual([]);
    }
  }, 60_000);
});
