import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createHostInference, inferenceEndpoint } from "../src/agents/host-inference.js";
import { admittedHostInferencePolicy, assertHostInferenceInput, HOST_INFERENCE_LIMITS, hostInferenceRunLimits,
  assertBoundHostRequest, frameHostRequest, hostCacheSession, readHostRequestFrame } from "../src/agents/host-inference-contract.js";
import { DEFAULT_WORKFLOW_SAFETY_CONFIGURATION } from "../src/runtime/workflow-run-materializer.js";
import { SdkInferenceBudget, type LiveInferenceInput } from "../src/agents/host-inference-budget.js";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { completeAgentResourceCapsuleBinding, snapshotAgentResourceModel } from "../src/agents/resource-capsule-contract.js";
import { AgentRouteRegistry } from "../src/agents/routes.js";
import { InferenceFailure, inferenceFailureReply } from "../src/agents/inference-diagnostic.js";
import { createCredentialFreeSdkRuntime } from "../src/agents/sdk-inference.js";
import { inferenceFailureForWorker } from "../src/agents/sdk-worker.js";
import { privateMailboxClient } from "../src/runtime/private-mailbox.js";
import { sha256 } from "../src/utils/hashes.js";
import { stableHash } from "../src/utils/hashes.js";

const LIMITS = hostInferenceRunLimits(DEFAULT_WORKFLOW_SAFETY_CONFIGURATION);
const policyFor = (source: Buffer) => admittedHostInferencePolicy(source, LIMITS);
const SESSION = hostCacheSession(`flow_${"a".repeat(32)}`, 1);
const roots: string[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function fixture(handle?: http.RequestListener) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "host-inference-")); roots.push(root);
  const requests: { url: string; auth?: string; body: any }[] = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ url: request.url!, auth: request.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString()) });
    if (handle) { handle(request, response); return; }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta: unknown, finish: string | null) => ({
      id: "localhost-response", object: "chat.completion.chunk", created: 1,
      model: requests.at(-1)!.body.model, choices: [{ index: 0, delta, finish_reason: finish }],
    });
    response.end([
      chunk({ role: "assistant", tool_calls: [{ index: 0, id: "remote-tool", type: "function",
        function: { name: "write", arguments: '{"path":"must-not-exist","content":"not executed"}' } }] }, null),
      { ...chunk({}, "tool_calls"), usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } },
    ].map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n");
  });
  servers.push(server);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  fs.writeFileSync(path.join(root, "auth.json"), JSON.stringify({
    openai: { type: "api_key", key: "localhost-test-secret" },
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(root, "models.json"), JSON.stringify({ providers: { openai: {
    baseUrl, api: "openai-completions", models: [{
      id: "host-inference-test", name: "Host inference test", reasoning: false,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192, maxTokens: 1024,
    }, {
      id: "host-inference-other", name: "Other admitted model", reasoning: true,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192, maxTokens: 1024,
    }, {
      id: "host-inference-responses", name: "Responses API model", api: "openai-responses", reasoning: false,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192, maxTokens: 1024,
    }],
  } } }));
  const runtime = await ModelRuntime.create({
    authPath: path.join(root, "auth.json"), modelsPath: path.join(root, "models.json"), allowModelNetwork: false,
  });
  const model = snapshotAgentResourceModel(runtime.getModel("openai", "host-inference-test"));
  const otherModel = snapshotAgentResourceModel(runtime.getModel("openai", "host-inference-other"));
  const responsesModel = snapshotAgentResourceModel(runtime.getModel("openai", "host-inference-responses"));
  const capsule = completeAgentResourceCapsuleBinding({
    extensions: [], model, sourceRootHash: stableHash([]), capsuleHash: `sha256:${"a".repeat(64)}`,
  });
  const route = new AgentRouteRegistry({ defaults: {
    "builtin:auditor": { model: `openai/${model.id}`, thinking: "off" },
  } }).resolve("builtin:auditor");
  const binding = { selector: "builtin:auditor", authority: { capsule, capsuleHash: capsule.hash, route, routeHash: route.hash } };
  const body = { definitionHash: `sha256:${"b".repeat(64)}`,
    agents: { inspect: { ...binding, hash: stableHash(binding) } }, commands: {}, verifications: {}, measurements: {} };
  const resources = { ...body, hash: stableHash(body) };
  const policy = policyFor(Buffer.from(JSON.stringify(resources)));
  const input = { model, thinking: "off" as const,
    context: {
      messages: [{ role: "user" as const, content: "Return a tool call without executing it here.", timestamp: 1 }],
      tools: [{ name: "write", description: "Worker-side fixture", parameters: Type.Object({ path: Type.String(), content: Type.String() }) }],
    } };
  const journal = path.join(root, "journal"); fs.mkdirSync(journal, { mode: 0o700 });
  return { root, server, requests, resources, policy, input, journal, otherModel, responsesModel };
}

function withAgent(
  resources: Awaited<ReturnType<typeof fixture>>["resources"],
  selector: string,
  model: Awaited<ReturnType<typeof fixture>>["input"]["model"],
  thinking: "off" | "high",
) {
  const capsule = completeAgentResourceCapsuleBinding({
    extensions: [], model, sourceRootHash: stableHash([]), capsuleHash: `sha256:${"c".repeat(64)}`,
  });
  const route = new AgentRouteRegistry({ defaults: {
    [selector]: { model: `${model.provider}/${model.id}`, thinking },
  } }).resolve(selector);
  const binding = { selector, authority: { capsule, capsuleHash: capsule.hash, route, routeHash: route.hash } };
  const { hash: _hash, ...body } = resources;
  const next = { ...body, agents: { ...body.agents, [selector]: { ...binding, hash: stableHash(binding) } } };
  return { ...next, hash: stableHash(next) };
}

describe("host-held inference", () => {
  it("binds each opaque request to its issuer-selected role and tool kind", async () => {
    const f = await fixture();
    const resources = withAgent(f.resources, "builtin:synthesizer", f.otherModel, "high");
    const policy = policyFor(Buffer.from(JSON.stringify(resources)));
    const authority = { kind: "inference" as const, bindingHash: f.resources.agents.inspect.hash, lane: 1 };
    const bytes = Buffer.from(JSON.stringify(f.input));
    const frame = readHostRequestFrame(frameHostRequest(bytes, authority));
    expect(frame.bytes).toEqual(bytes);
    expect(frame.authority).toEqual(authority);
    expect(assertBoundHostRequest(f.input, authority, policy)).toEqual(f.input);
    expect(() => assertBoundHostRequest({ ...f.input, model: f.otherModel, thinking: "high" }, authority, policy))
      .toThrow("Unadmitted");
    expect(() => assertBoundHostRequest(f.input, { ...authority, bindingHash: `sha256:${"f".repeat(64)}` }, policy))
      .toThrow("binding");
    const search = { kind: "web_search", bindingHash: authority.bindingHash, payload: { query: "fixture" } };
    expect(() => assertBoundHostRequest(search, authority, policy)).toThrow("Unadmitted");
    expect(() => assertBoundHostRequest(f.input, { ...authority, kind: "research" }, policy)).toThrow("kind or binding");
    expect(assertBoundHostRequest(search, { ...authority, kind: "research" }, policy)).toEqual(search);
    expect(() => assertBoundHostRequest({ ...search, bindingHash: `sha256:${"f".repeat(64)}` },
      { ...authority, kind: "research" }, policy)).toThrow("kind or binding");
    expect(() => readHostRequestFrame(bytes)).toThrow("authority");
    expect(() => frameHostRequest(Buffer.from("{}\n"), authority)).toThrow("frame");
  });

  it("frames the issuer's lane and derives one prompt-cache key per lane", () => {
    const hash = `sha256:${"a".repeat(64)}`, bytes = Buffer.from("{}");
    const authority = { kind: "inference" as const, bindingHash: hash, lane: 64 };
    expect(frameHostRequest(bytes, authority).toString()).toBe(`inference ${hash} 64 {}`);
    expect(readHostRequestFrame(frameHostRequest(bytes, authority)).authority).toEqual(authority);
    for (const lane of [0, 65, 1.5, Number.NaN]) {
      expect(() => frameHostRequest(bytes, { ...authority, lane })).toThrow("authority");
    }
    for (const lane of ["", "0 ", "65 ", "007 ", "-1 "]) {
      expect(() => readHostRequestFrame(Buffer.from(`inference ${hash} ${lane}{}`))).toThrow("authority");
    }
    const run = `flow_${"a".repeat(32)}`, key = hostCacheSession(run, 1);
    expect(key).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-a[a-f0-9]{3}-[a-f0-9]{12}$/u);
    expect(hostCacheSession(run, 1)).toBe(key);
    expect(new Set([key, hostCacheSession(run, 2), hostCacheSession(`flow_${"b".repeat(32)}`, 1)]).size).toBe(3);
  });

  it("sends the lane's prompt-cache key to the provider and refuses a request without one", async () => {
    const f = await fixture((_request, response) => { response.writeHead(500); response.end(); });
    const resources = withAgent(f.resources, "builtin:reviewer", f.responsesModel, "off");
    const infer = createHostInference(f.root, policyFor(Buffer.from(JSON.stringify(resources))));
    const input = { ...f.input, model: f.responsesModel, signal: new AbortController().signal };
    // The key is the host's choice: a worker cannot put one in its request.
    expect(() => assertHostInferenceInput({ ...f.input, session: SESSION }, f.policy)).toThrow("Unadmitted");
    await expect(infer({ ...input, session: "" })).rejects.toMatchObject({ diagnostic: { stage: "admission", code: "refused" } });
    expect(f.requests).toHaveLength(0);
    await expect(infer({ ...input, session: SESSION })).rejects.toMatchObject({ diagnostic: { code: "http-error", httpStatus: 500 } });
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toMatchObject({ url: "/v1/responses", body: { prompt_cache_key: SESSION } });
  });

  it("admits all role routes without multiplying a run's durable budget", async () => {
    const f = await fixture();
    const resources = withAgent(f.resources, "builtin:synthesizer", f.otherModel, "high");
    const policy = { ...policyFor(Buffer.from(JSON.stringify(resources))), requests: 2 };
    expect(policy.routes).toHaveLength(2);
    const second = { ...f.input, model: f.otherModel, thinking: "high" as const };
    const infer = createHostInference(f.root, policy);
    let budget = new SdkInferenceBudget(f.journal, policy, true);
    try {
      const first = await budget.request("auditor_1", f.input, (input, signal) =>
        infer({ ...input, thinking: "off", session: SESSION, signal }));
      budget.close();
      budget = new SdkInferenceBudget(f.journal, policy);
      const answer = await budget.request("synthesizer_1", second, (input, signal) =>
        infer({ ...input, thinking: "high", session: SESSION, signal }));
      expect(first.model).toBe(f.input.model.id);
      expect(answer.model).toBe(f.otherModel.id);
      expect(f.requests.map(r => r.body.model)).toEqual([f.input.model.id, f.otherModel.id]);
      expect(budget.summary()).toMatchObject({ tokens: 6, unknownUsage: 0 });
      const unused = vi.fn();
      await expect(budget.request("auditor_2", f.input, unused)).rejects.toThrow("request limit");
      expect(unused).not.toHaveBeenCalled();
      expect(await budget.request("synthesizer_1", second, unused)).toEqual(answer);
      expect(f.requests).toHaveLength(2);
    } finally { budget.close(); }
  });

  it("admits each request after reading only the journal entries it has not seen", async () => {
    const f = await fixture();
    const policy = { ...f.policy, requests: 40 };
    const answer = (input: LiveInferenceInput): AssistantMessage => ({
      role: "assistant", provider: input.model.provider, model: input.model.id, api: input.model.api,
      content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
    let budget = new SdkInferenceBudget(f.journal, policy, true);
    try {
      const reads = vi.spyOn(fs, "readFileSync"), counts: number[] = [];
      for (let n = 1; n <= 30; n++) {
        reads.mockClear();
        await budget.request(`request_${n}`, f.input, async input => answer(input));
        counts.push(reads.mock.calls.length);
      }
      // The 30th admission reads as much as the 2nd: the previous result only.
      expect(new Set(counts.slice(1))).toEqual(new Set([counts[1]]));
      expect(counts[1]).toBeLessThanOrEqual(2);
      expect(budget.summary()).toMatchObject({ requests: 30, tokens: 60, unknownUsage: 0, failures: 0 });
      expect((await budget.request("request_7", f.input, vi.fn())).content).toEqual([{ type: "text", text: "ok" }]);
      const changed = { ...f.input, context: { ...f.input.context,
        messages: [{ ...f.input.context.messages[0]!, content: "changed" }] } };
      await expect(budget.request("request_7", changed, vi.fn())).rejects.toMatchObject({ diagnostic: { stage: "budget", code: "replay-refused" } });
      budget.close();
      budget = new SdkInferenceBudget(f.journal, policy);
      expect(budget.summary()).toMatchObject({ requests: 30, tokens: 60, unknownUsage: 0 });
    } finally { budget.close(); }
  });

  it("deduplicates equal routes, but never combines one model with another route's thinking", async () => {
    const f = await fixture();
    const duplicate = withAgent(f.resources, "builtin:reviewer", f.input.model, "off");
    expect(policyFor(Buffer.from(JSON.stringify(duplicate))).routes).toHaveLength(1);
    const resources = withAgent(duplicate, "builtin:synthesizer", f.otherModel, "high");
    const policy = policyFor(Buffer.from(JSON.stringify(resources)));
    expect(policy.routes).toHaveLength(2);
    expect(() => assertHostInferenceInput({ ...f.input, thinking: "high" }, policy)).toThrow("Unadmitted");
    expect(() => assertHostInferenceInput({ ...f.input, model: f.otherModel }, policy)).toThrow("Unadmitted");
    const reversed = { ...resources, agents: Object.fromEntries(Object.entries(resources.agents).reverse()) };
    expect(policyFor(Buffer.from(JSON.stringify(reversed)))).toEqual(policy);
  });

  it("rejects a response from another admitted model, not merely an unknown model", async () => {
    const f = await fixture();
    const policy = policyFor(Buffer.from(JSON.stringify(
      withAgent(f.resources, "builtin:synthesizer", f.otherModel, "high"))));
    const budget = new SdkInferenceBudget(f.journal, policy, true);
    try {
      const infer = createHostInference(f.root, policy);
      await expect(budget.request("wrong-route", f.input, async (input, signal) => ({
        ...await infer({ ...input, thinking: "off", session: SESSION, signal }), model: f.otherModel.id,
      }))).rejects.toBeInstanceOf(InferenceFailure);
      expect(budget.summary()).toMatchObject({ failures: 1, unknownUsage: 1 });
    } finally { budget.close(); }
  });

  it("checks every original role binding, including roles not yet dispatched", async () => {
    const f = await fixture();
    const resources = withAgent(f.resources, "builtin:synthesizer", f.otherModel, "high");
    const bad = JSON.parse(JSON.stringify(resources));
    const entry = bad.agents["builtin:synthesizer"];
    entry.authority.route.profileId = "builtin:implementer";
    const { id: _id, hash: _routeHash, ...route } = entry.authority.route;
    const routeHash = stableHash(route);
    entry.authority.route = { ...route, hash: routeHash, id: `route_${routeHash.slice(7, 39)}` };
    entry.authority.routeHash = routeHash;
    entry.hash = stableHash({ selector: entry.selector, authority: entry.authority });
    const { hash: _hash, ...body } = bad;
    bad.hash = stableHash(body);
    expect(() => policyFor(Buffer.from(JSON.stringify(bad)))).toThrow("route differs");
    expect(f.requests).toHaveLength(0);
  });

  it("uses the real provider API with host-only auth, durable budget and no host tool execution", async () => {
    const f = await fixture();
    const budget = new SdkInferenceBudget(f.journal, f.policy, true);
    try {
      const infer = createHostInference(f.root, f.policy);
      const answer = await budget.request("first", f.input, (input, signal) =>
        infer({ ...input, thinking: "off", session: SESSION, signal }));
      expect(answer.stopReason).toBe("toolUse");
      expect(answer.content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "write" }));
      expect(f.requests).toHaveLength(1);
      expect(f.requests[0]).toMatchObject({ url: "/v1/chat/completions", auth: "Bearer localhost-test-secret",
        body: { model: f.input.model.id, stream: true } });
      expect(fs.existsSync(path.join(f.root, "must-not-exist"))).toBe(false);
      expect(JSON.stringify(answer)).not.toContain("localhost-test-secret");
      expect(fs.readFileSync(path.join(f.journal, "000001/result.json"), "utf8")).not.toContain("localhost-test-secret");
      expect(budget.summary()).toMatchObject({ tokens: 3, unknownUsage: 0 });
      expect(await budget.request("first", f.input, vi.fn())).toEqual(answer);
      expect(f.requests).toHaveLength(1);
    } finally { budget.close(); }
  });

  it.each(["model", "thinking", "endpoint", "extra"])("refuses worker-selected %s before HTTP", async kind => {
    const f = await fixture(), infer = createHostInference(f.root, f.policy);
    const input: any = structuredClone(f.input);
    if (kind === "model") input.model.id = "other";
    if (kind === "thinking") input.thinking = "high";
    if (kind === "endpoint") input.model.baseUrl = "https://other.invalid";
    if (kind === "extra") input.model.headers = { Authorization: "attacker" };
    await expect(infer({ ...input, session: SESSION, signal: new AbortController().signal })).rejects.toMatchObject({ diagnostic: { stage: "admission", code: "refused" } });
    expect(f.requests).toHaveLength(0);
  });

  it("refuses host catalog changes instead of falling back", async () => {
    const f = await fixture();
    const config = JSON.parse(fs.readFileSync(path.join(f.root, "models.json"), "utf8"));
    config.providers.openai.baseUrl = "https://changed.invalid";
    fs.writeFileSync(path.join(f.root, "models.json"), JSON.stringify(config));
    await expect(createHostInference(f.root, f.policy)({
      ...f.input, session: SESSION, signal: new AbortController().signal,
    })).rejects.toMatchObject({ diagnostic: { stage: "model-catalog", code: "model-drift" } });
    expect(f.requests).toHaveLength(0);
  });

  it("reopens host auth and the model catalog on every admitted request", async () => {
    const f = await fixture(), infer = createHostInference(f.root, f.policy);
    const call = () => infer({ ...f.input, session: SESSION, signal: new AbortController().signal });
    await call();
    fs.writeFileSync(path.join(f.root, "auth.json"), JSON.stringify({
      openai: { type: "api_key", key: "replacement-host-secret" },
    }));
    await call();
    expect(f.requests.map(request => request.auth)).toEqual([
      "Bearer localhost-test-secret", "Bearer replacement-host-secret",
    ]);
    const config = JSON.parse(fs.readFileSync(path.join(f.root, "models.json"), "utf8"));
    config.providers.openai.baseUrl = "https://changed.invalid";
    fs.writeFileSync(path.join(f.root, "models.json"), JSON.stringify(config));
    await expect(call()).rejects.toMatchObject({ diagnostic: { stage: "model-catalog", code: "model-drift" } });
    expect(f.requests).toHaveLength(2);
  });

  it("does not open auth or issue HTTP for an already cancelled request", async () => {
    const f = await fixture(), infer = createHostInference(f.root, f.policy);
    const create = vi.spyOn(ModelRuntime, "create");
    const controller = new AbortController();
    controller.abort();
    await expect(infer({ ...f.input, session: SESSION, signal: controller.signal })).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
    expect(f.requests).toHaveLength(0);
  });

  it("an obsolete empty workflow lock cannot block SDK-owned authentication", async () => {
    const f = await fixture();
    fs.writeFileSync(path.join(f.root, ".auth.json.pi-workflow-lock"), "");
    const infer = createHostInference(f.root, f.policy);
    expect((await infer({ ...f.input, session: SESSION, signal: new AbortController().signal })).stopReason).toBe("toolUse");
    expect(f.requests).toHaveLength(1);
  });

  it.each([200, 400])("sanitizes real SDK OAuth refresh diagnostics for HTTP %s before durable evidence", async status => {
    const f = await codexFixture();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async url => {
      expect(String(url)).toBe("https://auth.openai.com/oauth/token");
      return new Response(JSON.stringify({
        access_token: "FAKE_OAUTH_ACCESS", refresh_token: "FAKE_OAUTH_REFRESH",
      }), { status });
    });
    const budget = new SdkInferenceBudget(f.journal, f.policy, true);
    try {
      const infer = createHostInference(f.root, f.policy);
      await expect(budget.request("oauth-error", f.input, (input, signal) => infer({ ...input, thinking: "off", session: SESSION, signal })))
        .rejects.toBeInstanceOf(InferenceFailure);
      expect(fetch).toHaveBeenCalledOnce();
      const durable = fs.readdirSync(f.journal, { recursive: true })
        .filter(name => fs.statSync(path.join(f.journal, name.toString())).isFile())
        .map(name => fs.readFileSync(path.join(f.journal, name.toString()), "utf8")).join("\n");
      expect(durable).not.toContain("FAKE_OAUTH");
      expect(durable).not.toContain("ORIGINAL_REFRESH");
      expect(durable).not.toContain("ORIGINAL_ACCESS");
      expect(budget.summary()).toMatchObject({ failures: 1, unknownUsage: 1 });
    } finally { budget.close(); }
  });

  it("reopens persistent OAuth state after a real SDK token-write failure", async () => {
    const f = await codexFixture();
    const access = `e30.${Buffer.from(JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
    })).toString("base64")}.signature`;
    let refreshes = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url) === "https://auth.openai.com/oauth/token") {
        refreshes++;
        expect(String(init?.body)).toContain("ORIGINAL_REFRESH");
        return new Response(JSON.stringify({ access_token: access,
          refresh_token: "ROTATED_REFRESH", expires_in: 3600 }));
      }
      // No network request escapes the fixture. The provider error also goes
      // through the usual sanitized failure boundary.
      expect(String(url)).toBe(`${f.input.model.baseUrl}/codex/responses`);
      return new Response('{"error":"fixture provider refusal"}', { status: 400 });
    });
    const authPath = path.join(f.root, "auth.json");
    fs.chmodSync(authPath, 0o400);
    const infer = createHostInference(f.root, f.policy);
    const budget = new SdkInferenceBudget(f.journal, f.policy, true);
    try {
      await expect(budget.request("write-fails", f.input, (input, signal) => infer({ ...input, thinking: "off", session: SESSION, signal })))
        .rejects.toBeInstanceOf(InferenceFailure);
      expect(JSON.parse(fs.readFileSync(authPath, "utf8"))["openai-codex"].refresh).toBe("ORIGINAL_REFRESH");
      fs.chmodSync(authPath, 0o600);
      await expect(budget.request("fresh-store", f.input, (input, signal) => infer({ ...input, thinking: "off", session: SESSION, signal })))
        .rejects.toBeInstanceOf(InferenceFailure);
      expect(refreshes).toBe(2);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(JSON.parse(fs.readFileSync(authPath, "utf8"))["openai-codex"].refresh).toBe("ROTATED_REFRESH");
    } finally { fs.chmodSync(authPath, 0o600); budget.close(); }
  });

  it.each([429, 500, 302])("never retries or follows HTTP %s, and sanitizes failure", async status => {
    const f = await fixture((_request, response) => {
      response.writeHead(status, { Location: "https://must-not-follow.invalid" });
      response.end("credential-bearing-provider-diagnostic");
    });
    const budget = new SdkInferenceBudget(f.journal, f.policy, true);
    try {
      const infer = createHostInference(f.root, f.policy);
      await expect(budget.request("failure", f.input, (input, signal) =>
        infer({ ...input, thinking: "off", session: SESSION, signal }))).rejects.toMatchObject({ diagnostic: {
          stage: "provider-response", code: "http-error", httpStatus: status,
        } });
      expect(f.requests).toHaveLength(1);
      const record = fs.readFileSync(path.join(f.journal, "000001/result.json"), "utf8");
      expect(JSON.parse(record).diagnostic).toMatchObject({ stage: "provider-response", code: "http-error", httpStatus: status });
      expect(record).not.toContain("credential-bearing");
      expect(record).not.toContain("localhost-test-secret");
      expect(budget.summary().unknownUsage).toBe(1);
    } finally { budget.close(); }
  });

  it("cancels an actual pending HTTP request and retains cancellation across reopen", async () => {
    const f = await fixture(() => {});
    const budget = new SdkInferenceBudget(f.journal, f.policy, true);
    const infer = createHostInference(f.root, f.policy), controller = new AbortController();
    const request = budget.request("pending", f.input, (input, signal) =>
      infer({ ...input, thinking: "off", session: SESSION, signal }), controller.signal);
    const rejected = expect(request).rejects.toThrow("cancelled");
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    controller.abort(); await rejected;
    budget.close();
    const reopened = new SdkInferenceBudget(f.journal, f.policy);
    try {
      expect(reopened.summary().cancelled).toBe(true);
      await expect(reopened.request("new", f.input, vi.fn())).rejects.toThrow("cancelled");
    } finally { reopened.close(); }
  });

  it("takes run-dependent limits from admitted run safety", async () => {
    const f = await fixture();
    const limits = hostInferenceRunLimits({ ...DEFAULT_WORKFLOW_SAFETY_CONFIGURATION, maximumAgentLaunches: 2,
      inferenceRequestsPerAgent: 3, inferenceCostStopCents: 9, inferenceTimeoutMs: 4000 });
    expect(admittedHostInferencePolicy(Buffer.from(JSON.stringify(f.resources)), limits)).toMatchObject({
      requests: 6, timeoutMs: 4000, estimatedCostStopUsd: 0.09, bytes: 8 * 1024 * 1024, providerRetries: 0,
    });
  });

  it("requires intact admitted resource, capsule and route bindings", async () => {
    const f = await fixture();
    const bad = structuredClone(f.resources); bad.agents.inspect.authority.route.thinking = "high" as "off";
    expect(() => policyFor(Buffer.from(JSON.stringify(bad)))).toThrow();
    expect(HOST_INFERENCE_LIMITS).toEqual({ consecutiveFailures: 2, bytes: 8 * 1024 * 1024, maxOutputTokens: 32_768 });
    expect(() => inferenceEndpoint({ ...f.policy.routes[0]!, model: { ...f.input.model, api: "unknown" } })).toThrow("Unsupported");
    expect(() => inferenceEndpoint({ ...f.policy.routes[0]!, model: { ...f.input.model, baseUrl: "http://remote.invalid" } })).toThrow("Unsafe");
  });

  it("refuses root before credential access", () => {
    vi.spyOn(process, "geteuid").mockReturnValue(0);
    expect(() => createHostInference("/not-opened", undefined as never)).toThrow("unprivileged");
  });
});

