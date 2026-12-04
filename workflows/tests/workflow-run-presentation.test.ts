import { describe, expect, it } from "vitest";
import type {
  WorkflowExperimentEntryProjection,
  WorkflowExperimentObservationSetProjection,
  WorkflowExperimentSeriesFacetProjection,
  WorkflowOperationProjection,
  WorkflowRunProjection,
  WorkflowStructureProjection,
  WorkflowWorklistFacetProjection,
} from "../src/projection/types.js";
import {
  workflowRunSignal,
} from "../src/ui/workflow-run-presentation.js";

const AT = "2026-09-01T12:00:00.000Z";
const LATER = "2026-09-01T12:00:01.000Z";

describe("workflow semantic run presentation", () => {
  it("does not label an active private owner as perpetually Starting", () => {
    const signal = workflowRunSignal(run({
      privateExecution: { disposition: "semantic-result-not-workspace-acceptance", details: "retained-privately" },
    }));
    expect(signal.headline).toBe("Running privately");
    expect(signal.detail).toContain("retained privately");
  });
  it("applies the documented headline precedence", () => {
    const measure = operation("measure", "measure", "running", 2);
    const command = operation("command", "command", "running", 1);
    const failed = operation("failed", "command", "failed", 0, {
      failure: { summary: "Command process failed" },
    });
    const experiment = experimentFacet({
      active: {
        ordinal: 0,
        state: "measuring",
        measurementOperationId: measure.operationId,
        completed: 2,
        total: 5,
        startedAt: AT,
        updatedAt: AT,
      },
    });
    const worklist = worklistFacet(LATER);
    const structure = parallelStructure(command);

    const human = workflowRunSignal(run({
      operations: [measure],
      facets: [experiment],
      humanInteractions: [{
        operationId: "operation_ask",
        kind: "ask",
        status: "waiting",
        title: "Choose a release",
        requestedAt: AT,
      }],
    }));
    expect(human).toMatchObject({
      source: "human-action",
      disposition: "waiting",
      operationId: "operation_ask",
      headline: "Choose a release · response needed",
    });

    const failure = workflowRunSignal(run({
      operations: [failed, measure],
      facets: [experiment],
      attention: [{
        code: "operation-failed",
        summary: "Command process failed",
        operationId: failed.operationId,
      }],
    }));
    expect(failure).toMatchObject({
      source: "failure",
      disposition: "failed",
      operationId: failed.operationId,
    });

    const linked = workflowRunSignal(run({
      operations: [measure],
      facets: [worklist, experiment],
    }));
    expect(linked).toMatchObject({
      source: "facet",
      disposition: "running",
      operationId: measure.operationId,
      facet: { kind: "experiment-series" },
    });
    expect(linked.headline).toBe("measuring baseline · 2/5");

    const active = workflowRunSignal(run({
      operations: [command],
      structures: [structure],
      facets: [worklist],
    }));
    expect(active).toMatchObject({
      source: "facet",
      facet: { kind: "worklist" },
      headline: "Release work 1/3",
    });

    const enclosing = workflowRunSignal(run({
      operations: [command],
      structures: [structure],
    }));
    expect(enclosing).toMatchObject({
      source: "structure",
      headline: "Concurrent checks 1/2",
      operationId: structure.operationId,
    });

    const generic = workflowRunSignal(run({ operations: [command] }));
    expect(generic).toMatchObject({
      source: "operation",
      headline: "Command",
      operationId: command.operationId,
    });

    expect(workflowRunSignal(run({
      status: "queued",
    }))).toMatchObject({
      source: "lifecycle",
      disposition: "queued",
      headline: "queued",
    });
  });

  it("retains a completed structure as the terminal generic signal", () => {
    const packages = operation("packages", "map", "completed", 0, {
      title: "Packages",
    });
    const synthesis = operation("synthesis", "agent", "completed", 1);
    const signal = workflowRunSignal(run({
      status: "completed",
      operationCounts: { completed: 2 },
      operations: [packages, synthesis],
      structures: [completedStructure(
        packages,
        ["core", "cli"],
      )],
    }));

    expect(signal).toMatchObject({
      source: "structure",
      disposition: "completed",
      headline: "Packages 2/2",
      detail: "2 operations",
      operationId: packages.operationId,
      color: "success",
      requiresAttention: false,
    });
  });

  it("keeps failures and semantic facets above a completed structure", () => {
    const packages = operation("packages", "map", "completed", 0, {
      title: "Packages",
    });
    const structure = completedStructure(packages, ["core"]);
    const failed = operation("synthesis", "agent", "failed", 1, {
      failure: { summary: "Synthesis failed" },
    });
    const failure = workflowRunSignal(run({
      status: "failed",
      operations: [packages, failed],
      structures: [structure],
    }));
    expect(failure).toMatchObject({
      source: "failure",
      disposition: "failed",
      operationId: failed.operationId,
    });

    const { activeOrdinal: _activeOrdinal, ...worklist } = worklistFacet();
    const semantic = workflowRunSignal(run({
      status: "completed",
      operations: [packages],
      structures: [structure],
      facets: [{
        ...worklist,
        status: "completed",
        settledCount: worklist.totalCount,
        items: worklist.items.map(item => ({
          ...item,
          status: "completed" as const,
          endedAt: LATER,
        })),
        updatedAt: LATER,
        endedAt: LATER,
      }],
    }));
    expect(semantic).toMatchObject({
      source: "facet",
      disposition: "completed",
      facet: { kind: "worklist" },
    });
  });

  it("retains the latest completed structure by operation order", () => {
    const first = operation("first-batch", "parallel", "completed", 0, {
      title: "First batch",
    });
    const between = operation("between", "agent", "completed", 1);
    const second = operation("second-batch", "map", "completed", 2, {
      title: "Second batch",
    });
    const finalize = operation("finalize", "agent", "completed", 3);
    const signal = workflowRunSignal(run({
      status: "completed",
      operations: [first, between, second, finalize],
      structures: [
        completedStructure(second, ["one", "two", "three"]),
        completedStructure(first, ["left", "right"]),
      ],
    }));

    expect(signal).toMatchObject({
      source: "structure",
      disposition: "completed",
      headline: "Second batch 3/3",
      operationId: second.operationId,
    });
  });

  it("retains a bounded summary of titled completed lanes", () => {
    const research = operation("research", "map", "completed", 0, {
      title: "Research angles",
    });
    const architecture = operation(
      "architecture",
      "agent",
      "completed",
      1,
      { title: "Architecture and mechanism" },
    );
    const evidence = operation("evidence", "agent", "completed", 2, {
      title: "Primary evidence",
    });
    const risks = operation("risks", "agent", "completed", 3, {
      title: "Risks and counterarguments",
    });
    const structure = completedStructure(
      research,
      ["architecture", "evidence", "risks"],
    );
    structure.lanes[0]!.operationIds = [architecture.operationId];
    structure.lanes[1]!.operationIds = [evidence.operationId];
    structure.lanes[2]!.operationIds = [risks.operationId];

    const signal = workflowRunSignal(run({
      status: "completed",
      operationCounts: { completed: 4 },
      operations: [research, architecture, evidence, risks],
      structures: [structure],
    }));

    expect(signal).toMatchObject({
      source: "structure",
      headline: "Research angles 3/3",
      detail: "Architecture and mechanism · Primary evidence · +1 more · 4 operations",
    });
  });

  it("keeps lifecycle fallback for completed generic runs without structures", () => {
    const command = operation("command", "command", "completed", 0);
    const signal = workflowRunSignal(run({
      status: "completed",
      operationCounts: { completed: 1 },
      operations: [command],
    }));

    expect(signal).toMatchObject({
      source: "lifecycle",
      disposition: "completed",
      headline: "completed",
      detail: "1 operation",
    });
  });

  it("uses semantic experiment dispositions and exact failure evidence", () => {
    const rejectedMeasure = operation(
      "measure-candidate",
      "measure",
      "completed",
      0,
    );
    const rejectedSettlement = operation(
      "settle-candidate",
      "record-experiment",
      "completed",
      1,
    );
    const rejectedEntry = experimentEntry({
      state: "rejected",
      measurementOperationId: rejectedMeasure.operationId,
      settlementOperationId: rejectedSettlement.operationId,
      measurementId: "measurement_rejected",
      evaluation: {
        acceptable: true,
        targetReached: true,
        scopeValid: true,
        summary: "A rejected result happened to reach the target.",
        violations: [],
        violationCount: 0,
        omittedViolations: 0,
      },
    });
    const rejected = workflowRunSignal(run({
      status: "completed",
      operations: [rejectedMeasure, rejectedSettlement],
      facets: [experimentFacet({
        status: "completed",
        latest: observations("measurement_rejected", rejectedMeasure.operationId),
        best: observations("measurement_best", "operation_best"),
        targetReached: false,
        entries: [rejectedEntry],
      })],
    }));
    expect(rejected).toMatchObject({
      source: "facet",
      disposition: "rejected",
      operationId: rejectedSettlement.operationId,
      headline: "candidate 1 rejected",
      color: "warning",
      requiresAttention: false,
    });
    expect(rejected.color).not.toBe("error");
    expect(rejected.headline).not.toContain("target");

    const failedSettlement = operation(
      "settle-failed",
      "record-experiment",
      "failed",
      1,
      { failure: { summary: "Receipt commit failed" } },
    );
    const failedEntry = experimentEntry({
      state: "failed",
      measurementOperationId: "operation_measured",
      settlementOperationId: failedSettlement.operationId,
      failure: {
        operationId: failedSettlement.operationId,
        summary: "Receipt commit failed",
      },
    });
    const failed = workflowRunSignal(run({
      status: "failed",
      operations: [failedSettlement],
      facets: [experimentFacet({
        status: "failed",
        entries: [failedEntry],
      })],
    }));
    expect(failed).toMatchObject({
      source: "failure",
      disposition: "failed",
      operationId: failedSettlement.operationId,
      headline: "settlement failed",
      detail: "Receipt commit failed",
      color: "error",
    });
  });

  it("raises semantic projection corruption above healthy generic execution", () => {
    const command = operation("healthy-command", "command", "running", 0);
    const signal = workflowRunSignal(run({
      operations: [command],
      projectionIssues: [{
        facetKind: "experiment-series",
        code: "invalid-evidence",
        summary: "Measurement identity does not match its operation.",
        operationId: "operation_corrupt-measurement",
      }],
    }));

    expect(signal).toMatchObject({
      source: "projection-issue",
      disposition: "failed",
      headline: "semantic projection is corrupt",
      detail: expect.stringContaining(
        "Experiment semantic evidence is invalid",
      ),
      operationId: "operation_corrupt-measurement",
      color: "error",
      requiresAttention: true,
    });
  });

  it("distinguishes interruption from rejection and trusts accepted-best target state", () => {
    for (const state of ["stopped", "cancelled"] as const) {
      const interrupted = operation(
        `measure-${state}`,
        "measure",
        state,
        0,
      );
      const signal = workflowRunSignal(run({
        status: "stopped",
        operations: [interrupted],
        facets: [experimentFacet({
          status: "stopped",
          entries: [experimentEntry({
            ordinal: 0,
            state,
            measurementOperationId: interrupted.operationId,
          })],
        })],
      }));
      expect(signal).toMatchObject({
        disposition: state,
        operationId: interrupted.operationId,
        color: "muted",
      });
      expect(signal.headline).toBe(`baseline ${state}`);
      expect(signal.headline).not.toContain("rejected");
    }

    const acceptedMeasure = operation(
      "accepted-measure",
      "measure",
      "completed",
      0,
    );
    const acceptedSettlement = operation(
      "accepted-settlement",
      "record-experiment",
      "completed",
      1,
    );
    const best = observations(
      "measurement_accepted",
      acceptedMeasure.operationId,
    );
    const target = workflowRunSignal(run({
      status: "completed",
      operations: [
        acceptedMeasure,
        acceptedSettlement,
        operation("finalize", "agent", "completed", 2),
      ],
      facets: [experimentFacet({
        status: "completed",
        best,
        latest: best,
        targetReached: true,
        entries: [experimentEntry({
          state: "accepted",
          measurementId: best.measurementId,
          measurementOperationId: acceptedMeasure.operationId,
          settlementOperationId: acceptedSettlement.operationId,
        })],
      })],
    }));
    expect(target).toMatchObject({
      source: "facet",
      disposition: "target-reached",
      headline: "target reached · candidate 1 accepted",
      color: "success",
    });

    const finalizing = workflowRunSignal(run({
      status: "running",
      operations: [
        acceptedMeasure,
        acceptedSettlement,
        operation("finalize", "agent", "running", 2),
      ],
      facets: [experimentFacet({
        status: "completed",
        best,
        latest: best,
        targetReached: true,
        entries: [experimentEntry({
          state: "accepted",
          measurementId: best.measurementId,
          measurementOperationId: acceptedMeasure.operationId,
          settlementOperationId: acceptedSettlement.operationId,
        })],
      })],
    }));
    expect(finalizing).toMatchObject({
      source: "facet",
      disposition: "target-reached",
      headline: "target reached · candidate 1 accepted",
    });
    expect(finalizing.headline).not.toContain("Finalize");
  });

  it.each(["completed", "stopped"] as const)(
    "keeps an unsettled measurement visible without signaling a %s run as active",
    status => {
      const measured = operation(
        `pending-${status}`,
        "measure",
        "completed",
        0,
      );
      const signal = workflowRunSignal(run({
        status,
        operations: [measured],
        facets: [experimentFacet({
          status,
          active: {
            ordinal: 0,
            state: "awaiting-settlement",
            measurementId: "measurement_pending",
            measurementOperationId: measured.operationId,
            startedAt: AT,
            updatedAt: LATER,
          },
        })],
      }));

      expect(signal).toMatchObject({
        source: "facet",
        disposition: status,
        operationId: measured.operationId,
      });
      expect(signal.headline).toContain(
        "baseline measured · awaiting settlement",
      );
      expect(signal.headline).toContain(`experiment ${status}`);
      expect(signal.disposition).not.toBe("running");
    },
  );

  it("ignores stale host progress after terminal operation state", () => {
    const command = operation(
      "terminal-command",
      "command",
      "completed",
      0,
    );
    const terminal = workflowRunSignal(run({
      status: "completed",
      operations: [command],
      effectProgress: [{
        operationId: command.operationId,
        message: "copying",
        current: 7,
        total: 7,
        updatedAt: LATER,
      }],
    }));
    expect(terminal.headline).toBe("completed");
    expect(terminal.detail).toBeUndefined();

    const active = workflowRunSignal(run({
      operations: [{ ...command, status: "running" }],
      effectProgress: [{
        operationId: command.operationId,
        message: "copying",
        current: 3,
        total: 7,
        updatedAt: LATER,
      }],
    }));
    expect(active.detail).toContain("copying 3/7");
  });

  it("gives built-in and user-authored workflows identical semantics", () => {
    const measure = operation("shared-measure", "measure", "running", 0, {
      title: "Host benchmark",
    });
    const facet = experimentFacet({
      active: {
        ordinal: 1,
        state: "measuring",
        measurementOperationId: measure.operationId,
        completed: 1,
        total: 4,
        startedAt: AT,
        updatedAt: LATER,
      },
    });
    const builtin = workflowRunSignal(run({
      workflowId: "builtin:optimize",
      workflowName: "optimize",
      operations: [measure],
      facets: [facet],
    }));
    const authored = workflowRunSignal(run({
      workflowId: "user:any-name",
      workflowName: "optimize",
      operations: [measure],
      facets: [facet],
    }));
    expect(semanticSignal(authored)).toEqual(semanticSignal(builtin));

    const labelOnly = workflowRunSignal(run({
      workflowId: "user:not-an-experiment",
      workflowName: "not-an-experiment",
      operations: [operation("opaque", "command", "running", 0, {
        title: "Experiment candidate 99",
        descriptor: {
          binding: "optimizer",
          kind: "command-task",
          profile: "default",
        },
      })],
    }));
    expect(labelOnly).toMatchObject({
      source: "operation",
      headline: "Experiment candidate 99",
    });
    expect(labelOnly.facet).toBeUndefined();
  });
});

