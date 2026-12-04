import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ClassifierModel } from "@earendil-works/pi-ai";
import { DecisionIndexCache, parseIndex } from "../classifier-index.ts";
import { decisionModels } from "../index.ts";
import { cacheContents, documents } from "./index-fixture.ts";

const now = Date.parse("2026-10-13T12:00:00Z");
const jev: ClassifierModel<string> = {
  ...decisionModels[0]!,
  provider: "typesafe",
  id: "jev-latest",
  name: "Jev",
  input: ["text"],
  contextWindow: 64000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  headers: { authorization: "do-not-expose" },
};

function fixtureFetch(counter?: { calls: number }): typeof fetch {
  return async (url, init) => {
    if (counter) counter.calls++;
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    assert.equal(new Headers(init?.headers).get("x-api-key"), null);
    assert.ok(init?.signal);
    const name = String(url).split("/").at(-1)?.replace(".json", "");
    assert.ok(name === "index" || name === "v03" || name === "vision");
    return Response.json(documents[name]);
  };
}

test("parses the published text, category, calibration, and vision shapes", () => {
  const parsed = parseIndex(documents, new Date(now).toISOString());
  const perplexity = parsed.entries.get("pplx-decider-v1.1-27b")!;
  assert.equal(parsed.edition, "Decision Index 0.3.2");
  assert.equal(perplexity.text?.full, 62.75);
  assert.equal(perplexity.text?.areas.tools, 80.64);
  assert.equal(perplexity.text?.areaLabels.tools, "Tools & Automation");
  assert.equal(perplexity.text?.calibrationError, 0.0713);
  assert.equal(perplexity.vision?.full, 70.58);
  assert.equal(parsed.entries.get("jev")?.testedVersion, "jev-1.13.0");
});

test("preserves individual metrics, coverage, zero scores, tracks, and exclusion notes", () => {
  const text = parseIndex(documents).entries.get("pplx-decider-v1.1-27b")!.text!;
  const bfcl = text.benchmarks["1"]!;
  assert.equal(bfcl.name, "BFCL");
  assert.equal(bfcl.area, "tools");
  assert.equal(bfcl.metric, "case exact accuracy");
  assert.equal(bfcl.raw, 0.9717); // Preserve source units, not category /100 units.
  assert.equal(bfcl.skill, 0.9617);
  assert.equal(bfcl.combined, 0.9704);
  assert.equal(bfcl.privateEquivalent, 0.9801);
  assert.equal(bfcl.includedInIndex, true);
  assert.equal(text.benchmarks["25"]?.raw, 0);
  assert.equal(text.benchmarks["25"]?.coverage, 0);
  const router = text.benchmarks["6"]!;
  assert.equal(router.includedInIndex, false); // in_suite is not index membership.
  assert.match(router.note!, /Excluded/);
  assert.equal(router.combined, null);
  assert.deepEqual(router.tracks, [
    { name: "zero-shot", raw: 0.7, headline: false },
    { name: "few-shot", raw: 0.9, headline: true },
  ]);
});

test("compares categories side by side without hiding model reversals or missing scores", () => {
  const cache = new DecisionIndexCache("/unused", fixtureFetch(), () => now);
  cache.snapshot = parseIndex(documents, new Date(now).toISOString());
  const report = cache.report([jev, ...decisionModels]);
  assert.match(report.formatted, /\| Category \| jev-latest \| pplx-decider-v1\.1-27b \| pplx-decider-v1-27b \|/);
  assert.match(report.formatted, /\| Tools & Automation \| 73\.71 \| 80\.64 \| — \|/);
  assert.match(report.formatted, /\| Knowledge & Reasoning \| 46\.17 \| 45\.75 \| — \|/);
  assert.match(report.formatted, /combined category scores, not raw accuracy/);
  assert.match(report.formatted, /\| jev-latest \| 57\.96 \| 58\.04 \| 54\.98 \|/);
  assert.match(report.formatted, /\| pplx-decider-v1-27b \| — \| — \| — \|/);
});

