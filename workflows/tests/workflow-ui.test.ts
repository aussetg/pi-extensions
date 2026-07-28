import { describe, expect, it, vi } from "vitest";
import type { WorkflowRunProjection } from "../src/projection/types.js";
import { FlowUiController } from "../src/ui/flow-ui-controller.js";
import { registerWorkflowCompletionRenderers } from "../src/ui/workflow-completion-renderer.js";

describe("workflow UI status", () => {
  it("identifies one active run and clears it at terminal completion", () => {
    const setStatus = vi.fn();
    const controller = new FlowUiController();
    controller.bind({
      mode: "tui",
      hasUI: true,
      ui: { setStatus, setWidget: vi.fn() },
    });
    expect(setStatus).toHaveBeenLastCalledWith("flow", "flow · idle");
    setStatus.mockClear();

    controller.updateRunCandidate(
      "flow_983fcefb506ef92c9f61272f3ec512fd",
      projection("waiting"),
    );
    expect(setStatus).toHaveBeenLastCalledWith(
      "flow",
      "builtin:coding (983fcefb) · waiting · 0 effects",
    );

    controller.updateRunCandidate(
      "flow_983fcefb506ef92c9f61272f3ec512fd",
      projection("completed"),
    );
    expect(setStatus).toHaveBeenLastCalledWith("flow", "flow · idle");
  });

  it("suppresses legacy visible completion messages", () => {
    const registerMessageRenderer = vi.fn();
    const registerEntryRenderer = vi.fn();
    registerWorkflowCompletionRenderers({
      registerMessageRenderer,
      registerEntryRenderer,
    } as never);

    const renderer = registerMessageRenderer.mock.calls[0]![1];
    expect(renderer().render(80)).toEqual([]);
  });
});

function projection(status: "waiting" | "completed"): WorkflowRunProjection {
  return {
    runId: "flow_983fcefb506ef92c9f61272f3ec512fd",
    shortRunId: "983fcefb",
    workflowId: "builtin:coding",
    status,
    operationCounts: { running: 0 },
  } as unknown as WorkflowRunProjection;
}
