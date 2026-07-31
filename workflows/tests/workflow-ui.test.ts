import { afterEach, describe, expect, it, vi } from "vitest";
import { FlowUiController } from "../src/ui/flow-ui-controller.js";
import {
  renderNamedWorkflowCall,
  renderNamedWorkflowResult,
  renderWorkflowToolText,
} from "../src/ui/flow-tool-renderer.js";
import { registerWorkflowCompletionRenderers } from "../src/ui/workflow-completion-renderer.js";
import {
  appendWorkflowStatus,
  registerWorkflowStatusRenderer,
} from "../src/ui/workflow-status-renderer.js";
import { registerWorkflowNamedTool } from "../src/tool/named-workflow.js";
import { visibleWidth } from "../src/utils/truncate.js";
import { workflowConsoleFixture } from "./fixtures/workflow-console-fixture.js";

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

afterEach(() => vi.restoreAllMocks());

describe("workflow ambient presentation", () => {
  it("shows only compact footer attention and clears at terminal completion", () => {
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
    expect(setWidget.mock.calls.every(call => call[1] === undefined)).toBe(true);

    controller.updateRunCandidate(
      run.runId,
      { ...run, status: "completed" },
    );
    expect(setStatus).toHaveBeenLastCalledWith("flow", undefined);
    expect(setWidget).toHaveBeenLastCalledWith("flow", undefined);

    const failed = workflowConsoleFixture().runs[3]!;
    controller.updateRunCandidate(failed.runId, failed);
    expect(setStatus).toHaveBeenLastCalledWith("flow", "workflow !1");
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
    expect(setWidget.mock.calls.every(call => call[1] === undefined)).toBe(true);
  });
});

