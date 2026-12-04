import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerFlowCommand } from "../src/commands/flow-command.js";
import { openWorkflowConsole } from "../src/ui/workflow-console-host.js";

vi.mock("../src/ui/workflow-console-host.js", () => ({ openWorkflowConsole: vi.fn() }));
afterEach(() => vi.restoreAllMocks());

it("reopens while a confirmed stop is pending without letting the old session replace the new one", async () => {
  let open!: (ctx: ExtensionContext) => Promise<void>;
  const sessions: Array<{ options: NonNullable<Parameters<typeof openWorkflowConsole>[2]>; finish(): void }> = [];
  vi.mocked(openWorkflowConsole).mockImplementation(async (_workflows, _ctx, options = {}) => {
    options.onOpen?.();
    await new Promise<void>(resolve => sessions.push({ options, finish: resolve }));
  });
  const pi = {
    registerEntryRenderer() {},
    registerShortcut(_key: unknown, shortcut: { handler: typeof open }) { open = shortcut.handler; },
    registerCommand() {},
  } as unknown as ExtensionAPI;
  const notify = vi.fn(), ctx = { ui: { notify } } as unknown as ExtensionContext;
  registerFlowCommand(pi, { workflows: { registry: {} }, drafts: {} } as never);
  const first = open(ctx);
  await open(ctx);
  expect(sessions).toHaveLength(1);
  expect(notify).toHaveBeenCalledWith("The workflow console is already open", "warning");
  sessions[0]!.options.onActionPending?.();
  const second = open(ctx);
  expect(sessions).toHaveLength(2);
  expect(sessions[0]!.options.signal?.aborted).toBe(true);
  sessions[0]!.finish();
  await first;
  await open(ctx);
  expect(sessions).toHaveLength(2); // Old finally must not clear the new session.
  sessions[1]!.finish();
  await second;
  const third = open(ctx);
  expect(sessions).toHaveLength(3);
  sessions[2]!.finish();
  await third;
});
