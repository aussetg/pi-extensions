import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  agentResourceCapsuleId,
  assertAgentResourceCapsuleManifest,
  bindAgentExtensionSources,
  encodeAgentExtensionSelector,
  prepareAgentResourceCapsule,
  snapshotAgentResourceModel,
  resolveAgentExtensionSelectors,
  previewAgentResourceCapsule,
  verifyAgentResourceCapsule,
} from "../src/agents/resource-capsule.js";
import {
  agentCapsulePiVersion,
  agentCapsuleVirtualModulesHash,
} from "../src/agents/resource-capsule-policy.js";
import { canonicalJsonValue } from "../src/definition/canonical-json.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(async root => {
    await fs.promises.chmod(path.join(root, "capsule"), 0o700)
      .catch(() => undefined);
    for (const entry of await fs.promises.readdir(root, {
      recursive: true,
    }).catch(() => [])) {
      await fs.promises.chmod(path.join(root, entry), 0o700)
        .catch(() => undefined);
    }
    await fs.promises.rm(root, { recursive: true, force: true });
  }));
});

describe("agent resource capsule", () => {
  test("uses the pinned static release policy", async () => {
    const piPackage = JSON.parse(await fs.promises.readFile(
      new URL(
        "../node_modules/@earendil-works/pi-coding-agent/package.json",
        import.meta.url,
      ),
      "utf8",
    )) as { version?: unknown };
    expect(agentCapsulePiVersion()).toBe(piPackage.version);
    expect(agentCapsuleVirtualModulesHash())
      .toMatch(/^sha256:[a-f0-9]{64}$/u);
  });

  test("materializes one deterministic credential-blind capsule", async () => {
    const first = await fixture();
    const second = await fixture();
    expect(first.manifest.capsuleHash).toBe(second.manifest.capsuleHash);
    expect(first.manifest.extensions).toHaveLength(0);
    expect(first.manifest.models).toEqual([model()]);
    expect(first.manifest.files.map(file => file.path)).toEqual(["models.json"]);
    expect(agentResourceCapsuleId(first.manifest.capsuleHash))
      .toMatch(/^capsule_[a-f0-9]{32}$/u);
    await expect(verifyAgentResourceCapsule(
      first.root,
      first.manifest.capsuleHash,
    )).resolves.toEqual(first.manifest);
    expect(assertAgentResourceCapsuleManifest(canonicalJsonValue(
      first.manifest,
      {
        maxBytes: 1024 * 1024,
        maxDepth: 48,
        maxNodes: 50_000,
        maxStringScalars: 200_000,
      },
    ))).toEqual(first.manifest);
  });

  test("rejects symlinked extension content", async () => {
    const root = await temporary();
    const extension = path.join(root, "extension");
    await fs.promises.mkdir(extension);
    await fs.promises.writeFile(
      path.join(extension, "index.ts"),
      'import "./linked.ts"; export default () => {};\n',
    );
    await fs.promises.symlink(
      path.join(extension, "index.ts"),
      path.join(extension, "linked.ts"),
    );
    await expect(prepareAgentResourceCapsule({
      stagingRoot: path.join(root, "capsule"),
      extensions: [{
        selector: "user:fixture",
        entry: path.join(extension, "index.ts"),
      }],
      models: [model()],
    })).rejects.toThrow("Worker extensions are unsupported");
    expect(fs.existsSync(path.join(root, "capsule"))).toBe(false);
  });

  test("rejects non-literal module loading", async () => {
    const root = await temporary();
    const extension = path.join(root, "extension");
    await fs.promises.mkdir(extension);
    await fs.promises.writeFile(
      path.join(extension, "index.ts"),
      'const name = "./other.ts"; await import(name);\n',
    );
    await expect(prepareAgentResourceCapsule({
      stagingRoot: path.join(root, "capsule"),
      extensions: [{
        selector: "user:fixture",
        entry: path.join(extension, "index.ts"),
      }],
      models: [model()],
    })).rejects.toThrow("Worker extensions are unsupported");
  });

  test("detects capsule tampering", async () => {
    const fixtureValue = await fixture();
    const source = fixtureValue.manifest.files[0]!;
    await fs.promises.chmod(path.join(fixtureValue.root, source.path), 0o600);
    await fs.promises.writeFile(
      path.join(fixtureValue.root, source.path),
      "tampered\n",
    );
    await expect(verifyAgentResourceCapsule(
      fixtureValue.root,
      fixtureValue.manifest.capsuleHash,
    )).rejects.toThrow(/changed/u);
  });

  test("refuses extension sources before reading or binding them", async () => {
    const root = await temporary();
    const extension = path.join(root, "extension");
    const entry = path.join(extension, "index.ts");
    await fs.promises.mkdir(extension);
    await fs.promises.writeFile(entry, "export default () => {};\n");
    await expect(bindAgentExtensionSources([{
      selector: "user:fixture",
      entry,
    }])).rejects.toThrow("Worker extensions are unsupported");
    for (const namespace of ["user", "project", "package"] as const) {
      await expect(resolveAgentExtensionSelectors({
        cwd: "/must-not-read", agentDir: "/must-not-read", includeProject: true,
        selectors: [{ namespace, value: "fixture" }],
      })).rejects.toThrow("Worker extensions are unsupported");
    }
    await expect(previewAgentResourceCapsule({
      extensions: [{ selector: "user:fixture", entry }], models: [model()],
    })).rejects.toThrow("Worker extensions are unsupported");
  });

  test("validates explicit selectors", () => {
    expect(encodeAgentExtensionSelector({
      namespace: "user",
      value: "rich-tools",
    })).toBe("user:rich-tools");
    expect(() => encodeAgentExtensionSelector({
      namespace: "project",
      value: "../escape",
    })).toThrow(/path/u);
  });

  test("rejects credential-bearing model metadata", () => {
    expect(() => snapshotAgentResourceModel({
      ...model(),
      compat: { authorizationHeader: "Bearer secret" },
    })).toThrow(/unsafe/u);
    expect(() => snapshotAgentResourceModel({
      ...model(),
      compat: { endpoint: "${PRIVATE_ENDPOINT}" },
    })).toThrow(/unsafe/u);
    expect(() => snapshotAgentResourceModel({
      ...model(),
      compat: { accessToken: "secret" },
    })).toThrow(/unsafe/u);
  });

  test("accepts non-secret token-limit compatibility metadata", () => {
    expect(snapshotAgentResourceModel({
      ...model(),
      compat: { maxTokensField: "max_tokens" },
    }).compat).toEqual({ maxTokensField: "max_tokens" });
  });

  test.each([
    "supportsAdditionalTools", "supportsMidConvoSystemMessages", "supportsMidConvoToolAdditions",
    "supportsMidConvoToolChanges", "supportsMidConvoEffort", "supportsMaxOutputTokens",
    "supportsThinkingTokenBudget", "supportsTemperature", "forceAdaptiveThinking",
    "allowEmptySignature", "supportsStrictTools",
  ])("preserves the SDK's %s boolean without admitting arbitrary values", key => {
    for (const value of [false, true]) {
      expect(snapshotAgentResourceModel({ ...model(), compat: { [key]: value } }).compat)
        .toEqual({ [key]: value });
    }
    for (const value of ["true", 1, null, { token: "secret" }]) {
      expect(() => snapshotAgentResourceModel({ ...model(), compat: { [key]: value } }))
        .toThrow(/unsafe/u);
    }
  });

  test("keeps routing objects, arbitrary payloads and unknown settings out of capsules", () => {
    for (const compat of [
      { allowedFallbackModels: [] },
      { chatTemplateArgs: { token: "secret" } },
      { supportsUnknownSetting: true },
      { thinkingTokenBudgetField: "private-token" },
    ]) {
      expect(() => snapshotAgentResourceModel({ ...model(), compat })).toThrow(/unsafe/u);
    }
    for (const field of ["thinking_token_budget", "thinking_budget", "thinking_budget_tokens"]) {
      expect(snapshotAgentResourceModel({ ...model(), compat: { thinkingTokenBudgetField: field } }).compat)
        .toEqual({ thinkingTokenBudgetField: field });
    }
  });

  test("round-trips current Codex model compatibility through a sealed capsule", async () => {
    const root = await temporary();
    const current = {
      ...model(),
      compat: {
        supportsOpenAIGrammarTools: true, supportsAdditionalTools: true,
        supportsToolSearch: true, supportsMidConvoSystemMessages: true,
      },
    };
    const prepared = await prepareAgentResourceCapsule({
      stagingRoot: path.join(root, "capsule"), extensions: [], models: [current],
    });
    expect((await verifyAgentResourceCapsule(prepared.stagingRoot, prepared.manifest.capsuleHash)).models)
      .toEqual([current]);
  });
});

async function fixture() {
  const root = await temporary();
  const prepared = await prepareAgentResourceCapsule({
    stagingRoot: path.join(root, "capsule"),
    extensions: [],
    models: [model()],
  });
  return { root: prepared.stagingRoot, manifest: prepared.manifest };
}

function model() {
  return {
    provider: "openai-codex",
    id: "test-model",
    name: "Test model",
    api: "openai-codex-responses",
    baseUrl: "https://example.invalid",
    reasoning: true,
    input: ["text"] as Array<"text">,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: 8_192,
    maxTokens: 1_024,
  };
}

async function temporary(): Promise<string> {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-workflow-capsule-test-"),
  );
  roots.push(root);
  return root;
}
