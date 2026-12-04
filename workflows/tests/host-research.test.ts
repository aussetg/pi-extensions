import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admittedHostResearchPolicy, assertHostResearchInput, assertHostResearchConfigured, createHostResearch, hostResearchConfigFile, HostResearchBudget } from "../src/agents/host-research.js";
import { completeAgentResourceCapsuleBinding } from "../src/agents/resource-capsule-contract.js";
import { AgentRouteRegistry } from "../src/agents/routes.js";
import { sdkSemanticToolDescriptors } from "../src/agents/sdk-semantic-tool-descriptors.js";
import { KagiWebMediator } from "../src/agents/kagi-mediator.js";
import { privateCapsuleFiles, privateCapsuleIds } from "../src/runtime/private-capsules.js";
import { sdkLabModel } from "./lab/sdk-model.js";
import { stableHash } from "../src/utils/hashes.js";
import { AgentProfileRegistry, snapshotAgentProfile } from "../src/agents/profiles.js";
import { resolveAgentTools } from "../src/agents/tool-policy.js";
import { sdkAgentWorkerDescriptor } from "../src/agents/sdk-descriptor.js";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "host-research-")); roots.push(root);
  const capsule = completeAgentResourceCapsuleBinding({
    extensions: [], model: sdkLabModel, sourceRootHash: stableHash([]), capsuleHash: `sha256:${"a".repeat(64)}`,
  });
  const binding = (selector: string, tools: unknown[]) => {
    const route = new AgentRouteRegistry({ defaults: { [selector]: { model: `${sdkLabModel.provider}/${sdkLabModel.id}`, thinking: "off" } } }).resolve(selector);
    const body = { selector, authority: { capsule, capsuleHash: capsule.hash, route, routeHash: route.hash, tools } };
    return { ...body, hash: stableHash(body) };
  };
  const body = { agents: {
    inspect: binding("builtin:auditor", []),
    research: binding("builtin:researcher", sdkSemanticToolDescriptors()),
  }, definitionHash: stableHash("fixture"), commands: {}, verifications: {}, measurements: {} };
  const resources = { ...body, hash: stableHash(body) };
  const policy = admittedHostResearchPolicy(Buffer.from(JSON.stringify(resources)));
  const input = { kind: "web_search" as const, bindingHash: body.agents.research.hash, payload: { query: "primary evidence", maxResults: 2 } };
  return { root, resources, policy, input };
}

describe("private agent resources", () => {
  it("preserves the tool policy for every role used by the five built-ins", async () => {
    const f = fixture(), registry = new AgentProfileRegistry();
    await registry.refresh(f.root, { userDir: path.join(f.root, "no-user-profiles"), includeProject: false });
    const inspection = ["read", "grep", "find", "ls", "bash"];
    for (const role of ["auditor", "reviewer", "researcher", "synthesizer", "implementer"]) {
      const profile = snapshotAgentProfile(registry.resolve(`builtin:${role}`));
      const read = resolveAgentTools(profile, { access: "read", network: "research" }, sdkAgentWorkerDescriptor()).map(tool => tool.name);
      expect(read.sort()).toEqual((role === "synthesizer" ? ["read", "bash"]
        : ["researcher", "implementer"].includes(role) ? [...inspection, "web_search"] : inspection).slice().sort());
      expect(resolveAgentTools(profile, { access: "read", network: "none" }, sdkAgentWorkerDescriptor()).map(tool => tool.name))
        .not.toContain("web_search");
      if (role === "implementer") {
        expect(resolveAgentTools(profile, { access: "write", network: "research" }, sdkAgentWorkerDescriptor()).map(tool => tool.name).sort())
          .toEqual([...inspection, "edit", "write", "web_search"].sort());
      }
    }
  });
  it("bounds capsule collections and rejects path selection", () => {
    const a = `capsule_${"a".repeat(32)}`, b = `capsule_${"b".repeat(32)}`;
    expect(privateCapsuleFiles([b, a])).toEqual([a, b].flatMap(id =>
      ["manifest.json", "models.json"].map(file => `capsules/${id}/${file}`)));
    for (const names of [[], [a, a], ["../capsule"], ["capsule_bad"], Array(65).fill(a)]) {
      expect(() => privateCapsuleIds(names)).toThrow();
    }
  });
});

