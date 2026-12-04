import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import { compileSynchronousSchema } from "../src/utils/synchronous-schema.js";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import type { JsonSchema } from "../src/types.js";
import { semanticRuntimeFixture } from "./fixtures/semantic-runtime.js";
import { assertWorkflowInvocationSnapshot, createWorkflowInvocationSnapshot } from "../src/persistence/workflow-invocation.js";
import { workflowDefinitionHash } from "../src/definition/workflow-identity.js";

const schema = {
  type: "object", required: ["value"], additionalProperties: false,
  properties: { value: { type: "string" } },
};
const asyncSchemas: JsonSchema[] = [
  { ...schema, $async: true },
  { $async: true, $ref: "#/$defs/input", $defs: { input: schema } },
  { type: "object", properties: { nested: { ...schema, $async: true } } },
  { type: "object", properties: { nested: { $ref: "#/$defs/input" } }, $defs: { input: { ...schema, $async: true } } },
];

describe("synchronous workflow schemas", () => {
  it("returns boolean success/failure for ordinary schemas", () => {
    const validate = compileSynchronousSchema(new Ajv(), schema);
    expect(validate({ value: "valid" })).toBe(true);
    expect(validate({ value: 7 })).toBe(false);
  });

  it.each(asyncSchemas)("refuses active asynchronous roots/references before validation", input => {
    expect(() => compileSynchronousSchema(new Ajv(), input)).toThrow(/async|Asynchronous/u);
  });

  it("rejects async invocation input even when a caller bypasses frontend parsing", async () => {
    const f = await semanticRuntimeFixture(`
      import { schema as s, workflow } from "pi/workflows";
      export default workflow({ description: "Sync invocation.", input: s.object({}), output: s.object({}),
        async run(_flow, _input) { return {}; } });
    `, "async-invocation");
    try {
      const input = { ...schema, $async: true };
      expect(() => createWorkflowInvocationSnapshot({
        id: f.invocation.workflowId, name: f.invocation.name, namespace: "user", exposure: "human",
        description: f.invocation.description, path: f.invocation.installedPath, source: f.invocation.source,
        sourceHash: f.invocation.sourceHash, definitionHash: f.invocation.definitionHash,
        input, output: f.invocation.outputSchema, parsed: f.workflow, policy: f.invocation.policy,
      }, { value: 7 }, { authority: "user", projectTrusted: true })).toThrow("Asynchronous");
      const snapshot = structuredClone(f.invocation);
      snapshot.inputSchema = input;
      snapshot.definitionHash = workflowDefinitionHash(snapshot.workflowId, {
        ...f.workflow, metadata: { ...f.workflow.metadata, input },
      });
      expect(() => assertWorkflowInvocationSnapshot(snapshot)).toThrow("Asynchronous");
      expect(f.database.readRun().status).toBe("queued");
      expect(f.database.listOperations()).toEqual([]);
    } finally { await f.close(); }
  });

  it.each(["input", "output", "agent", "ask"] as const)("rejects asynchronous %s schemas during definition admission", site => {
    const raw = `s.raw<{ value: string }>(${JSON.stringify({ ...schema, $async: true })})`;
    const source = `
      import { agent, schema as s, workflow } from "pi/workflows";
      ${site === "agent" ? `const inspect = agent({ profile: "builtin:auditor", access: "read", output: ${raw} });` : ""}
      export default workflow({
        description: "Reject async schemas.", input: ${site === "input" ? raw : "s.object({})"},
        output: ${site === "output" ? raw : "s.object({})"},
        async run(flow, _input) {
          ${site === "agent" ? 'await flow.agent(inspect, { prompt: "Inspect." });' : ""}
          ${site === "ask" ? `await flow.ask({ prompt: "Continue?", response: ${raw} });` : ""}
          return ${site === "output" ? '{ value: "sync" }' : "{}"};
        }
      });
    `;
    expect(() => parseWorkflow(source, { fileName: `async-${site}.flow.ts` })).toThrow("Asynchronous");
  });
});
