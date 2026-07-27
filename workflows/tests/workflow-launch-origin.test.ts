import { describe, expect, it } from "vitest";
import {
  bindWorkflowLaunchOrigin,
  normalizeWorkflowLaunchOrigin,
} from "../src/persistence/workflow-launch-origin.js";
import { stableHash } from "../src/utils/hashes.js";

describe("workflow launch origins", () => {
  it("canonically binds and deeply freezes interactive origin authority", () => {
    const origin = bindWorkflowLaunchOrigin({
      kind: "interactive",
      authority: "rpc",
      mode: "async",
      sessionId: "session-origin-test",
    }, "/home/test/project");

    expect(origin).toEqual({
      kind: "interactive",
      authority: "rpc",
      mode: "async",
      sessionId: "session-origin-test",
      projectRoot: "/home/test/project",
    });
    expect(Object.isFrozen(origin)).toBe(true);
  });

  it("normalizes exact scheduled origin authority", () => {
    const origin = normalizeWorkflowLaunchOrigin({
      kind: "schedule",
      authority: "schedule",
      scheduleId: `schedule_${"a".repeat(32)}`,
      scheduleDefinitionHash: stableHash("schedule-definition"),
      occurrenceId: `occurrence_${"b".repeat(32)}`,
      triggeredAt: "2026-08-01T10:15:00.000Z",
      nominalTriggerAt: "2026-08-01T10:00:00.000Z",
    });

    expect(origin.kind).toBe("schedule");
    expect(origin.authority).toBe("schedule");
    expect(Object.isFrozen(origin)).toBe(true);
  });

  it("rejects mixed, malformed, and extended origins", () => {
    expect(() => normalizeWorkflowLaunchOrigin({
      kind: "interactive",
      authority: "schedule",
      mode: "await",
      sessionId: "session-origin-test",
      projectRoot: "/home/test/project",
    })).toThrow("Interactive workflow launch authority is invalid");

    expect(() => normalizeWorkflowLaunchOrigin({
      kind: "schedule",
      authority: "schedule",
      scheduleId: `schedule_${"a".repeat(31)}`,
      scheduleDefinitionHash: stableHash("schedule-definition"),
      occurrenceId: `occurrence_${"b".repeat(32)}`,
      triggeredAt: "2026-08-01T10:15:00.000Z",
    })).toThrow("schedule id is invalid");

    expect(() => normalizeWorkflowLaunchOrigin({
      kind: "interactive",
      authority: "user",
      mode: "await",
      sessionId: "session-origin-test",
      projectRoot: "/home/test/project",
      unexpected: true,
    })).toThrow("contains unexpected fields");
  });
});
