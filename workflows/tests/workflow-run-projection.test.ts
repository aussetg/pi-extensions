import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  workflowDefinitionHash,
} from "../src/definition/workflow-identity.js";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import {
  normalizeMetricDefinition,
  normalizeMetricDefinitions,
  type NormalizedMetricDefinition,
} from "../src/measurements/metric-definition.js";
import {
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
import {
  createProposalExperimentSettlementReceipt,
  evaluateProposalExperimentPolicy,
  proposalExperimentSettlementIdentity,
  proposalMeasurementIdentity,
  type ProposalExperimentReport,
  type ProposalExperimentSettlementResult,
  type ProposalMeasurementResult,
} from "../src/proposals/experiment-domain.js";
import { readWorkflowInspectorPage } from "../src/projection/inspector-pages.js";
import { readWorkflowRunProjection } from "../src/projection/run-projection.js";
import {
  WORKFLOW_PROJECTION_LIMITS,
  type WorkflowExperimentSeriesFacetProjection,
  type WorkflowWorklistFacetProjection,
} from "../src/projection/types.js";
import {
  workflowWorklistId,
} from "../src/runtime/worklist-contract.js";
import type {
  WorkflowDefinitionRef,
} from "../src/registry/structured-workflows.js";
import {
  defaultWorkflowRegistryPolicy,
  workflowExposure,
} from "../src/registry/workflow-policy.js";
import type { JsonObject } from "../src/types.js";
import { stableHash } from "../src/utils/hashes.js";
import { stableJson } from "../src/utils/stable-json.js";
import {
  normalizeWorkspaceCheckpoint,
  workflowWorkspaceReplacementReceiptHash,
} from "../src/workspaces/workspace-graph.js";
import {
  WORKFLOW_STORAGE_POLICY_HASH,
} from "../src/workspaces/storage-policy.js";

const AT = "2026-08-15T12:00:00.000Z";
const RUN_ID = `flow_${"1".repeat(32)}`;
const ROOT_SCOPE_ID = `scope_${"2".repeat(32)}`;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map(directory =>
    fs.promises.rm(directory, { recursive: true, force: true })));
});

