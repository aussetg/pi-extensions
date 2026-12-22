import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerImageVision } from "../src/image-vision.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const model = { provider: "zai", id: "glm-5.3-flash", input: ["text", "image"], maxTokens: 131072 };
const theme = { fg: (_color, text) => text, bold: (text) => text };

function registered() {
  const tools = [];
  const hooks = new Map();
  registerImageVision({
    registerTool(tool) { tools.push(tool); },
    on(name, handler) { hooks.set(name, handler); },
  });
  assert.equal(tools.length, 1);
  return { tool: tools[0], hooks };
}

async function fixture(t, config) {
  const root = await mkdtemp(join(tmpdir(), "pi-image-vision-test-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, "image.png"), Buffer.from(PNG, "base64"));
  if (config) await writeFile(join(root, "vision-config.json"), JSON.stringify(config));
  const calls = [];
  const ctx = {
    cwd: root,
    modelRegistry: {
      find(provider, id) {
        calls.push({ provider, id });
        return provider === model.provider && id === model.id ? model : undefined;
      },
      async complete(selected, context, options) {
        calls.push({ selected, context, options });
        return {
          stopReason: "stop",
          usage: USAGE,
          content: [
            { type: "thinking", thinking: "private reasoning" },
            { type: "text", text: "Image analysis." },
          ],
        };
      },
    },
  };
  return { ...registered(), ctx, calls };
}

const params = { path: "image.png", prompt: "What is in the image?" };
const USAGE = { input: 1200, output: 40, cost: { total: 0.0004 } };

test("analyze_image requires a prompt and leaves activation to the tool policy", () => {
  const { tool, hooks } = registered();
  assert.equal(tool.name, "analyze_image");
  assert.deepEqual(tool.parameters.required, ["path", "prompt"]);
  assert.equal(tool.parameters.properties.prompt.minLength, 1);
  assert.match(tool.description, /cannot see the image directly/);
  // Errors are reported through the result's isError; no tool_result hook.
  assert.deepEqual([...hooks.keys()], []);
});

test("image analysis defaults to zai/glm-5.3-flash through the session registry", async (t) => {
  const { tool, ctx, calls } = await fixture(t);
  const signal = new AbortController().signal;
  const result = await tool.execute("test", params, signal, undefined, ctx);
  assert.deepEqual(calls[0], { provider: "zai", id: "glm-5.3-flash" });
  assert.equal(calls.length, 2);
  assert.strictEqual(calls[1].selected, model);
  assert.strictEqual(calls[1].options.signal, signal);
  assert.equal(calls[1].options.maxTokens, model.maxTokens, "Z.ai image requests must include an output limit");
  assert.deepEqual(calls[1].context.messages[0].content, [
    { type: "text", text: params.prompt },
    { type: "image", data: PNG, mimeType: "image/png" },
  ]);
  assert.deepEqual(result.content, [{ type: "text", text: "Image analysis." }]);
  assert.equal(result.details.visionProvider, "zai");
  assert.equal(result.details.visionModel, "glm-5.3-flash");
  assert.equal(result.details.resized, false);
  assert.strictEqual(result.usage, USAGE, "the vision call counts toward the session cost");
});

test("explicit provider/model and image hints are honored", async (t) => {
  const config = { provider: "custom", model: "vision", apiDetail: "low", imagePreset: "preserve" };
  const { tool, ctx, calls } = await fixture(t, config);
  const selected = { provider: config.provider, id: config.model, input: ["image", "text"] };
  ctx.modelRegistry.find = (provider, id) => {
    assert.equal(provider, config.provider);
    assert.equal(id, config.model);
    return selected;
  };
  const result = await tool.execute("test", params, undefined, undefined, ctx);
  assert.strictEqual(calls[0].selected, selected);
  assert.equal(calls[0].context.messages[0].content[1].detail, "low");
  assert.equal(result.details.imagePreset, "preserve");
});

test("an unavailable configured model fails without selecting another provider", async (t) => {
  const { tool, ctx, calls } = await fixture(t, { provider: "missing", model: "vision" });
  const result = await tool.execute("test", params, undefined, undefined, ctx);
  assert.equal(calls.length, 1);
  assert.equal(result.isError, true);
  assert.equal(result.usage, undefined);
  assert.match(result.content[0].text, /missing\/vision not found/);
});

test("a text-only delegate is rejected before inference", async (t) => {
  const { tool, ctx, calls } = await fixture(t);
  ctx.modelRegistry.find = () => ({ ...model, input: ["text"] });
  const result = await tool.execute("test", params, undefined, undefined, ctx);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /does not support images/);
  assert.equal(calls.length, 0);
});

test("missing files and local payload limits fail before inference", async (t) => {
  const { tool, ctx, calls } = await fixture(t, { maxRawBytes: 1 });
  const missing = await tool.execute("test", { ...params, path: "missing.png" }, undefined, undefined, ctx);
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Image file not found/);
  const oversized = await tool.execute("test", params, undefined, undefined, ctx);
  assert.equal(oversized.isError, true);
  assert.match(oversized.content[0].text, /too large to read locally/);
  assert.equal(calls.length, 2); // Model lookup only, no inference.
});

test("provider errors, thrown authentication errors and cancellation are tool errors", async (t) => {
  const { tool, ctx } = await fixture(t);
  for (const [complete, expected, usage] of [
    [async () => ({ stopReason: "error", errorMessage: "429 overloaded", usage: USAGE }), /429 overloaded/, USAGE],
    [async () => { throw new Error("No credentials"); }, /No credentials/, undefined],
    [async () => ({ stopReason: "aborted", usage: USAGE }), /cancelled/, USAGE],
  ]) {
    ctx.modelRegistry.complete = complete;
    const result = await tool.execute("test", params, undefined, undefined, ctx);
    assert.equal(result.isError, true);
    assert.equal(result.details.ok, false);
    assert.match(result.content[0].text, expected);
    assert.strictEqual(result.usage, usage, "a failed call that reached the provider keeps its usage");
  }
});

test("analysis call rendering tolerates incomplete streamed arguments", () => {
  const { tool } = registered();
  assert.match(tool.renderCall({}, theme).render(80).join("\n"), /analyze_image/);
  assert.match(tool.renderCall(params, theme).render(80).join("\n"), /What is in the image/);
});
