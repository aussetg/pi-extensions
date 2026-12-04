import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { afterEach, expect, it } from "vitest";
import { withFileLock } from "../src/utils/file-lock.js";
import { WorkflowScheduleUnitManager } from "../src/systemd/schedule-units.js";
import { WorkflowRunCatalog } from "../src/persistence/run-catalog.js";
import { WorkflowScheduleDatabase } from "../src/schedules/database.js";
import { inspectWorkflowScheduleGlobalAdmission } from "../src/schedules/admission.js";
import { createWorkflowScheduleDefinition } from "../src/schedules/contracts.js";
import { removeScheduleStorage } from "../src/schedules/remove-storage.js";
import { AT, SCHEDULE_ID, scheduleFixture } from "./fixtures/schedule-review.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await removeScheduleStorage(root); });
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function fixture() { const f = await scheduleFixture(); roots.push(f.root); return f; }

it.each(["schedule", "admission", "units"] as const)("serializes six %s contenders despite an obsolete stale PID directory", async kind => {
  const f = await fixture();
  const unitDirectory = path.join(f.root, "units");
  await fs.promises.mkdir(unitDirectory, { mode: 0o700 });
  const manager = new WorkflowScheduleUnitManager({ unitDirectory, scheduleRoot: f.store.root, agentDir: f.agentDir });
  const file = kind === "schedule" ? path.join(f.store.root, `${SCHEDULE_ID}.lock`)
    : kind === "admission" ? path.join(f.store.root, ".admission.lock")
    : path.join(unitDirectory, ".pi-workflow-schedule-units.lock");
  await fs.promises.mkdir(file);
  await fs.promises.writeFile(path.join(file, "owner.json"), '{"pid":2147483647}\n');
  let active = 0, maximum = 0, entered = 0;
  const body = async () => { maximum = Math.max(maximum, ++active); entered++; await delay(25); active--; };
  const run = () => kind === "schedule" ? f.store.withScheduleLock(SCHEDULE_ID, body)
    : kind === "admission" ? f.store.withAdmissionLock(body) : (manager as any).withUnitLock(body);
  await Promise.all(Array.from({ length: 6 }, run));
  expect({ maximum, entered, active }).toEqual({ maximum: 1, entered: 6, active: 0 });
  expect((await fs.promises.stat(`${file}.flock`)).isFile()).toBe(true);
  expect(await fs.promises.readFile(path.join(file, "owner.json"), "utf8")).toContain("2147483647");
  await expect(run()).resolves.toBeUndefined();
}, 15_000);

it.each(["schedule", "admission", "units"])("releases %s kernel ownership after SIGKILL, retaining one lock inode", async kind => {
  const f = await fixture(), file = path.join(f.root, `${kind}.flock`);
  const source = await fs.promises.readFile(path.resolve("src/utils/file-lock.ts"), "utf8");
  const modulePath = path.join(f.root, "lock.mjs");
  await fs.promises.writeFile(modulePath, ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).outputText);
  const child = spawn("/usr/bin/node", ["--input-type=module", "-e", `
    import { withFileLock } from ${JSON.stringify(pathToFileURL(modulePath).href)};
    await withFileLock(${JSON.stringify(file)}, async () => {
      console.log("HELD"); await new Promise(resolve => setInterval(resolve, 10000));
    });`], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once("data", value => value.toString().includes("HELD") ? resolve() : reject(new Error(value.toString())));
      child.once("error", reject); child.once("exit", code => reject(new Error(`premature exit ${code}`)));
    });
    const before = await fs.promises.stat(file);
    let entered = false;
    const pending = withFileLock(file, async () => { entered = true; });
    await delay(50);
    expect(entered).toBe(false);
    const closed = once(child, "close");
    child.kill("SIGKILL");
    await closed;
    await pending;
    expect(entered).toBe(true);
    expect((await fs.promises.stat(file)).ino).toBe(before.ino);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { const closed = once(child, "close"); child.kill("SIGKILL"); await closed; }
  }
}, 15_000);

it("admits at most four of five simultaneous reservations in real schedule databases", async () => {
  const f = await fixture(), catalog = new WorkflowRunCatalog(path.join(f.agentDir, "workflow/runs"));
  const { definitionHash: _hash, ...body } = f.definition;
  const definitions = [f.definition];
  for (let n = 2; n <= 5; n++) {
    const definition = createWorkflowScheduleDefinition({ ...body, scheduleId: `schedule_${String(n).repeat(32)}` });
    definitions.push(definition);
    await f.store.create({ definition, template: f.template, initialStatus: "enabled" });
  }
  const results = await Promise.all(definitions.map((definition, n) =>
    f.store.withScheduleLock(definition.scheduleId, () => f.store.withAdmissionLock(async () => {
      const admission = await inspectWorkflowScheduleGlobalAdmission({ store: f.store, catalog, limit: 4 });
      if (admission.used >= 4) return false;
      await delay(10);
      const db = WorkflowScheduleDatabase.open(path.join(f.store.root, definition.scheduleId, "schedule.sqlite"));
      try {
        db.createOccurrence({ expectedRevision: 1, occurrenceId: `occurrence_${String(n + 1).repeat(32)}`,
          runId: `flow_${String(n + 1).repeat(32)}`, definition, trigger: { kind: "manual", triggeredAt: AT }, at: AT });
      } finally { db.close(); }
      return true;
    }))));
  expect(results.filter(Boolean)).toHaveLength(4);
  expect(await inspectWorkflowScheduleGlobalAdmission({ store: f.store, catalog, limit: 4 })).toMatchObject({ used: 4, preparingOccurrences: 4 });
}, 15_000);

it("releases ownership on body failure and rejects symlink/hardlink lock aliases", async () => {
  const f = await fixture(), file = path.join(f.root, "guard");
  await expect(withFileLock(file, async () => { throw new Error("body failed"); })).rejects.toThrow("body failed");
  await expect(withFileLock(file, async () => 42)).resolves.toBe(42);
  const link = path.join(f.root, "link");
  await fs.promises.symlink(file, link);
  await expect(withFileLock(link, async () => 0)).rejects.toThrow();
  await fs.promises.unlink(link);
  await fs.promises.link(file, link);
  await expect(withFileLock(file, async () => 0)).rejects.toThrow("Unsafe lock");
  await fs.promises.unlink(link);
});