describe("workflow tool receipt", () => {
  it("keeps balanced foreground styles from clearing the tool background", () => {
    const ansiTheme = {
      fg: (_color: string, text: string) => `\u001b[38;2;39;22;49m${text}\u001b[39m`,
      bg: (_color: string, text: string) => `\u001b[48;2;59;45;45m${text}\u001b[49m`,
      bold: (text: string) => `\u001b[1m${text}\u001b[22m`,
    };
    const call = renderNamedWorkflowCall(
      { name: "builtin:goal", args: {} },
      ansiTheme as never,
      { isPartial: false, isError: true },
    ).render(48)[0]!;
    const receipt = renderWorkflowToolText(
      workflowConsoleFixture().runs[0]!,
      {},
      200,
      ansiTheme as never,
      Date.parse(workflowConsoleFixture().observedAt),
    );

    expect(call).not.toContain("\u001b[0m");
    expect(call).toContain("\u001b[39m\u001b[48;2;59;45;45m");
    expect(receipt.every(line => !line.includes("\u001b[0m"))).toBe(true);
  });

  it("reuses components and cached lines across unchanged redraws", () => {
    vi.spyOn(Date, "now").mockReturnValue(
      Date.parse(workflowConsoleFixture().observedAt),
    );
    const bg = vi.fn((_color: string, text: string) =>
      `\u001b[48;2;59;45;45m${text}\u001b[49m`);
    const cachedTheme = {
      ...theme,
      bg,
    };
    const call = renderNamedWorkflowCall(
      { name: "builtin:goal", args: {} },
      cachedTheme as never,
      { isPartial: true },
    );
    const callLines = call.render(80);
    const reusedCall = renderNamedWorkflowCall(
      { name: "builtin:goal", args: {} },
      cachedTheme as never,
      { isPartial: true, lastComponent: call },
    );

    expect(reusedCall).toBe(call);
    expect(reusedCall.render(80)).toBe(callLines);
    expect(bg).toHaveBeenCalledTimes(1);

    const projection = workflowConsoleFixture().runs[0]!;
    const receipt = renderNamedWorkflowResult(
      { details: { projection } },
      { expanded: true, isPartial: true },
      cachedTheme as never,
      { isPartial: true },
    );
    const receiptLines = receipt.render(80);
    const reusedReceipt = renderNamedWorkflowResult(
      { details: { projection: structuredClone(projection) } },
      { expanded: true, isPartial: true },
      cachedTheme as never,
      { isPartial: true, lastComponent: receipt },
    );

    expect(reusedReceipt).toBe(receipt);
    expect(reusedReceipt.render(80)).toBe(receiptLines);
    expect(bg).toHaveBeenCalledTimes(2);

    const updatedReceipt = renderNamedWorkflowResult(
      {
        details: {
          projection: {
            ...projection,
            revision: projection.revision + 1,
            latestEventSequence: projection.latestEventSequence + 1,
          },
        },
      },
      { expanded: true, isPartial: true },
      cachedTheme as never,
      { isPartial: true, lastComponent: receipt },
    );
    const updatedLines = updatedReceipt.render(80);

    expect(updatedReceipt).toBe(receipt);
    expect(updatedLines).not.toBe(receiptLines);
    expect(updatedLines.join("\n")).toContain(`evidence · r${projection.revision + 1}`);
    expect(bg).toHaveBeenCalledTimes(2);
  });

  it("updates elapsed time once per second without replacing the component", () => {
    const fixture = workflowConsoleFixture();
    const observed = Date.parse(fixture.observedAt);
    const now = vi.spyOn(Date, "now").mockReturnValue(observed);
    const projection = fixture.runs[0]!;
    const receipt = renderNamedWorkflowResult(
      { details: { projection } },
      { isPartial: true },
      theme as never,
      { isPartial: true },
    );
    const initial = receipt.render(80);
    expect(initial.join("\n")).toContain("1m17s");

    now.mockReturnValue(observed + 2_000);
    const reused = renderNamedWorkflowResult(
      { details: { projection: structuredClone(projection) } },
      { isPartial: true },
      theme as never,
      { isPartial: true, lastComponent: receipt },
    );
    const updated = reused.render(80);

    expect(reused).toBe(receipt);
    expect(updated).not.toBe(initial);
    expect(updated.join("\n")).toContain("1m19s");
  });

  it("invalidates only cached output when width or shell state changes", () => {
    const bg = vi.fn((color: string, text: string) =>
      `\u001b[${color === "toolErrorBg" ? "41" : "42"}m${text}\u001b[49m`);
    const cachedTheme = { ...theme, bg };
    const projection = workflowConsoleFixture().runs[3]!;
    const receipt = renderNamedWorkflowResult(
      { details: { projection } },
      {},
      cachedTheme as never,
      { isPartial: false, isError: false },
    );
    const wide = receipt.render(80);
    expect(receipt.render(80)).toBe(wide);
    const narrow = receipt.render(40);

    expect(receipt.render(40)).toBe(narrow);
    expect(bg).toHaveBeenCalledTimes(1);

    const failed = renderNamedWorkflowResult(
      { details: { projection } },
      {},
      cachedTheme as never,
      { isPartial: false, isError: true, lastComponent: receipt },
    );
    const failedLines = failed.render(80);

    expect(failed).toBe(receipt);
    expect(failedLines).not.toBe(wide);
    expect(failedLines[0]).toContain("\u001b[41m");
    expect(bg).toHaveBeenCalledTimes(2);
  });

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

  it("renders an active presentation as a bounded unrolled plan", () => {
    const fixture = workflowConsoleFixture();
    const projection = {
      ...fixture.runs[0]!,
      presentations: [{
        groupId: "presentation_plan",
        sourceSite: "site-000002",
        occurrence: 0,
        title: "Plan r1",
        status: "active" as const,
        settledCount: 3,
        totalCount: 12,
        activeOrdinal: 5,
        omittedBefore: 2,
        omittedAfter: 4,
        items: [
          presentationItem(3, "schema", "Define schema", "completed"),
          presentationItem(4, "storage", "Persist state", "completed"),
          presentationItem(5, "runtime", "Connect runtime", "active"),
          presentationItem(6, "recovery", "Recover crashes", "pending"),
          presentationItem(7, "projection", "Project progress", "pending"),
          presentationItem(8, "verify", "Run checks", "pending"),
        ],
        createdAt: "2026-07-28T12:01:00.000Z",
        updatedAt: fixture.observedAt,
      }],
    };
    const lines = renderWorkflowToolText(
      projection,
      {},
      100,
      theme,
      Date.parse(fixture.observedAt),
    );
    const rendered = lines.join("\n");

    expect(lines.length).toBeLessThanOrEqual(10);
    expect(rendered).toContain("Plan r1 3/12");
    expect(rendered).toContain("runtime · Connect runtime");
    expect(rendered).toContain("6 plan items omitted");
    expect(rendered).not.toContain("Research angles");
    expect(lines.every(line => visibleWidth(line) <= 100)).toBe(true);
  });

  it("styles failed unrolled items as errors without a failure glyph", () => {
    const fixture = workflowConsoleFixture();
    const errorTheme = {
      ...theme,
      fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    };
    const projection = {
      ...fixture.runs[0]!,
      presentations: [{
        groupId: "presentation_plan",
        sourceSite: "site-000002",
        occurrence: 0,
        title: "Plan r1",
        status: "active" as const,
        settledCount: 1,
        totalCount: 2,
        activeOrdinal: 1,
        omittedBefore: 0,
        omittedAfter: 0,
        items: [
          presentationItem(0, "schema", "Define schema", "failed"),
          presentationItem(1, "recovery", "Recover safely", "active"),
        ],
        createdAt: "2026-07-28T12:01:00.000Z",
        updatedAt: fixture.observedAt,
      }],
    };
    const rendered = renderWorkflowToolText(
      projection,
      {},
      100,
      errorTheme,
      Date.parse(fixture.observedAt),
    ).join("\n");

    expect(rendered).toContain("<error>schema · Define schema</error>");
    expect(rendered).not.toContain("×");
  });

  it("uses the failed shell state without a redundant failure glyph", () => {
    const projection = workflowConsoleFixture().runs[3]!;
    const handlers = new Map<string, Function[]>();
    let tool: any;
    registerWorkflowNamedTool(
      {
        registerTool: (value: unknown) => { tool = value; },
        on: (name: string, handler: Function) => {
          handlers.set(name, [...(handlers.get(name) ?? []), handler]);
        },
      } as never,
      {} as never,
      { definitions: [], measurementProfiles: [] },
    );

    const lines = tool.renderResult(
      { details: { projection } },
      { expanded: true },
      theme,
    ).render(100);
    const classify = handlers.get("tool_result")![0]!;

    expect(lines.join("\n")).not.toContain("×");
    expect(classify({
      toolName: "workflow",
      details: { projection },
    })).toEqual({ isError: true });
    expect(classify({
      toolName: "workflow",
      details: { projection: { ...projection, status: "completed" } },
    })).toBeUndefined();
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
      {
        registerTool: (value: unknown) => { tool = value; },
        on: vi.fn(),
      } as never,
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
    expect(setWidget.mock.calls.every(call => call[1] === undefined)).toBe(true);
    expect(updates[0].details.projection).toEqual(projection);
    expect(result.details.projection).toEqual(projection);
  });
});