function semanticSignal(signal: ReturnType<typeof workflowRunSignal>) {
  return {
    source: signal.source,
    disposition: signal.disposition,
    headline: signal.headline,
    detail: signal.detail,
    operationId: signal.operationId,
    facetKind: signal.facet?.kind,
    glyph: signal.glyph,
    color: signal.color,
    requiresAttention: signal.requiresAttention,
  };
}

function run(
  overrides: Partial<WorkflowRunProjection> & {
    effectProgress?: WorkflowRunProjection[
      "observability"
    ]["effectProgress"];
  } = {},
): WorkflowRunProjection {
  const {
    effectProgress = [],
    observability,
    ...projection
  } = overrides;
  return {
    runId: "flow_signal",
    shortRunId: "signal",
    workflowId: "user:signal-fixture",
    workflowName: "signal-fixture",
    description: "Signal fixture",
    revision: 1,
    status: "running",
    launch: {
      authority: "user",
      exposure: "model",
      policyHash: "sha256:policy",
      projectTrusted: true,
    },
    origin: {
      kind: "interactive",
      authority: "user",
      mode: "await",
      sessionId: "session",
      projectRoot: "/project",
    },
    capabilities: [],
    safety: { concurrency: 2, maximumAgentLaunches: 2 },
    operationCounts: {},
    operations: [],
    operationOmittedCount: 0,
    structures: [],
    facets: [],
    worklistFacetOmittedCount: 0,
    projectionIssues: [],
    resources: [],
    humanInteractions: [],
    artifacts: [],
    observability: observability ?? {
      attempts: [],
      attemptOmittedCount: 0,
      effectProgress,
      updateToken: "sha256:observability",
    },
    attention: [],
    latestEventSequence: 0,
    createdAt: AT,
    startedAt: AT,
    updatedAt: LATER,
    ...projection,
  };
}