test("keeps vision public/private benchmarks and missing private measurements separate", () => {
  const cache = new DecisionIndexCache("/unused", fixtureFetch(), () => now);
  cache.snapshot = parseIndex(documents, new Date(now).toISOString());
  const vision = cache.report(decisionModels).models[0]?.benchmark?.vision!;
  assert.deepEqual(vision.benchmarks["R-Bench-M"], { public: 30.52, private: null });
  assert.match(cache.report(decisionModels).formatted, /\| Mind2Web \| pplx-decider-v1\.1-27b \| 83\.14 \| 66\.00 \|/);
  assert.match(cache.report(decisionModels).formatted, /\| R-Bench-M \| pplx-decider-v1\.1-27b \| 30\.52 \| — \|/);
});

test("older cached documents without detailed rows still report known category scores", () => {
  const saved = structuredClone(documents);
  const index = saved.index as Record<string, unknown>;
  delete index.benchmarks;
  delete index.suite;
  delete index.categories;
  for (const row of [saved.index.jev, ...saved.index.models]) {
    delete (row as Record<string, unknown>).benchmarks;
  }
  delete (saved.vision.entrants[0] as Record<string, unknown>).bench;
  const evidence = parseIndex(saved).entries.get("pplx-decider-v1.1-27b")!;
  assert.equal(evidence.text?.areas.tools, 80.64);
  assert.equal(evidence.text?.areaLabels.tools, "tools");
  assert.deepEqual(evidence.text?.benchmarks, {});
  assert.deepEqual(evidence.vision?.benchmarks, {});
});

test("rejects changed or malformed schemas instead of inventing evidence", () => {
  assert.throws(() => parseIndex({ ...documents, v03: {} }), /overall models/);
  assert.throws(() => parseIndex({
    ...documents,
    v03: { models: [{ engine: "jev", v: "not numeric" }] },
  }), /full score/);
  assert.throws(() => parseIndex({
    ...documents, vision: { ...documents.vision, generated_utc: "invalid" },
  }), /timestamp/);
});

test("reports only supplied catalog models and preserves authoritative API capabilities", () => {
  const cache = new DecisionIndexCache("/unused", fixtureFetch(), () => now);
  cache.snapshot = parseIndex(documents, new Date(now).toISOString());
  const report = cache.report([...decisionModels, jev]);
  assert.equal(report.models.length, 3);
  assert.equal(report.models[0]?.default, true);
  assert.equal(report.models[0]?.benchmarkMatch, "model-id");
  assert.equal(report.models[1]?.benchmark, null); // v1 must not borrow v1.1 results.
  assert.equal(report.models[1]?.benchmarkMatch, "unmatched");
  assert.equal(report.models[2]?.benchmarkMatch, "floating-alias");
  assert.deepEqual(report.models[2]?.input, ["text"]); // Index never adds image support.
  assert.equal(report.models[2]?.contextWindow, 64000);
  assert.doesNotMatch(JSON.stringify(report), /do-not-expose|authorization/);
  assert.match(report.formatted, /Text score.*Vision score/);
  assert.match(report.formatted, /62.75.*70.58/);
  assert.match(report.formatted, /floating-alias/);
  assert.match(report.formatted, /unpriced/);
  assert.equal(report.stale, false);
});

test("does not attribute another Jev version to a versioned API model", () => {
  const cache = new DecisionIndexCache("/unused", fixtureFetch(), () => now);
  cache.snapshot = parseIndex({
    ...documents,
    index: { ...documents.index, jev: { ...documents.index.jev, version: "jev-2.0.0" } },
  });
  const report = cache.report([{ ...jev, provider: "openrouter", id: "typesafe/jev-1.13" }]);
  assert.equal(report.models[0]?.benchmark, null);
  assert.equal(report.models[0]?.benchmarkMatch, "unmatched");
});

