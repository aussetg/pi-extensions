import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerFlowCommand } from "../src/commands/flow-command.js";
import type {
  WorkflowNamedClient,
  WorkflowRunSummary,
} from "../src/runtime/named-workflow-types.js";
import { openWorkflowConsole } from "../src/ui/workflow-console-host.js";
import { WorkflowConsoleReadModel } from "../src/ui/workflow-console-read-model.js";
import { workflowConsoleFixture } from "./fixtures/workflow-console-fixture.js";

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("workflow console host", () => {
  it("opens the custom TUI, yields an action, and returns to the console", async () => {
    const snapshot = workflowConsoleFixture();
    const running = snapshot.runs[0]!;
    vi.spyOn(WorkflowConsoleReadModel.prototype, "read")
      .mockResolvedValue(snapshot as never);

    let presentations = 0;
    const custom = vi.fn(async (factory: Function) => {
      presentations++;
      let result: unknown;
      const tui = {
        terminal: { rows: 32 },
        requestRender: vi.fn(),
      };
      const component = await factory(
        tui,
        theme,
        {},
        (value: unknown) => {
          result = value;
        },
      );
      component.render(120);
      if (presentations === 1) {
        component.handleInput("1");
        component.handleInput(" ");
      } else {
        component.handleInput("\u001b");
      }
      component.dispose?.();
      return result;
    });
    const ctx = {
      cwd: process.cwd(),
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => false,
      ui: {
        custom,
        notify: vi.fn(),
        confirm: vi.fn(),
        select: vi.fn(),
        editor: vi.fn(),
      },
    } as unknown as ExtensionContext;
    const pause = vi.fn(async () => summary(running, "paused"));
    const workflows = {
      registry: { list: () => [], listInvalid: () => [] },
      bindContext: vi.fn(),
      refreshDefinitions: vi.fn(),
      pause,
    } as unknown as WorkflowNamedClient;

    await openWorkflowConsole(workflows, ctx);

    expect(workflows.refreshDefinitions).toHaveBeenCalledWith(ctx);
    expect(custom).toHaveBeenCalledTimes(2);
    expect(pause).toHaveBeenCalledWith(running.runId, ctx);
  });

  it("opens from bare /flow and registers the global shortcut", async () => {
    const snapshot = workflowConsoleFixture();
    vi.spyOn(WorkflowConsoleReadModel.prototype, "read")
      .mockResolvedValue(snapshot as never);

    let command: any;
    const registerShortcut = vi.fn();
    const pi = {
      registerCommand: (_name: string, options: unknown) => {
        command = options;
      },
      registerShortcut,
      registerEntryRenderer: vi.fn(),
      appendEntry: vi.fn(),
    };
    const workflows = {
      registry: { list: () => [], listInvalid: () => [] },
      bindContext: vi.fn(),
      refreshDefinitions: vi.fn(),
    } as unknown as WorkflowNamedClient;
    registerFlowCommand(pi as never, {
      workflows,
      drafts: {} as never,
    });

    const custom = vi.fn(async (factory: Function) => {
      let result: unknown;
      const component = await factory(
        { terminal: { rows: 30 }, requestRender: vi.fn() },
        theme,
        {},
        (value: unknown) => {
          result = value;
        },
      );
      component.render(100);
      component.handleInput("\u001b");
      component.dispose?.();
      return result;
    });
    const ctx = {
      cwd: process.cwd(),
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => false,
      ui: { custom, notify: vi.fn() },
    } as unknown as ExtensionContext;

    await command.handler("", ctx);
    const shortcut = registerShortcut.mock.calls[0]![1] as {
      handler: (context: ExtensionContext) => Promise<void>;
    };
    await shortcut.handler(ctx);

    expect(registerShortcut).toHaveBeenCalledWith(
      "ctrl+alt+w",
      expect.objectContaining({ description: "Open workflow console" }),
    );
    expect(custom).toHaveBeenCalledTimes(2);
  });
});

function summary(
  run: ReturnType<typeof workflowConsoleFixture>["runs"][number],
  status: WorkflowRunSummary["status"],
): WorkflowRunSummary {
  return {
    runId: run.runId,
    shortRunId: run.shortRunId,
    workflowId: run.workflowId,
    workflowName: run.workflowName,
    status,
    revision: run.revision + 1,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}
