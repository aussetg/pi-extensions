import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  readAgentEvidenceBoundary,
} from "../src/evidence/agent-evidence.js";
import { sha256, stableHash } from "../src/utils/hashes.js";
import { stableJson } from "../src/utils/stable-json.js";

describe("agent evidence boundaries", () => {
  it("binds every terminal evidence file and detects changed content", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-agent-evidence-"),
    );
    try {
      const contents = new Map<string, string>([
        ["activities.json", "{}\n"],
        ["artifacts/index.json", "{}\n"],
        ["checkpoint.json", "{}\n"],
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
        formatVersion: 1,
        runId: `flow_${"1".repeat(32)}`,
        operationId: `operation_${"2".repeat(32)}`,
        attemptId: `attempt_${"3".repeat(32)}`,
        executionId: `execution_${"4".repeat(32)}`,
        checkpointId: `checkpoint_${"5".repeat(32)}`,
        checkpointHash: `sha256:${"6".repeat(64)}`,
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
