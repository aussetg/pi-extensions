import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowHumanChallenge } from "../src/runtime/named-workflow-types.js";
import {
  showWorkflowApplyApproval,
  WorkflowApprovalDialogComponent,
  type WorkflowApplyDecision,
  type WorkflowApprovalDialogTheme,
} from "../src/ui/workflow-approval-dialog.js";
import { visibleWidth } from "../src/utils/truncate.js";
import { workflowConsoleFixture } from "./fixtures/workflow-console-fixture.js";

const theme: WorkflowApprovalDialogTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: text => text,
};

describe("workflow apply approval dialog", () => {
  it("shows impact, verification, exact authority, and explicit decisions", () => {
    const { projection, challenge } = approvalFixture();
    const component = new WorkflowApprovalDialogComponent({
      projection,
      challenge,
      theme,
      viewportRows: 24,
    });

    const lines = component.render(100);
    const text = lines.join("\n");

    expect(lines).toHaveLength(24);
    expect(lines.every(line => visibleWidth(line) <= 100)).toBe(true);
    expect(text).toContain("APPLY APPROVAL");
    expect(text).toContain("workflow-live-fixture/results/coding.json");
    expect(text).toContain("1/1 passed");
    expect(text).toContain("Verify candidate");
    expect(text).toContain("challenge_apply_dialog");
    expect(text).toContain("[ Leave waiting ]");
    expect(text).toContain("Approve & apply");
  });

  it.each([80, 52, 24])("never exceeds a %i-column host", width => {
    const { projection, challenge } = approvalFixture();
    const component = new WorkflowApprovalDialogComponent({
      projection,
      challenge,
      theme,
      viewportRows: 18,
    });

    expect(component.render(width).every(line => visibleWidth(line) <= width))
      .toBe(true);
  });

  it("defaults Enter and Escape to leaving, and requires navigation to approve", () => {
    const { projection, challenge } = approvalFixture();
    const decisions: WorkflowApplyDecision[] = [];
    const component = new WorkflowApprovalDialogComponent({
      projection,
      challenge,
      theme,
      onDecision: decision => decisions.push(decision),
      onChange: vi.fn(),
    });

    component.handleInput("\r");
    component.handleInput("\u001b[C");
    component.handleInput("\u001b[C");
    component.handleInput("\r");
    component.handleInput("\u001b");

    expect(decisions).toEqual(["leave", "approve", "leave"]);
  });

  it("opens as a focused overlay and returns the selected decision", async () => {
    const { projection, challenge } = approvalFixture();
    const custom = vi.fn(async (factory, _options) =>
      await new Promise<WorkflowApplyDecision>(resolve => {
        const hosted = factory({
          terminal: { rows: 44 },
          requestRender: vi.fn(),
        }, theme, {}, resolve);
        hosted.handleInput("\u001b[C");
        hosted.handleInput("\u001b[C");
        hosted.handleInput("\r");
      }));
    const context = {
      mode: "tui",
      ui: { custom },
    } as unknown as ExtensionContext;

    await expect(showWorkflowApplyApproval(
      context,
      projection,
      challenge,
    )).resolves.toBe("approve");
    expect(custom.mock.calls[0]![1]).toMatchObject({
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "82%",
      },
    });
  });
});

function approvalFixture(): {
  projection: ReturnType<typeof workflowConsoleFixture>["runs"][number];
  challenge: WorkflowHumanChallenge;
} {
  const projection = workflowConsoleFixture().runs.find(run =>
    run.status === "waiting")!;
  return {
    projection,
    challenge: {
      summary: {
        runId: projection.runId,
        shortRunId: projection.shortRunId,
        workflowId: projection.workflowId,
        workflowName: projection.workflowName,
        status: projection.status,
        revision: projection.revision,
        createdAt: projection.createdAt,
        updatedAt: projection.updatedAt,
      },
      interactionId: "interaction_apply_dialog",
      operationId: projection.humanInteractions[0]!.operationId,
      kind: "apply",
      token: "challenge_apply_dialog",
      request: {
        candidateId: projection.candidates[0]!.candidateId,
      },
    },
  };
}