describe("host research authority and budget", () => {
  it("uses original admitted tool bindings, not another role or request options", () => {
    const f = fixture();
    expect(f.policy.bindings).toEqual([f.input.bindingHash]);
    expect(assertHostResearchInput(f.input, f.policy)).toEqual(f.input);
    for (const input of [
      { ...f.input, bindingHash: f.resources.agents.inspect.hash },
      { ...f.input, bindingHash: stableHash("forged") },
      { ...f.input, kind: "bash" }, { ...f.input, endpoint: "https://evil.invalid" },
      { ...f.input, payload: { query: "x", url: "https://evil.invalid" } },
      { ...f.input, payload: { query: "x", maxResults: 21 } },
    ]) expect(() => assertHostResearchInput(input, f.policy)).toThrow();
    f.resources.agents.research.authority.tools = [];
    expect(() => admittedHostResearchPolicy(Buffer.from(JSON.stringify(f.resources)))).toThrow();
  });

  it("shares reservations across reopening and replays without another search", async () => {
    const f = fixture(), search = vi.fn(async () => ({ results: [] }));
    const policy = { ...f.policy, requests: 1 };
    let budget = new HostResearchBudget(f.root, policy, true);
    try {
      expect(await budget.request("first", f.input, search)).toEqual({ results: [] });
      budget.close(); budget = new HostResearchBudget(f.root, policy);
      expect(await budget.request("first", f.input, search)).toEqual({ results: [] });
      await expect(budget.request("next", f.input, search)).rejects.toThrow("exhausted");
      await expect(budget.request("first", { ...f.input, payload: { query: "changed" } }, search)).rejects.toThrow("replay");
      expect(search).toHaveBeenCalledTimes(1);
    } finally { budget.close(); }
  });

  it("reserves before credentials/HTTP and retains partial work", async () => {
    const f = fixture(), search = vi.fn();
    let budget = new HostResearchBudget(f.root, f.policy, true);
    fs.mkdirSync(path.join(f.root, "001"), { mode: 0o700 });
    budget.close(); budget = new HostResearchBudget(f.root, f.policy);
    try { await expect(budget.request("next", f.input, search)).rejects.toThrow(); expect(search).not.toHaveBeenCalled(); }
    finally { budget.close(); }
  });

  it("sanitizes failures and stops after two without disclosing secrets", async () => {
    const f = fixture(), budget = new HostResearchBudget(f.root, f.policy, true);
    const search = vi.fn(async () => {
      expect(fs.existsSync(path.join(f.root, "001/request.json"))).toBe(true);
      throw new Error("Bearer SECRET-provider-error");
    });
    try {
      for (const id of ["one", "two"]) await expect(budget.request(id, f.input, search)).rejects.toThrow("Host research refused or failed");
      await expect(budget.request("three", f.input, search)).rejects.toThrow("exhausted");
      expect(search).toHaveBeenCalledTimes(2);
      expect(fs.readFileSync(path.join(f.root, "001/result.json"), "utf8")).not.toContain("SECRET");
    } finally { budget.close(); }
  });

  it("copies admission input, refuses overlap and never delivers a late cancelled result", async () => {
    const f = fixture(), budget = new HostResearchBudget(f.root, f.policy, true);
    const cancel = new AbortController();
    let release!: () => void;
    const request = budget.request("one", f.input, async input => {
      await new Promise<void>(resolve => { release = resolve; });
      expect(input.payload).toEqual({ query: "primary evidence", maxResults: 2 });
      return { results: ["late"] };
    }, cancel.signal);
    f.input.payload.query = "changed";
    await expect(budget.request("two", f.input, vi.fn())).rejects.toThrow("Overlapping");
    cancel.abort(); release();
    await expect(request).rejects.toThrow("refused or failed");
    budget.close();
    const reopened = new HostResearchBudget(f.root, f.policy);
    try { await expect(reopened.request("three", f.input, vi.fn())).rejects.toThrow("cancelled"); }
    finally { reopened.close(); }
    expect(fs.readFileSync(path.join(f.root, "001/result.json"), "utf8")).not.toContain("late");
  });

  it("expires searches and rejects oversized responses", async () => {
    const f = fixture(), budget = new HostResearchBudget(f.root, { ...f.policy, timeoutMs: 20 }, true);
    try {
      await expect(budget.request("one", f.input, async (_, signal) => {
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        return "late";
      })).rejects.toThrow();
    } finally { budget.close(); }
    const g = fixture(), bounded = new HostResearchBudget(g.root, g.policy, true);
    try { await expect(bounded.request("big", g.input, async () => "x".repeat(g.policy.bytes))).rejects.toThrow(); }
    finally { bounded.close(); }
  });

  it("checks durable cancellation before delivery, without waiting for its poll", async () => {
    const f = fixture(), budget = new HostResearchBudget(f.root, f.policy, true);
    const other = new HostResearchBudget(f.root, f.policy);
    try {
      await expect(budget.request("one", f.input, async () => {
        other.cancel();
        return { results: ["must not be delivered"] };
      })).rejects.toThrow("refused or failed");
      expect(JSON.parse(fs.readFileSync(path.join(f.root, "001/result.json"), "utf8"))).toEqual({ status: "cancelled" });
    } finally { other.close(); budget.close(); }
  });

  it("loads only host configuration and pins HTTP destinations without redirects", async () => {
    const f = fixture();
    expect(hostResearchConfigFile(f.root)).toBe(path.join(f.root, "kagi.json"));
    fs.writeFileSync(path.join(f.root, "kagi.json"), JSON.stringify({ apiKey: "dummy-key" }), { mode: 0o600 });
    expect(() => assertHostResearchConfigured(f.root)).not.toThrow();
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      data: [{ title: "Primary", url: "https://example.org", snippet: "Evidence" }],
    })));
    expect(await createHostResearch(f.root).search({ query: "q", maxResults: 1 }, new AbortController().signal))
      .toEqual({ results: [{ title: "Primary", url: "https://example.org", snippet: "Evidence" }] });
    expect(fetch).toHaveBeenCalledWith("https://kagi.com/api/v1/search", expect.objectContaining({
      redirect: "error", headers: expect.objectContaining({ authorization: "Bearer dummy-key" }),
    }));
    for (const baseUrl of ["https://evil.invalid/api/v1", "http://kagi.com/api/v1", "http://secret@localhost/api/v1"]) {
      expect(() => new KagiWebMediator({ apiKey: "dummy", baseUrl })).toThrow("Unsafe");
    }
    fs.chmodSync(path.join(f.root, "kagi.json"), 0o644);
    expect(() => createHostResearch(f.root)).toThrow("Unsafe");
  });

  it("does not echo credential contents when the shared config is malformed", () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.root, "kagi.json"), '{"apiKey":"SECRET-do-not-log",', { mode: 0o600 });
    expect(() => createHostResearch(f.root)).toThrow("Invalid host research configuration");
    try { assertHostResearchConfigured(f.root); }
    catch (error) {
      expect((error as Error).message).toContain(path.join(f.root, "kagi.json"));
      expect((error as Error).message).not.toContain("SECRET-do-not-log");
      return;
    }
    throw new Error("Malformed shared config must refuse before launch");
  });
});
