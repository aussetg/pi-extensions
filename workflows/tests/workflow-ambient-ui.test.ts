import { describe, expect, it, vi } from "vitest";
import type {
  WorkflowAmbientRun,
} from "../src/runtime/named-workflow-types.js";
import {
  workflowAmbientRun,
} from "../src/runtime/named-workflow-service.js";
import {
  FlowUiController,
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
    const ui = new FlowUiController();
    ui.bind({
      mode: "tui",
      hasUI: true,
      ui: { setStatus },
    });
    const running = ambientRun(
      "flow_active",
      "running",
      "2026-01-02T03:04:05.000Z",
    );

    ui.updateRunCandidate(running);
    expect(setStatus).toHaveBeenLastCalledWith("flow", "workflow ●1");

    ui.claimToolRun(running.runId);
    expect(setStatus).toHaveBeenLastCalledWith("flow", undefined);

    ui.releaseToolRun(running.runId);
    expect(setStatus).toHaveBeenLastCalledWith("flow", "workflow ●1");

    ui.updateRunCandidate({
      ...running,
      status: "completed",
      revision: running.revision + 1,
    });
    expect(setStatus).toHaveBeenLastCalledWith("flow", undefined);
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
