import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WorkflowScheduleRunner, type WorkflowScheduleTimerDelivery } from "../src/schedules/runner.js";
import { WorkflowScheduleDatabase, WorkflowScheduleDatabaseReader } from "../src/schedules/database.js";
import { WorkflowRunCatalog } from "../src/persistence/run-catalog.js";
import { createWorkflowScheduleDefinition } from "../src/schedules/contracts.js";
import { removeScheduleStorage } from "../src/schedules/remove-storage.js";
import { AT, SCHEDULE_ID, scheduleFixture } from "./fixtures/schedule-review.js";

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await removeScheduleStorage(root); });
const at = (ms: number) => new Date(Date.parse(AT) + ms).toISOString();
const occurrenceId = `occurrence_${"2".repeat(32)}` as const, runId = `flow_${"3".repeat(32)}`;
const invocation = "4".repeat(32);
async function fixture() {
  const f = await scheduleFixture(); roots.push(f.root);
  const databasePath = path.join(f.store.root, SCHEDULE_ID, "schedule.sqlite");
  const delivery: WorkflowScheduleTimerDelivery = {
    definitionHash: f.definition.definitionHash, systemdInvocationId: invocation, nominalAt: at(1),
  };
  const catalog = new WorkflowRunCatalog(path.join(f.agentDir, "workflow/runs"));
  const allocate = vi.spyOn(catalog, "allocate");
  const validate = vi.fn().mockRejectedValue(new Error("fixture stops before physical materialization"));
  const authority = { validate };
  const runner = (now = 30) => new WorkflowScheduleRunner({ store: f.store, catalog, inbox: false,
    now: () => new Date(at(now)), occurrenceId: () => occurrenceId, coordinator: { launch: vi.fn() } });
  const read = () => {
    const db = WorkflowScheduleDatabaseReader.open(databasePath);
    try { db.validateIntegrity(); return { state: db.readState(), occurrences: db.listOccurrencesPage() }; }
    finally { db.close(); }
  };
  function seed(status: "preparing" | "launched" | "skipped" | "failed") {
    const db = WorkflowScheduleDatabase.open(databasePath);
    try {
      const result = db.createOccurrence({ expectedRevision: 1, occurrenceId,
        trigger: { kind: "timer", triggeredAt: at(2), nominalAt: delivery.nominalAt, systemdInvocationId: invocation },
        ...(status !== "skipped" ? { runId, definition: f.definition } : {}),
        expectedDefinitionHash: delivery.definitionHash, at: at(2) });
      if (status !== "preparing") db.finishOccurrence({ expectedStateRevision: result.state.revision,
        expectedOccurrenceRevision: 1, occurrenceId, status, at: at(3),
        ...(status === "skipped" || status === "failed" ? { reason: { code: "fixture-stop", summary: "Fixture disposition", retryable: false } } : {}) });
      return read().occurrences[0]!;
    } finally { db.close(); }
  }
  return { ...f, databasePath, delivery, allocate, authority, validate, runner, read, seed };
}

it.each(["launched", "failed", "skipped"] as const)("reuses %s delivery after 15 minutes without allocation or budget change", async status => {
  const f = await fixture(), prior = f.seed(status), before = f.read();
  const result = await f.runner(15 * 60_000).runTimer(SCHEDULE_ID, f.delivery, f.authority);
  expect(result).toMatchObject({ occurrence: prior });
  expect(f.read()).toEqual(before);
  expect(f.allocate).not.toHaveBeenCalled(); expect(f.validate).not.toHaveBeenCalled();
});

it("deduplicates a different systemd invocation for the same generation and elapse", async () => {
  const f = await fixture(), prior = f.seed("launched"), before = f.read();
  expect(await f.runner().runTimer(SCHEDULE_ID, { ...f.delivery, systemdInvocationId: "5".repeat(32) }, f.authority))
    .toMatchObject({ occurrence: prior });
  const db = WorkflowScheduleDatabase.open(f.databasePath);
  try {
    const duplicate = db.createOccurrence({ expectedRevision: before.state.revision,
      occurrenceId: `occurrence_${"6".repeat(32)}`, expectedDefinitionHash: f.delivery.definitionHash,
      trigger: { kind: "timer", triggeredAt: at(30), nominalAt: f.delivery.nominalAt, systemdInvocationId: "7".repeat(32) },
      runId: `flow_${"8".repeat(32)}`, definition: f.definition, at: at(30) });
    expect(duplicate.occurrence).toEqual(prior);
  } finally { db.close(); }
  expect(f.read()).toEqual(before); expect(f.allocate).not.toHaveBeenCalled();
  await expect(f.runner().runTimer(SCHEDULE_ID, {
    ...f.delivery, systemdInvocationId: "5".repeat(32), nominalAt: at(20),
  }, f.authority)).rejects.toThrow("changed generation or elapse");
  expect(f.read()).toEqual(before);
});

