import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowRunProjection } from "../src/projection/types.js";
import type {
  WorkflowHumanChallenge,
  WorkflowNamedClient,
  WorkflowNamedResult,
  WorkflowRunSummary,
} from "../src/runtime/named-workflow-types.js";
import {
  WorkflowConsoleActionDispatcher,
} from "../src/ui/workflow-console-actions.js";
import type {
  WorkflowConsoleAttention,
  WorkflowConsoleSnapshot,
} from "../src/ui/workflow-console.js";
import { workflowConsoleFixture } from "./fixtures/workflow-console-fixture.js";

describe("workflow console authoritative actions", () => {
  it("resolves pause through a fresh project-scoped snapshot and refreshes", async () => {
    const snapshot = workflowConsoleFixture();
    const run = snapshot.runs[0]!;
    const harness = createHarness(snapshot);
    const onSnapshot = vi.fn();
    const dispatcher = new WorkflowConsoleActionDispatcher({
      workflows: harness.workflows,
      context: harness.context,
      readSnapshot: harness.readSnapshot,
      onSnapshot,
    });

    const outcome = await dispatcher.dispatch({ kind: "pause", runId: run.runId });

    expect(outcome.status).toBe("committed");
    expect(harness.workflows.pause).toHaveBeenCalledWith(run.runId, harness.context);
    expect(harness.readSnapshot).toHaveBeenCalledTimes(2);
    expect(onSnapshot).toHaveBeenCalledWith(snapshot);
  });

  it("resumes only a freshly observed paused run", async () => {
    const base = workflowConsoleFixture();
    const paused = {
      ...base.runs[0]!,
      status: "paused",
    } satisfies WorkflowRunProjection;
    const snapshot = { ...base, runs: [paused, ...base.runs.slice(1)] };
    const harness = createHarness(snapshot);
    const dispatcher = createDispatcher(harness);

    const outcome = await dispatcher.dispatch({
      kind: "resume",
      runId: paused.runId,
    });

    expect(outcome.status).toBe("committed");
    expect(harness.workflows.resume).toHaveBeenCalledWith(
      paused.runId,
      harness.context,
    );
  });

  it("refuses stale or out-of-project run intents before calling controls", async () => {
    const harness = createHarness(workflowConsoleFixture());
    const dispatcher = createDispatcher(harness);

    const outcome = await dispatcher.dispatch({
      kind: "stop",
      runId: "flow_not_in_the_project_snapshot",
    });

    expect(outcome.status).toBe("failed");
    expect(harness.workflows.stop).not.toHaveBeenCalled();
    expect(harness.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("no longer available in this project console"),
      "error",
    );
  });

  it("requires an explicit stop confirmation", async () => {
    const snapshot = workflowConsoleFixture();
    const run = snapshot.runs[0]!;
    const harness = createHarness(snapshot);
    const dispatcher = createDispatcher(harness);

    harness.ui.confirm.mockResolvedValueOnce(false);
    expect((await dispatcher.dispatch({
      kind: "stop",
      runId: run.runId,
    })).status).toBe("cancelled");
    expect(harness.workflows.stop).not.toHaveBeenCalled();

    harness.ui.confirm.mockResolvedValueOnce(true);
    expect((await dispatcher.dispatch({
      kind: "stop",
      runId: run.runId,
    })).status).toBe("committed");
    expect(harness.workflows.stop).toHaveBeenCalledWith(run.runId, harness.context);
  });

  it("validates edited launch input and invokes a durable async user run", async () => {
    const snapshot = workflowConsoleFixture();
    const harness = createHarness(snapshot);
    const dispatcher = createDispatcher(harness);
    harness.ui.editor
      .mockResolvedValueOnce('{"question": 42}')
      .mockResolvedValueOnce('{"question":"How should the console behave?"}');
    harness.ui.confirm.mockResolvedValueOnce(true);

    const outcome = await dispatcher.dispatch({
      kind: "launch",
      workflowId: "builtin:research",
    });

    expect(outcome.status).toBe("committed");
    expect(harness.workflows.refreshDefinitions).toHaveBeenCalledWith(harness.context);
    expect(harness.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("input is invalid"),
      "warning",
    );
    expect(harness.workflows.invoke).toHaveBeenCalledWith(
      {
        name: "builtin:research",
        args: { question: "How should the console behave?" },
        mode: "async",
      },
      "user",
      harness.context,
    );
  });

  it("replays only terminal project runs and preserves the selected reuse mode", async () => {
    const snapshot = workflowConsoleFixture();
    const run = snapshot.runs.find(candidate => candidate.status === "failed")!;
    const harness = createHarness(snapshot);
    const dispatcher = createDispatcher(harness);
    harness.ui.select.mockResolvedValueOnce("Start fresh without reuse");

    const outcome = await dispatcher.dispatch({ kind: "replay", runId: run.runId });

    expect(outcome.status).toBe("committed");
    expect(harness.workflows.replay).toHaveBeenCalledWith(
      {
        sourceRunRef: run.runId,
        mode: "async",
        fresh: true,
      },
      "user",
      harness.context,
    );
  });

  it("answers a fresh ask with its exact interaction and challenge", async () => {
    const base = workflowConsoleFixture();
    const run = {
      ...base.runs[0]!,
      status: "waiting",
    } satisfies WorkflowRunProjection;
    const attention = {
      id: "interaction_ask_console",
      kind: "ask",
      title: "Choose a recovery action",
      summary: "The worker needs a recovery decision",
      createdAt: base.observedAt,
      interactionId: "interaction_ask_console",
      runId: run.runId,
      workflowId: run.workflowId,
      shortRunId: run.shortRunId,
    } satisfies WorkflowConsoleAttention;
    const snapshot = { ...base, runs: [run], attention: [attention] };
    const harness = createHarness(snapshot);
    const dispatcher = createDispatcher(harness);
    harness.workflows.humanChallenge.mockResolvedValueOnce({
      summary: summary(run),
      interactionId: attention.interactionId,
      operationId: "operation_ask_console",
      kind: "ask",
      token: "challenge_ask_exact",
      request: {
        title: "Recovery",
        prompt: "Choose a recovery action",
        responseSchema: {
          type: "object",
          properties: {
            action: { enum: ["continue", "stop"] },
          },
          required: ["action"],
          additionalProperties: false,
        },
      },
    } satisfies WorkflowHumanChallenge);
    harness.ui.editor.mockResolvedValueOnce('{"action":"continue"}');

    const outcome = await dispatcher.dispatch({
      kind: "review",
      attentionId: attention.id,
      runId: run.runId,
    });

    expect(outcome.status).toBe("committed");
    expect(harness.workflows.respond).toHaveBeenCalledWith(
      run.runId,
      attention.interactionId,
      "challenge_ask_exact",
      { action: "continue" },
      harness.context,
    );
  });

  it("reviews and commits an apply decision with a freshly prepared challenge", async () => {
    const base = workflowConsoleFixture();
    const run = base.runs.find(candidate => candidate.status === "waiting")!;
    const attention = {
      ...base.attention.find(candidate => candidate.kind === "apply")!,
      id: "interaction_apply_console",
      interactionId: "interaction_apply_console",
    };
    const projection = {
      ...run,
      humanInteractions: run.humanInteractions.map(interaction => ({
        ...interaction,
        interactionId: attention.interactionId,
      })),
    };
    const snapshot = {
      ...base,
      runs: base.runs.map(candidate =>
        candidate.runId === run.runId ? projection : candidate),
      attention: [attention],
    };
    const harness = createHarness(snapshot);
    const dispatcher = createDispatcher(harness);
    harness.workflows.humanChallenge.mockResolvedValueOnce({
      summary: summary(projection),
      interactionId: attention.interactionId,
      operationId: projection.humanInteractions[0]!.operationId,
      kind: "apply",
      token: "challenge_apply_exact",
      request: { candidateId: projection.candidates[0]!.candidateId },
    } satisfies WorkflowHumanChallenge);
    harness.workflows.open.mockResolvedValueOnce(projection);
    harness.ui.select.mockResolvedValueOnce("Approve exact candidate and apply");

    const outcome = await dispatcher.dispatch({
      kind: "review",
      attentionId: attention.id,
      runId: run.runId,
    });

    expect(outcome.status).toBe("committed");
    expect(harness.ui.select.mock.calls[0]![0]).toContain("challenge_apply_exact");
    expect(harness.workflows.decideApproval).toHaveBeenCalledWith(
      run.runId,
      "approve",
      "challenge_apply_exact",
      harness.context,
    );
  });

  it("uses the rich apply overlay when custom TUI support is available", async () => {
    const base = workflowConsoleFixture();
    const run = base.runs.find(candidate => candidate.status === "waiting")!;
    const attention = {
      ...base.attention.find(candidate => candidate.kind === "apply")!,
      id: "interaction_apply_overlay",
      interactionId: "interaction_apply_overlay",
    };
    const projection = {
      ...run,
      humanInteractions: run.humanInteractions.map(interaction => ({
        ...interaction,
        interactionId: attention.interactionId,
      })),
    };
    const snapshot = {
      ...base,
      runs: base.runs.map(candidate =>
        candidate.runId === run.runId ? projection : candidate),
      attention: [attention],
    };
    const harness = createHarness(snapshot);
    const prepared = {
      summary: summary(projection),
      interactionId: attention.interactionId,
      operationId: projection.humanInteractions[0]!.operationId,
      kind: "apply",
      token: "challenge_apply_overlay",
      request: { candidateId: projection.candidates[0]!.candidateId },
    } satisfies WorkflowHumanChallenge;
    harness.workflows.humanChallenge.mockResolvedValueOnce(prepared);
    harness.workflows.open.mockResolvedValueOnce(projection);
    const custom = vi.fn(async (factory, _options) =>
      await new Promise<"approve">(resolve => {
        const hosted = factory({
          terminal: { rows: 44 },
          requestRender: vi.fn(),
        }, {
          fg: (_color: string, text: string) => text,
          bg: (_color: string, text: string) => text,
          bold: (text: string) => text,
        }, {}, resolve);
        hosted.handleInput("\u001b[C");
        hosted.handleInput("\u001b[C");
        hosted.handleInput("\r");
      }));
    Object.assign(harness.ui, { custom });

    const outcome = await createDispatcher(harness).dispatch({
      kind: "review",
      attentionId: attention.id,
      runId: run.runId,
    });

    expect(outcome.status).toBe("committed");
    expect(custom).toHaveBeenCalledOnce();
    expect(custom.mock.calls[0]![1]).toMatchObject({ overlay: true });
    expect(harness.ui.select).not.toHaveBeenCalled();
    expect(harness.workflows.decideApproval).toHaveBeenCalledWith(
      run.runId,
      "approve",
      prepared.token,
      harness.context,
    );
  });

  it("rejects an interaction that changed before review", async () => {
    const base = workflowConsoleFixture();
    const run = base.runs.find(candidate => candidate.status === "waiting")!;
    const attention = {
      ...base.attention.find(candidate => candidate.kind === "apply")!,
      interactionId: "interaction_old",
    };
    const snapshot = { ...base, attention: [attention] };
    const harness = createHarness(snapshot);
    const dispatcher = createDispatcher(harness);
    harness.workflows.humanChallenge.mockResolvedValueOnce({
      summary: summary(run),
      interactionId: "interaction_new",
      operationId: run.humanInteractions[0]!.operationId,
      kind: "apply",
      token: "challenge_new",
      request: {},
    } satisfies WorkflowHumanChallenge);

    const outcome = await dispatcher.dispatch({
      kind: "review",
      attentionId: attention.id,
      runId: run.runId,
    });

    expect(outcome.status).toBe("failed");
    expect(harness.workflows.decideApproval).not.toHaveBeenCalled();
    expect(harness.ui.select).not.toHaveBeenCalled();
  });

  it("does not replace a committed action when presentation refresh fails", async () => {
    const snapshot = workflowConsoleFixture();
    const run = snapshot.runs[0]!;
    const harness = createHarness(snapshot);
    harness.readSnapshot
      .mockResolvedValueOnce(snapshot)
      .mockRejectedValueOnce(new Error("projection unavailable"));
    const dispatcher = createDispatcher(harness);

    const outcome = await dispatcher.dispatch({ kind: "pause", runId: run.runId });

    expect(outcome.status).toBe("committed");
    expect(harness.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("action committed; console refresh failed"),
      "warning",
    );
  });

  it("serializes actions while an authoritative action is in flight", async () => {
    const snapshot = workflowConsoleFixture();
    const run = snapshot.runs[0]!;
    let release!: (value: WorkflowConsoleSnapshot) => void;
    const pending = new Promise<WorkflowConsoleSnapshot>(resolve => {
      release = resolve;
    });
    const harness = createHarness(snapshot);
    harness.readSnapshot.mockImplementationOnce(() => pending);
    const dispatcher = createDispatcher(harness);

    const first = dispatcher.dispatch({ kind: "pause", runId: run.runId });
    const second = await dispatcher.dispatch({ kind: "pause", runId: run.runId });
    release(snapshot);

    expect(second.status).toBe("busy");
    expect((await first).status).toBe("committed");
    expect(harness.workflows.pause).toHaveBeenCalledTimes(1);
  });
});

