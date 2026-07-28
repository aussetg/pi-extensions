import { describe, expect, it, vi } from "vitest";
import {
  FlowUiController,
  renderWorkflowAmbientRows,
} from "../src/ui/flow-ui-controller.js";
import {
  renderWorkflowToolText,
} from "../src/ui/flow-tool-renderer.js";
import { registerWorkflowCompletionRenderers } from "../src/ui/workflow-completion-renderer.js";
import { registerWorkflowNamedTool } from "../src/tool/named-workflow.js";
import { visibleWidth } from "../src/utils/truncate.js";
import { workflowConsoleFixture } from "./fixtures/workflow-console-fixture.js";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

describe("workflow ambient presentation", () => {
  it("shows attention without an idle status and clears at terminal completion", () => {
    const setStatus = vi.fn();
    const setWidget = vi.fn();
    const controller = new FlowUiController();
    controller.bind({
      mode: "tui",
      hasUI: true,
      ui: { setStatus, setWidget },
    });
    expect(setStatus).toHaveBeenLastCalledWith("flow", undefined);
    expect(setWidget).toHaveBeenLastCalledWith("flow", undefined);
    setStatus.mockClear();

    const run = workflowConsoleFixture().runs[1]!;
    controller.updateRunCandidate(run.runId, run);
    expect(setStatus).toHaveBeenLastCalledWith(
      "flow",
      "workflow !1",
    );
    const factory = setWidget.mock.calls.at(-1)![1];
    const lines = factory(undefined, theme).render(80);
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).toContain("approval needed");
    expect(lines.join("\n")).toContain("1 changed path · checks passed");

    controller.updateRunCandidate(
      run.runId,
      { ...run, status: "completed" },
    );
    expect(setStatus).toHaveBeenLastCalledWith("flow", undefined);
    expect(setWidget).toHaveBeenLastCalledWith("flow", undefined);

    const failed = workflowConsoleFixture().runs[3]!;
    controller.updateRunCandidate(failed.runId, failed);
    expect(setStatus).toHaveBeenLastCalledWith("flow", "workflow !1");
    const failedFactory = setWidget.mock.calls.at(-1)![1];
    expect(failedFactory(undefined, theme).render(80).join("\n"))
      .toContain("× Repair release automation");
  });

  it("prioritizes attention, caps the strip at two rows, and reports omissions", () => {
    const fixture = workflowConsoleFixture();
    const research = fixture.runs[0]!;
    const coding = fixture.runs[1]!;
    const third = {
      ...research,
      runId: "flow_aaaaaaaa000000000000000000000005",
      shortRunId: "aaaaaaaa",
      title: "Other active work",
      updatedAt: "2026-07-28T12:01:59.000Z",
    };
    const lines = renderWorkflowAmbientRows(
      [research, third, coding],
      {
        width: 100,
        now: Date.parse(fixture.observedAt),
        theme,
      },
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("Add workflow fixture");
    expect(lines[0]).toContain("approval needed");
    expect(lines[1]).toContain("+1 more");
    expect(lines.every(line => visibleWidth(line) <= 100)).toBe(true);
  });

  it("suppresses a tool-owned await run until ownership is released", () => {
    const setStatus = vi.fn();
    const setWidget = vi.fn();
    const controller = new FlowUiController();
    controller.bind({
      mode: "tui",
      hasUI: true,
      ui: { setStatus, setWidget },
    });
    const run = workflowConsoleFixture().runs[0]!;
    controller.claimToolRun(run.runId);
    controller.updateRunCandidate(run.runId, run);
    expect(setStatus).toHaveBeenLastCalledWith("flow", undefined);
    expect(setWidget).toHaveBeenLastCalledWith("flow", undefined);

    controller.releaseToolRun(run.runId);
    expect(setStatus).toHaveBeenLastCalledWith("flow", "workflow ●1");
    expect(typeof setWidget.mock.calls.at(-1)![1]).toBe("function");
  });
});

