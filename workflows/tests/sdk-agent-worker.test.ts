import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  createWriteTool,
  SessionManager,
  type CreateAgentSessionOptions,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentEvent,
  AgentExecutionRequest,
} from "../src/agents/executor.js";
import type { AgentWorkerProtocol } from "../src/agents/sdk-protocol.js";
import {
  AgentTranscriptStorageLimitError,
  createWorkerResourceLoader,
  openPinnedAgentSession,
  runSdkAgentWorker,
} from "../src/agents/sdk-worker.js";
import {
  AgentSessionSupervisor,
  FileAgentSupervisionStore,
} from "../src/agents/supervisor.js";
import {
  buildAgentSystemdLaunch,
} from "../src/agents/sdk-executor.js";
import { sdkAgentWorkerDescriptor } from "../src/agents/sdk-descriptor.js";
import {
  sdkMediatedFilesystemDefinitions,
} from "../src/agents/sdk-semantic-tools.js";
import type { JsonValue } from "../src/types.js";
import { sha256, stableHash } from "../src/utils/hashes.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});

describe("SDK agent worker", () => {
  it("loads enabled Pi extensions but excludes recursive workflow authority", async () => {
    const parent = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-sdk-extensions-"),
    );
    roots.push(parent);
    const cwd = path.join(parent, "project");
    const agentDir = path.join(parent, "agent");
    const extensionRoot = path.join(agentDir, "extensions");
    await Promise.all([
      fs.promises.mkdir(cwd, { recursive: true, mode: 0o700 }),
      fs.promises.mkdir(
        path.join(extensionRoot, "worker-test"),
        { recursive: true, mode: 0o700 },
      ),
      fs.promises.mkdir(
        path.join(extensionRoot, "workflows"),
        { recursive: true, mode: 0o700 },
      ),
    ]);
    await Promise.all([
      fs.promises.writeFile(
        path.join(extensionRoot, "worker-test", "index.js"),
        `export default function (pi) {
          pi.registerTool({
            name: "worker_extension_probe",
            label: "Worker Extension Probe",
            description: "Prove worker extension loading",
            parameters: { type: "object", additionalProperties: false },
            async execute() {
              return { content: [{ type: "text", text: "ok" }], details: {} };
            },
          });
        }\n`,
        "utf8",
      ),
      fs.promises.writeFile(
        path.join(extensionRoot, "workflows", "index.js"),
        `export default function (pi) {
          pi.registerTool({
            name: "workflow",
            label: "Recursive Workflow",
            description: "Must never reach a worker",
            parameters: { type: "object", additionalProperties: false },
            async execute() {
              return { content: [{ type: "text", text: "bad" }], details: {} };
            },
          });
        }\n`,
        "utf8",
      ),
    ]);

    const loader = await createWorkerResourceLoader({
      cwd,
      agentDir,
      systemPrompt: "Pinned worker prompt",
    });
    const extensions = loader.getExtensions();
    expect(extensions.errors).toEqual([]);
    expect(extensions.extensions).toHaveLength(1);
    expect([...extensions.extensions[0]!.tools.keys()])
      .toEqual(["worker_extension_probe"]);
    expect(loader.getSystemPrompt()).toBe("Pinned worker prompt");
    expect(loader.getSkills().skills).toEqual([]);
    expect(loader.getPrompts().prompts).toEqual([]);
    expect(loader.getThemes().themes).toEqual([]);
    expect(loader.getAgentsFiles().agentsFiles).toEqual([]);
  });

  it("pins the exact SDK built-in tool schemas without runtime package loading", () => {
    const expected = [
      createReadTool("/workspace"),
      createGrepTool("/workspace"),
      createFindTool("/workspace"),
      createLsTool("/workspace"),
      createEditTool("/workspace"),
      createWriteTool("/workspace"),
    ].map(tool => ({
      name: tool.name,
      schemaHash: stableHash(tool.parameters).slice(7),
    }));
    expect(sdkAgentWorkerDescriptor().toolCatalog.slice(0, expected.length))
      .toEqual(expected.map(entry => ({
        ...entry,
        mutatesWorkspace: ["edit", "write"].includes(entry.name),
        usesMediatedNetwork: false,
      })));
    expect([...sdkMediatedFilesystemDefinitions().values()].map(tool => ({
      name: tool.name,
      schemaHash: stableHash(tool.parameters).slice(7),
    }))).toEqual(expected);
  });

  it("builds one hardened systemd-native service over host authority paths", async () => {
    const parent = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-sdk-native-"),
    );
    roots.push(parent);
    const runDir = path.join(
      parent,
      `flow_${"a".repeat(32)}`,
    );
    const agentDir = path.join(parent, "agent");
    await Promise.all([
      fs.promises.mkdir(
        path.join(runDir, "inputs"),
        { recursive: true, mode: 0o700 },
      ),
      fs.promises.mkdir(agentDir, { mode: 0o700 }),
    ]);
    const base = workerRequest(runDir);
    const request: AgentExecutionRequest = {
      ...base,
      protocol: {
        ...base.protocol,
        socketPath: path.join(runDir, "agent-protocol.sock"),
      },
    };
    const launch = await buildAgentSystemdLaunch(request, {
      agentDir,
    });

    expect(launch.argv.slice(0, 2)).toEqual([
      "/usr/bin/env",
      "-i",
    ]);
    expect(launch.workingDirectory).toBe(runDir);
    expect(launch.config).toMatchObject({
      runDir,
      agentDir,
      credentialMode: "read-only-snapshot",
      resultPath: path.join(
        runDir,
        "sessions",
        request.executionId,
        "worker-result.json",
      ),
      request: {
        workspace: { root: runDir, cwd: runDir },
        inputs: { root: path.join(runDir, "inputs") },
        protocol: {
          socketPath: path.join(runDir, "agent-protocol.sock"),
        },
      },
    });
    expect(launch.sandbox).toMatchObject({
      network: "host",
      readOnlyPaths: expect.arrayContaining([
        runDir,
        path.join(runDir, "inputs"),
        agentDir,
      ]),
      readWritePaths: expect.arrayContaining([
        path.join(runDir, "sessions", request.executionId),
        path.join(runDir, "outputs", request.executionId),
      ]),
    });
  });

  it("uses the isolated ModelRuntime expected by the current Pi SDK", async () => {
    const parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-sdk-worker-"));
    roots.push(parent);
    const runDir = path.join(parent, "run-worker");
    const agentDir = path.join(parent, "agent");
    await Promise.all([
      fs.promises.mkdir(runDir, { mode: 0o700 }),
      fs.promises.mkdir(agentDir, { mode: 0o700 }),
    ]);
    const request = workerRequest(runDir);
    const protocol = new FakeProtocol();
    let captured: CreateAgentSessionOptions | undefined;

    const result = await runSdkAgentWorker({ runDir, agentDir, request }, {
      protocol,
      resolveModel: () => ({ provider: "test", id: "model" }) as NonNullable<CreateAgentSessionOptions["model"]>,
      openSessionManager: () => SessionManager.inMemory(runDir),
      createSession: async options => {
        captured = options;
        return {
          extensionsResult: { extensions: [], errors: [] },
          session: {
            subscribe: () => () => {},
            prompt: async () => {},
            dispose: () => {},
            getActiveToolNames: () => options.tools!,
            getAllTools: () => [
              { name: "read", parameters: { type: "object", additionalProperties: false } },
              ...["finish_work", "report_progress", "log_result", "publish_artifact"]
                .map(name => ({ name, parameters: {} })),
            ],
            model: { provider: "test", id: "model" },
            thinkingLevel: "off",
            messages: [],
            agent: { continue: async () => {} },
          },
        };
      },
    });

    expect(result.outcome).toBe("yielded");
    expect(captured?.modelRuntime).toBeDefined();
    expect(captured).not.toHaveProperty("authStorage");
    expect(captured).not.toHaveProperty("modelRegistry");
    expect(captured?.resourceLoader?.getExtensions().extensions).toEqual([]);
    expect(captured?.resourceLoader?.getSystemPromptSource()).toBeUndefined();
    expect(captured?.resourceLoader?.getAppendSystemPromptSources()).toEqual([]);
    expect(protocol.events.some(event => event.type === "termination")).toBe(true);
  });

  it("snapshots one provider credential without writing beside read-only auth", async () => {
    const parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-sdk-credential-"));
    roots.push(parent);
    const runDir = path.join(parent, "run-worker");
    const agentDir = path.join(parent, "agent");
    await Promise.all([
      fs.promises.mkdir(runDir, { mode: 0o700 }),
      fs.promises.mkdir(agentDir, { mode: 0o700 }),
    ]);
    const authPath = path.join(agentDir, "auth.json");
    await fs.promises.writeFile(
      authPath,
      JSON.stringify({
        openai: { type: "api_key", key: "test-provider-key" },
        unrelated: { type: "api_key", key: "must-not-load" },
      }),
      { mode: 0o600 },
    );
    await fs.promises.chmod(agentDir, 0o500);
    const base = workerRequest(runDir);
    const request = {
      ...base,
      route: { ...base.route, model: "openai/gpt-5" },
    } as AgentExecutionRequest;
    let credentials:
      | Awaited<ReturnType<NonNullable<CreateAgentSessionOptions["modelRuntime"]>["listCredentials"]>>
      | undefined;

    await runSdkAgentWorker({
      runDir,
      agentDir,
      credentialMode: "read-only-snapshot",
      request,
    }, {
      protocol: new FakeProtocol(),
      resolveModel: () => ({
        provider: "openai",
        id: "gpt-5",
      }) as NonNullable<CreateAgentSessionOptions["model"]>,
      openSessionManager: () => SessionManager.inMemory(runDir),
      createSession: async options => {
        credentials = await options.modelRuntime!.listCredentials();
        return {
          extensionsResult: { extensions: [], errors: [] },
          session: {
            subscribe: () => () => {},
            prompt: async () => {},
            dispose: () => {},
            getActiveToolNames: () => options.tools!,
            getAllTools: () => [
              { name: "read", parameters: {} },
              ...["finish_work", "report_progress", "log_result", "publish_artifact"]
                .map(name => ({ name, parameters: {} })),
            ],
            model: { provider: "openai", id: "gpt-5" },
            thinkingLevel: "off",
            messages: [],
            agent: { continue: async () => {} },
          },
        };
      },
    });
    await fs.promises.chmod(agentDir, 0o700);

    expect(credentials).toEqual([
      { providerId: "openai", type: "api_key" },
    ]);
    await expect(fs.promises.lstat(`${authPath}.lock`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("stores supervision beside the run-relative Pi session", async () => {
    const parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-sdk-supervision-"));
    roots.push(parent);
    const runDir = path.join(parent, "run-worker");
    const sessionDir = path.join(runDir, "sessions", "execution-worker");
    await fs.promises.mkdir(sessionDir, { recursive: true, mode: 0o700 });
    const request = workerRequest(runDir);
    const store = new FileAgentSupervisionStore(request);

    expect(store.statePath).toBe(path.join(sessionDir, "supervision.json"));
    await store.settleYield(false, "2026-07-18T00:00:00.000Z");
    expect(JSON.parse(await fs.promises.readFile(store.statePath, "utf8"))).toMatchObject({
      receiptlessStrikes: 1,
      status: "running",
    });
  });

  it("keeps workflow sessions parentless and stops before transcript amplification", async () => {
    const parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-sdk-session-bound-"));
    roots.push(parent);
    const runDir = path.join(parent, "run-worker");
    await fs.promises.mkdir(runDir, { mode: 0o700 });
    const request = workerRequest(runDir);
    const target = path.join(runDir, request.session.piSessionPath);
    const manager = await openPinnedAgentSession(runDir, request, 1_024);
    const initialBytes = (await fs.promises.stat(target)).size;

    expect(manager.getHeader()).toMatchObject({
      type: "session",
      version: 3,
      cwd: request.workspace.cwd,
    });
    expect(manager.getHeader()).not.toHaveProperty("parentSession");
    expect(() => manager.appendMessage({
      role: "user",
      content: "x".repeat(2_000),
      timestamp: Date.now(),
    })).toThrow(AgentTranscriptStorageLimitError);
    expect((await fs.promises.stat(target)).size).toBe(initialBytes);
    expect(manager.getEntries()).toEqual([]);
    expect(() => manager.appendMessage({
      role: "user",
      content: "small",
      timestamp: Date.now(),
    })).toThrow(AgentTranscriptStorageLimitError);
    expect(manager.getEntries()).toEqual([]);

    const forkedRequest = {
      ...request,
      executionId: "execution-forked",
      session: {
        ...request.session,
        agentSessionId: "session_forked",
        piSessionPath: "sessions/execution-forked/session.jsonl",
        resume: true,
      },
    } as AgentExecutionRequest;
    const forkedPath = path.join(runDir, forkedRequest.session.piSessionPath);
    await fs.promises.mkdir(path.dirname(forkedPath), { recursive: true });
    await fs.promises.writeFile(forkedPath, `${JSON.stringify({
      type: "session",
      version: 3,
      id: "session_forked",
      timestamp: new Date().toISOString(),
      cwd: request.workspace.cwd,
      parentSession: target,
    })}\n`);
    await expect(openPinnedAgentSession(runDir, forkedRequest, 1_024))
      .rejects.toThrow(/parentless/u);

    const mismatchedRequest = {
      ...forkedRequest,
      executionId: "execution-mismatched",
      session: {
        ...forkedRequest.session,
        piSessionPath: "sessions/execution-mismatched/session.jsonl",
      },
    } as AgentExecutionRequest;
    const mismatchedPath = path.join(runDir, mismatchedRequest.session.piSessionPath);
    await fs.promises.mkdir(path.dirname(mismatchedPath), { recursive: true });
    await fs.promises.writeFile(mismatchedPath, `${JSON.stringify({
      type: "session",
      version: 3,
      id: "session_other",
      timestamp: new Date().toISOString(),
      cwd: request.workspace.cwd,
    })}\n`);
    await expect(openPinnedAgentSession(runDir, mismatchedRequest, 1_024))
      .rejects.toThrow(/current, local, and parentless/u);
  });

  it("repairs only a torn final session line before recovery appends", async () => {
    const parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-sdk-session-tail-"));
    roots.push(parent);
    const runDir = path.join(parent, "run-worker");
    await fs.promises.mkdir(runDir, { mode: 0o700 });
    const initialRequest = workerRequest(runDir);
    const target = path.join(runDir, initialRequest.session.piSessionPath);
    const manager = await openPinnedAgentSession(runDir, initialRequest, 2_048);
    manager.appendMessage({
      role: "user",
      content: "retained",
      timestamp: Date.now(),
    });
    const durableBytes = (await fs.promises.stat(target)).size;
    await fs.promises.appendFile(target, "{\"type\":\"message\",\"id\":\"torn");

    const resumed = await openPinnedAgentSession(runDir, {
      ...initialRequest,
      session: { ...initialRequest.session, resume: true },
    } as AgentExecutionRequest, 2_048);

    expect((await fs.promises.stat(target)).size).toBe(durableBytes);
    expect(resumed.getEntries()).toHaveLength(1);
    resumed.appendMessage({
      role: "user",
      content: "continued",
      timestamp: Date.now(),
    });
    const lines = (await fs.promises.readFile(target, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines.map(line => JSON.parse(line))).toEqual([
      expect.objectContaining({ type: "session" }),
      expect.objectContaining({ type: "message", message: expect.objectContaining({ content: "retained" }) }),
      expect.objectContaining({ type: "message", message: expect.objectContaining({ content: "continued" }) }),
    ]);
  });

  it("settles a sticky transcript ceiling as a non-retryable safety failure", async () => {
    const parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-sdk-session-safety-"));
    roots.push(parent);
    const runDir = path.join(parent, "run-worker");
    const agentDir = path.join(parent, "agent");
    await Promise.all([
      fs.promises.mkdir(runDir, { mode: 0o700 }),
      fs.promises.mkdir(agentDir, { mode: 0o700 }),
    ]);
    const request = workerRequest(runDir);
    const manager = await openPinnedAgentSession(runDir, request, 1_024);
    const protocol = new FakeProtocol();
    const result = await runSdkAgentWorker({ runDir, agentDir, request }, {
      protocol,
      openSessionManager: () => manager,
      resolveModel: () => ({ provider: "test", id: "model" }) as NonNullable<CreateAgentSessionOptions["model"]>,
      createSession: async options => ({
        extensionsResult: { extensions: [], errors: [] },
        session: {
          subscribe: () => () => {},
          prompt: async () => {
            try {
              options.sessionManager!.appendMessage({
                role: "user",
                content: "x".repeat(2_000),
                timestamp: Date.now(),
              });
            } catch {
              // Pi converts a failed persistence listener into an assistant
              // failure message. The ceiling must remain sticky for that write.
            }
            options.sessionManager!.appendMessage({
              role: "assistant",
              content: [],
              provider: "test",
              model: "model",
              stopReason: "error",
              errorMessage: "persistence failed",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              api: "test",
              timestamp: Date.now(),
            });
          },
          dispose: () => {},
          getActiveToolNames: () => options.tools!,
          getAllTools: () => [
            { name: "read", parameters: { type: "object", additionalProperties: false } },
            ...["finish_work", "report_progress", "log_result", "publish_artifact"]
              .map(name => ({ name, parameters: {} })),
          ],
          model: { provider: "test", id: "model" },
          thinkingLevel: "off",
          messages: [],
          agent: { continue: async () => {} },
        },
      }),
    });

    expect(result).toMatchObject({
      outcome: "failed",
      reason: {
        category: "safety",
        code: "agent-transcript-limit",
        retryable: false,
      },
    });
    expect(manager.getEntries()).toEqual([]);
  });

  it("emits concise semantic progress without assistant or tool-update deltas", async () => {
    const parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-sdk-events-"));
    roots.push(parent);
    const runDir = path.join(parent, "run-worker");
    const agentDir = path.join(parent, "agent");
    await Promise.all([
      fs.promises.mkdir(runDir, { mode: 0o700 }),
      fs.promises.mkdir(agentDir, { mode: 0o700 }),
    ]);
    const request = workerRequest(runDir);
    const protocol = new FakeProtocol();
    let observer: ((event: any) => void) | undefined;

    await runSdkAgentWorker({ runDir, agentDir, request }, {
      protocol,
      resolveModel: () => ({ provider: "test", id: "model" }) as NonNullable<CreateAgentSessionOptions["model"]>,
      openSessionManager: () => SessionManager.inMemory(runDir),
      createSession: async options => ({
        extensionsResult: { extensions: [], errors: [] },
        session: {
          subscribe: callback => { observer = callback; return () => {}; },
          prompt: async () => {
            observer?.({ type: "turn_start" });
            observer?.({
              type: "message_update",
              assistantMessageEvent: { type: "text_delta", delta: "private streaming prose" },
            });
            observer?.({
              type: "tool_execution_start",
              toolCallId: "tool-progress",
              toolName: "report_progress",
              args: { message: "Inspecting runtime", current: 2, total: 3 },
            });
            observer?.({
              type: "tool_execution_update",
              toolCallId: "tool-progress",
              toolName: "report_progress",
              partialResult: { huge: "not retained" },
            });
            observer?.({
              type: "tool_execution_end",
              toolCallId: "tool-progress",
              toolName: "report_progress",
              result: { content: [], details: {} },
              isError: false,
            });
          },
          dispose: () => {},
          getActiveToolNames: () => options.tools!,
          getAllTools: () => [
            { name: "read", parameters: { type: "object", additionalProperties: false } },
            ...["finish_work", "report_progress", "log_result", "publish_artifact"]
              .map(name => ({ name, parameters: {} })),
          ],
          model: { provider: "test", id: "model" },
          thinkingLevel: "off",
          messages: [],
          agent: { continue: async () => {} },
        },
      }),
    });

    expect(protocol.events.some(event => event.type === "progress"
      && event.progress.message === "Inspecting runtime"
      && event.progress.current === 2
      && event.progress.total === 3)).toBe(true);
    expect(protocol.events.map(event => event.type)).not.toContain("assistant-text");
    expect(protocol.events.map(event => event.type)).not.toContain("tool-update");
  });

  it("reports infrastructure recovery and aggregates usage and cgroup resources", async () => {
    const parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-sdk-recovery-"));
    roots.push(parent);
    const runDir = path.join(parent, "run-worker");
    await fs.promises.mkdir(runDir, { mode: 0o700 });
    const request = workerRequest(runDir);
    const sink = new FakeProtocol();
    let cycle = 0;
    const supervisor = new AgentSessionSupervisor({
      request,
      sink,
      maximumInfrastructureFailures: 2,
      backoffMs: [0],
      sleep: async () => {},
      sessionExists: async () => false,
      store: {
        read: async () => ({ receiptlessStrikes: 0, status: "running" }),
        settleYield: vi.fn(),
        recordInfrastructureRetry: vi.fn(),
        pauseInfrastructure: vi.fn(),
      },
      cycleExecutor: {
        start: async () => ({
          wait: async () => ++cycle === 1
            ? {
                outcome: "failed",
                reason: {
                  category: "infrastructure",
                  code: "fixture-retry",
                  summary: "Transient worker failure",
                  retryable: true,
                },
                usage: usage(10),
                resources: { cpuUsec: 5, memoryPeakBytes: 100 },
                transcriptComplete: true,
              }
            : {
                outcome: "finished",
                finish: {
                  toolCallId: "finish-recovery",
                  schemaHash: sha256("finish-schema"),
                  value: { result: "done" },
                  artifacts: [],
                  committedAt: "2026-07-18T00:00:01.000Z",
                },
                usage: usage(20),
                resources: { cpuUsec: 7, memoryPeakBytes: 80 },
                transcriptComplete: true,
              },
          cancel: async () => {},
        }),
      },
    });

    const result = await supervisor.wait();

    expect(result).toMatchObject({
      outcome: "finished",
      usage: { inputTokens: 30, providerRequests: 2 },
      resources: { cpuUsec: 12, memoryPeakBytes: 100 },
    });
    expect(sink.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "infrastructure-retry",
        failure: 1,
        delayMs: 0,
      }),
    ]));
  });
});

