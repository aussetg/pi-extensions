import { describe, expect, it, vi } from "vitest";
import type {
  WorkflowAmbientRun,
} from "../src/runtime/named-workflow-types.js";
import type {
  WorkflowRunProjection,
} from "../src/projection/types.js";
import {
  workflowAmbientRun,
} from "../src/runtime/named-workflow-service.js";
import {
  FlowUiController,
  renderWorkflowAmbientWidget,
  renderWorkflowAmbientStatus,
  selectWorkflowAmbientRuns,
} from "../src/ui/flow-ui-controller.js";

describe("workflow ambient presentation", () => {
  it("derives its signal from the run record without invocation evidence", () => {
    expect(workflowAmbientRun({
      runId: "flow_active",
      status: "running",
      revision: 7,
      updatedAt: "2026-01-02T03:04:05.000Z",
    })).toEqual({
      runId: "flow_active",
      status: "running",
      revision: 7,
      updatedAt: "2026-01-02T03:04:05.000Z",
      requiresAttention: false,
    });

    expect(workflowAmbientRun({
      runId: "flow_waiting",
      status: "waiting",
      revision: 8,
      updatedAt: "2026-01-02T03:04:06.000Z",
    }).requiresAttention).toBe(true);
  });

  it("sorts attention first and renders only aggregate status", () => {
    const active = ambientRun(
      "flow_active",
      "running",
      "2026-01-02T03:04:07.000Z",
    );
    const newerAttention = ambientRun(
      "flow_newer_attention",
      "failed",
      "2026-01-02T03:04:06.000Z",
      true,
    );
    const olderAttention = ambientRun(
      "flow_older_attention",
      "waiting",
      "2026-01-02T03:04:05.000Z",
      true,
    );

    expect(selectWorkflowAmbientRuns([
      active,
      newerAttention,
      olderAttention,
    ]).map(run => run.runId)).toEqual([
      "flow_older_attention",
      "flow_newer_attention",
      "flow_active",
    ]);
    expect(renderWorkflowAmbientStatus([
      active,
      olderAttention,
    ])).toBe("workflow ●1 !1");
  });

  it("removes completed runs and suppresses tool-owned runs", () => {
    const setStatus = vi.fn();
    const setWidget = vi.fn();
    const ui = new FlowUiController();
    ui.bind({
      mode: "tui",
      hasUI: true,
      ui: { setStatus, setWidget },
    });
    const running = ambientRun(
      "flow_active",
      "running",
      "2026-01-02T03:04:05.000Z",
    );

    ui.updateRunCandidate(running);
    expect(setStatus).toHaveBeenLastCalledWith("flow", "workflow ●1");
    expect(setWidget).toHaveBeenLastCalledWith(
      "flow",
      expect.any(Function),
      { placement: "belowEditor" },
    );

    ui.claimToolRun(running.runId);
    expect(setStatus).toHaveBeenLastCalledWith("flow", undefined);
    expect(setWidget).toHaveBeenLastCalledWith("flow", undefined);

    ui.releaseToolRun(running.runId);
    expect(setStatus).toHaveBeenLastCalledWith("flow", "workflow ●1");

    ui.updateRunCandidate({
      ...running,
      status: "completed",
      revision: running.revision + 1,
    });
    expect(setStatus).toHaveBeenLastCalledWith("flow", undefined);
  });

  it("renders detached projection progress in a stable widget", () => {
    const projection = activeProjection();
    const run: WorkflowAmbientRun = {
      ...ambientRun(
        projection.runId,
        projection.status,
        projection.updatedAt,
      ),
      projection,
    };
    const lines = renderWorkflowAmbientWidget([run], 72, {
      fg: (_color, text) => text,
      bold: text => text,
    });
    expect(lines.join("\n")).toContain(
      "● Coding · abcdef12 · Produce",
    );
    expect(lines.every(line => line.length <= 72)).toBe(true);
  });

  it("treats semantic projection corruption as ambient attention", () => {
    const projection = activeProjection();
    projection.projectionIssues = [{
      facetKind: "experiment-series",
      code: "invalid-evidence",
      summary: "Measurement evidence is contradictory.",
    }];
    const run = workflowAmbientRun({
      runId: projection.runId,
      status: projection.status,
      revision: projection.revision,
      updatedAt: projection.updatedAt,
    }, projection);

    expect(run.requiresAttention).toBe(true);
    expect(renderWorkflowAmbientStatus([run])).toBe("workflow !1");
    const lines = renderWorkflowAmbientWidget([run], 72, {
      fg: (_color, text) => text,
      bold: text => text,
    });
    expect(lines.join("\n").toLocaleLowerCase()).toContain(
      "semantic projection is corrupt",
    );
    expect(lines.join("\n")).toContain(
      "Experiment semantic evidence is invalid",
    );
  });
});

function ambientRun(
  runId: string,
  status: WorkflowAmbientRun["status"],
  updatedAt: string,
  requiresAttention = false,
): WorkflowAmbientRun {
  return {
    runId,
    status,
    revision: 1,
    updatedAt,
    requiresAttention,
  };
}

function activeProjection(): WorkflowRunProjection {
  return {
    runId: "flow_abcdef1234567890",
    shortRunId: "abcdef12",
    workflowId: "builtin:coding",
    workflowName: "coding",
    description: "fixture",
    revision: 2,
    status: "running",
    launch: {
      authority: "model",
      exposure: "model",
      policyHash: "sha256:policy",
      projectTrusted: true,
    },
    origin: {
      kind: "interactive",
      authority: "model",
      mode: "async",
      sessionId: "session",
      projectRoot: "/project",
    },
    capabilities: [],
    safety: { concurrency: 1, maximumAgentLaunches: 1 },
    operationCounts: { running: 1 },
    operations: [{
      operationId: "operation_produce",
      scopeId: "scope_root",
      scopePath: "run",
      scopeKind: "root",
      depth: 0,
      cursor: 0,
      ordinal: 0,
      path: "run/000000",
      kind: "agent",
      status: "running",
      sourceSite: "site-000000",
      title: "Produce",
      outputArtifacts: [],
      createdAt: "2026-01-02T03:04:05.000Z",
      updatedAt: "2026-01-02T03:04:06.000Z",
    }],
    operationOmittedCount: 0,
    structures: [],
    facets: [],
    worklistFacetOmittedCount: 0,
    projectionIssues: [],
    resources: [],
    humanInteractions: [],
    artifacts: [],
    observability: {
      attempts: [],
      attemptOmittedCount: 0,
      effectProgress: [],
      updateToken: "sha256:observability",
    },
    attention: [],
    latestEventSequence: 2,
    createdAt: "2026-01-02T03:04:04.000Z",
    startedAt: "2026-01-02T03:04:05.000Z",
    updatedAt: "2026-01-02T03:04:06.000Z",
  };
}
