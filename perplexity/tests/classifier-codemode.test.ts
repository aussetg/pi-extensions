import assert from "node:assert/strict";
import { createContext, runInContext } from "node:vm";
import test from "node:test";
import { withClassifierApi, type ClassifierReports } from "../classifier-codemode.ts";
import { DecisionIndexCache, parseIndex } from "../classifier-index.ts";
import { decisionModels } from "../index.ts";
import { documents } from "./index-fixture.ts";

const cache = new DecisionIndexCache("/unused");
cache.snapshot = parseIndex(documents);
const reports: ClassifierReports = {
  all: cache.report(decisionModels),
  providers: { perplexity: cache.report(decisionModels).formatted },
  empty: cache.report([]).formatted,
};

async function execute(code: string) {
  const calls: unknown[][] = [];
  const native = Object.freeze({
    classify: async (...args: unknown[]) => { calls.push(args); return { stopReason: "stop" }; },
    getAvailableOfType: async (type: string) => type === "classifier" ? decisionModels : [],
  });
  const context = createContext({ models: native });
  const value = await runInContext(`(async () => { ${withClassifierApi(code, reports)} })()`, context);
  assert.equal(context.models, native);
  assert.ok(Object.isFrozen(native));
  return { value, calls };
}

test("one-argument and omitted-model calls select Perplexity in executable code", async () => {
  const { calls } = await execute(`
    await models.classify({ state: {}, questions: {} });
    await models.classify(undefined, { state: {}, questions: {} });
    await models.classify(null, { state: {}, questions: {} });
  `);
  assert.equal(calls.length, 3);
  for (const [model, input] of calls) {
    assert.equal(JSON.stringify(model), JSON.stringify(reports.all.defaultModel));
    assert.ok(input);
  }
});

test("explicit classifier choice remains unchanged", async () => {
  const { calls } = await execute(`
    await models.classify({ provider: "typesafe", id: "jev-latest" }, { state: {}, questions: {} });
  `);
  assert.equal(JSON.stringify(calls[0]?.[0]), '{"provider":"typesafe","id":"jev-latest"}');
});

test("discovery preserves model metadata and attaches cached evidence", async () => {
  const { value } = await execute(`return await models.getAvailableOfType("classifier");`);
  assert.equal(value.length, 2);
  assert.equal(value[0].baseUrl, decisionModels[0]?.baseUrl);
  assert.equal(value[0].default, true);
  assert.equal(value[0].capabilities.benchmark.text.full, 62.75);
  assert.equal(value[0].capabilities.benchmark.text.benchmarks["1"].raw, 0.9717);
  assert.equal(value[0].capabilities.benchmark.vision.benchmarks["R-Bench-M"].private, null);
  assert.equal(value[1].capabilities.benchmark, null);
});

test("formatted discovery is provider-filtered and rejects unsupported model types", async () => {
  const { value } = await execute(`
    return [
      await models.getCapabilitiesOfType("classifier"),
      await models.getCapabilitiesOfType("classifier", "unknown"),
    ];
  `);
  assert.match(value[0], /62.75/);
  assert.match(value[0], /\| Tools & Automation \| 80\.64 \| — \|/);
  assert.doesNotMatch(value[1], /62.75/);
  await assert.rejects(execute(`return await models.getCapabilitiesOfType("chat");`), /classifier/);
});

test("options lines stay first, including CRLF, malformed options, and empty scripts", () => {
  for (const line of [
    '// @options: {"timeout_ms": 10}',
    '  // @options: {"max_output_tokens": 100}\r',
    "// @options: invalid",
  ]) {
    assert.ok(withClassifierApi(`${line}\nreturn 1;`, reports).startsWith(`${line}\n`));
  }
  assert.ok(withClassifierApi("", reports).includes("const models"));
  assert.ok(withClassifierApi("// @options: {}\n", reports).startsWith("// @options: {}\n"));
});

test("external strings remain JSON data and cannot inject executable code", async () => {
  const malicious = structuredClone(reports);
  malicious.all.formatted = '"); throw new Error("injected"); //';
  const native = Object.freeze({});
  const context = createContext({ models: native });
  const value = await runInContext(
    `(async () => { ${withClassifierApi('return await models.getCapabilitiesOfType("classifier");', malicious)} })()`,
    context,
  );
  assert.equal(value, malicious.all.formatted);
});
