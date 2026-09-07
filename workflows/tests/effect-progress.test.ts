import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  workflowDefinitionHash,
} from "../src/definition/workflow-identity.js";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import { runMeasurementInvocations } from "../src/measurements/progress.js";
import {
  WORKFLOW_EFFECT_PROGRESS_LIMITS,
  WorkflowRunDatabase,
  WorkflowRunDatabaseReader,
} from "../src/persistence/run-database.js";
import {
  WORKFLOW_RUN_DATABASE_FORMAT_VERSION,
  WORKFLOW_RUN_DATABASE_SQL,
} from "../src/persistence/run-database-schema.js";
import { DatabaseSync } from "../src/persistence/sqlite.js";
import {
  createWorkflowInvocationSnapshot,
  type WorkflowInvocationSnapshot,
} from "../src/persistence/workflow-invocation.js";
import { readWorkflowRunProjection } from "../src/projection/run-projection.js";
import type {
  WorkflowDefinitionRef,
} from "../src/registry/structured-workflows.js";
import {
  readWorkflowRegistryPolicy,
  workflowExposure,
} from "../src/registry/workflow-policy.js";
import { SqliteChangeWaiter } from "../src/persistence/sqlite-change-waiter.js";
import { renderNamedWorkflowResult } from "../src/ui/flow-tool-renderer.js";
import {
  WORKFLOW_STORAGE_POLICY_HASH,
} from "../src/workspaces/storage-policy.js";

const HASH = `sha256:${"a".repeat(64)}`;
const RUN_ID = `flow_${"1".repeat(32)}`;
const SCOPE_ID = `scope_${"2".repeat(32)}`;
const EFFECT_OPERATION_ID = `operation_${"3".repeat(32)}`;
const AGENT_OPERATION_ID = `operation_${"4".repeat(32)}`;
const AT = "2026-08-14T12:00:00.000Z";
const temporaryDirectories: string[] = [];
let invocationPromise: Promise<WorkflowInvocationSnapshot> | undefined;

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory =>
    fs.promises.rm(directory, { recursive: true, force: true })));
});