function presentationItem(
  ordinal: number,
  key: string,
  label: string,
  status: "pending" | "active" | "completed" | "failed" | "skipped",
) {
  return {
    ordinal,
    key,
    label,
    status,
    updatedAt: "2026-07-28T12:02:00.000Z",
  };
}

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

describe("workflow status card", () => {
  it("renders useful run state instead of only a count", () => {
    const registerEntryRenderer = vi.fn();
    const appendEntry = vi.fn();
    const pi = { registerEntryRenderer, appendEntry };
    registerWorkflowStatusRenderer(pi as never);
    const run = workflowConsoleFixture().runs[3]!;
    const summary = {
      runId: run.runId,
      shortRunId: run.shortRunId,
      workflowId: run.workflowId,
      workflowName: run.workflowName,
      status: run.status,
      revision: run.revision,
      reason: { summary: "Verification failed" },
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    };
    expect(appendWorkflowStatus(pi as never, {
      kind: "flow-status",
      ok: true,
      at: workflowConsoleFixture().observedAt,
      message: "1 workflow run",
      data: [summary],
    })).toBe(true);
    expect(appendEntry).toHaveBeenCalledWith(
      "workflow-status",
      expect.objectContaining({ runs: [summary] }),
    );

    const renderer = registerEntryRenderer.mock.calls[0]![1];
    const lines = renderer({
      data: appendEntry.mock.calls[0]![1],
    }, {}, {
      ...theme,
      fg: (_color: string, text: string) => text,
    }).render(100);
    const text = lines.join("\n");
    expect(text).toContain("Workflow Status");
    expect(text).toContain("Failed:");
    expect(text).toContain(run.shortRunId);
    expect(text).toContain("Verification failed");
    expect(text).toContain("Open the workflow console with /flow");
  });
});
