import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cacheContents } from "./index-fixture.ts";

function testRuntime(auth, withCodemode = true) {
  const root = mkdtempSync(join(tmpdir(), "pi-perplexity-runtime-"));
  try {
    mkdirSync(join(root, "extensions"));
    symlinkSync(
      fileURLToPath(new URL("..", import.meta.url)),
      join(root, "extensions", "perplexity"),
      "dir",
    );
    writeFileSync(join(root, "settings.json"), JSON.stringify({
      extensions: ["-builtin:codemode"],
      defaultTools: ["-codemode"],
    }));
    mkdirSync(join(root, "cache", "classifiers"), { recursive: true });
    writeFileSync(join(root, "cache", "classifiers", "decision-index.json"),
      cacheContents(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()));
    const probe = join(root, "probe.ts");
    writeFileSync(probe, `
import assert from "node:assert/strict";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
export default function (pi) {
  const authenticated = ${JSON.stringify(auth !== "missing")};
  let perplexityCalls = 0;
  let jevCalls = 0;
  // No HTTP escapes the subprocess, including a mistakenly enabled index refresh.
  globalThis.fetch = async (url, init) => {
    perplexityCalls++;
    assert.equal(String(url), "https://api.perplexity.ai/v1/decisions");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer runtime-test-only");
    assert.equal(JSON.parse(init.body).questions.approved.type, "noul");
    return Response.json({
      model: JSON.parse(init.body).model,
      answers: { approved: { type: "noul", noul: 0.9 } },
      usage: { input_tokens: 100, output_tokens: 1 },
    });
  };
  pi.registerProvider("typesafe", {
    apiKey: "jev-runtime-test-only",
    models: [{
      type: "classifier", id: "jev-latest", name: "Jev",
      api: "typesafe-system-one", baseUrl: "https://unused.example",
      input: ["text"], contextWindow: 64000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
    classifiers: {
      "typesafe-system-one": {
        classify: async (model) => {
          jevCalls++;
          return {
            api: model.api, provider: model.provider, model: model.id,
            answers: { approved: { type: "bool", probability: 0.8 } },
            usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0,
              totalTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop", timestamp: Date.now(),
          };
        },
      },
    },
  });
  const faux = fauxProvider({ provider: "perplexity-test" });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { code: \`// @options: {"timeout_ms": 5000}
      const available = await models.getAvailableOfType("classifier", "perplexity");
      if (available.length !== ${auth === "missing" ? 0 : 2}) throw new Error("Wrong authenticated catalog");
      if (available.length && !available[0].default) throw new Error("Missing default marker");
      if (available.length && !available[0].capabilities.stale) throw new Error("Hidden cache staleness");
      if (available.length && available[0].capabilities.benchmark.text.full !== 62.75) throw new Error("Missing benchmark evidence");
      if (available.length && available[0].capabilities.benchmark.text.benchmarks["1"].raw !== 0.9717) throw new Error("Missing individual metric");
      if (available.length && available[0].capabilities.benchmark.vision.benchmarks["R-Bench-M"].private !== null) throw new Error("Invented private result");
      if (available.length && available[1].capabilities.benchmark !== null) throw new Error("Conflated model versions");
      const report = await models.getCapabilitiesOfType("classifier", "typesafe");
      if (!report.includes("jev-1.13.0") || report.includes("62.75")) throw new Error("Wrong provider report");
      if (!report.includes("| Tools & Automation | 73.71 |")) throw new Error("Missing category comparison");
      const chat = await models.getAvailableOfType("chat", "perplexity-test");
      if (chat.some(model => Object.hasOwn(model, "capabilities"))) throw new Error("Changed chat metadata");
      const input = {
        state: { text: "Looks good." },
        questions: {
          approved: {
            type: "bool", instructions: "Does the user approve?",
            criteria: { true: "Approval", false: "No approval" },
          },
        },
      };
      for (const result of [
        await models.classify(input),
        await models.classify(undefined, input),
      ]) {
        if (result.stopReason !== ${JSON.stringify(auth === "missing" ? "error" : "stop")}) throw new Error("Wrong default result: " + result.errorMessage);
        if (result.stopReason === "stop" && result.model !== "pplx-decider-v1.1-27b") throw new Error("Wrong default model");
      }
      if (available.length) {
        const explicit = await models.classify({ provider: "perplexity", id: "pplx-decider-v1-27b" }, input);
        if (explicit.model !== "pplx-decider-v1-27b" || explicit.stopReason !== "stop") throw new Error("Explicit choice changed");
      }
      const jev = await models.classify({ provider: "typesafe", id: "jev-latest" }, input);
      if (jev.provider !== "typesafe" || jev.answers.approved.probability !== 0.8) throw new Error("Explicit Jev changed");
      text("PERPLEXITY_CODEMODE_OK");
    \` }), { stopReason: "toolUse" }),
    (context) => {
      const output = context.messages.findLast(message => message.role === "toolResult");
      assert.ok(output);
      assert.ok(output.content.some(block => block.type === "text" && block.text.includes("PERPLEXITY_CODEMODE_OK")), JSON.stringify(output));
      assert.equal(perplexityCalls, authenticated ? 3 : 0);
      assert.equal(jevCalls, 1); // No fallback happened before the explicit Jev call.
      assert.equal(output.usage.input, authenticated ? 400 : 100);
      assert.ok(Math.abs(output.usage.cost.total - (authenticated ? 0.000006 : 0)) < 1e-12);
      return fauxAssistantMessage("PERPLEXITY_RUNTIME_OK");
    },
  ]);
  pi.registerProvider(faux.provider);
  pi.on("session_start", async (_event, ctx) => {
    try {
      assert.equal(ctx.modelRegistry.getModelsOfType("chat", "perplexity").length, 0);
      const models = ctx.modelRegistry.getModelsOfType("classifier", "perplexity");
      assert.equal(models.length, 2);
      const available = await ctx.modelRegistry.getAvailableOfType("classifier", "perplexity");
      assert.equal(available.length, authenticated ? 2 : 0);
      if (!${withCodemode}) {
        assert.ok(!pi.getAllTools().some(tool => tool.name === "codemode"));
        console.log("PERPLEXITY_RUNTIME_OK");
        process.exit(0);
      }
      assert.equal(pi.getAllTools().filter(tool => tool.name === "codemode").length, 1);
      const description = pi.getAllTools().find(tool => tool.name === "codemode").description;
      assert.ok(description.includes("models.classify(context)"));
      assert.ok(description.includes("models.getCapabilitiesOfType"));
    } catch (error) {
      console.error(error.stack ?? String(error));
      process.exit(1);
    }
  });
}`);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("PI_PATCH_BRIDGE_")),
    );
    delete env.PERPLEXITY_API_KEY;
    if (auth === "stored") {
      writeFileSync(join(root, "auth.json"), JSON.stringify({
        perplexity: { type: "api_key", key: "runtime-test-only" },
      }), { mode: 0o600 });
    } else if (auth === "environment") {
      env.PERPLEXITY_API_KEY = "runtime-test-only";
    }
    const result = spawnSync("/usr/bin/pi", [
      "--offline", "--no-session", "--no-mcp", "--no-skills",
      "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
      "-e", probe,
      "--provider", "perplexity-test", "--model", "faux-1",
      ...(withCodemode ? ["-e", fileURLToPath(new URL("../classifier-codemode.ts", import.meta.url)), "--tools", "codemode"] : []),
      "-p", "Run classifier integration test",
    ], {
      cwd: root,
      env: {
        ...env,
        PI_CODING_AGENT_DIR: root,
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr + "\\n" + result.stdout);
    assert.match(result.stdout, /PERPLEXITY_RUNTIME_OK/);
    assert.doesNotMatch(result.stderr, /Failed to load extension/);
    assert.doesNotMatch(result.stderr, /built-in extension.*not loaded/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("loading the classifier provider alone leaves disabled codemode unregistered", () => {
  testRuntime("environment", false);
});

for (const auth of ["environment", "stored", "missing"]) {
  test(`installed Pi discovers classifiers and runs codemode with ${auth} credentials`, () => {
    testRuntime(auth);
  });
}
