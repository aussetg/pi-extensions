import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WorkflowScheduleRunner } from "../src/schedules/runner.js";
import { WorkflowScheduleDatabase, WorkflowScheduleDatabaseReader } from "../src/schedules/database.js";
import { WorkflowRunCatalog } from "../src/persistence/run-catalog.js";
import { WorkflowCoordinatorAlreadyRunningError } from "../src/runtime/coordinator-service.js";
import { removeScheduleStorage } from "../src/schedules/remove-storage.js";
import { AT, SCHEDULE_ID, scheduleFixture } from "./fixtures/schedule-review.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await removeScheduleStorage(root); });
const occurrenceId = `occurrence_${"2".repeat(32)}` as const, runId = `flow_${"3".repeat(32)}`;
async function fixture() {
  const f = await scheduleFixture(); roots.push(f.root);
  const stored = await f.store.inspect(SCHEDULE_ID);
  const db = WorkflowScheduleDatabase.open(stored.paths.database);
  try {
    const reserved = db.createOccurrence({ expectedRevision: 1, occurrenceId, runId, definition: f.definition,
      trigger: { kind: "manual", triggeredAt: AT }, at: AT });
    db.finishOccurrence({ expectedStateRevision: reserved.state.revision, expectedOccurrenceRevision: 1,
      occurrenceId, status: "launched", runId, at: AT });
  } finally { db.close(); }
  const launch = vi.fn().mockRejectedValue(new Error("backend rejected")), inspect = vi.fn().mockResolvedValue({ activeState: "inactive" });
  const runner = () => new WorkflowScheduleRunner({ store: f.store,
    catalog: new WorkflowRunCatalog(path.join(f.agentDir, "workflow/runs")), coordinator: { launch, inspect },
    inbox: false, now: () => new Date(AT) });
  const read = () => {
    const db = WorkflowScheduleDatabaseReader.open(stored.paths.database);
    try { db.validateIntegrity(); return { state: db.readState(), occurrence: db.readOccurrence(occurrenceId)!, dispatches: db.listDispatches(occurrenceId) }; }
    finally { db.close(); }
  };
  // Exercise the actual dispatch owner and SQLite on an already reserved run;
  // no materializer or physical launch occurs in this bounded fixture.
  const dispatch = () => (runner() as any).dispatchCoordinator(stored, read().occurrence, `/retained/${runId}`);
  return { ...f, launch, inspect, read, dispatch };
}

it("counts three unconfirmed dispatches across fresh owners and blocks a fourth without minting a run", async () => {
  const f = await fixture();
  for (let i = 1; i <= 3; i++) {
    await expect(f.dispatch()).rejects.toThrow("backend rejected");
    expect(f.read().state).toMatchObject({ launchedRuns: 1, consecutiveFailures: i });
    expect(f.read().occurrence).toMatchObject({ status: "launched", runId });
  }
  expect(f.read().state.status).toBe("blocked");
  expect(f.read().dispatches).toHaveLength(3);
  expect(await f.dispatch()).toBe("dispatch-blocked");
  expect(f.launch).toHaveBeenCalledTimes(3);
});

it.each(["lost-response", "already-running", "success"] as const)("resets failures only after %s is acknowledged", async mode => {
  const f = await fixture();
  await expect(f.dispatch()).rejects.toThrow();
  if (mode === "lost-response") f.inspect.mockResolvedValue({ activeState: "active" });
  else if (mode === "already-running") f.launch.mockRejectedValue(new WorkflowCoordinatorAlreadyRunningError(runId, "fixture.service"));
  else f.launch.mockResolvedValue({});
  await f.dispatch();
  expect(f.read().state).toMatchObject({ launchedRuns: 1, consecutiveFailures: 0, status: "enabled" });
  expect(f.read().dispatches.map(e => e.outcome)).toEqual(["unconfirmed", "acknowledged"]);
});

it("bounds unavailable inspection without pretending that execution was absent", async () => {
  const f = await fixture();
  f.inspect.mockRejectedValue(new Error("inspection unavailable"));
  await expect(f.dispatch()).rejects.toThrow();
  expect(f.read().dispatches[0]).toMatchObject({ outcome: "unconfirmed",
    reason: { code: "coordinator-dispatch-unconfirmed", details: { observedState: "unavailable", runId } } });
});