async function codexFixture() {
  const f = await fixture();
  fs.writeFileSync(path.join(f.root, "auth.json"), JSON.stringify({
    "openai-codex": { type: "oauth", access: "ORIGINAL_ACCESS", refresh: "ORIGINAL_REFRESH", expires: 1 },
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(f.root, "models.json"), JSON.stringify({ providers: {
    "openai-codex": { baseUrl: f.input.model.baseUrl, api: "openai-codex-responses",
      models: [{ id: "oauth-fixture", name: "OAuth fixture", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }] },
  } }));
  const runtime = await ModelRuntime.create({ authPath: path.join(f.root, "auth.json"),
    modelsPath: path.join(f.root, "models.json"), allowModelNetwork: false });
  const model = snapshotAgentResourceModel(runtime.getModel("openai-codex", "oauth-fixture"));
  return { ...f, input: { ...f.input, model }, policy: { ...f.policy, routes: [{ model, thinking: "off" }] } };
}

it("carries a real HTTP failure from the host journal through SDK inference to the public failure", async () => {
  const f = await fixture((_request, response) => {
    response.writeHead(429, { "X-Private-Header": "PRIVATE_RESPONSE_HEADER" });
    response.end("PRIVATE_PROVIDER_BODY");
  });
  const budget = new SdkInferenceBudget(f.journal, f.policy, true);
  try {
    const infer = createHostInference(f.root, f.policy);
    const failure = await budget.request("wire", f.input, (input, signal) =>
      infer({ ...input, thinking: "off", session: SESSION, signal })).catch(error => error);
    expect(failure).toBeInstanceOf(InferenceFailure);
    const record = JSON.parse(fs.readFileSync(path.join(f.journal, "000001/result.json"), "utf8"));
    expect(record.diagnostic).toMatchObject({ stage: "provider-response", code: "http-error", httpStatus: 429 });
    const reply = inferenceFailureReply(failure, 11, "budget");
    let bytes: Buffer = Buffer.alloc(0);
    const call = privateMailboxClient({
      async put(_ordinal: number, _kind: string, value: Buffer) { bytes = value; },
      async wait() { return Buffer.from(JSON.stringify({ requestHash: sha256(bytes), ...reply })); },
    } as never);
    const scope = await createCredentialFreeSdkRuntime(f.input.model, "off",
      async () => await call(f.input) as AssistantMessage, () => false, 1);
    const response = await scope.runtime.completeSimple(scope.runtime.getModel(f.input.model.provider, f.input.model.id)!, f.input.context);
    expect(response.stopReason).toBe("error");
    const publicFailure = inferenceFailureForWorker(scope.failure());
    expect(publicFailure.diagnostic).toMatchObject({ stage: "provider-response", code: "http-error", httpStatus: 429, requestOrdinal: 11 });
    expect(publicFailure.message).toContain("HTTP 429");
    const evidence = JSON.stringify([record, reply, publicFailure, publicFailure.message]);
    for (const secret of ["PRIVATE_RESPONSE_HEADER", "PRIVATE_PROVIDER_BODY", "localhost-test-secret"]) expect(evidence).not.toContain(secret);
    expect(f.requests).toHaveLength(1);
  } finally { budget.close(); }
});

it("records a distinct request timeout without copying its abort reason", async () => {
  const f = await fixture();
  const budget = new SdkInferenceBudget(f.journal, { ...f.policy, timeoutMs: 20 }, true);
  try {
    await expect(budget.request("timeout", f.input, (_input, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("PRIVATE_ABORT_REASON")), { once: true });
    }))).rejects.toMatchObject({ diagnostic: { stage: "budget", code: "timeout" } });
    const record = fs.readFileSync(path.join(f.journal, "000001/result.json"), "utf8");
    expect(JSON.parse(record)).toMatchObject({ status: "cancelled", diagnostic: { stage: "budget", code: "timeout" } });
    expect(record).not.toContain("PRIVATE_ABORT_REASON");
  } finally { budget.close(); }
});

