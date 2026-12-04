import { describe, expect, test, vi } from "vitest";
import type { AgentExecutionRequest } from "../src/agents/executor.js";
import { KagiWebMediator } from "../src/agents/kagi-mediator.js";
import {
  type AgentMediatedToolRequest,
  validateMediatedPayload,
} from "../src/agents/mediation.js";
import { sdkAgentWorkerDescriptor } from "../src/agents/sdk-descriptor.js";
import {
  type AgentWorkerProtocol,
  parseAgentProtocolClientMessage,
} from "../src/agents/sdk-protocol.js";
import { createSdkSemanticTools } from "../src/agents/sdk-semantic-tools.js";
import {
  fixedToolsForAuthority,
  isFixedAgentTool,
} from "../src/agents/tool-policy.js";
import { HostAgentWebToolExecutor } from "../src/agents/web-mediator.js";
import type { JsonValue } from "../src/types.js";

describe("agent web tools", () => {
  test("exposes only search as mediated research", () => {
    const catalog = sdkAgentWorkerDescriptor().toolCatalog;
    expect(catalog.filter(tool => tool.usesMediatedNetwork)
      .map(tool => tool.name)).toEqual(["web_search"]);
    expect(isFixedAgentTool("web_fetch")).toBe(false);
    expect(fixedToolsForAuthority({ access: "read", network: "research" }))
      .toEqual(["read", "grep", "find", "ls", "bash", "web_search"]);
    expect(fixedToolsForAuthority({ access: "read", network: "none" }))
      .not.toContain("web_search");
  });

  test("does not create a fetch tool even for an obsolete request", () => {
    const protocol = {} as AgentWorkerProtocol;
    const request = {
      tools: [{ name: "web_search" }, { name: "web_fetch" }],
    } as AgentExecutionRequest;
    const tools = createSdkSemanticTools(protocol, request);
    expect(tools.map(tool => tool.name)).toEqual(["web_search"]);
    expect(createSdkSemanticTools(protocol, {
      ...request, tools: [],
    })).toEqual([]);
  });

  test("rejects fetch requests at the protocol and payload boundaries", () => {
    const message = {
      type: "tool-request",
      requestId: "request-1",
      toolCallId: "call-1",
      toolName: "web_search",
      payload: { query: "Pi tools", maxResults: 2 },
    };
    expect(parseAgentProtocolClientMessage(message)).toEqual(message);
    expect(() => parseAgentProtocolClientMessage({
      ...message, toolName: "web_fetch", payload: { url: "https://example.com" },
    })).toThrow(/Unknown agent terminal tool/);
    expect(() => validateMediatedPayload(
      "web_fetch" as AgentMediatedToolRequest["toolName"],
      { url: "https://example.com" },
    )).toThrow(/not a mediated network tool/);
  });

  test("retains bounded search payload validation", () => {
    expect(() => validateMediatedPayload("web_search", { query: "Pi tools" }))
      .not.toThrow();
    const invalid: JsonValue[] = [
      { query: "" },
      { query: "Pi tools", maxResults: 21 },
      { query: "Pi tools", url: "https://example.com" },
    ];
    for (const payload of invalid) {
      expect(() => validateMediatedPayload("web_search", payload)).toThrow();
    }
  });

  test("routes search and rejects obsolete fetch without network access", async () => {
    const search = vi.fn(async () => ({ results: [] }));
    const executor = new HostAgentWebToolExecutor({ search });
    const request: AgentMediatedToolRequest = {
      toolName: "web_search",
      toolCallId: "call-1",
      runDir: "/unused/run",
      executionId: "execution-1",
      operationId: "operation-1",
      attemptId: "attempt-1",
      outputRoot: "/unused/outputs",
      workspace: {
        mode: "read-only",
        root: "/unused/workspace",
        cwd: "/unused/workspace",
        workspaceId: "workspace_test",
        objectId: `obj_${"a".repeat(32)}`,
        authorityHash: `sha256:${"b".repeat(64)}`,
        generationAnchorHash: `sha256:${"c".repeat(64)}`,
      },
      safety: {
        concurrency: 1, maximumAgentLaunches: 1, memoryBytes: 1024 * 1024,
        tasks: 16, cpuQuotaPercent: 100, cpuWeight: 100,
        outputBytes: 64_000, commandTimeoutMs: 1_000, runWallClockMs: 60_000,
        agentWallClockMs: 60_000, inferenceRequestsPerAgent: 5, inferenceCostStopCents: 5,
        inferenceTimeoutMs: 10_000,
      },
      payload: { query: "Pi tools" },
      signal: new AbortController().signal,
    };
    await expect(executor.execute(request)).resolves.toEqual({ results: [] });
    expect(search).toHaveBeenCalledWith(
      { query: "Pi tools", maxResults: 10 }, request.signal,
    );
    await expect(executor.execute({
      ...request,
      toolName: "web_fetch" as AgentMediatedToolRequest["toolName"],
      payload: { url: "https://example.com" },
    })).rejects.toThrow(/not a mediated network effect/);
    expect(search).toHaveBeenCalledTimes(1);
  });

  test("keeps the Kagi search request and result mapping intact", async () => {
    const result = { title: "Pi tools", url: "https://example.com", snippet: "Tools" };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(
      JSON.stringify({ data: { search: [result, result] } }),
      { status: 200 },
    ));
    const mediator = new KagiWebMediator({ apiKey: "test-key", fetch });
    await expect(mediator.search(
      { query: "Pi tools", maxResults: 1 }, new AbortController().signal,
    )).resolves.toEqual({ results: [result] });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://kagi.com/api/v1/search");
    expect(JSON.parse(init!.body as string)).toEqual({
      query: "Pi tools", workflow: "search", format: "json", limit: 1, timeout: 4,
    });
    expect(init!.headers).toMatchObject({ authorization: "Bearer test-key" });
  });
});