describe("host-effect progress persistence", () => {
  it("bounds and atomically replaces only revision-neutral progress", async () => {
    const fixture = await progressDatabase();
    try {
      const revision = fixture.writer.readRun().revision;
      const operation = fixture.writer.readOperation(EFFECT_OPERATION_ID);
      const unsafeMessage =
        `  warmup\n\u202e${"x".repeat(
          WORKFLOW_EFFECT_PROGRESS_LIMITS.messageScalars + 100,
        )}  `;

      const initial = fixture.writer.writeEffectProgress({
        operationId: EFFECT_OPERATION_ID,
        message: unsafeMessage,
        current: 0,
        total: 3,
        at: AT,
      });

      expect(initial.current).toBe(0);
      expect(initial.total).toBe(3);
      expect(initial.message).not.toMatch(/[\n\u202e]/u);
      expect(Array.from(initial.message ?? "")).toHaveLength(
        WORKFLOW_EFFECT_PROGRESS_LIMITS.messageScalars,
      );
      expect(fixture.writer.readRun().revision).toBe(revision);
      expect(fixture.writer.readOperation(EFFECT_OPERATION_ID))
        .toEqual(operation);

      const latestAt = "2026-08-14T12:00:01.000Z";
      const latest = fixture.writer.writeEffectProgress({
        operationId: EFFECT_OPERATION_ID,
        message: "sample",
        current: 1,
        total: 3,
        at: latestAt,
      });
      expect(latest).toMatchObject({
        operationId: EFFECT_OPERATION_ID,
        runId: RUN_ID,
        message: "sample",
        current: 1,
        total: 3,
        updatedAt: latestAt,
      });
      expect(fixture.writer.listEffectProgress({ limit: 10 }))
        .toEqual([latest]);

      for (const invalid of [
        {
          operationId: EFFECT_OPERATION_ID,
          current: 4,
          total: 3,
          at: "2026-08-14T12:00:02.000Z",
        },
        {
          operationId: EFFECT_OPERATION_ID,
          current: -1,
          at: "2026-08-14T12:00:02.000Z",
        },
        {
          operationId: EFFECT_OPERATION_ID,
          total: Number.MAX_SAFE_INTEGER + 1,
          at: "2026-08-14T12:00:02.000Z",
        },
        {
          operationId: EFFECT_OPERATION_ID,
          at: "not-an-iso-time",
        },
        {
          operationId: EFFECT_OPERATION_ID,
          current: 2,
          total: 3,
          at: AT,
        },
        {
          operationId: EFFECT_OPERATION_ID,
          at: "2026-08-14T12:00:02.000Z",
          arbitrary: true,
        },
      ]) {
        expect(() => fixture.writer.writeEffectProgress(
          invalid as never,
        )).toThrow();
        expect(fixture.writer.readEffectProgress(EFFECT_OPERATION_ID))
          .toEqual(latest);
      }

      expect(() => fixture.writer.writeEffectProgress({
        operationId: AGENT_OPERATION_ID,
        current: 0,
        total: 1,
        at: "2026-08-14T12:00:02.000Z",
      })).toThrow("active host effect");
    } finally {
      fixture.close();
    }
  });

  it("wakes cross-connection readers after every progress commit", async () => {
    const fixture = await progressDatabase();
    const waiter = new SqliteChangeWaiter(fixture.databasePath);
    try {
      let observed = fixture.reader.dataVersion();
      for (let current = 0; current < 2; current++) {
        const waiting = waiter.waitForCommit(fixture.reader, observed, {
          timeoutMs: 2_000,
        });
        fixture.writer.writeEffectProgress({
          operationId: EFFECT_OPERATION_ID,
          message: "sample",
          current,
          total: 2,
          at: `2026-08-14T12:00:0${current}.000Z`,
        });
        const changed = await waiting;
        expect(changed.kind).toBe("changed");
        if (changed.kind === "changed") observed = changed.dataVersion;
      }
    } finally {
      waiter.close();
      fixture.close();
    }
  });

  it("retains crash-stale evidence while terminal operation state wins", async () => {
    const fixture = await progressDatabase();
    try {
      const before = readWorkflowRunProjection(
        fixture.reader,
        fixture.invocation,
      );
      fixture.writer.writeEffectProgress({
        operationId: EFFECT_OPERATION_ID,
        message: "sample",
        current: 3,
        total: 3,
        at: AT,
      });
      const live = readWorkflowRunProjection(
        fixture.reader,
        fixture.invocation,
      );
      expect(live.revision).toBe(before.revision);
      expect(live.observability.updateToken)
        .not.toBe(before.observability.updateToken);
      expect(live.observability.effectProgress).toEqual([
        expect.objectContaining({
          operationId: EFFECT_OPERATION_ID,
          current: 3,
          total: 3,
        }),
      ]);
      const receipt = renderNamedWorkflowResult({
        details: { projection: before },
      });
      expect(receipt.render(120).join("\n")).not.toContain("sample 3/3");
      const refreshedReceipt = renderNamedWorkflowResult(
        { details: { projection: live } },
        {},
        undefined,
        { lastComponent: receipt },
      );
      expect(refreshedReceipt).toBe(receipt);
      expect(refreshedReceipt.render(120).join("\n"))
        .toContain("sample 3/3");

      fixture.writer.close();
      fixture.writer = WorkflowRunDatabase.open(fixture.databasePath);
      expect(fixture.writer.readEffectProgress(EFFECT_OPERATION_ID))
        .toMatchObject({ current: 3, total: 3 });

      fixture.writer.transitionRun(fixture.writer.readRun().revision, {
        status: "failed",
        reason: {
          category: "workflow",
          code: "crashed",
          summary: "Measurement process crashed",
          retryable: false,
        },
        at: "2026-08-14T12:00:02.000Z",
      });

      expect(fixture.writer.readEffectProgress(EFFECT_OPERATION_ID))
        .toMatchObject({ current: 3, total: 3 });
      expect(fixture.writer.listEffectProgress({
        activeOnly: true,
        limit: 10,
      })).toEqual([]);
      const terminal = readWorkflowRunProjection(
        fixture.reader,
        fixture.invocation,
      );
      expect(terminal.status).toBe("failed");
      expect(terminal.operations.find(operation =>
        operation.operationId === EFFECT_OPERATION_ID)?.status)
        .toBe("cancelled");
      expect(terminal.observability.effectProgress).toEqual([]);
      expect(() => fixture.writer.writeEffectProgress({
        operationId: EFFECT_OPERATION_ID,
        current: 3,
        total: 3,
        at: "2026-08-14T12:00:03.000Z",
      })).toThrow("active host effect");
    } finally {
      fixture.close();
    }
  });
});