function operation(
  id: string,
  kind: WorkflowOperationProjection["kind"],
  status: WorkflowOperationProjection["status"],
  ordinal: number,
  overrides: Partial<WorkflowOperationProjection> = {},
): WorkflowOperationProjection {
  return {
    operationId: `operation_${id}`,
    scopeId: "scope_root",
    scopePath: "run",
    scopeKind: "root",
    depth: 0,
    cursor: ordinal,
    ordinal,
    path: `run/${ordinal}`,
    kind,
    status,
    sourceSite: `site-${ordinal}`,
    outputArtifacts: [],
    createdAt: AT,
    updatedAt: LATER,
    ...overrides,
  };
}

function parallelStructure(
  current: WorkflowOperationProjection,
): WorkflowStructureProjection {
  return {
    operationId: "operation_parallel",
    kind: "parallel",
    path: "run/parallel",
    title: "Concurrent checks",
    status: "running",
    outputOrder: ["first", "second"],
    lanes: [{
      key: "first",
      scopeId: current.scopeId,
      scopePath: current.scopePath,
      scopeKind: "parallel-branch",
      outcome: "active",
      operationIds: [current.operationId],
    }, {
      key: "second",
      scopeId: "scope_second",
      scopePath: "run/parallel/second",
      scopeKind: "parallel-branch",
      outcome: "success",
      operationIds: [],
    }],
  };
}

