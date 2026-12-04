import { expect, it, vi } from "vitest";
import { semanticRuntimeFixture } from "./fixtures/semantic-runtime.js";
import { privateStopControl } from "../src/runtime/private-control-stop.js";
import type { WorkflowAgentEffectExecutor } from "../src/runtime/effect-adapters.js";

// Real authored control, engine and SQLite; the agent effect is a stand-in
// that runs until cancelled. This is the semantic half of a private stop.
const SOURCE = `
import { agent, schema as s, workflow } from "pi/workflows";
const inspect = agent({ profile: "user:probe", access: "read", output: s.object({}) });
export default workflow({
  description: "One long agent.", input: s.object({}), output: s.object({}),
  async run(flow, _input) {
    await flow.agent(inspect, { prompt: "Inspect until stopped" });
    return {};
  }
});`;

function blockingAgent(started: () => void): WorkflowAgentEffectExecutor {
  return {
    async execute(request) {
      started();
      return await new Promise((_, reject) => {
        if (request.signal.aborted) reject(request.signal.reason);
        request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
      });
    },
  } as WorkflowAgentEffectExecutor;
}

it("commits stopped and cancels the live agent when a stop arrives mid-run", async () => {
  const f = await semanticRuntimeFixture(SOURCE, "private-stop-live");
  try {
    const control = privateStopControl(f.database);
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const running = control.run(() => f.runtime({ agent: blockingAgent(markStarted), signal: control.signal }).run());
    await started;
    control.stop();
    control.stop();
    const outcome = await running;
    expect(outcome).toMatchObject({ status: "stopped", failure: { category: "control", code: "stop" } });
    expect(f.database.readRun()).toMatchObject({ status: "stopped" });
    const agent = f.database.listOperations().find(operation => operation.kind === "agent")!;
    expect(["stopped", "cancelled"]).toContain(agent.status);
    f.database.validateIntegrity();
  } finally { await f.close(); }
});

it("returns stopped without starting authored control when the stop lands first", async () => {
  const f = await semanticRuntimeFixture(SOURCE, "private-stop-early");
  try {
    const control = privateStopControl(f.database);
    const execute = vi.fn();
    control.stop();
    const outcome = await control.run(() =>
      f.runtime({ agent: { execute } as unknown as WorkflowAgentEffectExecutor, signal: control.signal }).run());
    expect(outcome).toMatchObject({ status: "stopped" });
    expect(execute).not.toHaveBeenCalled();
    expect(f.database.listOperations()).toEqual([]);
    f.database.validateIntegrity();
  } finally { await f.close(); }
});

it("leaves a finished run alone when the stop arrives after completion", async () => {
  const f = await semanticRuntimeFixture(SOURCE.replace(
    'await flow.agent(inspect, { prompt: "Inspect until stopped" });', ""), "private-stop-late");
  try {
    const control = privateStopControl(f.database);
    const outcome = await control.run(() => f.runtime({ signal: control.signal }).run());
    control.stop();
    expect(outcome).toMatchObject({ status: "completed" });
    expect(f.database.readRun()).toMatchObject({ status: "completed" });
    f.database.validateIntegrity();
  } finally { await f.close(); }
});