function createDispatcher(harness: ReturnType<typeof createHarness>) {
  return new WorkflowConsoleActionDispatcher({
    workflows: harness.workflows,
    context: harness.context,
    readSnapshot: harness.readSnapshot,
  });
}

function createHarness(snapshot: WorkflowConsoleSnapshot) {
  const ui = {
    editor: vi.fn(),
    confirm: vi.fn(),
    select: vi.fn(),
    notify: vi.fn(),
  };
  const context = {
    mode: "tui",
    ui,
  } as unknown as ExtensionContext;
  const firstRun = snapshot.runs[0]!;
  const result = namedResult(firstRun);
  const workflows = {
    refreshDefinitions: vi.fn(async () => {}),
    pause: vi.fn(async (_runId: string) => summary(firstRun)),
    resume: vi.fn(async (_runId: string) => summary(firstRun)),
    stop: vi.fn(async (_runId: string) => summary(firstRun)),
    replay: vi.fn(async () => result),
    invoke: vi.fn(async () => result),
    humanChallenge: vi.fn(),
    respond: vi.fn(async (_runId: string) => summary(firstRun)),
    decideApproval: vi.fn(async (_runId: string) => summary(firstRun)),
    open: vi.fn(async () => firstRun),
  } as unknown as MockWorkflowClient;
  return {
    ui,
    context,
    workflows,
    readSnapshot: vi.fn(async () => snapshot),
  };
}

type MockWorkflowClient = WorkflowNamedClient & {
  refreshDefinitions: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  replay: ReturnType<typeof vi.fn>;
  invoke: ReturnType<typeof vi.fn>;
  humanChallenge: ReturnType<typeof vi.fn>;
  respond: ReturnType<typeof vi.fn>;
  decideApproval: ReturnType<typeof vi.fn>;
  open: ReturnType<typeof vi.fn>;
};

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

function namedResult(run: WorkflowRunProjection): WorkflowNamedResult {
  return {
    runId: run.runId,
    status: run.status,
    summary: summary(run),
    handoff: false,
  };
}
