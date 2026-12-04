import path from "node:path";
import { describe, expect, it } from "vitest";
import { workflowRouteFile } from "../src/agents/routes.js";
import {
  userWorkflowDir,
  workflowAgentDirForRunRoot,
  workflowDraftRoot,
  workflowRoot,
  workflowRunRoot,
  workflowScheduleInboxRoot,
  workflowScheduleRoot,
} from "../src/persistence/paths.js";

describe("workflow persistence paths", () => {
  const agentDir = path.resolve("/home/user/.pi/agent");
  const root = path.join(agentDir, "workflow");

  it("keeps every machine-local workflow path under one root", () => {
    expect(workflowRoot(agentDir)).toBe(root);
    expect(userWorkflowDir(agentDir)).toBe(root);
    expect(workflowRouteFile(agentDir)).toBe(path.join(root, "routes.json"));
    expect(workflowRunRoot(agentDir)).toBe(path.join(root, "runs"));
    expect(workflowDraftRoot(agentDir)).toBe(path.join(root, "drafts"));
    expect(workflowScheduleRoot(agentDir)).toBe(path.join(root, "schedules"));
    expect(workflowScheduleInboxRoot(agentDir)).toBe(path.join(root, "inbox"));
  });

  it("recovers the agent directory only from the canonical run root", () => {
    expect(workflowAgentDirForRunRoot(path.join(root, "runs"))).toBe(agentDir);
    expect(workflowAgentDirForRunRoot(path.join(agentDir, "runs")))
      .toBeUndefined();
    expect(workflowAgentDirForRunRoot(path.join(root, "other")))
      .toBeUndefined();
  });
});
