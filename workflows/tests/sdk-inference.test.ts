import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { runAgentLoop } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { AssistantMessage, Context, Message } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createCredentialFreeSdkRuntime, SDK_INFERENCE_LIMITS, type SdkWorkerInference } from "../src/agents/sdk-inference.js";
import type { AgentResourceCapsuleModel } from "../src/agents/resource-capsule-contract.js";
import { buildFinishWorkContract, createAgentTerminalTools } from "../src/agents/sdk-tools.js";
import type { AgentWorkerProtocol } from "../src/agents/sdk-protocol.js";
import type { JsonObject } from "../src/types.js";
import { dispatchSdkAgentInstruction } from "../src/agents/sdk-worker.js";

const model: AgentResourceCapsuleModel = {
  provider: "openai-codex", id: "offline-sdk-inference", name: "Offline transport specimen",
  api: "openai-codex-responses", baseUrl: "https://example.invalid",
  reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context: Context = { messages: [{ role: "user", content: "inspect", timestamp: 1 }] };
const REQUESTS = 50;
const runtimeFor = (infer: SdkWorkerInference, finished = () => false) =>
  createCredentialFreeSdkRuntime(model, "off", infer, finished, REQUESTS);
function answer(): AssistantMessage {
  return {
    role: "assistant", provider: model.provider, api: model.api, model: model.id,
    timestamp: 1, stopReason: "stop", content: [{ type: "text", text: "offline response" }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

describe("credential-free SDK inference", () => {
  it.each(["receiptless", "finished", "provider-error", "transport-error"] as const)(
    "uses one SDK reminder without a supervisor pause for %s", async mode => {
      const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sdk-reminder-"));
      let calls = 0;
      const scope = await runtimeFor(async () => {
        calls++;
        if (mode === "transport-error") throw new Error("fixture transport failure");
        return mode === "provider-error" ? { ...answer(), stopReason: "error", errorMessage: "fixture provider failure" } : answer();
      });
      const settings = SettingsManager.inMemory({
        compaction: { enabled: false }, retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
      }, { projectTrusted: false });
      const loader = new DefaultResourceLoader({
        cwd: root, agentDir: root, settingsManager: settings, noExtensions: true, noSkills: true,
        noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: "Finish the task.",
      });
      await loader.reload();
      const { session } = await createAgentSession({
        cwd: root, agentDir: root, model, modelRuntime: scope.runtime, thinkingLevel: "off",
        settingsManager: settings, sessionManager: SessionManager.inMemory(root), resourceLoader: loader,
        tools: [], customTools: [],
      });
      try {
        await dispatchSdkAgentInstruction(session, { kind: "initial-task", task: "Inspect." }, () =>
          mode !== "finished" && !scope.failure()
          && !(session.messages.at(-1) as AssistantMessage | undefined)?.errorMessage);
        expect(calls).toBe(mode === "receiptless" ? 2 : 1);
        expect(session.messages.filter(message => message.role === "user")).toHaveLength(mode === "receiptless" ? 2 : 1);
      } finally { session.dispose(); await fs.promises.rm(root, { recursive: true, force: true }); }
    },
  );
  it.each(["sequential", "parallel"] as const)("rejects mixed/repeated terminal batches before %s tool dispatch", async toolExecution => {
    for (const names of [
      ["finish_work", "late_mutation"], ["late_mutation", "finish_work"], ["finish_work", "finish_work"],
    ]) {
      const calls: string[] = [];
      let requests = 0;
      const scope = await runtimeFor(async () => {
        requests++;
        return { ...answer(), stopReason: "toolUse", content: names.map((name, index) => ({
          type: "toolCall" as const, id: `call_${index}`, name, arguments: {},
        })) };
      });
      await runAgentLoop(
        [{ role: "user", content: "Exercise terminal admission.", timestamp: 1 }],
        { messages: [], tools: ["finish_work", "late_mutation"].map(name => ({
          name, label: name, description: name, parameters: Type.Object({}),
          async execute() { calls.push(name); return { content: [], details: {}, terminate: name === "finish_work" }; },
        })) },
        { model, convertToLlm: messages => messages as Message[], toolExecution },
        async () => {}, undefined, scope.runtime.streamSimple.bind(scope.runtime),
      );
      expect(calls).toEqual([]);
      expect(requests).toBe(1);
      expect(String(scope.failure())).toContain("sole tool call");
    }
  });

  it("refuses tool-bearing provider errors and any inference after committed finish", async () => {
    let requests = 0, finished = false;
    const scope = await runtimeFor(async () => {
      requests++;
      return { ...answer(), stopReason: "error",
        content: [{ type: "toolCall", id: "finish_1", name: "finish_work", arguments: {} }] };
    }, () => finished);
    expect((await scope.runtime.completeSimple(model, context)).stopReason).toBe("error");
    expect(String(scope.failure())).toContain("sole tool call");
    const closed = await runtimeFor(async () => {
      requests++; return answer();
    }, () => finished);
    finished = true;
    expect((await closed.runtime.completeSimple(model, context)).stopReason).toBe("error");
    expect(requests).toBe(1);
    expect(String(closed.failure())).toContain("after finish_work");
  });

  it("closes every terminal tool after a committed finish without contacting the coordinator", async () => {
    let requests = 0;
    const contract = buildFinishWorkContract();
    const protocol: AgentWorkerProtocol = {
      async request(_name, toolCallId) {
        requests++;
        return { finish: { toolCallId, schemaHash: contract.schemaHash, outputSchemaHash: contract.outputSchemaHash,
          value: { result: "done" }, handoff: "done", artifacts: [], committedAt: new Date().toISOString() } };
      },
      async emit() {}, async close() {}, async [Symbol.asyncDispose]() {},
    };
    const terminal = createAgentTerminalTools(protocol);
    // These tools use only the issued protocol, never ExtensionContext.
    const unusedContext = undefined as unknown as Parameters<(typeof terminal.tools)[number]["execute"]>[4];
    await terminal.tools[0]!.execute("finish_1", { output: { result: "done" }, handoff: "done" }, undefined, undefined, unusedContext);
    for (const tool of terminal.tools) {
      await expect(tool.execute("late", {}, undefined, undefined, unusedContext)).rejects.toThrow(/consumed|closed/u);
    }
    expect(requests).toBe(1);
  });

  it("keeps model/options pinned and passes only copied context, thinking and cancellation", async () => {
    let calls = 0;
    const scope = await runtimeFor(async input => {
      calls++;
      expect(Object.keys(input).sort()).toEqual(["context", "model", "signal", "thinking"]);
      expect(input.model).toEqual(model);
      expect(input.thinking).toBe("off");
      expect(input.signal).toBeInstanceOf(AbortSignal);
      input.context.messages.length = 0;
      return answer();
    });
    const message = await scope.runtime.completeSimple(model, context);
    expect(message).toEqual(answer());
    expect(context.messages).toHaveLength(1);
    expect(await scope.runtime.listCredentials()).toEqual([]);
    expect(calls).toBe(1);
    expect(scope.failure()).toBeUndefined();
  });

  it("consumes a finite request budget before dispatch", async () => {
    let calls = 0;
    const scope = await runtimeFor(async () => { calls++; return answer(); });
    for (let i = 0; i < REQUESTS; i++) {
      expect((await scope.runtime.completeSimple(model, context)).stopReason).toBe("stop");
    }
    expect((await scope.runtime.completeSimple(model, context)).stopReason).toBe("error");
    expect(calls).toBe(50);
    expect(String(scope.failure())).toContain("request limit");
  });

  it("retains the transport exception without putting it in model context, and never retries", async () => {
    const original = new Error("private transport diagnostics");
    let calls = 0;
    const scope = await runtimeFor(async () => { calls++; throw original; });
    for (let i = 0; i < 2; i++) {
      const message = await scope.runtime.completeSimple(model, context);
      expect(message.stopReason).toBe("error");
      expect(JSON.stringify(message)).not.toContain(original.message);
    }
    expect(scope.failure()).toBe(original);
    expect(calls).toBe(1);
  });

  it("refuses oversized context before invoking the transport", async () => {
    let calls = 0;
    const scope = await runtimeFor(async () => { calls++; return answer(); });
    const result = await scope.runtime.completeSimple(model, {
      ...context, systemPrompt: "x".repeat(SDK_INFERENCE_LIMITS.contextBytes + 1),
    });
    expect(result.stopReason).toBe("error");
    expect(calls).toBe(0);
  });

  for (const [label, alter] of Object.entries({
    "foreign model": (m: AssistantMessage) => { m.model = "other"; },
    "foreign provider": (m: AssistantMessage) => { m.provider = "other"; },
    "foreign API": (m: AssistantMessage) => { m.api = "other"; },
    "partial stream": (m: AssistantMessage) => { m.stopReason = "pending"; },
    "invalid usage": (m: AssistantMessage) => { m.usage.totalTokens = -1; },
    "invalid content": (m: AssistantMessage) => { m.content = [{ type: "toolCall", id: "", name: "read", arguments: {} }]; },
    "duplicate call": (m: AssistantMessage) => { m.content = [0, 1].map(() => ({ type: "toolCall", id: "same", name: "read", arguments: {} })); },
    "oversized response": (m: AssistantMessage) => { m.content = [{ type: "text", text: "x".repeat(SDK_INFERENCE_LIMITS.responseBytes) }]; },
  })) {
    it(`refuses ${label}`, async () => {
      const scope = await runtimeFor(async () => {
        const message = answer(); alter(message); return message;
      });
      expect((await scope.runtime.completeSimple(model, context)).stopReason).toBe("error");
      expect(scope.failure()).toBeInstanceOf(Error);
    });
  }

  it("refuses a late success after cancellation", async () => {
    const controller = new AbortController();
    const scope = await runtimeFor(async () => {
      controller.abort(new Error("cancelled while pending"));
      return answer();
    });
    const result = await scope.runtime.completeSimple(model, context, { signal: controller.signal });
    expect(result.stopReason).toBe("aborted");
    expect(scope.failure()).toBe(controller.signal.reason);
  });

  it("rejects overlapping requests and preserves the pending operation's separate error", async () => {
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const operationError = new Error("separate operation failure");
    let calls = 0;
    const scope = await runtimeFor(async () => {
      calls++; entered(); await wait; throw operationError;
    });
    const first = scope.runtime.completeSimple(model, context);
    await ready;
    expect((await scope.runtime.completeSimple(model, context)).stopReason).toBe("error");
    release();
    expect((await first).stopReason).toBe("error");
    expect(calls).toBe(1);
    expect(scope.failure()).toBeInstanceOf(AggregateError);
    expect((scope.failure() as AggregateError).errors[1]).toBe(operationError);
  });

  it("keeps reported provider failure and usage, then closes the scope", async () => {
    const reported = answer();
    reported.stopReason = "error";
    reported.errorMessage = "offline failure specimen";
    let calls = 0;
    const scope = await runtimeFor(async () => { calls++; return reported; });
    expect(await scope.runtime.completeSimple(model, context)).toEqual(reported);
    expect((scope.failure() as Error).cause).toEqual(reported);
    expect((await scope.runtime.completeSimple(model, context)).stopReason).toBe("error");
    expect(calls).toBe(1);
  });

  it("runs the real Pi SDK loop and builtin read, with no host-side tool execution", async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sdk-inference-"));
    // A random specimen prevents the offline transport from returning a
    // hardcoded answer. This is a deterministic protocol test, not inference.
    const source = `specimen-${crypto.randomUUID()}\n`;
    await fs.promises.writeFile(path.join(root, "index.js"), source);
    let calls = 0;
    const contract = buildFinishWorkContract();
    // Explicit unit fixture, not a durable coordinator or settlement receipt.
    const protocol: AgentWorkerProtocol = {
      async request(name, toolCallId, payload) {
        expect(name).toBe("finish_work");
        const params = payload as JsonObject;
        expect(JSON.stringify(params.output)).toContain(source.trim());
        return { finish: {
          toolCallId, schemaHash: contract.schemaHash, outputSchemaHash: contract.outputSchemaHash,
          value: params.output!, handoff: "Read the actual tool result.", artifacts: [],
          committedAt: new Date().toISOString(),
        } };
      },
      async emit() {}, async close() {}, async [Symbol.asyncDispose]() {},
    };
    const terminal = createAgentTerminalTools(protocol);
    const scope = await runtimeFor(async input => {
      calls++;
      const message = answer();
      message.stopReason = "toolUse";
      if (calls === 1) {
        expect(JSON.stringify(input.context)).not.toContain(source.trim());
        message.content = [{ type: "toolCall", id: "read_1", name: "read", arguments: { path: "index.js" } }];
      } else {
        const result = input.context.messages.at(-1);
        expect(result?.role).toBe("toolResult");
        expect(JSON.stringify(result)).toContain(source.trim());
        if (result?.role !== "toolResult") throw new Error("Missing actual read result");
        const text = result.content.find(block => block.type === "text");
        if (text?.type !== "text") throw new Error("Missing actual read text");
        message.content = [{ type: "toolCall", id: "finish_1", name: "finish_work",
          arguments: { output: { result: text.text }, handoff: "Read the actual tool result." } }];
      }
      return message;
    }, () => terminal.committedFinish() !== undefined);
    const settings = SettingsManager.inMemory({
      compaction: { enabled: false }, retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
    }, { projectTrusted: false });
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager: settings, noExtensions: true, noSkills: true,
      noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: "Read index.js, then finish_work.",
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd: root, agentDir: root, model, modelRuntime: scope.runtime, thinkingLevel: "off",
      settingsManager: settings, sessionManager: SessionManager.inMemory(root), resourceLoader: loader,
      tools: ["read", "finish_work"], customTools: terminal.tools,
    });
    try {
      await session.prompt("Inspect the source.", { expandPromptTemplates: false });
      expect(JSON.stringify(terminal.committedFinish()?.value)).toContain(source.trim());
      expect(calls).toBe(2);
      expect(scope.failure()).toBeUndefined();
      expect(await scope.runtime.listCredentials()).toEqual([]);
    } finally {
      session.dispose();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
