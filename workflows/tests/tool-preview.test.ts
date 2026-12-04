import { expect, it } from "vitest";
import { toolPreview } from "../src/agents/tool-preview.js";
import { agentActivityText } from "../src/ui/workflow-run-presentation.js";

it("previews the telling argument of a tool call on one bounded line", () => {
  expect(toolPreview("read", { path: "src/true.c", offset: 3 })).toBe("src/true.c");
  expect(toolPreview("bash", { timeout: 9, command: "npm test\n  --silent" })).toBe("npm test --silent");
  expect(toolPreview("web_search", { query: "GNU true exit status" })).toBe("GNU true exit status");
  expect(toolPreview("custom", { b: 1, a: "first string" })).toBe("first string");
  expect(toolPreview("finish_work", { output: "x" })).toBeUndefined();
  expect(toolPreview("read", { path: "\u001b[31mred\u202e" })).toBe("[31mred");
  expect(Array.from(toolPreview("bash", { command: "x".repeat(500) })!).length).toBe(120);
});

it("says what a running agent's current tool call is about", () => {
  const agent = (phase: string, currentTool: string | undefined, summary: string) => ({
    phase, model: "m", lastEventType: "tool-start", activityOmittedCount: 0, updatedAt: "2026-01-01T00:00:00.000Z",
    progress: { metrics: [], usage: {}, modelTurn: 2, toolCount: 3, retries: 0, updatedAt: "2026-01-01T00:00:00.000Z",
      ...(currentTool ? { currentTool } : {}) },
    recentActivity: [{ ordinal: 1, type: "tool-start", summary, at: "2026-01-01T00:00:00.000Z" }],
  }) as never;
  expect(agentActivityText(agent("tool", "read", "read src/true.c"))).toBe("read src/true.c");
  expect(agentActivityText(agent("tool", "read", "read started"))).toBe("running read");
  expect(agentActivityText(agent("idle", undefined, "web_search GNU true"))).toBe("3 tool calls · last web_search GNU true");
});
