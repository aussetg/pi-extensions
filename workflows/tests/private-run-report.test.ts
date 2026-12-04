import { expect, it } from "vitest";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import type { WorkflowRunDatabaseReader } from "../src/persistence/run-database.js";
import type { WorkflowAttemptRecord } from "../src/persistence/run-database-types.js";
import { assertPrivateRunReport, buildPrivateRunReport, PRIVATE_RUN_REPORT_BYTES } from "../src/runtime/private-run-report.js";

const AT = "2026-10-04T12:00:00.000Z";
const usage = (input: number, cost: number) => ({ inputTokens: input, outputTokens: 10, cacheReadTokens: 0,
  cacheWriteTokens: 0, providerRequests: 1, cost, elapsedMs: 100, complete: true });

function reader(attempts: Partial<WorkflowAttemptRecord>[]): WorkflowRunDatabaseReader {
  const records = attempts.map((attempt, index) => ({
    attemptId: `attempt_${String(index).padStart(32, "0")}`, runId: `flow_${"a".repeat(32)}`, number: 1,
    effect: "agent", status: "completed", usage: usage(100, 0.01), createdAt: AT, updatedAt: AT, ...attempt,
  })) as WorkflowAttemptRecord[];
  return {
    listAttempts: ({ limit }: { limit: number }) => records.slice(0, limit),
    readOperation: (operationId: string) => ({ operationId, path: `root/${operationId.slice(-4)}:agent` }),
    readAgentTelemetry: () => ({ model: "openai/offline-fixture" }),
    readOperationCounts: () => ({ completed: 2, failed: 1 }),
  } as unknown as WorkflowRunDatabaseReader;
}

it("sums attempts per agent operation and keeps commands out of the report", () => {
  const first = `operation_${"1".repeat(32)}`, second = `operation_${"2".repeat(32)}`;
  const report = buildPrivateRunReport(reader([
    { operationId: first, status: "failed", usage: usage(100, 0.01) },
    { operationId: first, number: 2, status: "completed", usage: usage(50, 0.005) },
    { operationId: second, usage: { detailOmitted: true } },
    { operationId: `operation_${"3".repeat(32)}`, effect: "command" },
  ]));
  expect(report.agents).toEqual([
    { operationId: first, path: "root/1111:agent", status: "completed", attempts: 2, model: "openai/offline-fixture",
      usage: { ...usage(150, 0.015), outputTokens: 20, providerRequests: 2, elapsedMs: 200 } },
    { operationId: second, path: "root/2222:agent", status: "completed", attempts: 1, model: "openai/offline-fixture",
      usage: { ...usage(0, 0), outputTokens: 0, providerRequests: 0, elapsedMs: 0, complete: false } },
  ]);
  expect(report.usage).toMatchObject({ inputTokens: 150, cost: 0.015, complete: false });
  expect(report.operationCounts).toEqual({ completed: 2, failed: 1 });
});

it("bounds the agent window and counts omitted agents", () => {
  const report = buildPrivateRunReport(reader(Array.from({ length: 70 }, (_, index) => ({
    operationId: `operation_${index.toString(16).padStart(32, "0")}`,
  }))));
  expect(report.agents).toHaveLength(64);
  expect(report.agentOmittedCount).toBe(6);
  expect(report.usage.inputTokens).toBe(7_000);
});

it("refuses reports outside the exact presentation shape", () => {
  const valid = buildPrivateRunReport(reader([{ operationId: `operation_${"1".repeat(32)}` }]));
  expect(() => assertPrivateRunReport(valid)).not.toThrow();
  for (const value of [
    { ...valid, extra: true },
    { ...valid, operationCounts: { exploded: 1 } },
    { ...valid, usage: { ...valid.usage, cost: -1 } },
    { ...valid, agents: [{ ...valid.agents[0]!, path: "x".repeat(513) }] },
    { ...valid, agents: [valid.agents[0]!, valid.agents[0]!] },
    { ...valid, agents: [{ ...valid.agents[0]!, attempts: 0 }] },
  ]) expect(() => assertPrivateRunReport(value)).toThrow("report refused");
  expect(PRIVATE_RUN_REPORT_BYTES).toBe(64 * 1024);
});

it("rejects ask in agent workflows at review and names the site", () => {
  const source = (agent: boolean) => `
    import { agent, schema as s, workflow } from "pi/workflows";
    ${agent ? 'const inspect = agent({ profile: "user:probe", access: "read", output: s.object({}) });' : ""}
    export default workflow({
      description: "Ask after an agent.", input: s.object({}), output: s.object({}),
      async run(flow, _input) {
        ${agent ? 'await flow.agent(inspect, { prompt: "Inspect" });' : ""}
        await flow.ask({ prompt: "Continue?", response: s.object({ yes: s.boolean() }) });
        return {};
      }
    });`;
  expect(() => parseWorkflow(source(true), { fileName: "/fixture/ask.flow.ts" }))
    .toThrow(/flow\.ask at run \(site-\d{6}\) cannot run in a workflow with agents/u);
  expect(parseWorkflow(source(false), { fileName: "/fixture/ask.flow.ts" }).review.capabilities).toContain("human-input");
});
