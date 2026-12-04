import assert from "node:assert/strict";
import test from "node:test";
import {
  createToolProfilePolicy,
  resolveModelToolFamily,
  toolsForProfile,
} from "../src/policy.ts";

const GLOBAL_POLICY_STATE_KEY = "__piRichToolsToolProfilePolicyState";

function resetPolicyState() {
  delete globalThis[GLOBAL_POLICY_STATE_KEY];
}

function fakePi(initialTools) {
  let activeTools = [...initialTools];
  return {
    get activeTools() {
      return activeTools;
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(tools) {
      activeTools = [...tools];
    },
  };
}

const openaiCtx = { model: { id: "gpt-5.2", input: ["text", "image"] } };
const normalCtx = { model: { id: "claude-sonnet-4-5", input: ["text", "image"] } };
const textOnlyCtx = { model: { provider: "zai", id: "glm-5", input: ["text"] } };

test("cold resume and repeated turns preserve only the saved profile capabilities", () => {
  for (const [ctx, saved] of [
    [normalCtx, ["bash", "view_image"]],
    [textOnlyCtx, ["bash", "analyze_image"]],
    [openaiCtx, ["bash", "view_image", "apply_patch"]],
    [openaiCtx, ["bash", "apply_patch"]],
    [openaiCtx, ["bash"]],
  ]) {
    resetPolicyState();
    const pi = fakePi(saved);
    const policy = createToolProfilePolicy(pi);
    policy.captureBaseline("resume");
    policy.apply(ctx);
    policy.apply(ctx);
    assert.deepEqual(pi.activeTools, saved);
  }
});

test("saved editors do not override a removed patch tool or a new native tool selection", () => {
  for (const [live, expected] of [
    [["bash"], ["bash"]],
    [["bash", "edit"], ["bash", "edit"]],
    [["bash", "apply_patch", "write"], ["bash", "write"]],
  ]) {
    resetPolicyState();
    const pi = fakePi(live);
    const policy = createToolProfilePolicy(pi);
    policy.captureBaseline("resume", ["edit", "write"]);
    policy.apply(openaiCtx);
    policy.apply(normalCtx);
    assert.deepEqual(pi.activeTools, expected);
  }
});

test("openai profile restores pre-profile baseline after extension reload", () => {
  resetPolicyState();

  const beforeReloadPi = fakePi(["read", "edit", "write", "bash"]);
  const beforeReloadPolicy = createToolProfilePolicy(beforeReloadPi);
  beforeReloadPolicy.captureBaseline("startup");
  beforeReloadPolicy.apply(openaiCtx);

  assert.deepEqual(beforeReloadPi.activeTools, ["bash", "view_image", "apply_patch"]);

  const afterReloadPi = fakePi(beforeReloadPi.activeTools);
  const afterReloadPolicy = createToolProfilePolicy(afterReloadPi);
  afterReloadPolicy.captureBaseline("reload");
  afterReloadPolicy.apply(normalCtx);

  assert.deepEqual(afterReloadPi.activeTools, ["edit", "write", "bash", "view_image"]);
});

test("openai profile captures a fresh baseline when active tools are not the previous profile shape", () => {
  resetPolicyState();

  const firstPi = fakePi(["read", "edit", "write", "bash"]);
  const firstPolicy = createToolProfilePolicy(firstPi);
  firstPolicy.captureBaseline("startup");
  firstPolicy.apply(openaiCtx);

  const nextPi = fakePi(["read", "grep", "edit"]);
  const nextPolicy = createToolProfilePolicy(nextPi);
  nextPolicy.captureBaseline("reload");
  nextPolicy.apply(openaiCtx);

  assert.deepEqual(nextPi.activeTools, ["view_image", "apply_patch"]);
});

test("openai profile preserves tools activated after baseline capture", () => {
  resetPolicyState();

  const pi = fakePi(["read", "edit", "write", "bash"]);
  const policy = createToolProfilePolicy(pi);
  policy.captureBaseline("startup");
  policy.apply(openaiCtx);

  pi.setActiveTools([...pi.getActiveTools(), "workflow_draft", "workflow"]);
  policy.apply(openaiCtx);

  assert.deepEqual(pi.activeTools, [
    "bash",
    "workflow_draft",
    "workflow",
    "view_image",
    "apply_patch",
  ]);

  policy.apply(normalCtx);
  assert.deepEqual(pi.activeTools, [
    "edit",
    "write",
    "bash",
    "workflow_draft",
    "workflow",
    "view_image",
  ]);
});

test("openai profile preserves existing capability after a hidden tool is activated additively", () => {
  resetPolicyState();

  const pi = fakePi(["read", "edit", "write", "bash"]);
  const policy = createToolProfilePolicy(pi);
  policy.captureBaseline("startup");
  policy.apply(openaiCtx);

  pi.setActiveTools([...pi.getActiveTools(), "read"]);
  policy.apply(openaiCtx);

  assert.deepEqual(pi.activeTools, ["bash", "view_image", "apply_patch"]);
  policy.apply(normalCtx);
  assert.deepEqual(pi.activeTools, ["edit", "write", "bash", "view_image"]);
});

test("openai profile preserves late tool activation across extension reload", () => {
  resetPolicyState();

  const beforeReloadPi = fakePi(["read", "edit", "write", "bash"]);
  const beforeReloadPolicy = createToolProfilePolicy(beforeReloadPi);
  beforeReloadPolicy.captureBaseline("startup");
  beforeReloadPolicy.apply(openaiCtx);
  beforeReloadPi.setActiveTools([...beforeReloadPi.getActiveTools(), "workflow"]);

  const afterReloadPi = fakePi(beforeReloadPi.activeTools);
  const afterReloadPolicy = createToolProfilePolicy(afterReloadPi);
  afterReloadPolicy.captureBaseline("reload");
  afterReloadPolicy.apply(normalCtx);

  assert.deepEqual(afterReloadPi.activeTools, ["edit", "write", "bash", "workflow", "view_image"]);
});

test("openai profile preserves existing capability when a hidden tool is activated before reload", () => {
  resetPolicyState();

  const beforeReloadPi = fakePi(["read", "edit", "write", "bash"]);
  const beforeReloadPolicy = createToolProfilePolicy(beforeReloadPi);
  beforeReloadPolicy.captureBaseline("startup");
  beforeReloadPolicy.apply(openaiCtx);
  beforeReloadPi.setActiveTools([...beforeReloadPi.getActiveTools(), "read"]);

  const afterReloadPi = fakePi(beforeReloadPi.activeTools);
  const afterReloadPolicy = createToolProfilePolicy(afterReloadPi);
  afterReloadPolicy.captureBaseline("reload");
  afterReloadPolicy.apply(openaiCtx);

  assert.deepEqual(afterReloadPi.activeTools, ["bash", "view_image", "apply_patch"]);
  afterReloadPolicy.apply(normalCtx);
  assert.deepEqual(afterReloadPi.activeTools, ["edit", "write", "bash", "view_image"]);
});

test("openai profile does not restore mutation capability removed before reapply", () => {
  resetPolicyState();

  const pi = fakePi(["read", "edit", "write", "bash"]);
  const policy = createToolProfilePolicy(pi);
  policy.captureBaseline("startup");
  policy.apply(openaiCtx);

  pi.setActiveTools(["bash"]);
  policy.apply(openaiCtx);

  assert.deepEqual(pi.activeTools, ["bash"]);
  policy.apply(normalCtx);
  assert.deepEqual(pi.activeTools, ["bash"]);
});

test("switching away from openai does not restore removed mutation capability", () => {
  resetPolicyState();

  const pi = fakePi(["read", "edit", "write", "bash"]);
  const policy = createToolProfilePolicy(pi);
  policy.captureBaseline("startup");
  policy.apply(openaiCtx);

  pi.setActiveTools(["bash"]);
  policy.apply(normalCtx);

  assert.deepEqual(pi.activeTools, ["bash"]);
});

test("read-only session does not inherit the previous session's mutation capability", () => {
  resetPolicyState();

  const previousPi = fakePi(["read", "edit", "write", "bash"]);
  const previousPolicy = createToolProfilePolicy(previousPi);
  previousPolicy.captureBaseline("startup");
  previousPolicy.apply(openaiCtx);

  const nextPi = fakePi(["bash"]);
  const nextPolicy = createToolProfilePolicy(nextPi);
  nextPolicy.captureBaseline("new");
  nextPolicy.apply(openaiCtx);

  assert.deepEqual(nextPi.activeTools, ["bash"]);
  nextPolicy.apply(normalCtx);
  assert.deepEqual(nextPi.activeTools, ["bash"]);
});

test("read-only profile survives extension reload without stale mutation capability", () => {
  resetPolicyState();

  const beforeReloadPi = fakePi(["read", "edit", "write", "bash"]);
  const beforeReloadPolicy = createToolProfilePolicy(beforeReloadPi);
  beforeReloadPolicy.captureBaseline("startup");
  beforeReloadPolicy.apply(openaiCtx);
  beforeReloadPi.setActiveTools(["bash"]);

  const afterReloadPi = fakePi(beforeReloadPi.activeTools);
  const afterReloadPolicy = createToolProfilePolicy(afterReloadPi);
  afterReloadPolicy.captureBaseline("reload");
  afterReloadPolicy.apply(openaiCtx);

  assert.deepEqual(afterReloadPi.activeTools, ["bash"]);
  afterReloadPolicy.apply(normalCtx);
  assert.deepEqual(afterReloadPi.activeTools, ["bash"]);
});

test("non-openai profiles replace read but keep native edit tools", () => {
  resetPolicyState();

  const pi = fakePi(["read", "apply_patch", "view_image", "edit"]);
  const policy = createToolProfilePolicy(pi);
  policy.captureBaseline("startup");
  policy.apply(normalCtx);

  assert.deepEqual(pi.activeTools, ["edit", "view_image"]);
});

test("openai profile drops file convenience tools and keeps non-core helpers", () => {
  assert.deepEqual(
    toolsForProfile("openai", ["read", "grep", "find", "ls", "edit", "write", "bash", "lsp"]),
    ["bash", "lsp", "view_image", "apply_patch"],
  );
});

test("openai profile does not grant apply_patch for read-only baselines", () => {
  assert.deepEqual(toolsForProfile("openai", ["read", "grep", "bash"]), ["bash", "view_image"]);
});

test("openai profile does not grant view_image when baseline cannot read files", () => {
  assert.deepEqual(toolsForProfile("openai", ["bash"]), ["bash"]);
});

test("model family detection covers openai, anthropic, google, mistral, and unknown", () => {
  assert.equal(resolveModelToolFamily({ provider: "openai", id: "gpt-4.1" }), "openai");
  assert.equal(resolveModelToolFamily({ provider: "anthropic", id: "claude-sonnet-4-5" }), "anthropic");
  assert.equal(resolveModelToolFamily({ provider: "google", id: "gemini-3-pro-preview" }), "google");
  assert.equal(resolveModelToolFamily({ provider: "mistral", api: "mistral-conversations", id: "codestral-latest" }), "mistral");
  assert.equal(resolveModelToolFamily({ provider: "local-openai-compatible", id: "llama-4" }), "anthropic");
});

test("openai model identity wins over generic OpenAI-compatible transport", () => {
  for (const id of [
    "openai/gpt-4.1",
    "gpt-5.2",
    "gpt-6",
    "openai/gpt-6",
    "gpt-6-codex",
    "openai/o4-mini",
    "o3-mini",
    "openai/gpt-4o-mini",
  ]) {
    assert.equal(resolveModelToolFamily({ api: "openai-responses", provider: "openrouter", id }), "openai", id);
  }

  assert.equal(resolveModelToolFamily({ api: "openai-responses", provider: "openrouter", id: "meta/llama-4" }), "anthropic");
});

test("gpt-6 receives the Codex-style tools including apply_patch", () => {
  resetPolicyState();

  const pi = fakePi(["read", "grep", "find", "ls", "edit", "write", "bash", "lsp"]);
  const policy = createToolProfilePolicy(pi);
  policy.captureBaseline("startup");
  policy.apply({ model: { provider: "openrouter", id: "gpt-6", input: ["text", "image"] } });

  assert.deepEqual(pi.activeTools, ["bash", "lsp", "view_image", "apply_patch"]);
});

test("model identity wins over OpenAI-compatible transport", () => {
  assert.equal(resolveModelToolFamily({ api: "openai-responses", provider: "openrouter", id: "anthropic/claude-sonnet-4.5" }), "anthropic");
  assert.equal(resolveModelToolFamily({ api: "openai-responses", provider: "openrouter", id: "google/gemini-3-pro" }), "google");
  assert.equal(resolveModelToolFamily({ api: "openai-responses", provider: "openrouter", id: "mistral/codestral-latest" }), "mistral");
});

test("all families hide read and select exactly one image tool by capability", () => {
  for (const profile of ["openai", "anthropic", "google", "mistral"]) {
    for (const vision of [true, false]) {
      const tools = toolsForProfile(profile, ["read", "edit", "write", "grep", "find", "ls", "bash"], vision);
      assert.ok(!tools.includes("read"));
      assert.equal(tools.includes("view_image"), vision);
      assert.equal(tools.includes("analyze_image"), !vision);
      for (const native of ["edit", "write", "grep", "find", "ls"]) {
        assert.equal(tools.includes(native), profile !== "openai");
      }
      assert.deepEqual(toolsForProfile(profile, ["bash"], vision), ["bash"]);
    }
  }
});

test("switching family and vision capability preserves tools across reload and reapply", () => {
  resetPolicyState();
  const pi = fakePi(["read", "edit", "write", "bash", "view_image", "analyze_image"]);
  let policy = createToolProfilePolicy(pi);
  policy.captureBaseline("startup");

  for (const ctx of [textOnlyCtx, normalCtx, openaiCtx, textOnlyCtx]) {
    policy.apply(ctx);
    const expected = ctx === openaiCtx
      ? ["bash", "view_image", "apply_patch"]
      : ["edit", "write", "bash", ctx === textOnlyCtx ? "analyze_image" : "view_image"];
    assert.deepEqual(pi.activeTools, expected);
    policy = createToolProfilePolicy(pi);
    policy.captureBaseline("reload");
    policy.apply(ctx);
    policy.apply(ctx);
    assert.deepEqual(pi.activeTools, expected);
  }
});

test("removing image capability survives model switches and reloads", () => {
  for (const initial of [normalCtx, textOnlyCtx, openaiCtx]) {
    resetPolicyState();
    const pi = fakePi(["read", "bash"]);
    let policy = createToolProfilePolicy(pi);
    policy.captureBaseline("startup");
    policy.apply(initial);
    pi.setActiveTools(["bash", "workflow"]);
    policy = createToolProfilePolicy(pi);
    policy.captureBaseline("reload");
    for (const ctx of [normalCtx, textOnlyCtx, openaiCtx]) {
      policy.apply(ctx);
      assert.deepEqual(pi.activeTools, ["bash", "workflow"]);
    }
  }
});

test("text-only and unknown models never receive direct vision, even with GPT identity", () => {
  for (const model of [
    { id: "gpt-oss", input: ["text"] },
    { id: "unknown", input: ["text"] },
    { id: "unknown" },
    undefined,
  ]) {
    resetPolicyState();
    const pi = fakePi(["read", "bash"]);
    const policy = createToolProfilePolicy(pi);
    policy.captureBaseline("startup");
    policy.apply({ model });
    assert.deepEqual(pi.activeTools, ["bash", "analyze_image"]);
  }
});

test("non-openai profile reconciles late activation and replacement baselines", () => {
  resetPolicyState();
  const pi = fakePi(["read", "edit", "bash"]);
  const policy = createToolProfilePolicy(pi);
  policy.captureBaseline("startup");
  policy.apply(textOnlyCtx);
  pi.setActiveTools([...pi.activeTools, "read", "workflow"]);
  policy.apply(textOnlyCtx);
  assert.deepEqual(pi.activeTools, ["edit", "bash", "workflow", "analyze_image"]);
  pi.setActiveTools(["read", "bash"]);
  policy.apply(normalCtx);
  assert.deepEqual(pi.activeTools, ["bash", "view_image"]);
});