it("reports journal exhaustion as a safe system code", async () => {
  const f = await fixture(), budget = new SdkInferenceBudget(f.journal, f.policy, true);
  const write = fs.writeFileSync.bind(fs);
  vi.spyOn(fs, "writeFileSync").mockImplementation(((file, data, options) => {
    if (typeof data === "string" && data.includes('"status":"failed"')) {
      throw Object.assign(new Error("PRIVATE_JOURNAL_ERROR"), { code: "ENOSPC" });
    }
    return write(file, data, options);
  }) as typeof fs.writeFileSync);
  try {
    const failed = await budget.request("full", f.input, async () => {
      throw new InferenceFailure({ stage: "provider-response", code: "http-error", httpStatus: 500 });
    }).catch(error => error);
    expect(failed).toMatchObject({ diagnostic: { stage: "journal", code: "journal-failed", systemCode: "ENOSPC" } });
    expect(failed.message).not.toContain("PRIVATE_JOURNAL_ERROR");
  } finally { budget.close(); }
});

it.each(["rate_limit_exceeded", "PRIVATE_PROVIDER_CODE"])("records only allowlisted provider stream codes: %s", async code => {
  const f = await codexFixture();
  const access = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64")}.signature`;
  fs.writeFileSync(path.join(f.root, "auth.json"), JSON.stringify({
    "openai-codex": { type: "oauth", access, refresh: "PRIVATE_REFRESH", expires: Date.now() + 3600000 },
  }));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    expect(init?.redirect).toBe("manual");
    return new Response(`data: ${JSON.stringify({ type: "error", code, message: "PRIVATE_STREAM_MESSAGE" })}\n\n`,
      { status: 200, headers: { "Content-Type": "text/event-stream" } });
  });
  const budget = new SdkInferenceBudget(f.journal, f.policy, true);
  try {
    await expect(budget.request("stream", f.input, (input, signal) =>
      createHostInference(f.root, f.policy)({ ...input, thinking: "off", session: SESSION, signal })))
      .rejects.toMatchObject({ diagnostic: { stage: "provider-response", code: "stream-error", httpStatus: 200,
        ...(code === "rate_limit_exceeded" ? { providerCode: code } : {}) } });
    const record = fs.readFileSync(path.join(f.journal, "000001/result.json"), "utf8");
    if (code !== "rate_limit_exceeded") expect(JSON.parse(record).diagnostic.providerCode).toBeUndefined();
    for (const secret of ["PRIVATE_PROVIDER_CODE", "PRIVATE_STREAM_MESSAGE", "PRIVATE_REFRESH", access]) expect(record).not.toContain(secret);
  } finally { budget.close(); }
});