describe("measurement invocation progress", () => {
  it("reports warmups and samples from 0/total through total/total", async () => {
    const events: string[] = [];
    const result = await runMeasurementInvocations(
      { warmups: 2, samples: 3 },
      async (ordinal, phase) => {
        events.push(`execute:${phase}:${ordinal}`);
        return ordinal;
      },
      progress => {
        events.push(
          `progress:${progress.message}:${progress.current}/${
            progress.total
          }`,
        );
      },
    );

    expect(result).toEqual([0, 1, 2, 3, 4]);
    expect(events).toEqual([
      "progress:warmup:0/5",
      "execute:warmup:0",
      "progress:warmup:1/5",
      "execute:warmup:1",
      "progress:warmup:2/5",
      "progress:sample:2/5",
      "execute:sample:2",
      "progress:sample:3/5",
      "execute:sample:3",
      "progress:sample:4/5",
      "execute:sample:4",
      "progress:sample:5/5",
    ]);
  });
});

interface ProgressDatabaseFixture {
  databasePath: string;
  invocation: WorkflowInvocationSnapshot;
  writer: WorkflowRunDatabase;
  reader: WorkflowRunDatabaseReader;
  close(): void;
}

async function progressDatabase(): Promise<ProgressDatabaseFixture> {
  const directory = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-effect-progress-"),
  );
  temporaryDirectories.push(directory);
  const databasePath = path.join(directory, "run.sqlite");
  const invocation = await workflowInvocation();
  const database = new DatabaseSync(databasePath, {
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
  });
  database.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(WORKFLOW_RUN_DATABASE_SQL);
    database.prepare(`
      INSERT INTO run_database_metadata(
        singleton, format, format_version, created_at
      ) VALUES (1, 'pi-workflow-run-database', ?, ?)
    `).run(WORKFLOW_RUN_DATABASE_FORMAT_VERSION, AT);
    database.prepare(`
      INSERT INTO runs(
        singleton, run_id, revision,
        workflow_id, workflow_name, workflow_source_hash,
        workflow_definition_hash, invocation_snapshot_hash,
        runtime_api_hash, invocation_hash, resources_hash,
        project_binding_hash, route_snapshot_hash, static_resources_hash,
        context_identity_hash, storage_policy_hash,
        launch_authority, launch_origin_kind, launch_mode,
        launch_session_id, launch_project_root,
        exposure, policy_hash, project_trusted, status,
        safety_concurrency, safety_maximum_agent_launches,
        safety_memory_bytes, safety_tasks, safety_cpu_quota_percent,
        safety_cpu_weight, safety_output_bytes, safety_command_timeout_ms,
        root_scope_id, result_present, created_at, started_at, updated_at
      ) VALUES (
        1, ?, 1,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        'user', 'interactive', 'await', 'progress-session', ?,
        ?, ?, 1, 'running',
        1, 1, 1048576, 8, 100, 100, 1048576, 1000,
        ?, 0, ?, ?, ?
      )
    `).run(
      RUN_ID,
      invocation.workflowId,
      invocation.name,
      invocation.sourceHash,
      invocation.definitionHash,
      invocation.snapshotHash,
      invocation.runtimeApiHash,
      HASH,
      invocation.resourcesHash,
      HASH,
      HASH,
      HASH,
      HASH,
      WORKFLOW_STORAGE_POLICY_HASH,
      directory,
      invocation.exposure,
      invocation.launch.policyHash,
      SCOPE_ID,
      AT,
      AT,
      AT,
    );
    for (
      const [ordinal, capability]
      of [...invocation.review.capabilities].sort().entries()
    ) {
      database.prepare(`
        INSERT INTO run_capabilities(run_id, ordinal, capability)
        VALUES (?, ?, ?)
      `).run(RUN_ID, ordinal, capability);
    }
    database.prepare(`
      INSERT INTO scopes(
        scope_id, run_id, path, kind, sibling_ordinal, seed_key,
        status, created_at
      ) VALUES (?, ?, 'run', 'root', 0, ?, 'active', ?)
    `).run(SCOPE_ID, RUN_ID, HASH, AT);
    database.prepare(`
      INSERT INTO operations(
        operation_id, run_id, scope_id, cursor, path, kind, ordinal,
        source_site, semantic_input_hash, status, result_present,
        created_at, updated_at
      ) VALUES (?, ?, ?, 0, 'run/0', 'measure', 0,
        'progress-test', ?, 'running', 0, ?, ?)
    `).run(EFFECT_OPERATION_ID, RUN_ID, SCOPE_ID, HASH, AT, AT);
    database.prepare(`
      INSERT INTO operations(
        operation_id, run_id, scope_id, cursor, path, kind, ordinal,
        source_site, semantic_input_hash, status, result_present,
        created_at, updated_at
      ) VALUES (?, ?, ?, 1, 'run/1', 'agent', 1,
        'agent-test', ?, 'running', 0, ?, ?)
    `).run(AGENT_OPERATION_ID, RUN_ID, SCOPE_ID, HASH, AT, AT);
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original fixture failure.
    }
    throw error;
  } finally {
    database.close();
  }

  const fixture: ProgressDatabaseFixture = {
    databasePath,
    invocation,
    writer: WorkflowRunDatabase.open(databasePath),
    reader: WorkflowRunDatabaseReader.open(databasePath),
    close() {
      this.writer.close();
      this.reader.close();
    },
  };
  return fixture;
}

