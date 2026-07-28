import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowRunProjection } from "../src/projection/types.js";
import type {
  WorkflowHumanChallenge,
  WorkflowNamedClient,
  WorkflowRunSummary,
} from "../src/runtime/named-workflow-types.js";
import {
  WorkflowConsoleActionDispatcher,
} from "../src/ui/workflow-console-actions.js";
import {
  WorkflowConsoleComponent,
  type WorkflowConsoleAction,
  type WorkflowConsoleAttention,
  type WorkflowConsoleSnapshot,
  type WorkflowConsoleTheme,
} from "../src/ui/workflow-console.js";
import { workflowConsoleFixture } from "./fixtures/workflow-console-fixture.js";

const theme: WorkflowConsoleTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: text => text,
};

describe("workflow console first slice", () => {
  it("carries an exact review intent through authority and refreshes the related run", async () => {
    let snapshot = applyOnlySnapshot();
    const attention = snapshot.attention[0]!;
    const waitingRun = snapshot.runs.find(run =>
      run.runId === attention.runId)!;
    const ui = {
      editor: vi.fn(),
      confirm: vi.fn(),
      select: vi.fn().mockResolvedValue(
        "Approve exact candidate and apply",
      ),
      notify: vi.fn(),
    };
    const context = {
      mode: "tui",
      ui,
    } as unknown as ExtensionContext;
    const decideApproval = vi.fn(async (
      runId: string,
      decision: "approve" | "reject",
      challenge: string,
    ) => {
      expect(runId).toBe(waitingRun.runId);
      expect(decision).toBe("approve");
      expect(challenge).toBe("challenge_apply_slice");
      const completed = {
        ...waitingRun,
        revision: waitingRun.revision + 1,
        status: "completed",
        updatedAt: "2026-07-28T12:02:01.000Z",
        endedAt: "2026-07-28T12:02:01.000Z",
        humanInteractions: waitingRun.humanInteractions.map(interaction => ({
          ...interaction,
          status: "completed" as const,
        })),
        attention: [],
      } satisfies WorkflowRunProjection;
      snapshot = {
        ...snapshot,
        observedAt: completed.updatedAt,
        runs: snapshot.runs.map(run =>
          run.runId === completed.runId ? completed : run),
        attention: [],
      };
      return summary(completed);
    });
    const workflows = {
      humanChallenge: vi.fn(async () => ({
        summary: summary(waitingRun),
        interactionId: attention.interactionId!,
        operationId: waitingRun.humanInteractions[0]!.operationId,
        kind: "apply",
        token: "challenge_apply_slice",
        request: {
          candidateId: waitingRun.candidates[0]!.candidateId,
        },
      } satisfies WorkflowHumanChallenge)),
      open: vi.fn(async () => waitingRun),
      decideApproval,
    } as unknown as WorkflowNamedClient;

    let intent: WorkflowConsoleAction | undefined;
    let component!: WorkflowConsoleComponent;
    const dispatcher = new WorkflowConsoleActionDispatcher({
      workflows,
      context,
      readSnapshot: async () => snapshot,
      onSnapshot: next => component.setSnapshot(next),
    });
    component = new WorkflowConsoleComponent({
      snapshot,
      theme,
      viewportRows: 24,
      onAction: action => {
        intent = action;
      },
    });

    expect(component.render(120).join("\n")).toContain("ATTENTION · 1");
    component.handleInput("a");

    expect(intent).toEqual({
      kind: "review",
      attentionId: attention.id,
      runId: waitingRun.runId,
    });
    expect(ui.select).not.toHaveBeenCalled();
    expect(decideApproval).not.toHaveBeenCalled();

    const outcome = await dispatcher.dispatch(intent!);

    expect(outcome.status).toBe("committed");
    expect(workflows.humanChallenge).toHaveBeenCalledWith(
      waitingRun.runId,
      "apply",
      context,
    );
    expect(ui.select.mock.calls[0]![0]).toContain(
      "challenge_apply_slice",
    );
    expect(decideApproval).toHaveBeenCalledOnce();
    const refreshed = component.render(120).join("\n");
    expect(refreshed).toContain("RUNS · 4");
    expect(refreshed).toContain("DETAIL · 983fcefb");
    expect(refreshed).toContain("COMPLETED");
    expect(refreshed).not.toContain("ATTENTION · 1");
  });
});

function applyOnlySnapshot(): WorkflowConsoleSnapshot {
  const base = workflowConsoleFixture();
  const attention = {
    ...base.attention.find(item => item.kind === "apply")!,
    id: "interaction_apply_slice",
    interactionId: "interaction_apply_slice",
  } satisfies WorkflowConsoleAttention;
  return {
    ...base,
    runs: base.runs.map(run =>
      run.runId === attention.runId
        ? {
            ...run,
            humanInteractions: run.humanInteractions.map(interaction => ({
              ...interaction,
              interactionId: attention.interactionId,
            })),
          }
        : run),
    attention: [attention],
  };
}

function summary(run: WorkflowRunProjection): WorkflowRunSummary {
  return {
    runId: run.runId,
    shortRunId: run.shortRunId,
    workflowId: run.workflowId,
    workflowName: run.workflowName,
    status: run.status,
    revision: run.revision,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
  };
}