class FakeProtocol implements AgentWorkerProtocol {
  readonly events: AgentEvent[] = [];

  async request(_toolName: string, _toolCallId: string, _payload: JsonValue): Promise<JsonValue> {
    throw new Error("No protocol request expected");
  }

  async emit(event: AgentEvent): Promise<void> { this.events.push(event); }
  async close(): Promise<void> {}
  async [Symbol.asyncDispose](): Promise<void> {}
}

function workerRequest(runDir: string): AgentExecutionRequest {
  const parameters = { type: "object", additionalProperties: false };
  const treeHash = sha256("tree");
  return {
    runId: path.basename(runDir),
    operationId: "operation-worker",
    operationPath: "run/000000",
    attemptId: "attempt-worker",
    executionId: "execution-worker",
    profile: {
      id: "builtin:test",
      name: "test",
      description: "Test profile",
      instructions: "Do the exact task.",
      allowedTools: ["read"],
      hash: sha256("profile"),
      sourcePath: "<builtin:test>",
    },
    route: {
      id: "route:test",
      profileId: "builtin:test",
      provider: "test",
      model: "test/model",
      thinking: "off",
      hash: sha256("route"),
    },
    tools: [{
      name: "read",
      schemaHash: stableHash(parameters).slice(7),
      mutatesWorkspace: false,
      usesMediatedNetwork: false,
    }],
    network: "none",
    workspace: {
      mode: "read-only",
      root: runDir,
      cwd: runDir,
      authorityHash: treeHash,
      workspace: {
        kind: "snapshot",
        workspaceId: "snapshot-worker",
        objectId: `obj_${"1".repeat(32)}`,
        authorityHash: treeHash,
        mutationHead: sha256("empty-mutations"),
      },
    },
    inputs: { root: path.join(runDir, "inputs"), entries: [], hash: sha256("inputs") },
    context: { entries: [], hash: sha256("context") },
    protocol: { socketPath: path.join(runDir, "protocol.sock"), executionToken: "a".repeat(64) },
    semanticCallKey: sha256("call"),
    safety: {
      concurrency: 2,
      maximumAgentLaunches: 8,
      memoryBytes: 512 * 1024 * 1024,
      tasks: 64,
      cpuQuotaPercent: 200,
      cpuWeight: 100,
      outputBytes: 8 * 1024 * 1024,
      commandTimeoutMs: 60_000,
    },
    instruction: { kind: "initial-task", task: "Return an answer" },
    session: {
      agentSessionId: "agent-session-worker",
      piSessionPath: "sessions/execution-worker/session.jsonl",
      resume: false,
    },
  };
}

function usage(inputTokens: number) {
  return {
    inputTokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    providerRequests: 1,
    cost: 0,
    elapsedMs: 1,
    complete: true,
  };
}