it("resumes only the original preparing reservation and retains its later disposition", async () => {
  const f = await fixture(); f.seed("preparing");
  const first = await f.runner().runTimer(SCHEDULE_ID, f.delivery, f.authority);
  expect(first).toMatchObject({ occurrence: { occurrenceId, runId, status: "failed" } });
  const retained = f.read();
  expect(await f.runner(900_000).runTimer(SCHEDULE_ID, f.delivery, f.authority)).toMatchObject({ occurrence: retained.occurrences[0] });
  expect(f.allocate).not.toHaveBeenCalled(); expect(f.validate).toHaveBeenCalledOnce();
  expect(f.read()).toEqual(retained);
});

it("refuses reuse of an invocation with a changed elapse", async () => {
  const f = await fixture(); f.seed("launched"); const before = f.read();
  await expect(f.runner().runTimer(SCHEDULE_ID, { ...f.delivery, nominalAt: at(10) }, f.authority))
    .rejects.toThrow("changed generation or elapse");
  expect(f.read()).toEqual(before); expect(f.allocate).not.toHaveBeenCalled();
});

it.each([0, 19, 20])("refuses an elapse at or before a pause/resume cutoff (%d ms)", async ms => {
  const f = await fixture(), db = WorkflowScheduleDatabase.open(f.databasePath);
  try {
    db.transitionState({ expectedRevision: 1, status: "paused", at: at(10) });
    db.transitionState({ expectedRevision: 2, status: "enabled", at: at(20) });
  } finally { db.close(); }
  const before = f.read();
  expect(await f.runner().runTimer(SCHEDULE_ID, { ...f.delivery, nominalAt: at(ms) }, f.authority))
    .toMatchObject({ ignored: "stale-delivery" });
  expect(f.read()).toEqual(before); expect(f.allocate).not.toHaveBeenCalled();
});

it("admits a fresh elapse after resume while refusing missing generation or realtime evidence", async () => {
  const f = await fixture(), db = WorkflowScheduleDatabase.open(f.databasePath);
  try {
    db.transitionState({ expectedRevision: 1, status: "paused", at: at(10) });
    db.transitionState({ expectedRevision: 2, status: "enabled", at: at(20) });
    expect(() => db.createOccurrence({ expectedRevision: 3, occurrenceId,
      trigger: { kind: "timer", triggeredAt: at(30) }, runId, definition: f.definition, at: at(30) })).toThrow("exact generation");
  } finally { db.close(); }
  await expect(f.runner().runTimer(SCHEDULE_ID, { systemdInvocationId: invocation } as never, f.authority)).rejects.toThrow();
  expect(f.allocate).not.toHaveBeenCalled();
  const result = await f.runner().runTimer(SCHEDULE_ID, { ...f.delivery, nominalAt: at(21) }, f.authority);
  expect(result).toMatchObject({ occurrence: { status: "failed", definitionHash: f.delivery.definitionHash } });
  expect(f.allocate).toHaveBeenCalledOnce(); expect(f.validate).toHaveBeenCalledOnce();
});

it("does not lend replacement authority to a worker delayed before its schedule lock", async () => {
  const f = await fixture();
  let release!: () => void, waiting!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { waiting = resolve; });
  const original = f.store.withScheduleLock.bind(f.store);
  let first = true;
  vi.spyOn(f.store, "withScheduleLock").mockImplementation(async (id, body) => {
    if (first) { first = false; waiting(); await gate; }
    return original(id, body);
  });
  const delayed = f.runner().runTimer(SCHEDULE_ID, f.delivery, f.authority);
  await entered;
  const { definitionHash: _hash, ...body } = f.definition;
  const replacement = createWorkflowScheduleDefinition({ ...body, createdAt: at(10), name: "new-calendar",
    calendar: { ...body.calendar, onCalendar: "*-*-* 01:00:00 UTC" } });
  try {
    await f.store.replaceDefinition({ expectedStateRevision: 1, expectedDefinitionHash: f.definition.definitionHash,
      definition: replacement, template: f.template, at: at(10) });
    const db = WorkflowScheduleDatabase.open(f.databasePath);
    try { db.transitionState({ expectedRevision: 2, status: "enabled", at: at(20) }); } finally { db.close(); }
  } finally { release(); }
  expect(await delayed).toMatchObject({ ignored: "stale-delivery" });
  expect(f.read().occurrences).toEqual([]); expect(f.allocate).not.toHaveBeenCalled();
  // Even an old delivery that pins the newly read definition cannot cross its
  // enabled-time cutoff: systemd's realtime elapse remains the old value.
  expect(await f.runner().runTimer(SCHEDULE_ID, { ...f.delivery, definitionHash: replacement.definitionHash }, f.authority))
    .toMatchObject({ ignored: "stale-delivery" });
});
