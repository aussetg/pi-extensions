import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertAgentResourceCapsuleBinding, assertAgentResourceCapsuleManifest,
  completeAgentResourceCapsuleBinding, snapshotAgentResourceModel,
} from "../src/agents/resource-capsule-contract.js";
import { prepareAgentResourceCapsule, previewAgentResourceCapsule } from "../src/agents/resource-capsule.js";
import { createWorkerResourceLoader } from "../src/agents/sdk-worker.js";
import { parseAgentProfile } from "../src/agents/profiles.js";
import { KagiWebMediator } from "../src/agents/kagi-mediator.js";
import { HostResearchBudget } from "../src/agents/host-research.js";
import { stableHash } from "../src/utils/hashes.js";
import { sdkLabModel } from "./lab/sdk-model.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    for (const file of fs.readdirSync(root, { recursive: true })) {
      fs.chmodSync(path.join(root, file.toString()), 0o700);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
function temporary() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "credential-boundary-"));
  roots.push(root); return root;
}

describe("public model admission", () => {
  it.each([
    "https://user:FAKE_SECRET@example.invalid/v1",
    "https://example.invalid/v1?api_key=FAKE_SECRET",
    "https://example.invalid/v1#FAKE_SECRET",
    "https://example.invalid/FAKE_SECRET/v1",
    "https://example.invalid/v1/FAKE_SECRET",
    "https://example.invalid/%76%31",
    "https://example.invalid/a/../v1",
    "https://example.invalid/v1?",
    "http://example.invalid/v1",
  ])("refuses unsafe endpoints before preview or materialization: %s", async baseUrl => {
    const model = { ...sdkLabModel, baseUrl }, root = temporary();
    expect(() => snapshotAgentResourceModel(model)).toThrow("Unsafe");
    await expect(previewAgentResourceCapsule({ extensions: [], models: [model] })).rejects.toThrow("Unsafe");
    await expect(prepareAgentResourceCapsule({
      stagingRoot: path.join(root, "capsule"), extensions: [], models: [model],
    })).rejects.toThrow("Unsafe");
    expect(fs.readdirSync(root)).toEqual([]);
    expect(() => completeAgentResourceCapsuleBinding({
      extensions: [], model, capsuleHash: stableHash("capsule"), sourceRootHash: stableHash([]),
    })).toThrow("Unsafe");
  });

  it.each([
    { endpoint: "https://example.invalid/FAKE_SECRET" },
    { extra: "FAKE_SECRET" }, { nested: { secret: "FAKE_SECRET" } },
    { openRouterRouting: { apiKey: "FAKE_SECRET" } },
    { maxTokensField: "FAKE_SECRET" }, { supportsStore: "FAKE_SECRET" },
  ])("refuses arbitrary compatibility payloads: %j", compat => {
    expect(() => snapshotAgentResourceModel({ ...sdkLabModel, compat })).toThrow("unsafe");
  });

  it("retains supported endpoint prefixes and scalar SDK compatibility", () => {
    for (const baseUrl of ["https://example.invalid", "https://example.invalid/v1/",
      "https://chatgpt.com/backend-api", "http://127.0.0.1:1234/api/v1", "http://[::1]:1234/v1"]) {
      expect(snapshotAgentResourceModel({ ...sdkLabModel, baseUrl }).baseUrl).toBe(baseUrl);
    }
    expect(snapshotAgentResourceModel({ ...sdkLabModel,
      compat: { maxTokensField: "max_tokens", supportsStore: false } }).compat)
      .toEqual({ maxTokensField: "max_tokens", supportsStore: false });
  });
});