function completedStructure(
  operation: WorkflowOperationProjection,
  keys: readonly string[],
): WorkflowStructureProjection {
  return {
    operationId: operation.operationId,
    kind: operation.kind as "parallel" | "map",
    path: operation.path,
    ...(operation.title ? { title: operation.title } : {}),
    status: "completed",
    outputOrder: [...keys],
    lanes: keys.map(key => ({
      key,
      scopeId: `scope_${key}`,
      scopePath: `${operation.path}/item:${key}`,
      scopeKind: operation.kind === "map"
        ? "map-item"
        : "parallel-branch",
      outcome: "success",
      operationIds: [],
    })),
  };
}

function worklistFacet(updatedAt = AT): WorkflowWorklistFacetProjection {
  return {
    kind: "worklist",
    facetId: "worklist_release",
    sourceSite: "release-work",
    occurrence: 0,
    title: "Release work",
    status: "active",
    settledCount: 1,
    totalCount: 3,
    activeOrdinal: 1,
    omittedBefore: 0,
    omittedAfter: 0,
    items: [{
      ordinal: 0,
      key: "prepare",
      label: "Prepare",
      status: "completed",
      updatedAt: AT,
      endedAt: AT,
    }, {
      ordinal: 1,
      key: "verify",
      label: "Verify",
      status: "active",
      updatedAt,
    }],
    createdAt: AT,
    updatedAt,
  };
}

