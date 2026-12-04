import { expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowNamedClient } from "../src/runtime/named-workflow-types.js";
import { openWorkflowConsole } from "../src/ui/workflow-console-host.js";

const state = vi.hoisted(() => ({
  read: vi.fn(), close: vi.fn(), dispatch: vi.fn(),
  pending: undefined as (() => void) | undefined,
}));
vi.mock("../src/ui/workflow-console-read-model.js", () => ({
  WorkflowConsoleReadModel: class { read = state.read; close = state.close; },
}));
vi.mock("../src/ui/workflow-console-actions.js", () => ({
  WorkflowConsoleActionDispatcher: class {
    constructor(options: { onActionPending?: () => void }) { state.pending = options.onActionPending; }
    dispatch = state.dispatch;
  },
}));

it("never automatically reopens a superseded hidden console after its backend action finishes", async () => {
  const controller = new AbortController();
  let finish!: () => void;
  state.read.mockResolvedValue({ projectLabel: "project", runs: [], definitions: [], attention: [] });
  state.dispatch.mockImplementation(async () => {
    state.pending?.();
    await new Promise<void>(resolve => { finish = resolve; });
  });
  const custom = vi.fn().mockResolvedValue({
    action: { kind: "stop", runId: `flow_${"1".repeat(32)}` }, viewState: {},
  });
  const workflows = { registry: {}, bindContext() {}, refreshDefinitions: async () => {} } as unknown as WorkflowNamedClient;
  const ctx = { mode: "tui", cwd: process.cwd(), isProjectTrusted: () => true,
    ui: { custom, notify: vi.fn() } } as unknown as ExtensionContext;
  const pending = vi.fn();
  const old = openWorkflowConsole(workflows, ctx, { signal: controller.signal, onActionPending: pending });
  await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
  controller.abort();
  finish();
  await old;
  expect(custom).toHaveBeenCalledOnce();
  expect(state.close).toHaveBeenCalledOnce();
});
