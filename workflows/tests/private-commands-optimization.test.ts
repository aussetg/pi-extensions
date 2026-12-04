import { expect, it } from "vitest";
import { privateCommandAuthority } from "../src/runtime/private-command.js";
import { privateMeasurementAuthority } from "../src/runtime/private-measurement-authority.js";
import { PrivateScopeCustody } from "../src/runtime/private-scope-custody.js";
import { normalizeCommandProfile } from "../src/commands/profiles.js";
import { normalizeMeasurementProfile } from "../src/measurements/profiles.js";
import { privateCommandExecutorDescriptor } from "../src/commands/executor-descriptor.js";
import { DEFAULT_WORKFLOW_SAFETY_CONFIGURATION as safety } from "../src/runtime/workflow-run-materializer.js";
import { stableHash } from "../src/utils/hashes.js";
import { PrivateCommandOutputBudget } from "../src/runtime/private-command-budget.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const id = (name: string) => `operation_${stableHash(name).slice(7, 39)}`;
it("binds reviewed command argv, arguments, environment, effects and native runtime", () => {
  const definition = normalizeCommandProfile({
    name: "probe", description: "probe", argv: ["/usr/bin/printf", "${text}", "${path}"],
    arguments: { text: { type: "string", maximumBytes: 64 }, path: { type: "project-path", default: "src/nested" } },
    effects: ["read-only"], timeoutMs: 5000, outputLimitBytes: 4096,
  });
  const profile = { ...definition, namespace: "user", id: "user:probe", path: "/profiles/probe.json",
    hash: stableHash({ namespace: "user", definition }) };
  const executor = privateCommandExecutorDescriptor();
  const authority = { profile, profileHash: profile.hash, executor, executorHash: stableHash(executor) };
  const binding = { selector: "user:probe", authority, hash: stableHash({ selector: "user:probe", authority }) };
  const workflow = { descriptors: [{ kind: "command-task", profile: "user:probe", effect: "read-only",
    identity: { sourceSite: "command-site" } }] };
  const resources = { commands: { "command-site": binding } };
  const select = privateCommandAuthority(workflow as never, resources as never, safety);
  const chosen = select("command-site", binding.hash, { text: "$(touch escaped)" });
  expect(chosen.invocation.argv).toEqual(["/usr/bin/printf", "$(touch escaped)", "/workspace/src/nested"]);
  const { hash, ...body } = chosen.invocation;
  expect(hash).toBe(stableHash(body));
  expect(chosen.invocation.effect).toBe("read-only");
  profile.argv = ["/usr/bin/sh"];
  expect(select("command-site", binding.hash, { text: "x" }).invocation.argv[0]).toBe("/usr/bin/printf");
  expect(() => select("unknown", binding.hash, {})).toThrow("not admitted");
  expect(() => select("command-site", stableHash("fake"), {})).toThrow("not admitted");
  expect(() => select("command-site", binding.hash, { text: "x", argv: "/bin/sh" })).toThrow();
});

it("pins dynamic optimization policy, profile, sampling and caller write paths", () => {
  const definition = normalizeMeasurementProfile({
    name: "probe", description: "probe", argv: ["/usr/bin/node", "benchmark.mjs"],
    evaluator: { entry: "benchmark.mjs", files: ["benchmark.mjs", "helper.mjs"] },
    timeoutMs: 5000, outputs: { cost: { extract: { kind: "json-path", path: "$.cost" } } },
  });
  const profile = { ...definition, namespace: "project", id: "project:probe", path: "/profiles/probe.json",
    hash: stableHash({ namespace: "project", definition }) };
  const metrics = { primary: { output: "cost", direction: "minimize" } };
  const sampling = { warmups: 1, samples: 2 };
  const invocation = { input: { writePaths: ["src/value"] }, resources: [{
    identity: { selector: "project:probe" }, profile,
    uses: [{ operationSite: "measure", policy: metrics, sampling }],
  }] };
  const resources = { measurements: {}, measurementRuntime: {
    executorHash: stableHash(privateCommandExecutorDescriptor()), environmentHash: stableHash({ id: "linux-host" }),
  } };
  const select = privateMeasurementAuthority({ operations: [{ method: "measureProposal", sourceSite: "measure" }] } as never,
    resources as never, invocation as never, safety);
  expect(select("measure", "project:probe", metrics, sampling, ["src/value"]).definitions[0]?.role).toBe("primary");
  for (const args of [
    ["unknown", "project:probe", metrics, sampling, ["src/value"]],
    ["measure", "other:probe", metrics, sampling, ["src/value"]],
    ["measure", "project:probe", { primary: { output: "cost", direction: "maximize" } }, sampling, ["src/value"]],
    ["measure", "project:probe", metrics, { warmups: 0, samples: 1 }, ["src/value"]],
    ["measure", "project:probe", metrics, sampling, ["src"]],
  ]) expect(() => select(args[0], args[1], args[2], args[3], args[4])).toThrow();
  invocation.input.writePaths[0] = "src";
  expect(() => select("measure", "project:probe", metrics, sampling, ["src"])).toThrow("caller");
});

