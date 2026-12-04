import { describe, expect, it } from "vitest";
import { agentCheckpoint, assertAgentCheckpoint } from "../src/evidence/agent-checkpoint.js";
import { WORKFLOW_RUN_DATABASE_SQL } from "../src/persistence/run-database-schema.js";

function fixture() {
  return agentCheckpoint({
    runId: `flow_${"1".repeat(32)}`, operationId: `operation_${"2".repeat(32)}`,
    attemptId: `attempt_${"3".repeat(32)}`, executionId: `execution_${"4".repeat(32)}`,
    capture: {
      format: "pi-workflow-private-checkpoint-complete", runId: `flow_${"1".repeat(32)}`,
      admissionHash: `sha256:${"5".repeat(64)}`, intentHash: `sha256:${"6".repeat(64)}`,
      observationHash: `sha256:${"7".repeat(64)}`, accountingHash: `sha256:${"8".repeat(64)}`,
      objectName: `obj_${"9".repeat(32)}`, generation: 1, disposition: "captured-not-accepted",
    },
  });
}

describe("private agent checkpoint evidence", () => {
  it("binds a private capture to one operation attempt without a physical row", () => {
    const value = fixture();
    expect(assertAgentCheckpoint(value)).toEqual(value);
    expect(value.capture.disposition).toBe("captured-not-accepted");
    const handoffs = WORKFLOW_RUN_DATABASE_SQL.split("CREATE TABLE agent_handoffs (")[1]!.split(") STRICT;")[0]!;
    expect(handoffs).not.toContain("physical_workspace_checkpoints");
  });

  for (const key of ["runId", "operationId", "attemptId", "executionId", "checkpointId", "checkpointHash"]) {
    it(`rejects altered ${key}`, () => {
      expect(() => assertAgentCheckpoint({ ...fixture(), [key]: "changed" })).toThrow();
    });
  }
  it("does not accept the legacy physical checkpoint shape", () => {
    const { capture: _capture, ...old } = fixture();
    expect(() => assertAgentCheckpoint({ ...old, format: "pi-workflow-workspace-checkpoint" })).toThrow();
  });
  it("binds each bounded generation into a different association", () => {
    const first = fixture();
    const second = agentCheckpoint({ ...first, capture: { ...first.capture, generation: 2 } });
    expect(assertAgentCheckpoint(second)).toEqual(second);
    expect(second.checkpointHash).not.toBe(first.checkpointHash);
    for (const generation of [0, -1, 1.5, NaN, 65]) {
      expect(() => agentCheckpoint({ ...first, capture: { ...first.capture, generation } })).toThrow();
    }
  });
  it("rejects additional fields and foreign or altered capture", () => {
    const value = fixture();
    expect(() => assertAgentCheckpoint({ ...value, accepted: true })).toThrow();
    expect(() => assertAgentCheckpoint({ ...value, capture: { ...value.capture, runId: `flow_${"a".repeat(32)}` } })).toThrow();
    expect(() => assertAgentCheckpoint({ ...value, capture: { ...value.capture, generation: 2 } })).toThrow();
  });
});