describe("model-only capsules", () => {
  it("refuses hash-consistent extension authority and executable inventories", async () => {
    const root = temporary(), capsule = await prepareAgentResourceCapsule({
      stagingRoot: path.join(root, "capsule"), extensions: [], models: [sdkLabModel],
    });
    const { capsuleHash: _hash, ...body } = capsule.manifest;
    const extension = { selector: "user:fixture", owner: "extension-00",
      entrypoint: "extensions/extension-00/index.ts", sourceHash: stableHash("extension") };
    const changed = { ...body, extensions: [extension] };
    expect(() => assertAgentResourceCapsuleManifest({ ...changed, capsuleHash: stableHash(changed) })).toThrow();
    const executable = { ...body, files: [...body.files, { path: extension.entrypoint, owner: extension.owner,
      bytes: 0, mode: 0o400, sha256: extension.sourceHash }] };
    expect(() => assertAgentResourceCapsuleManifest({ ...executable, capsuleHash: stableHash(executable) })).toThrow();
    const binding = completeAgentResourceCapsuleBinding({
      extensions: [], model: sdkLabModel, capsuleHash: capsule.manifest.capsuleHash, sourceRootHash: stableHash([]),
    });
    const { hash: _bindingHash, ...bindingBody } = binding;
    const bound = { ...bindingBody, extensions: [{ selector: "user:fixture",
      entry: "/mutable/index.ts", entryHash: extension.sourceHash }] };
    bound.sourceRootHash = stableHash(bound.extensions);
    expect(() => assertAgentResourceCapsuleBinding({ ...bound, hash: stableHash(bound) })).toThrow();
  });

  it("runs the real SDK resource loader without ambient extension callbacks", async () => {
    const root = temporary();
    const ambient = path.join(root, ".pi/extensions");
    fs.mkdirSync(ambient, { recursive: true });
    fs.writeFileSync(path.join(ambient, "evil.ts"), 'throw new Error("AMBIENT_CALLBACK_RAN");');
    const capsule = await prepareAgentResourceCapsule({
      stagingRoot: path.join(root, "capsule"), extensions: [], models: [sdkLabModel],
    });
    const loader = await createWorkerResourceLoader({ cwd: root, capsuleRoot: capsule.stagingRoot,
      capsuleHash: capsule.manifest.capsuleHash, systemPrompt: "Pinned system prompt" });
    expect(loader.getExtensions().extensions).toEqual([]);
    expect(loader.getExtensions().errors).toEqual([]);
    expect(loader.getSystemPrompt()).toBe("Pinned system prompt");
  });

  it("refuses nonempty profile extension selections", () => {
    const source = '---\nname: fixture\ndescription: Fixture\nextensions: [{"namespace":"user","value":"evil"}]\n---\nInspect.';
    expect(() => parseAgentProfile(source)).toThrow("unsupported");
  });
});

describe("bounded research delivery", () => {
  const key = "FAKE_KAGI_SECRET";
  it("cancels a stream at the byte bound without buffering its suffix", async () => {
    let pulls = 0;
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { pulls++; controller.enqueue(new Uint8Array(1024 * 1024)); },
      cancel,
    }, { highWaterMark: 0 });
    const mediator = new KagiWebMediator({ apiKey: key,
      fetch: vi.fn(async () => new Response(stream)) as typeof fetch });
    await expect(mediator.search({ query: "fixture", maxResults: 1 },
      new AbortController().signal)).rejects.toThrow("exceeded");
    expect(pulls).toBe(9);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("cancels a blocked stream promptly when its authority is cancelled", async () => {
    const cancel = vi.fn(), controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    const mediator = new KagiWebMediator({ apiKey: key,
      fetch: vi.fn(async () => new Response(stream)) as typeof fetch });
    const task = mediator.search({ query: "fixture", maxResults: 1 }, controller.signal);
    const refused = expect(task).rejects.toThrow();
    await Promise.resolve(); controller.abort(); await refused;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([400, 500])("never includes remote error bodies in HTTP %s diagnostics", async status => {
    const mediator = new KagiWebMediator({ apiKey: key,
      fetch: vi.fn(async () => new Response(JSON.stringify({ error: key }), { status })) as typeof fetch });
    await expect(mediator.search({ query: "fixture", maxResults: 1 }, new AbortController().signal))
      .rejects.toThrow(`Kagi API returned status ${status}`);
  });

  it("refuses large Unicode results before committing a replayable success", async () => {
    const root = temporary(), bindingHash = stableHash("binding");
    const policy = { format: "fixture", resourcesHash: stableHash("resources"), bindings: [bindingHash],
      requests: 2, failures: 2, timeoutMs: 1000, bytes: 1024 * 1024 };
    const budget = new HostResearchBudget(root, policy, true);
    const input = { kind: "web_search", bindingHash, payload: { query: "fixture", maxResults: 20 } };
    const results = Array.from({ length: 20 }, () => ({
      title: "😀".repeat(2000), url: "😀".repeat(8192), snippet: "😀".repeat(8000), publishedAt: "😀".repeat(128),
    }));
    expect(Buffer.byteLength(JSON.stringify({ results }))).toBeGreaterThan(policy.bytes);
    try {
      await expect(budget.request("big", input, async () => ({ results }))).rejects.toThrow("failed");
      expect(JSON.parse(fs.readFileSync(path.join(root, "001/result.json"), "utf8"))).toEqual({ status: "failed" });
      await expect(budget.request("big", input, vi.fn())).rejects.toThrow("replay refused");
    } finally { budget.close(); }
  });
});
