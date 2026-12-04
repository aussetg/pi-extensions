import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WorkflowRunDatabaseReader,
} from "../src/persistence/run-database.js";
import {
  WORKFLOW_RUN_DATABASE_FORMAT_VERSION,
  WORKFLOW_RUN_DATABASE_SQL,
} from "../src/persistence/run-database-schema.js";
import { DatabaseSync } from "../src/persistence/sqlite.js";
import {
  registerWorkflowWorklist,
  settleWorkflowWorklist,
  settleWorkflowWorklistItem,
  startWorkflowWorklistItem,
  workflowWorklistId,
} from "../src/runtime/worklist-contract.js";

const RUN_ID = `flow_${"1".repeat(32)}`;
const SOURCE_SITE = "worklist-000000";
const AT = "2026-08-20T10:00:00.000Z";
const LATER = "2026-08-20T10:01:00.000Z";
const LATEST = "2026-08-20T10:02:00.000Z";
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory =>
    fs.promises.rm(directory, { recursive: true, force: true })));
});

describe("workflow worklist contract", () => {
  it("uses worklist identity and monotonic ordered transitions", () => {
    const registered = registerWorkflowWorklist({
      runId: RUN_ID,
      sourceSite: SOURCE_SITE,
      occurrence: 0,
      title: "Ordered work",
      items: [{ key: "first", label: "First item" }],
      at: AT,
    });
    expect(registered.worklistId).toBe(
      workflowWorklistId(RUN_ID, SOURCE_SITE, 0),
    );
    expect(registered.worklistId).toMatch(/^worklist_[a-f0-9]{32}$/u);

    const active = startWorkflowWorklistItem(registered, "first", LATER);
    const itemSettled = settleWorkflowWorklistItem(
      active,
      "first",
      "completed",
      LATEST,
    );
    const completed = settleWorkflowWorklist(
      itemSettled,
      "completed",
      LATEST,
    );
    expect(completed).toMatchObject({
      status: "completed",
      settledCount: 1,
      endedAt: LATEST,
      items: [{ status: "completed", endedAt: LATEST }],
    });
  });

  it("defines only the fresh worklist schema at format 19", () => {
    expect(WORKFLOW_RUN_DATABASE_FORMAT_VERSION).toBe(19);
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(WORKFLOW_RUN_DATABASE_SQL);
      const names = (database.prepare(`
        SELECT name FROM sqlite_master
        WHERE type IN ('table', 'index') AND name LIKE 'worklist_%'
        ORDER BY name
      `).all() as Array<{ name: string }>).map(row => row.name);
      expect(names).toEqual([
        "worklist_groups",
        "worklist_groups_one_active",
        "worklist_groups_run_status",
        "worklist_items",
        "worklist_items_worklist_status",
      ]);
    } finally {
      database.close();
    }
  });

  it("rejects an old run database with the explicit rebuild error", async () => {
    const directory = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-old-format-"),
    );
    temporaryDirectories.push(directory);
    const databasePath = path.join(directory, "run.sqlite");
    const database = new DatabaseSync(databasePath);
    try {
      database.exec("PRAGMA journal_mode = WAL");
      database.exec(`
        CREATE TABLE run_database_metadata (
          singleton INTEGER PRIMARY KEY,
          format TEXT NOT NULL,
          format_version INTEGER NOT NULL,
          created_at TEXT NOT NULL
        ) STRICT
      `);
      database.prepare(`
        INSERT INTO run_database_metadata(
          singleton, format, format_version, created_at
        ) VALUES (1, 'pi-workflow-run-database', 11, ?)
      `).run(AT);
    } finally {
      database.close();
    }

    expect(() => WorkflowRunDatabaseReader.open(databasePath))
      .toThrow("Workflow database uses another format; rebuild it");
  });
});
