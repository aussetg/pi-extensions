import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  readAgentEvidenceBoundary,
  materializeAgentEvidence,
} from "../src/evidence/agent-evidence.js";
import type { WorkflowRunDatabase } from "../src/persistence/run-database.js";
import type { WorkflowOperationRecord } from "../src/persistence/run-database-types.js";
import { sha256, stableHash } from "../src/utils/hashes.js";
import { stableJson } from "../src/utils/stable-json.js";
import { agentCheckpoint } from "../src/evidence/agent-checkpoint.js";

describe("agent evidence boundaries", () => {
  it("delivers committed command results only after a causal durable join", async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-command-evidence-"));
    const scopeId = "scope_root", laneId = "scope_lane";
    const join = { operationId: "operation_join", scopeId, cursor: 0, kind: "map", status: "failed" };
    const producer = { operationId: "operation_command", scopeId: laneId, cursor: 0, ordinal: 2,
      path: "run/lane/command", kind: "command", status: "completed", callKey: stableHash("call"),
      result: { output: "src/nested/index.js\n" } };
    const database = {
      databasePath: path.join(root, "run.sqlite"),
      readRun: () => ({ runId: "flow_run", safety: { outputBytes: 64 * 1024 * 1024 } }),
      readScope: () => ({ scopeId }),
      listOperations: () => [join, producer],
      readStructuralJoin: () => ({ lanes: [{ scopeId: laneId }] }),
      readEffectSettlement: () => ({ outcome: "success", result: producer.result }),
      listOperationArtifacts: () => [],
      listWorkspaceEdges: () => [],
    } as unknown as WorkflowRunDatabase;
    try {
      const input = { runDir: root, database, executionId: "execution_receiver",
        operation: { operationId: "operation_receiver", scopeId, cursor: 1, path: "run/receiver" } as WorkflowOperationRecord,
        instruction: "Read command artifacts.", notesDirectory: path.join(root, "notes"), authority: {} };
      const evidence = await materializeAgentEvidence(input);
      expect(evidence.inputs).toEqual([]);
      expect(evidence.effects).toHaveLength(1);
      const result = JSON.parse(await fs.promises.readFile(
        path.join(evidence.hostRoot, "effects/operation_command/result.json"), "utf8"));
      expect(result.result).toEqual(producer.result);
      database.readStructuralJoin = () => undefined;
      const next = await materializeAgentEvidence({ ...input,
        operation: { ...input.operation, operationId: "operation_unjoined" } });
      expect(next.effects).toEqual([]);
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  });

  it.each(["failed", "cancelled"])("requires committed handoffs behind nested %s joins", async status => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-joined-evidence-"));
    const id = (prefix: string, name: string) => `${prefix}_${stableHash(name).slice(7, 39)}`;
    const rootScope = id("scope", "root"), leftScope = id("scope", "left"), nestedScope = id("scope", "nested");
    const outer = { operationId: id("operation", "outer"), scopeId: rootScope, cursor: 0, kind: "parallel", status };
    const inner = { operationId: id("operation", "inner"), scopeId: leftScope, cursor: 0, kind: "map", status };
    const producer = { operationId: id("operation", "producer"), scopeId: nestedScope, cursor: 0,
      ordinal: 2, path: "run/left/nested/agent", kind: "agent", status: "completed", result: { output: {} } };
    const handoff = vi.fn(() => undefined);
    const database = {
      readRun: () => ({ runId: id("flow", "run") }),
      readScope: () => ({ scopeId: rootScope }),
      listOperations: () => [outer, inner, producer],
      readStructuralJoin: (operationId: string) => ({
        lanes: [{ scopeId: operationId === outer.operationId ? leftScope : nestedScope }],
      }),
      readAgentHandoff: handoff,
      listWorkspaceEdges: () => [],
    } as unknown as WorkflowRunDatabase;
    try {
      const input = {
        runDir: root, database, executionId: id("execution", "receiver"),
        operation: { operationId: id("operation", "receiver"), scopeId: rootScope, cursor: 1,
          path: "run/receiver" } as WorkflowOperationRecord,
        instruction: "Read committed evidence from joined producers.", notesDirectory: path.join(root, "notes"), authority: {},
      };
      await expect(materializeAgentEvidence(input)).rejects.toThrow("run/left/nested/agent lacks its handoff");
      expect(handoff).toHaveBeenCalledWith(producer.operationId);
      handoff.mockClear();
      database.readStructuralJoin = () => undefined;
      expect((await materializeAgentEvidence({ ...input, runDir: path.join(root, "unjoined") })).inputs).toEqual([]);
      expect(handoff).not.toHaveBeenCalled();
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  });

  it("binds every terminal evidence file and detects changed content", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-agent-evidence-"),
    );
    try {
      const checkpoint = agentCheckpoint({
        runId: `flow_${"1".repeat(32)}`, operationId: `operation_${"2".repeat(32)}`,
        attemptId: `attempt_${"3".repeat(32)}`, executionId: `execution_${"4".repeat(32)}`,
        capture: {
          format: "pi-workflow-private-checkpoint-complete", runId: `flow_${"1".repeat(32)}`,
          admissionHash: `sha256:${"5".repeat(64)}`, intentHash: `sha256:${"6".repeat(64)}`,
          observationHash: `sha256:${"7".repeat(64)}`, accountingHash: `sha256:${"8".repeat(64)}`,
          objectName: `obj_${"9".repeat(32)}`, generation: 1, disposition: "captured-not-accepted",
        },
      });
      const contents = new Map<string, string>([
        ["activities.json", "{}\n"],
        ["artifacts/index.json", "{}\n"],
        ["checkpoint.json", `${stableJson({ format: "pi-workflow-agent-checkpoint-evidence", formatVersion: 2, checkpoint })}\n`],
        ["current/instruction.md", "exact task"],
        ["current/invocation.json", "{}\n"],
        ["handoff.md", "inspect src/evidence"],
        ["index.json", "{}\n"],
        ["resources.json", "{}\n"],
        ["result.json", "{}\n"],
        ["tools/index.json", "{}\n"],
        ["transcript.jsonl", "{\"type\":\"session\"}\n"],
      ]);
      for (const [relative, content] of contents) {
        const target = path.join(root, ...relative.split("/"));
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.writeFile(target, content);
      }
      const files = [...contents].map(([relative, content]) => ({
        path: relative,
        bytes: Buffer.byteLength(content),
        hash: sha256(content),
      })).sort((left, right) => left.path.localeCompare(right.path));
      const body = {
        format: "pi-workflow-agent-evidence-boundary",
        formatVersion: 2,
        runId: `flow_${"1".repeat(32)}`,
        operationId: `operation_${"2".repeat(32)}`,
        attemptId: `attempt_${"3".repeat(32)}`,
        executionId: `execution_${"4".repeat(32)}`,
        checkpointId: checkpoint.checkpointId,
        checkpointHash: checkpoint.checkpointHash,
        inputIndexHash: `sha256:${"7".repeat(64)}`,
        instructionHash: `sha256:${"8".repeat(64)}`,
        outputSchemaHash: `sha256:${"9".repeat(64)}`,
        finishSchemaHash: `sha256:${"a".repeat(64)}`,
        outputHash: `sha256:${"b".repeat(64)}`,
        handoffHash: `sha256:${"c".repeat(64)}`,
        transcriptComplete: true,
        files,
        committedAt: "2026-07-18T12:00:00.000Z",
      };
      const boundary = {
        ...body,
        hash: stableHash(body),
      };
      await fs.promises.writeFile(
        path.join(root, "boundary.json"),
        `${stableJson(boundary)}\n`,
      );

      await expect(
        readAgentEvidenceBoundary(root, boundary.hash),
      ).resolves.toMatchObject({
        hash: boundary.hash,
        checkpointId: body.checkpointId,
        transcriptComplete: true,
      });

      await fs.promises.appendFile(
        path.join(root, "transcript.jsonl"),
        "{\"type\":\"message\"}\n",
      );
      await expect(
        readAgentEvidenceBoundary(root, boundary.hash),
      ).rejects.toThrow("changed identity");
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