function custody() {
  let sequence = 0;
  const root = { objectName: "root", files: new Map([["cost", "10"]]) };
  const records: unknown[] = [];
  const owner = new PrivateScopeCustody(id("scope"), root, {
    async snapshot(tree) { return { objectName: `copy-${++sequence}`, files: new Map(tree.files) }; },
    async record(record) { records.push(record); },
  });
  return { owner, root, records };
}
it("isolates temporary commands and consumes their operation without altering parent W", async () => {
  const { owner, root } = custody();
  await owner.command(id("scope"), id("command"), true, async tree => {
    expect(tree).not.toBe(root); tree.files.set("temporary", "discard");
    expect(() => owner.acquire(id("scope"), id("overlap"))).toThrow("busy");
  });
  expect(root.files.has("temporary")).toBe(false);
  expect(() => owner.command(id("scope"), id("command"), true, async () => {})).toThrow("consumed");
  owner.assertComplete(); await owner.close();
});
it("keeps measurements exclusive until settlement and restores an exact held best snapshot", async () => {
  const { owner, root, records } = custody();
  const baseline = await owner.measure(id("scope"), id("baseline"));
  expect(() => owner.acquire(id("scope"), id("pending"))).toThrow("busy");
  await owner.settleExperiment(baseline, id("accept-baseline"));
  const writer = owner.acquire(id("scope"), id("write"));
  writer.tree.files.set("cost", "5"); writer.tree.files.set("best-only", "yes");
  await owner.capture(writer, async () => {});
  const best = await owner.measure(id("scope"), id("best"));
  await owner.settleExperiment(best, id("accept-best"));
  root.files.set("cost", "20"); root.files.delete("best-only"); root.files.set("junk", "remove");
  const bad = await owner.measure(id("scope"), id("bad"));
  expect(() => owner.settleExperiment({ ...bad }, id("forged"))).toThrow("foreign");
  expect(() => owner.settleExperiment(bad, id("wrong-tree"), { ...best.tree })).toThrow("foreign");
  const restored = await owner.settleExperiment(bad, id("reject"), best.tree);
  expect(restored).not.toBe(root);
  expect([...restored.files]).toEqual([["cost", "5"], ["best-only", "yes"]]);
  expect(root.files.get("cost")).toBe("20");
  expect(records.at(-1)).toMatchObject({ disposition: "experiment-not-proposal-acceptance",
    restoredFrom: best.tree.objectName, current: restored.objectName });
  expect(() => owner.settleExperiment(bad, id("repeat"))).toThrow("consumed");
  owner.assertComplete(); await owner.close();
});
it("poisons custody on failed command drain instead of exposing the parent again", async () => {
  const { owner } = custody();
  await expect(owner.command(id("scope"), id("command"), false, async () => {
    throw new Error("drain lost");
  })).rejects.toThrow("drain lost");
  expect(() => owner.acquire(id("scope"), id("next"))).toThrow("reconciliation");
  await expect(owner.close()).rejects.toThrow("drain lost");
});

it("reserves shared output before launch and refunds only inspected unused bytes once", async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-output-budget-"));
  const directory = await fs.promises.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    await fs.promises.writeFile(path.join(root, "stdout"), "abc");
    await fs.promises.writeFile(path.join(root, "stderr"), "");
    const budget = new PrivateCommandOutputBudget(16);
    const first = budget.reserve(8);
    budget.reserve(8); // An interrupted reservation is not refunded.
    expect(() => budget.reserve(1)).toThrow("exhausted");
    expect(await first(directory)).toEqual({ maximumBytes: 8, usedBytes: 3, remainingBytes: 5 });
    await expect(first(directory)).rejects.toThrow("consumed");
    expect(() => budget.reserve(6)).toThrow("exhausted");
    const tooSmall = budget.reserve(2);
    await expect(tooSmall(directory)).rejects.toThrow("exceeded");
  } finally { await directory.close(); await fs.promises.rm(root, { recursive: true }); }
});
