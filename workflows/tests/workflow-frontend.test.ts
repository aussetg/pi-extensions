import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  parseWorkflow,
} from "../src/definition/workflow-frontend.js";
import {
  WORKFLOW_RUNTIME_API_HASH,
} from "../src/definition/workflow-language.js";
import {
  WORKFLOW_RESOURCE_KEY,
  WORKFLOW_SAFE_PATH_KEY,
} from "../src/definition/workflow-schema.js";

const CORPUS = path.resolve("tests/conformance/typecheck/corpus");
const FILES = [
  "coding.flow.ts",
  "execute-plan.flow.ts",
  "goal.flow.ts",
  "optimize.flow.ts",
  "package-audit.flow.ts",
  "research.flow.ts",
] as const;

describe("workflow TypeScript frontend", () => {
  test.each(FILES)("parses and instruments the strict corpus: %s", fileName => {
    const filePath = path.join(CORPUS, fileName);
    const parsed = parseWorkflow(fs.readFileSync(filePath, "utf8"), {
      fileName: filePath,
    });
    expect(parsed.installedName).toBe(
      fileName.slice(0, -".flow.ts".length),
    );
    expect(parsed.executableSource).not.toMatch(/^\s*(?:import|export)\b/mu);
    expect(parsed.transform.runtimeApiHash).toBe(WORKFLOW_RUNTIME_API_HASH);
    expect(parsed.transform.operationSites).toHaveLength(
      parsed.operations.length,
    );
    expect(Object.isFrozen(parsed)).toBe(true);
  }, 20_000);

  test("derives the current proposal and structured-concurrency surface", () => {
    const coding = corpus("coding.flow.ts");
    expect(coding.operations.map(operation => operation.method))
      .toEqual(["agent", "agent"]);
    expect(coding.descriptors.map(descriptor =>
      descriptor.kind === "agent-task"
        ? [descriptor.profile, descriptor.workspace]
        : [descriptor.profile, descriptor.effect])).toEqual([
      ["builtin:proposal-producer", "proposal"],
      ["builtin:proposal-receiver", "snapshot"],
    ]);
    expect(coding.review.dynamicResources).toEqual([]);
    expect(coding.review.candidateWrites).toEqual([]);

    const research = corpus("research.flow.ts");
    expect(research.operations.find(operation => operation.method === "map"))
      .toMatchObject({ requestedConcurrency: 4, errors: "collect" });
  });

  test("evaluates the strict schema facade and preserves input resource authority", () => {
    const parsed = parseWorkflow(`
import { schema as s, workflow } from "pi/workflows";
const Input = s.object({
  path: s.safePath(),
  evaluator: s.measurementProfile(),
  value: s.union([s.string(), s.number()]),
  note: s.optional(s.string()),
});
const Output = s.object({ ok: s.boolean() });
export default workflow({
  description: "Schema probe.",
  input: Input,
  output: Output,
  async run(_flow, _input) { return { ok: true }; },
});
`, { fileName: "schema-probe.flow.ts" });
    const properties = parsed.metadata.input.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(properties.path?.[WORKFLOW_SAFE_PATH_KEY]).toBe(true);
    expect(properties.evaluator?.[WORKFLOW_RESOURCE_KEY])
      .toBe("measurement-profile");
    expect(parsed.metadata.input.required).not.toContain("note");
  });

  test.each([
    {
      name: "non-erasable TypeScript",
      source: `
import { schema as s, workflow } from "pi/workflows";
enum State { Ready }
const Output = s.object({ ok: s.boolean() });
export default workflow({
  description: "Bad enum.", input: s.object({}), output: Output,
  async run() { return { ok: true }; },
});
`,
      message: /erasable syntax.*enum is not supported/iu,
    },
    {
      name: "strict result type mismatch",
      source: `
import { schema as s, workflow } from "pi/workflows";
const Output = s.object({ ok: s.boolean() });
export default workflow({
  description: "Bad result.", input: s.object({}), output: Output,
  async run(_flow, _input) { return { ok: "wrong" }; },
});
`,
      message: /TypeScript TS2322/u,
    },
    {
      name: "ambient import",
      source: `
import type { Stats } from "node:fs";
import { schema as s, workflow } from "pi/workflows";
const Output = s.object({ ok: s.boolean() });
export default workflow({
  description: "Hidden import.", input: s.object({}), output: Output,
  async run(_flow, _input) { return { ok: true }; },
});
`,
      message: /exactly one import/u,
    },
    {
      name: "TypeScript suppression",
      source: `
import { schema as s, workflow } from "pi/workflows";
const Output = s.object({ ok: s.boolean() });
export default workflow({
  description: "Suppression.", input: s.object({}), output: Output,
  // @ts-ignore
  async run() { return { ok: "wrong" }; },
});
`,
      message: /suppression directives/u,
    },
    {
      name: "retired candidate operation",
      source: `
import { schema as s, workflow } from "pi/workflows";
const Output = s.object({ ok: s.boolean() });
export default workflow({
  description: "Retired operation.", input: s.object({}), output: Output,
  async run(flow, _input) {
    await flow.candidate(async () => ({ ok: true }));
    return { ok: true };
  },
});
`,
      message: /TypeScript TS2339/u,
    },
  ])("rejects $name", ({ source, message }) => {
    expect(() => parseWorkflow(source, { fileName: "invalid.flow.ts" }))
      .toThrow(message);
  });

  test("raw and effect-output schemas cannot mint resource authority", () => {
    expect(() => parseWorkflow(`
import { schema as s, workflow } from "pi/workflows";
const Input = s.raw<{ readonly evaluator: string }>({
  type: "object",
  properties: { evaluator: { type: "string" } },
  required: ["evaluator"],
  additionalProperties: false,
  "x-pi-workflow-resource": "measurement-profile",
});
const Output = s.object({ ok: s.boolean() });
export default workflow({
  description: "Raw authority.", input: Input, output: Output,
  async run(_flow, _input) { return { ok: true }; },
});
`, { fileName: "raw-authority.flow.ts" }))
      .toThrow(/may not mint reserved authority field/u);

    expect(() => parseWorkflow(`
import { agent, schema as s, workflow } from "pi/workflows";
const AgentOutput = s.object({ evaluator: s.measurementProfile() });
const inspect = agent({ profile: "builtin:reviewer", output: AgentOutput });
const Output = s.object({ ok: s.boolean() });
export default workflow({
  description: "Resource output.", input: s.object({}), output: Output,
  async run(_flow, _input) { void inspect; return { ok: true }; },
});
`, { fileName: "resource-output.flow.ts" }))
      .toThrow(/may not mint invocation-selected resources/u);
  });

  test("rejects top-level computation and excessive operation concurrency", () => {
    expect(() => parseWorkflow(`
import { schema as s, workflow } from "pi/workflows";
const computed = (() => 1)();
const Output = s.object({ ok: s.boolean() });
export default workflow({
  description: "Computed top level.", input: s.object({}), output: Output,
  async run(_flow, _input) { void computed; return { ok: true }; },
});
`, { fileName: "computed.flow.ts" })).toThrow(/computed must be static JSON/u);

    expect(() => parseWorkflow(`
import { schema as s, workflow } from "pi/workflows";
const Output = s.object({ ok: s.boolean() });
export default workflow({
  description: "Concurrency.", input: s.object({}), output: Output,
  concurrency: 1,
  async run(flow, _input) {
    await flow.parallel(
      { one: async () => 1, two: async () => 2 },
      { concurrency: 2 },
    );
    return { ok: true };
  },
});
`, { fileName: "concurrency.flow.ts" }))
      .toThrow(/Requested concurrency 2 exceeds the workflow ceiling 1/u);
  });
});

function corpus(fileName: typeof FILES[number]) {
  const filePath = path.join(CORPUS, fileName);
  return parseWorkflow(fs.readFileSync(filePath, "utf8"), {
    fileName: filePath,
  });
}