function experimentFacet(
  overrides: Partial<WorkflowExperimentSeriesFacetProjection> = {},
): WorkflowExperimentSeriesFacetProjection {
  return {
    kind: "experiment-series",
    facetId: "experiment-series_signal",
    baselineMeasurementOperationId: "operation_measure",
    status: "active",
    updatedAt: AT,
    metrics: [],
    counts: {
      candidates: 0,
      accepted: 0,
      rejected: 0,
      failed: 0,
      active: overrides.active ? 1 : 0,
    },
    targetReached: false,
    entries: [],
    omittedBefore: 0,
    ...overrides,
  };
}

function experimentEntry(
  overrides: Partial<WorkflowExperimentEntryProjection>,
): WorkflowExperimentEntryProjection {
  return {
    ordinal: 1,
    state: "accepted",
    measurementOperationId: "operation_measure",
    startedAt: AT,
    updatedAt: LATER,
    endedAt: LATER,
    ...overrides,
  };
}

function observations(
  measurementId: string,
  operationId: string,
): WorkflowExperimentObservationSetProjection {
  return {
    measurementId,
    measurementOperationId: operationId,
    baselineMeasurementId: "measurement_baseline",
    referenceMeasurementId: null,
    checkpoint: {
      checkpointId: "checkpoint_signal",
      objectId: "object_signal",
      stateHash: "sha256:state",
      checkpointHash: "sha256:checkpoint",
      changedPathCount: 0,
    },
    artifactDigest: "sha256:artifact",
    observations: [],
    measuredAt: LATER,
  };
}