describe("workflow tool receipt", () => {
  it("renders semantic live state in two bounded collapsed lines", () => {
    const fixture = workflowConsoleFixture();
    const lines = renderWorkflowToolText(
      fixture.runs[0]!,
      {},
      72,
      theme,
      Date.parse(fixture.observedAt),
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("Research angles 2/3");
    expect(lines[0]).not.toContain("r1");
    expect(lines[1]).toContain("Checking runtime ownership 2/3");
    expect(lines.every(line => visibleWidth(line) <= 72)).toBe(true);
  });

  it("keeps expanded and tiny renderings bounded", () => {
    const fixture = workflowConsoleFixture();
    for (const width of [80, 48, 24]) {
      const lines = renderWorkflowToolText(
        fixture.runs[0]!,
        { expanded: true },
        width,
        theme,
        Date.parse(fixture.observedAt),
      );
      expect(lines.length).toBeLessThanOrEqual(12);
      expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
      if (width >= 48) expect(lines.join("\n")).toContain("30c3e035");
    }
  });

  it("claims awaited presentation, publishes live projections, and releases it", async () => {
    const projection = workflowConsoleFixture().runs[0]!;
    const summary = {
      runId: projection.runId,
      shortRunId: projection.shortRunId,
      workflowId: projection.workflowId,
      workflowName: projection.workflowName,
      status: projection.status,
      revision: projection.revision,
      createdAt: projection.createdAt,
      updatedAt: projection.updatedAt,
    };
    const setStatus = vi.fn();
    const setWidget = vi.fn();
    const presentation = new FlowUiController();
    presentation.bind({
      mode: "tui",
      hasUI: true,
      ui: { setStatus, setWidget },
    });
    const updates: any[] = [];
    const invoke = vi.fn(async (
      _input: unknown,
      _authority: unknown,
      _context: unknown,
      callbacks: {
        onStarted?: (value: typeof summary) => void | Promise<void>;
        onUpdate?: (value: typeof summary) => void | Promise<void>;
      },
    ) => {
      await callbacks.onStarted?.(summary);
      presentation.updateRunCandidate(projection.runId, projection);
      expect(setStatus).toHaveBeenLastCalledWith("flow", undefined);
      await callbacks.onUpdate?.(summary);
      return {
        runId: projection.runId,
        status: projection.status,
        summary,
        handoff: false,
      };
    });
    let tool: any;
    registerWorkflowNamedTool(
      { registerTool: (value: unknown) => { tool = value; } } as never,
      { invoke, open: vi.fn().mockResolvedValue(projection) } as never,
      { definitions: [], measurementProfiles: [] },
      presentation,
    );

    const result = await tool.execute(
      "tool-call",
      { name: projection.workflowId, args: {}, mode: "await" },
      undefined,
      (update: unknown) => updates.push(update),
      {},
    );
    expect(setStatus).toHaveBeenLastCalledWith("flow", "workflow ●1");
    expect(typeof setWidget.mock.calls.at(-1)![1]).toBe("function");
    expect(updates[0].details.projection).toEqual(projection);
    expect(result.details.projection).toEqual(projection);
  });
});

describe("workflow completion receipt", () => {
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

  it("renders a compact semantic terminal receipt", () => {
    const registerMessageRenderer = vi.fn();
    const registerEntryRenderer = vi.fn();
    registerWorkflowCompletionRenderers({
      registerMessageRenderer,
      registerEntryRenderer,
    } as never);

    const renderer = registerEntryRenderer.mock.calls[0]![1];
    const lines = renderer({
      data: {
        workflowId: "builtin:package-audit",
        workflowName: "package-audit",
        shortRunId: "a75101a6",
        status: "completed",
        createdAt: "2026-07-28T11:46:00.000Z",
        endedAt: "2026-07-28T11:48:18.000Z",
      },
    }, {}, theme).render(80);
    expect(lines.join("\n")).toContain("✓ Package Audit · a75101a6 · completed · 2m18s");
  });
});
