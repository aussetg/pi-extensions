import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AgentProtocolClient,
  type AgentWorkerProtocol,
  parseAgentProtocolClientMessage,
  parseAgentProtocolServerMessage,
} from "../src/agents/sdk-protocol.js";
import { AgentProtocolServer } from "../src/agents/sdk-protocol-server.js";
import type { WorkflowRunDatabase } from "../src/persistence/run-database.js";
import type { WorkflowArtifactStore } from "../src/artifacts/store.js";
import { runSdkAgentWorker } from "../src/agents/sdk-worker.js";

describe("credential-free worker protocol", () => {
  it("authenticates tool authority without delivering provider credentials", () => {
    expect(parseAgentProtocolServerMessage({
      type: "authenticated", ok: true,
    })).toEqual({ type: "authenticated", ok: true });
  });

  it("rejects the removed credential handshake", () => {
    expect(() => parseAgentProtocolServerMessage({
      type: "authenticated", ok: true,
      credential: { provider: "example", value: { type: "api_key", key: "secret" } },
    })).toThrow("unexpected fields");
  });

  it("rejects the removed refresh operation", () => {
    expect(() => parseAgentProtocolClientMessage({
      type: "credential-refresh", requestId: "request-1",
      provider: "example", prior: {}, credential: {},
    })).toThrow("Unknown agent protocol message");
  });

  it("refuses missing execution authority before reading worker configuration", async () => {
    for (const dependencies of [undefined, {}, { inference() {} }, { protocol: {} }]) {
      await expect(runSdkAgentWorker(undefined as never, dependencies as never))
        .rejects.toThrow("requires an issued inference transport and tool protocol");
    }
  });

  for (const transport of ["socket", "issued"] as const) it(`${transport}: binds without an agent home and persists events and finish receipts`, async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tool-protocol-"));
    const executionId = "execution_test";
    const operationId = "operation_test";
    const attemptId = "attempt_test";
    const writeAgentTelemetry = vi.fn(input => input.state);
    const database = {
      readOperation: () => ({ operationId }),
      readAttempt: () => ({
        runId: `flow_${"a".repeat(32)}`, operationId, attemptId,
        executionId, effect: "agent", status: "running",
      }),
      readRun: () => ({ safety: { outputBytes: 64_000 } }),
      readAgentTelemetry: () => undefined,
      writeAgentTelemetry,
    } as unknown as WorkflowRunDatabase;
    const server = new AgentProtocolServer(root, database, {} as WorkflowArtifactStore);
    let client: AgentWorkerProtocol | undefined;
    try {
      if (transport === "socket") await server.start();
      const issued = await server.authorize({
        executionId, operationId, attemptId, provider: "offline", network: "none",
        outputSchema: { type: "object", properties: {}, additionalProperties: false },
        workspace: {
          mode: "read-only", root, cwd: root, workspaceId: "workspace_test",
          objectId: `obj_${"b".repeat(32)}`,
          authorityHash: `sha256:${"c".repeat(64)}`,
          generationAnchorHash: `sha256:${"d".repeat(64)}`,
        },
      });
      if (transport === "issued") {
        expect(() => server.bindIssuedProtocol(executionId, "0".repeat(64))).toThrow("authentication failed");
        client = server.bindIssuedProtocol(executionId, issued.executionToken);
        expect(fs.existsSync(issued.hostSocketPath)).toBe(false);
      } else client = await AgentProtocolClient.connect({
        socketPath: issued.hostSocketPath, executionId,
        executionToken: issued.executionToken,
      });
      expect("takeCredential" in client).toBe(false);
      expect("refreshCredential" in client).toBe(false);
      await client.emit({
        type: "execution-start", executionId, operationId, attemptId,
        sequence: 1, at: "2026-09-08T00:00:00.000Z", pid: process.pid,
      });
      expect(writeAgentTelemetry).toHaveBeenCalledOnce();
      expect(writeAgentTelemetry.mock.calls[0]![0].state).toMatchObject({
        executionId, operationId, attemptId, lastEventType: "execution-start",
      });
      await expect(client.emit({
        type: "execution-start", executionId: "foreign", operationId, attemptId,
        sequence: 2, at: "2026-09-08T00:00:00.000Z",
      })).rejects.toThrow("differs from its authenticated execution");
      const finish = await client.request("finish_work", "finish-test", { output: {}, handoff: "Done." });
      expect(finish).toHaveProperty("finish");
      expect(await server.finish(executionId)).toMatchObject({ value: {}, handoff: "Done." });
      if (transport === "issued") {
        server.revoke(executionId);
        await expect(client.request("log_result", "late", { message: "late" })).rejects.toThrow("closed");
      } else {
        const second = await AgentProtocolClient.connect({
          socketPath: issued.hostSocketPath, executionId, executionToken: issued.executionToken,
        });
        try {
          expect("takeCredential" in second).toBe(false);
          expect("refreshCredential" in second).toBe(false);
          server.revoke(executionId);
          await expect(second.emit({
            type: "execution-start", executionId, operationId, attemptId,
            sequence: 2, at: "2026-09-08T00:00:01.000Z",
          })).rejects.toThrow();
          expect(writeAgentTelemetry).toHaveBeenCalledOnce();
          await expect(client.request("log_result", "late", { message: "late" })).rejects.toThrow();
        } finally { await second.close(); }
      }
    } finally {
      await client?.close();
      await server.close();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
