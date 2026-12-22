import { expect, it } from "vitest";
import { zeroUsage, type UsageMeasurement } from "../src/runtime/durable-types.js";
import type { PrivateRunAgentReport, PrivateRunReport } from "../src/runtime/private-run-report.js";
import { workflowUsageRecords } from "../src/runtime/workflow-session-usage.js";

const used = (inputTokens: number, outputTokens: number, cost: number, cacheReadTokens = 0): UsageMeasurement =>
  ({ ...zeroUsage(), inputTokens, outputTokens, cacheReadTokens, cost, providerRequests: 1 });

const agent = (operationId: string, usage: UsageMeasurement, model?: string): PrivateRunAgentReport =>
  ({ operationId, path: operationId, status: "completed", attempts: 1, usage, ...(model ? { model } : {}) });

const report = (agents: PrivateRunAgentReport[], usage: UsageMeasurement, agentOmittedCount = 0): PrivateRunReport =>
  ({ agents, agentOmittedCount, usage, operationCounts: {} });

it("adds one session usage record per agent model, carrying the run's cost as the total", () => {
  const records = workflowUsageRecords("builtin:goal", report([
    agent("plan", used(100, 10, 0.01, 50), "anthropic/claude-opus-5-5"),
    agent("build", used(200, 20, 0.02), "anthropic/claude-opus-5-5"),
    agent("check", used(40, 4, 0.001), "zai/glm-5.3"),
  ], used(340, 34, 0.031, 50)));

  expect(records).toEqual([
    {
      kind: "workflow", provider: "anthropic", model: "claude-opus-5-5", note: "builtin:goal",
      usage: { input: 300, output: 30, cacheRead: 50, cacheWrite: 0, totalTokens: 380,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.03 } },
    },
    {
      kind: "workflow", provider: "zai", model: "glm-5.3", note: "builtin:goal",
      usage: { input: 40, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 44,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
    },
  ]);
});

it("keeps usage the report cannot attribute to a model, so records sum to the run total", () => {
  const records = workflowUsageRecords("w", report([
    agent("a", used(100, 10, 0.01), "openai/gpt-6.2-sol"),
    agent("b", used(7, 1, 0.002)),
  ], used(150, 15, 0.015), 1));

  expect(records.map(record => [record.provider, record.model, record.usage.input, record.usage.cost.total]))
    .toEqual([["openai", "gpt-6.2-sol", 100, 0.01], ["workflow", "unattributed", 50, expect.closeTo(0.005, 9)]]);
});

it("records nothing for a run that spent nothing", () => {
  expect(workflowUsageRecords("w", report([agent("a", zeroUsage(), "zai/glm-5.3")], zeroUsage()))).toEqual([]);
});