describe("workflow run semantic projection", () => {
  it("keeps generic workflows useful and retains active, attention, and recent operations", async () => {
    const fixture = await projectionDatabase();
    try {
      for (let ordinal = 0; ordinal < 140; ordinal++) {
        insertOperation(fixture.databasePath, {
          ordinal,
          kind: "command",
          status: ordinal === 0
            ? "running"
            : ordinal === 1
              ? "failed"
              : "completed",
          ...(ordinal === 1
            ? { failure: failure("Old operation failed") }
            : {}),
        });
      }
      const projection = fixture.read();

      expect(projection.facets).toEqual([]);
      expect(projection.worklistFacetOmittedCount).toBe(0);
      expect(projection.operations).toHaveLength(
        WORKFLOW_PROJECTION_LIMITS.overviewOperations,
      );
      expect(projection.operationOmittedCount).toBe(12);
      expect(projection.operations.map(operation =>
        operation.operationId)).toContain(operationId(0));
      expect(projection.operations.map(operation =>
        operation.operationId)).toContain(operationId(1));
      expect(projection.operations.at(-1)?.operationId)
        .toBe(operationId(139));
      expect(projection.attention).toEqual([
        expect.objectContaining({
          code: "operation-failed",
          operationId: operationId(1),
        }),
      ]);
    } finally {
      fixture.close();
    }
  });

  it("projects a measuring baseline and revision-neutral host progress before a result exists", async () => {
    const fixture = await projectionDatabase();
    try {
      insertOperation(fixture.databasePath, {
        ordinal: 0,
        kind: "measure",
        status: "running",
      });
      insertProgress(fixture.databasePath, operationId(0), 2, 5);
      const missingArtifactBody = insertMissingArtifact(
        fixture.databasePath,
        operationId(0),
      );
      const artifactStore = {
        read: vi.fn(() => {
          throw new Error("overview opened an artifact body");
        }),
      };

      const projection = fixture.read();
      const facet = experimentFacet(projection.facets);
      expect(projection.workflowId).toBe("user:projection-fixture");
      expect(facet).toMatchObject({
        kind: "experiment-series",
        baselineMeasurementOperationId: operationId(0),
        status: "active",
        metrics: [],
        counts: {
          candidates: 0,
          accepted: 0,
          rejected: 0,
          failed: 0,
          active: 1,
        },
        active: {
          ordinal: 0,
          state: "measuring",
          measurementOperationId: operationId(0),
          completed: 2,
          total: 5,
        },
      });
      expect(facet.facetId).toBe(
        `experiment-series_${stableHash({
          baselineMeasurementOperationId: operationId(0),
        }).slice(7, 39)}`,
      );
      expect(projection.operations[0]?.outputArtifacts).toEqual([
        expect.objectContaining({ digest: hash("0") }),
      ]);
      expect(fs.existsSync(missingArtifactBody)).toBe(false);
      expect(artifactStore.read).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it("keeps a completed baseline pending until its durable settlement exists", async () => {
    const fixture = await projectionDatabase();
    try {
      const baseline = measurement(0, 10, {
        baseline: true,
        acceptable: true,
        targetReached: false,
      });
      insertOperation(fixture.databasePath, {
        ordinal: 0,
        kind: "measure",
        status: "completed",
        result: baseline,
      });

      const facet = experimentFacet(fixture.read().facets);
      expect(facet.active).toMatchObject({
        state: "awaiting-settlement",
        measurementId: baseline.measurementId,
        measurementOperationId: operationId(0),
      });
      expect(facet.baseline?.observations).toEqual([{
        output: "score",
        value: 10,
        samples: [10],
        sampleCount: 1,
        omittedSamples: 0,
      }]);
      expect(facet.metrics).toEqual(metricDefinitions());
      expect(facet.best).toBeUndefined();
      expect(facet.entries).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it.each([
    ["completed", "completed"],
    ["failed", "stopped"],
    ["stopped", "stopped"],
  ] as const)(
    "keeps pending evidence without projecting a %s run as active",
    async (runStatus, facetStatus) => {
      const fixture = await projectionDatabase();
      try {
        const baseline = measurement(0, 10, {
          baseline: true,
          acceptable: true,
          targetReached: false,
        });
        insertOperation(fixture.databasePath, {
          ordinal: 0,
          kind: "measure",
          status: "completed",
          result: baseline,
        });
        setTerminalRunStatus(fixture.databasePath, runStatus);

        const facet = experimentFacet(fixture.read().facets);
        expect(facet.status).toBe(facetStatus);
        expect(facet.status).not.toBe("active");
        expect(facet.active).toMatchObject({
          state: "awaiting-settlement",
          measurementId: baseline.measurementId,
          measurementOperationId: operationId(0),
        });
        expect(facet.counts.active).toBe(1);
      } finally {
        fixture.close();
      }
    },
  );

  it("pairs an active settlement only with the latest completed measurement", async () => {
    const fixture = await projectionDatabase();
    try {
      const baseline = measurement(0, 10, {
        baseline: true,
        acceptable: true,
        targetReached: false,
      });
      insertOperation(fixture.databasePath, {
        ordinal: 0,
        kind: "measure",
        status: "completed",
        result: baseline,
      });
      insertOperation(fixture.databasePath, {
        ordinal: 1,
        kind: "record-experiment",
        status: "running",
      });

      const facet = experimentFacet(fixture.read().facets);
      expect(facet.active).toEqual({
        ordinal: 0,
        state: "settling",
        measurementId: baseline.measurementId,
        measurementOperationId: operationId(0),
        settlementOperationId: operationId(1),
        startedAt: AT,
        updatedAt: AT,
      });
      expect(facet.best).toBeUndefined();
      expect(facet.entries).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("derives accepted best and target only from accepted settlements while retaining rejection", async () => {
    const fixture = await projectionDatabase();
    try {
      const definitions = metricDefinitions({
        target: { kind: "value", value: 20 },
      });
      const baseline = measurement(0, 10, {
        baseline: true,
        acceptable: true,
        targetReached: false,
        definitions,
      });
      const accepted = measurement(2, 15, {
        baseline: false,
        acceptable: true,
        targetReached: false,
        baselineMeasurement: baseline,
        reference: baseline,
        definitions,
      });
      const rejected = measurement(4, 30, {
        baseline: false,
        acceptable: true,
        targetReached: true,
        baselineMeasurement: baseline,
        reference: accepted,
        definitions,
      });
      const rejection = settlement(
        5,
        rejected,
        "rejected",
        accepted,
      );
      const operations: ExperimentOperation[] = [
        ["measure", baseline],
        ["record-experiment", settlement(1, baseline, "accepted")],
        ["measure", accepted],
        ["record-experiment", settlement(3, accepted, "accepted")],
        ["measure", rejected],
        [
          "record-experiment",
          rejection,
        ],
      ];
      insertExperimentHistory(fixture.databasePath, operations);
      mockExperimentRestorations(fixture.reader, operations);
      markOperationReplayed(fixture.databasePath, 2);
      completeRun(fixture.databasePath);

      const first = fixture.read();
      const facet = experimentFacet(first.facets);
      expect(facet.status).toBe("completed");
      expect(facet.counts).toEqual({
        candidates: 2,
        accepted: 1,
        rejected: 1,
        failed: 0,
        active: 0,
      });
      expect(first.operations.find(operation =>
        operation.operationId === operationId(2))?.replay)
        .toMatchObject({
          sourceOperationId: operationId(2),
          sourceScopePath: "run",
          sourceCursor: 2,
        });
      expect(facet.baseline?.measurementId).toBe(
        baseline.measurementId,
      );
      expect(facet.best?.measurementId).toBe(accepted.measurementId);
      expect(facet.latest?.measurementId).toBe(
        rejected.measurementId,
      );
      expect(facet.targetReached).toBe(false);
      expect(facet.entries.map(entry => entry.state)).toEqual([
        "accepted",
        "accepted",
        "rejected",
      ]);
      expect(facet.entries.at(-1)).toMatchObject({
        state: "rejected",
        measurementOperationId: operationId(4),
        settlementOperationId: operationId(5),
        restorationReceiptHash: rejection.restorationReceiptHash,
      });

      fixture.reader.close();
      fixture.reader = WorkflowRunDatabaseReader.open(
        fixture.databasePath,
      );
      mockExperimentRestorations(fixture.reader, operations);
      expect(fixture.read()).toEqual(first);
    } finally {
      fixture.close();
    }
  });

  it("projects measurement and settlement failures and ignores generic agent failures", async () => {
    const measurementFailure = await projectionDatabase();
    const settlementFailure = await projectionDatabase();
    try {
      insertOperation(measurementFailure.databasePath, {
        ordinal: 0,
        kind: "measure",
        status: "failed",
        failure: failure("Measurement failed"),
      });
      insertOperation(measurementFailure.databasePath, {
        ordinal: 1,
        kind: "agent",
        status: "failed",
        failure: failure("Candidate author failed"),
      });
      const failedFacet = experimentFacet(
        measurementFailure.read().facets,
      );
      expect(failedFacet.status).toBe("failed");
      expect(failedFacet.counts.failed).toBe(1);
      expect(failedFacet.entries).toEqual([
        expect.objectContaining({
          state: "failed",
          measurementOperationId: operationId(0),
          failure: {
            operationId: operationId(0),
            summary: "Measurement failed",
          },
        }),
      ]);

      const baseline = measurement(0, 10, {
        baseline: true,
        acceptable: true,
        targetReached: false,
      });
      const candidate = measurement(2, 11, {
        baseline: false,
        acceptable: true,
        targetReached: false,
        baselineMeasurement: baseline,
        reference: baseline,
      });
      insertExperimentHistory(settlementFailure.databasePath, [
        ["measure", baseline],
        ["record-experiment", settlement(1, baseline, "accepted")],
        ["measure", candidate],
      ]);
      insertOperation(settlementFailure.databasePath, {
        ordinal: 3,
        kind: "record-experiment",
        status: "failed",
        failure: failure("Settlement failed"),
      });
      const settleFacet = experimentFacet(
        settlementFailure.read().facets,
      );
      expect(settleFacet.status).toBe("failed");
      expect(settleFacet.entries.at(-1)).toMatchObject({
        state: "failed",
        measurementOperationId: operationId(2),
        settlementOperationId: operationId(3),
        failure: {
          operationId: operationId(3),
          summary: "Settlement failed",
        },
      });
    } finally {
      measurementFailure.close();
      settlementFailure.close();
    }
  });

  it("keeps a pre-measurement agent failure in generic execution only", async () => {
    const fixture = await projectionDatabase();
    try {
      const baseline = measurement(0, 10, {
        baseline: true,
        acceptable: true,
        targetReached: false,
      });
      insertExperimentHistory(fixture.databasePath, [
        ["measure", baseline],
        ["record-experiment", settlement(1, baseline, "accepted")],
      ]);
      insertOperation(fixture.databasePath, {
        ordinal: 2,
        kind: "agent",
        status: "failed",
        failure: failure("Candidate author failed"),
      });

      const projection = fixture.read();
      const facet = experimentFacet(projection.facets);
      expect(facet.counts.failed).toBe(0);
      expect(facet.entries).toHaveLength(1);
      expect(facet.entries[0]?.state).toBe("accepted");
      expect(projection.attention).toContainEqual(
        expect.objectContaining({
          code: "operation-failed",
          operationId: operationId(2),
        }),
      );
    } finally {
      fixture.close();
    }
  });

  it.each(["stopped", "cancelled"] as const)(
    "keeps an interrupted measurement disposition as %s",
    async status => {
      const fixture = await projectionDatabase();
      try {
        insertOperation(fixture.databasePath, {
          ordinal: 0,
          kind: "measure",
          status,
        });
        const projection = fixture.read();
        expect(projection.projectionIssues).toEqual([]);
        const facet = experimentFacet(projection.facets);
        expect(facet.status).toBe("stopped");
        expect(facet.entries[0]).toMatchObject({
          state: status,
          measurementOperationId: operationId(0),
        });
        expect(facet.counts.rejected).toBe(0);
      } finally {
        fixture.close();
      }
    },
  );

  it("fails a corrupt semantic facet closed while preserving generic execution", async () => {
    const fixture = await projectionDatabase();
    try {
      insertOperation(fixture.databasePath, {
        ordinal: 0,
        kind: "measure",
        status: "completed",
        result: { format: "not-a-measurement" },
      });
      insertOperation(fixture.databasePath, {
        ordinal: 1,
        kind: "command",
        status: "running",
      });

      const projection = fixture.read();
      expect(projection.facets).toEqual([]);
      expect(projection.projectionIssues).toEqual([
        expect.objectContaining({
          facetKind: "experiment-series",
          code: "invalid-evidence",
          operationId: operationId(0),
        }),
      ]);
      expect(projection.operations.map(operation =>
        operation.operationId)).toEqual([
        operationId(0),
        operationId(1),
      ]);
    } finally {
      fixture.close();
    }
  });

  it("projects validated worklists with explicit item-window omission", async () => {
    const fixture = await projectionDatabase();
    try {
      insertWorklist(fixture.databasePath, 10, 4);
      const projection = fixture.read();
      const facet = projection.facets.find(
        (value): value is WorkflowWorklistFacetProjection =>
          value.kind === "worklist",
      );
      expect(facet).toMatchObject({
        kind: "worklist",
        status: "active",
        settledCount: 4,
        totalCount: 10,
        activeOrdinal: 4,
        omittedBefore: 2,
        omittedAfter: 2,
      });
      expect(facet?.items.map(item => item.ordinal))
        .toEqual([2, 3, 4, 5, 6, 7]);

      const page = readWorkflowInspectorPage(
        fixture.reader,
        "worklists",
        { limit: 6 },
      );
      expect(page.kind).toBe("worklists");
      expect(page.entries).toHaveLength(6);
      expect(page.entries[0]).toMatchObject({
        worklistId: facet?.facetId,
        worklistStatus: "active",
        ordinal: 0,
      });
    } finally {
      fixture.close();
    }
  });

  it("reports every worklist facet outside the retained window", async () => {
    const fixture = await projectionDatabase();
    try {
      const total = WORKFLOW_PROJECTION_LIMITS.facetWorklists + 3;
      for (let occurrence = 0; occurrence < total; occurrence++) {
        insertCompletedWorklist(
          fixture.databasePath,
          occurrence,
          `Worklist ${occurrence}`,
        );
      }

      const projection = fixture.read();
      expect(projection.facets.filter(facet =>
        facet.kind === "worklist")).toHaveLength(
          WORKFLOW_PROJECTION_LIMITS.facetWorklists,
        );
      expect(projection.worklistFacetOmittedCount).toBe(3);
    } finally {
      fixture.close();
    }
  });

  it("retains exact experiment counts and reference state across tail and byte truncation", async () => {
    const fixture = await projectionDatabase();
    try {
      const definitions = metricDefinitions();
      const baseline = measurement(0, 10, {
        baseline: true,
        acceptable: true,
        targetReached: false,
        definitions,
      });
      const operations: ExperimentOperation[] = [
        ["measure", baseline],
        [
          "record-experiment",
          settlement(1, baseline, "accepted", undefined, "b".repeat(8_000)),
        ],
      ];
      for (let candidateOrdinal = 1; candidateOrdinal <= 24;
        candidateOrdinal++) {
        const measureOrdinal = candidateOrdinal * 2;
        const candidate = measurement(
          measureOrdinal,
          10 + candidateOrdinal,
          {
            baseline: false,
            acceptable: true,
            targetReached: false,
            baselineMeasurement: baseline,
            reference: baseline,
            definitions,
          },
        );
        operations.push(
          ["measure", candidate],
          [
            "record-experiment",
            settlement(
              measureOrdinal + 1,
              candidate,
              "rejected",
              baseline,
              "c".repeat(8_000),
            ),
          ],
        );
      }
      insertExperimentHistory(fixture.databasePath, operations);
      mockExperimentRestorations(fixture.reader, operations);
      for (let ordinal = 0; ordinal < 8; ordinal++) {
        insertCompletedWorklist(
          fixture.databasePath,
          ordinal,
          "w".repeat(2_000),
        );
      }

      const projection = fixture.read();
      const facet = experimentFacet(projection.facets);
      expect(facet.counts).toMatchObject({
        candidates: 24,
        accepted: 0,
        rejected: 24,
        failed: 0,
        active: 0,
      });
      expect(facet.entries.length).toBeLessThanOrEqual(
        WORKFLOW_PROJECTION_LIMITS.facetExperimentEntries,
      );
      expect(facet.omittedBefore + facet.entries.length).toBe(25);
      expect(
        facet.entries.length
          < WORKFLOW_PROJECTION_LIMITS.facetExperimentEntries
        || facet.entries.some(entry =>
          (entry.detailOmitted?.length ?? 0) > 0),
      ).toBe(true);
      expect(facet.baseline?.measurementId).toBe(
        baseline.measurementId,
      );
      expect(facet.best?.measurementId).toBe(
        baseline.measurementId,
      );
      expect(facet.latest?.measurementId).not.toBe(
        baseline.measurementId,
      );
      expect(Buffer.byteLength(JSON.stringify(projection), "utf8"))
        .toBeLessThanOrEqual(
          WORKFLOW_PROJECTION_LIMITS.projectionBytes,
        );
      expect(Buffer.byteLength(JSON.stringify(projection.facets), "utf8"))
        .toBeLessThanOrEqual(WORKFLOW_PROJECTION_LIMITS.facetBytes);
    } finally {
      fixture.close();
    }
  });

  it("reads every overview component from one SQLite snapshot", async () => {
    const fixture = await projectionDatabase();
    try {
      insertOperation(fixture.databasePath, {
        ordinal: 0,
        kind: "command",
        status: "running",
      });
      const original = fixture.reader.listOverviewOperations.bind(
        fixture.reader,
      );
      let inserted = false;
      vi.spyOn(fixture.reader, "listOverviewOperations")
        .mockImplementation(options => {
          if (!inserted) {
            inserted = true;
            insertOperation(fixture.databasePath, {
              ordinal: 1,
              kind: "command",
              status: "running",
            });
          }
          return original(options);
        });

      const coherent = fixture.read();
      expect(coherent.operations.map(operation =>
        operation.operationId)).toEqual([operationId(0)]);
      expect(coherent.operationCounts.running).toBe(1);
      expect(coherent.operationOmittedCount).toBe(0);

      vi.restoreAllMocks();
      const next = fixture.read();
      expect(next.operations.map(operation =>
        operation.operationId)).toEqual([
        operationId(0),
        operationId(1),
      ]);
      expect(next.operationCounts.running).toBe(2);
    } finally {
      fixture.close();
    }
  });
});

interface ProjectionDatabaseFixture {
  databasePath: string;
  invocation: WorkflowInvocationSnapshot;
  reader: WorkflowRunDatabaseReader;
  read(): ReturnType<typeof readWorkflowRunProjection>;
  close(): void;
}

async function projectionDatabase(): Promise<ProjectionDatabaseFixture> {
  const directory = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-run-projection-"),
  );
  temporaryDirectories.push(directory);
  const invocation = await workflowInvocation(directory);
  const databasePath = path.join(directory, "run.sqlite");
  const database = writableDatabase(databasePath);
  try {
    database.exec("BEGIN IMMEDIATE");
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
        project_binding_hash, route_snapshot_hash,
        static_resources_hash, context_identity_hash,
        storage_policy_hash, launch_authority,
        launch_origin_kind, launch_mode, launch_session_id,
        launch_project_root, exposure, policy_hash,
        project_trusted, status, safety_concurrency,
        safety_maximum_agent_launches, safety_memory_bytes,
        safety_tasks, safety_cpu_quota_percent, safety_cpu_weight,
        safety_output_bytes, safety_command_timeout_ms, safety_run_wall_clock_ms, safety_agent_wall_clock_ms,
        safety_inference_requests_per_agent, safety_inference_cost_stop_cents, safety_inference_timeout_ms,
        root_scope_id, result_present, created_at, started_at,
        updated_at
      ) VALUES (
        1, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        'user', 'interactive', 'await', 'projection-session', ?,
        ?, ?, 1, 'running', 64, 64, 1048576, 128, 100,
        100, 1048576, 1000, 60000, 60000, 5, 5, 10000, ?, 0, ?, ?, ?
      )
    `).run(
      RUN_ID,
      invocation.workflowId,
      invocation.name,
      invocation.sourceHash,
      invocation.definitionHash,
      invocation.snapshotHash,
      invocation.runtimeApiHash,
      hash("a"),
      invocation.resourcesHash,
      hash("b"),
      hash("c"),
      hash("d"),
      hash("e"),
      WORKFLOW_STORAGE_POLICY_HASH,
      directory,
      invocation.exposure,
      invocation.launch.policyHash,
      ROOT_SCOPE_ID,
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
    `).run(ROOT_SCOPE_ID, RUN_ID, hash("f"), AT);
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the fixture error.
    }
    throw error;
  } finally {
    database.close();
  }
  const fixture: ProjectionDatabaseFixture = {
    databasePath,
    invocation,
    reader: WorkflowRunDatabaseReader.open(databasePath),
    read() {
      return readWorkflowRunProjection(this.reader, this.invocation);
    },
    close() {
      this.reader.close();
    },
  };
  return fixture;
}

async function workflowInvocation(
  directory: string,
): Promise<WorkflowInvocationSnapshot> {
  const name = "projection-fixture";
  const source = await fs.promises.readFile(
    path.resolve("src/builtins/disabled/coding.flow.ts"),
    "utf8",
  );
  const sourcePath = path.join(directory, `${name}.flow.ts`);
  await fs.promises.writeFile(sourcePath, source);
  const parsed = parseWorkflow(source, { fileName: sourcePath });
  const policy = defaultWorkflowRegistryPolicy(directory, "user");
  const workflowId = `user:${name}` as const;
  const definition: WorkflowDefinitionRef = {
    id: workflowId,
    namespace: "user",
    name,
    ...(parsed.metadata.title ? { title: parsed.metadata.title } : {}),
    description: parsed.metadata.description,
    input: parsed.metadata.input,
    output: parsed.metadata.output,
    ...(parsed.metadata.concurrency !== undefined
      ? { concurrency: parsed.metadata.concurrency }
      : {}),
    exposure: workflowExposure(policy, name),
    policy,
    path: sourcePath,
    source,
    sourceHash: parsed.sourceHash,
    definitionHash: workflowDefinitionHash(workflowId, parsed),
    parsed,
  };
  return createWorkflowInvocationSnapshot(
    definition,
    { objective: "Project durable semantic evidence." },
    { authority: "user", projectTrusted: true },
  );
}

interface InsertOperation {
  ordinal: number;
  kind:
    | "agent"
    | "command"
    | "measure"
    | "record-experiment";
  status:
    | "running"
    | "waiting"
    | "completed"
    | "failed"
    | "stopped"
    | "cancelled";
  result?: unknown;
  failure?: JsonObject;
}

function insertOperation(
  databasePath: string,
  input: InsertOperation,
): void {
  const database = writableDatabase(databasePath);
  try {
    const terminalBoundary =
      input.status === "completed" || input.status === "failed";
    database.prepare(`
      INSERT INTO operations(
        operation_id, run_id, scope_id, cursor, path, kind, ordinal,
        source_site, semantic_input_hash, status, result_present,
        result_json, failure_json, previous_call_key, semantic_key,
        call_key, completion_authority, replay_policy, result_hash,
        settlement_outcome, created_at, updated_at, ended_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        NULL, ?, ?, ?
      )
    `).run(
      operationId(input.ordinal),
      RUN_ID,
      ROOT_SCOPE_ID,
      input.ordinal,
      `run/${input.ordinal}`,
      input.kind,
      input.ordinal,
      `site-${input.ordinal}`,
      stableHash({ semanticInput: input.ordinal }),
      input.status,
      input.status === "completed" ? 1 : 0,
      input.status === "completed"
        ? stableJson(input.result ?? { ok: true })
        : null,
      input.status === "failed"
        ? stableJson(input.failure ?? failure("Operation failed"))
        : null,
      terminalBoundary
        ? stableHash({ previous: input.ordinal })
        : null,
      terminalBoundary
        ? stableHash({ semantic: input.ordinal })
        : null,
      terminalBoundary
        ? stableHash({ call: input.ordinal })
        : null,
      terminalBoundary ? "host-effect" : null,
      terminalBoundary ? "immutable" : null,
      terminalBoundary
        ? stableHash({
            result: input.result ?? input.failure ?? input.status,
          })
        : null,
      AT,
      AT,
      input.status === "running" || input.status === "waiting"
        ? null
        : AT,
    );
  } finally {
    database.close();
  }
}

function insertProgress(
  databasePath: string,
  operationIdValue: string,
  current: number,
  total: number,
): void {
  const database = writableDatabase(databasePath);
  try {
    database.prepare(`
      INSERT INTO effect_progress(
        operation_id, run_id, message, current, total, updated_at
      ) VALUES (?, ?, 'sample', ?, ?, ?)
    `).run(operationIdValue, RUN_ID, current, total, AT);
  } finally {
    database.close();
  }
}

function insertMissingArtifact(
  databasePath: string,
  operationIdValue: string,
): string {
  const bodyPath = "artifacts/missing/body";
  const database = writableDatabase(databasePath);
  try {
    database.exec("BEGIN IMMEDIATE");
    database.prepare(`
      INSERT INTO artifacts(
        digest, run_id, kind, media_type, bytes, body_path,
        metadata_json, created_at
      ) VALUES (?, ?, 'fixture-evidence', 'application/json', 128, ?,
        json('{}'), ?)
    `).run(hash("0"), RUN_ID, bodyPath, AT);
    database.prepare(`
      INSERT INTO operation_artifacts(
        operation_id, artifact_digest, role, name, ordinal
      ) VALUES (?, ?, 'evidence', 'fixture', 0)
    `).run(operationIdValue, hash("0"));
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the fixture error.
    }
    throw error;
  } finally {
    database.close();
  }
  return path.join(path.dirname(databasePath), bodyPath);
}

type ExperimentOperation = readonly [
  "measure" | "record-experiment",
  ProposalMeasurementResult | ProposalExperimentSettlementResult,
];

function insertExperimentHistory(
  databasePath: string,
  operations: readonly ExperimentOperation[],
): void {
  operations.forEach(([kind, result], ordinal) => {
    insertOperation(databasePath, {
      ordinal,
      kind,
      status: "completed",
      result,
    });
  });
}

function completeRun(databasePath: string): void {
  setTerminalRunStatus(databasePath, "completed");
}

function setTerminalRunStatus(
  databasePath: string,
  status: "completed" | "failed" | "stopped",
): void {
  const database = writableDatabase(databasePath);
  try {
    database.prepare(`
      UPDATE runs
      SET status = ?, root_terminal_key = ?,
        result_present = ?, result_json = ?,
        updated_at = ?, ended_at = ?
      WHERE singleton = 1
    `).run(
      status,
      status === "completed" ? stableHash({ terminal: true }) : null,
      status === "completed" ? 1 : 0,
      status === "completed" ? stableJson({}) : null,
      AT,
      AT,
    );
  } finally {
    database.close();
  }
}

function markOperationReplayed(
  databasePath: string,
  ordinal: number,
): void {
  const database = writableDatabase(databasePath);
  try {
    database.prepare(`
      UPDATE operations
      SET replay_source_run_id = ?,
        replay_source_operation_id = ?,
        replay_source_scope_path = 'run',
        replay_source_cursor = ?,
        replay_source_call_key = ?
      WHERE operation_id = ?
    `).run(
      `flow_${"a".repeat(32)}`,
      operationId(ordinal),
      ordinal,
      stableHash({ replayCall: ordinal }),
      operationId(ordinal),
    );
  } finally {
    database.close();
  }
}

function insertWorklist(
  databasePath: string,
  itemCount: number,
  activeOrdinal: number,
): void {
  const sourceSite = "projection-worklist";
  const occurrence = 0;
  const worklistId = workflowWorklistId(
    RUN_ID,
    sourceSite,
    occurrence,
  );
  const title = "Projection worklist";
  const items = Array.from({ length: itemCount }, (_, ordinal) => ({
    key: `item-${ordinal}`,
    label: `Item ${ordinal}`,
  }));
  const manifestHash = stableHash({
    runId: RUN_ID,
    sourceSite,
    occurrence,
    title,
    items,
  });
  const database = writableDatabase(databasePath);
  try {
    database.exec("BEGIN IMMEDIATE");
    database.prepare(`
      INSERT INTO worklist_groups(
        worklist_id, run_id, source_site, occurrence, manifest_hash,
        title, status, item_count, settled_count, active_ordinal,
        next_ordinal, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)
    `).run(
      worklistId,
      RUN_ID,
      sourceSite,
      occurrence,
      manifestHash,
      title,
      itemCount,
      activeOrdinal,
      activeOrdinal,
      activeOrdinal,
      AT,
      AT,
    );
    items.forEach((item, ordinal) => {
      const status = ordinal < activeOrdinal
        ? "completed"
        : ordinal === activeOrdinal
          ? "active"
          : "pending";
      database.prepare(`
        INSERT INTO worklist_items(
          worklist_id, ordinal, item_key, label, status, updated_at,
          ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        worklistId,
        ordinal,
        item.key,
        item.label,
        status,
        AT,
        status === "completed" ? AT : null,
      );
    });
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the fixture error.
    }
    throw error;
  } finally {
    database.close();
  }
}

function insertCompletedWorklist(
  databasePath: string,
  occurrence: number,
  label: string,
): void {
  const sourceSite = `pressure-${occurrence}`;
  const worklistId = workflowWorklistId(
    RUN_ID,
    sourceSite,
    occurrence,
  );
  const items = Array.from({ length: 6 }, (_, ordinal) => ({
    key: `item-${ordinal}`,
    label,
  }));
  const manifestHash = stableHash({
    runId: RUN_ID,
    sourceSite,
    occurrence,
    title: null,
    items,
  });
  const database = writableDatabase(databasePath);
  try {
    database.exec("BEGIN IMMEDIATE");
    database.prepare(`
      INSERT INTO worklist_groups(
        worklist_id, run_id, source_site, occurrence, manifest_hash,
        status, item_count, settled_count, created_at, updated_at,
        ended_at
      ) VALUES (?, ?, ?, ?, ?, 'completed', 6, 6, ?, ?, ?)
    `).run(
      worklistId,
      RUN_ID,
      sourceSite,
      occurrence,
      manifestHash,
      AT,
      AT,
      AT,
    );
    items.forEach((item, ordinal) => {
      database.prepare(`
        INSERT INTO worklist_items(
          worklist_id, ordinal, item_key, label, status, updated_at,
          ended_at
        ) VALUES (?, ?, ?, ?, 'completed', ?, ?)
      `).run(
        worklistId,
        ordinal,
        item.key,
        item.label,
        AT,
        AT,
      );
    });
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the fixture error.
    }
    throw error;
  } finally {
    database.close();
  }
}

function measurement(
  ordinal: number,
  value: number,
  options: {
    baseline: boolean;
    acceptable: boolean;
    targetReached: boolean;
    baselineMeasurement?: ProposalMeasurementResult;
    reference?: ProposalMeasurementResult;
    definitions?: NormalizedMetricDefinition[];
  },
): ProposalMeasurementResult {
  const operation = operationId(ordinal);
  const checkpoint = workspaceCheckpoint(operation, ordinal);
  const definitions = options.definitions ?? metricDefinitions();
  const observations = {
    score: { value, samples: [value] },
  };
  const evaluation = evaluateProposalExperimentPolicy({
    definitions,
    observations,
    baseline: options.baselineMeasurement,
    reference: options.reference,
    changedPaths: checkpoint.changedPaths,
    writePaths: ["src"],
  });
  if (
    evaluation.baseline !== options.baseline
    || evaluation.acceptable !== options.acceptable
    || evaluation.targetReached !== options.targetReached
  ) {
    throw new Error("Proposal measurement test fixture has an invalid policy verdict");
  }
  const measurementId = proposalMeasurementIdentity({
    operationId: operation,
    checkpointHash: checkpoint.checkpointHash,
    observations,
    environmentHash: hash("5"),
    metricDefinitions: definitions,
    evaluation,
  });
  return {
    format: "pi-workflow-proposal-measurement",
    measurementId,
    operationId: operation,
    profileId: "project:evaluator",
    profileHash: hash("6"),
    environmentHash: hash("5"),
    commandHash: hash("7"),
    policyHash: stableHash(definitions),
    samplingHash: stableHash(definitions[0]!.sampling),
    metricDefinitions: definitions,
    writePaths: ["src"],
    writePathsHash: stableHash(["src"]),
    checkpoint,
    observations,
    baselineMeasurementId:
      options.baselineMeasurement?.measurementId ?? measurementId,
    referenceMeasurementId:
      options.reference?.measurementId ?? null,
    evaluation,
    artifactDigest: hash("8"),
    sampleArtifactDigests: [hash("1"), hash("2")],
  };
}

function settlement(
  ordinal: number,
  measured: ProposalMeasurementResult,
  disposition: "accepted" | "rejected",
  reference?: ProposalMeasurementResult,
  conclusion = disposition === "accepted"
    ? "Accepted measurement"
    : "Rejected measurement",
): ProposalExperimentSettlementResult {
  const report: ProposalExperimentReport = measured.evaluation.baseline
    ? { conclusion }
    : {
        hypothesis: "The candidate should improve the primary metric.",
        intervention: "Applied the candidate change.",
        conclusion,
      };
  const receipt = createProposalExperimentSettlementReceipt({
    measurementId: measured.measurementId,
    disposition,
    report,
    finalStateHash: disposition === "accepted"
      ? measured.checkpoint.stateHash
      : reference!.checkpoint.stateHash,
    ...(disposition === "rejected"
      ? {
          restorationReceiptHash: restorationFixture(
            ordinal,
            measured,
            reference!,
          ).receiptHash,
        }
      : {}),
  });
  return {
    format: "pi-workflow-proposal-experiment",
    experimentId: proposalExperimentSettlementIdentity(
      operationId(ordinal),
      receipt.receiptHash,
    ),
    measurementId: receipt.measurementId,
    disposition,
    report: receipt.report,
    finalStateHash: receipt.finalStateHash,
    ...(receipt.restorationReceiptHash
      ? {
          restorationReceiptHash:
            receipt.restorationReceiptHash,
        }
      : {}),
    receiptHash: receipt.receiptHash,
    artifactDigest: hash("9"),
  };
}

function restorationFixture(
  ordinal: number,
  measured: ProposalMeasurementResult,
  reference: ProposalMeasurementResult,
) {
  const identity = {
    format: "pi-workflow-workspace-replacement",
    runId: RUN_ID,
    scopeId: ROOT_SCOPE_ID,
    operationId: operationId(ordinal),
    sourceCheckpointId: measured.checkpoint.checkpointId,
    targetCheckpointId: reference.checkpoint.checkpointId,
  };
  const replacementId =
    `replacement_${stableHash(identity).slice(7, 39)}`;
  const generationId = `generation_${stableHash({
    ...identity,
    kind: "generation",
  }).slice(7, 39)}`;
  const newObjectId = `obj_${stableHash({
    ...identity,
    kind: "object",
  }).slice(7, 39)}`;
  const authorityHash = hash("4");
  return {
    identity,
    replacementId,
    generationId,
    newObjectId,
    authorityHash,
    receiptHash: workflowWorkspaceReplacementReceiptHash({
      replacementId,
      generationId,
      targetCheckpointHash: reference.checkpoint.checkpointHash,
      authorityHash,
    }),
  };
}

function mockExperimentRestorations(
  reader: WorkflowRunDatabaseReader,
  operations: readonly ExperimentOperation[],
): void {
  const replacements = new Map<string, ReturnType<
    WorkflowRunDatabaseReader["readWorkspaceReplacementByOperation"]
  >>();
  const generations = new Map<string, ReturnType<
    WorkflowRunDatabaseReader["readWorkspaceGeneration"]
  >>();
  const checkpoints = new Map<string, ReturnType<
    WorkflowRunDatabaseReader["readPhysicalWorkspaceCheckpoint"]
  >>();
  let pending: ProposalMeasurementResult | undefined;
  let best: ProposalMeasurementResult | undefined;
  operations.forEach(([kind, result], ordinal) => {
    if (kind === "measure") {
      pending = result as ProposalMeasurementResult;
      return;
    }
    const settlement = result as ProposalExperimentSettlementResult;
    if (!pending) throw new Error("Settlement fixture lacks a measurement");
    if (settlement.disposition === "accepted") {
      best = pending;
      pending = undefined;
      return;
    }
    if (!best) throw new Error("Rejection fixture lacks a reference");
    const fixture = restorationFixture(ordinal, pending, best);
    const replacementBody = {
      replacementId: fixture.replacementId,
      runId: RUN_ID,
      scopeId: ROOT_SCOPE_ID,
      operationId: operationId(ordinal),
      sourceCheckpointId: pending.checkpoint.checkpointId,
      targetCheckpointId: best.checkpoint.checkpointId,
      oldGenerationId: `generation_${"a".repeat(32)}`,
      oldObjectId: `obj_${"b".repeat(32)}`,
      oldAuthorityHash: hash("3"),
      newGenerationId: fixture.generationId,
      newObjectId: fixture.newObjectId,
      state: "retired" as const,
      createdAt: AT,
      updatedAt: AT,
    };
    replacements.set(operationId(ordinal), {
      ...replacementBody,
      recordHash: stableHash({
        format: "pi-workflow-workspace-replacement-record",
        ...replacementBody,
      }),
    });
    const rootBody = {
      generationId: fixture.generationId,
      ordinal: 0,
      semanticPath: ".",
      objectParent: "/storage/trees",
      projectRelative: ".",
      inspection: {},
      authorityHash: fixture.authorityHash,
    };
    const generationBody = {
      generationId: fixture.generationId,
      runId: RUN_ID,
      scopeId: ROOT_SCOPE_ID,
      objectId: replacementBody.oldObjectId,
      storageName: replacementBody.oldObjectId,
      sourceCheckpointId: best.checkpoint.checkpointId,
      state: "active" as const,
      authorityHash: fixture.authorityHash,
      lineageHash: hash("5"),
      generationAnchorHash: hash("6"),
      createdAt: AT,
      updatedAt: AT,
    };
    generations.set(fixture.generationId, {
      ...generationBody,
      recordHash: stableHash({
        format: "pi-workflow-workspace-generation",
        ...generationBody,
      }),
      roots: [{
        ...rootBody,
        rootHash: stableHash({
          format: "pi-workflow-workspace-generation-root",
          ...rootBody,
        }),
      }],
    });
    for (const measurement of [pending, best]) {
      checkpoints.set(measurement.checkpoint.checkpointId, {
        checkpointId: measurement.checkpoint.checkpointId,
        runId: RUN_ID,
        ownerOperationId: measurement.operationId,
        operationId: measurement.operationId,
        scopeId: ROOT_SCOPE_ID,
        generationId: fixture.generationId,
        objectId: measurement.checkpoint.objectId,
        stateHash: measurement.checkpoint.stateHash,
        inventoryHash: measurement.checkpoint.inventoryHash,
        changedPaths: [...measurement.checkpoint.changedPaths],
        createdAt: measurement.checkpoint.createdAt,
        checkpointHash: measurement.checkpoint.checkpointHash,
        roots: [],
      });
    }
    pending = undefined;
  });
  vi.spyOn(reader, "readWorkspaceReplacementByOperation")
    .mockImplementation(operation => replacements.get(operation));
  vi.spyOn(reader, "readWorkspaceGeneration")
    .mockImplementation(generation => generations.get(generation));
  vi.spyOn(reader, "readPhysicalWorkspaceCheckpoint")
    .mockImplementation(checkpoint => checkpoints.get(checkpoint));
}

function metricDefinitions(
  options: {
    target?: { kind: "value"; value: number };
  } = {},
): NormalizedMetricDefinition[] {
  return normalizeMetricDefinitions([
    normalizeMetricDefinition({
      output: "score",
      title: "Score",
      direction: "maximize",
      format: "number",
      unit: "points",
      ...(options.target ? { target: options.target } : {}),
    }, "primary", { warmups: 0, samples: 1 }),
  ]);
}

function workspaceCheckpoint(
  operationIdValue: string,
  ordinal: number,
) {
  const body = {
    format: "pi-workflow-workspace-checkpoint" as const,
    checkpointId: `checkpoint_${hex(ordinal + 1)}`,
    operationId: operationIdValue,
    scopeId: `scope_${hex(ordinal + 2)}`,
    objectId: `obj_${hex(ordinal + 3)}`,
    stateHash: stableHash({ state: ordinal }),
    inventoryHash: stableHash({ inventory: ordinal }),
    changedPaths: ["src/index.ts"],
    roots: [{
      semanticPath: ".",
      objectParent: "/storage/trees",
      projectRelative: ".",
      path: `/storage/trees/obj_${hex(ordinal + 3)}`,
      inspection: { readOnly: true },
      authorityHash: hash("3"),
      receiptHash: hash("4"),
    }],
    createdAt: AT,
  };
  return normalizeWorkspaceCheckpoint({
    ...body,
    checkpointHash: stableHash(body),
  });
}

function experimentFacet(
  facets: readonly {
    kind: string;
  }[],
): WorkflowExperimentSeriesFacetProjection {
  const facet = facets.find(
    (value): value is WorkflowExperimentSeriesFacetProjection =>
      value.kind === "experiment-series",
  );
  if (!facet) throw new Error("Expected an experiment facet");
  return facet;
}

function failure(summary: string): JsonObject {
  return {
    category: "workflow",
    code: "fixture-failure",
    summary,
    retryable: false,
  };
}

function writableDatabase(databasePath: string): DatabaseSync {
  const database = new DatabaseSync(databasePath, {
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
  });
  database.exec(
    "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON",
  );
  return database;
}

function operationId(ordinal: number): string {
  return `operation_${hex(ordinal)}`;
}

function hex(value: number): string {
  return value.toString(16).padStart(32, "0").slice(-32);
}

function hash(character: string): string {
  return `sha256:${character.repeat(64).slice(0, 64)}`;
}