function workflowInvocation(): Promise<WorkflowInvocationSnapshot> {
  invocationPromise ??= (async () => {
    const sourcePath = path.resolve("src/builtins/disabled/coding.flow.ts");
    const source = await fs.promises.readFile(sourcePath, "utf8");
    const parsed = parseWorkflow(source, { fileName: sourcePath });
    const policy = await readWorkflowRegistryPolicy(
      path.dirname(sourcePath),
      "builtin",
    );
    const workflowId = "builtin:coding";
    const definition: WorkflowDefinitionRef = {
      id: workflowId,
      namespace: "builtin",
      name: "coding",
      ...(parsed.metadata.title ? { title: parsed.metadata.title } : {}),
      description: parsed.metadata.description,
      input: parsed.metadata.input,
      output: parsed.metadata.output,
      ...(parsed.metadata.concurrency !== undefined
        ? { concurrency: parsed.metadata.concurrency }
        : {}),
      exposure: workflowExposure(policy, "coding"),
      policy,
      path: sourcePath,
      source,
      sourceHash: parsed.sourceHash,
      definitionHash: workflowDefinitionHash(workflowId, parsed),
      parsed,
    };
    return createWorkflowInvocationSnapshot(
      definition,
      { objective: "Exercise generic host-effect progress." },
      { authority: "user", projectTrusted: true },
    );
  })();
  return invocationPromise;
}