test("unknown benchmark models remain callable and show missing evidence", () => {
  const cache = new DecisionIndexCache("/unused", fixtureFetch(), () => now);
  const report = cache.report([jev]);
  assert.equal(report.models[0]?.benchmark, null);
  assert.equal(report.stale, true);
  assert.match(report.formatted, /not loaded.*stale/);
  assert.match(report.formatted, /Missing results are unknown/);
});

test("refreshes atomically, coalesces concurrent callers, and reloads offline", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-classifier-index-"));
  try {
    const path = join(root, "cache.json");
    const counter = { calls: 0 };
    const cache = new DecisionIndexCache(path, fixtureFetch(counter), () => now);
    await Promise.all([cache.refresh(), cache.refresh(), cache.refresh()]);
    assert.equal(counter.calls, 3);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(root), ["cache.json"]);
    let clock = now;
    const offline = new DecisionIndexCache(path, async () => assert.fail("no network"), () => clock);
    await offline.load();
    assert.equal(offline.report(decisionModels).models[0]?.benchmark?.text?.full, 62.75);
    assert.equal(offline.stale, false);
    clock += 86_400_000;
    assert.equal(offline.stale, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps the last-good cache and visible freshness/error state on failed refresh", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-classifier-index-"));
  try {
    const path = join(root, "cache.json");
    const previous = cacheContents("2026-10-10T12:00:00Z");
    await writeFile(path, previous);
    const cache = new DecisionIndexCache(path, async () => new Response("", { status: 503 }), () => now);
    await cache.load();
    await assert.rejects(cache.refresh(), /HTTP 503/);
    assert.equal(await readFile(path, "utf8"), previous);
    const report = cache.report(decisionModels);
    assert.equal(report.models[0]?.benchmark?.text?.full, 62.75);
    assert.equal(report.stale, true);
    assert.match(report.refreshError!, /HTTP 503/);
    assert.match(report.formatted, /Refresh failed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a cache containing several bounded documents remains loadable", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-classifier-index-"));
  try {
    const path = join(root, "cache.json");
    const padding = "x".repeat(3 * 1024 * 1024);
    const cache = new DecisionIndexCache(path, async (url) => {
      const name = String(url).split("/").at(-1)?.replace(".json", "");
      assert.ok(name === "index" || name === "v03" || name === "vision");
      return Response.json({ ...documents[name], padding });
    }, () => now);
    await cache.refresh();
    assert.ok((await stat(path)).size > 8 * 1024 * 1024);
    const offline = new DecisionIndexCache(path, fixtureFetch(), () => now);
    await offline.load();
    assert.equal(offline.report(decisionModels).models[0]?.benchmark?.text?.full, 62.75);
    assert.equal(offline.refreshError, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("corrupt disk caches do not crash discovery or produce benchmark results", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-classifier-index-"));
  try {
    const path = join(root, "cache.json");
    await writeFile(path, "{broken");
    const cache = new DecisionIndexCache(path, fixtureFetch(), () => now);
    await cache.load();
    assert.equal(cache.snapshot, null);
    assert.ok(cache.refreshError);
    await cache.refresh();
    assert.equal(cache.refreshError, null);
    assert.ok(cache.snapshot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("caller cancellation cannot publish or persist an incomplete refresh", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-classifier-index-"));
  try {
    const path = join(root, "cache.json");
    const controller = new AbortController();
    controller.abort();
    const cache = new DecisionIndexCache(path, async (_url, init) => {
      init?.signal?.throwIfAborted();
      return Response.json({});
    }, () => now);
    await assert.rejects(cache.refresh(controller.signal));
    assert.equal(cache.snapshot, null);
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("oversized public responses are rejected without persisting them", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-classifier-index-"));
  try {
    const cache = new DecisionIndexCache(join(root, "cache.json"), async () =>
      new Response("x".repeat(8 * 1024 * 1024 + 1)),
    );
    await assert.rejects(cache.refresh(), /too large/);
    assert.equal(cache.snapshot, null);
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
