import assert from "node:assert/strict";
import fs from "node:fs";
import { parseWorkflow } from "../../src/definition/workflow-frontend.js";
import { evaluateWorkflowControl } from "../../src/runtime/control-worker-host.js";
import { WorkflowControlAuthorityRegistry } from "../../src/runtime/control-authority.js";

assert.equal(process.geteuid?.(), 0);
const workflow = parseWorkflow(`
import { workflow, schema as s } from "pi/workflows";
export default workflow({
  description: "Exercise private control identity.",
  input: s.object({ value: s.string() }), output: s.object({ value: s.string() }),
  async run(_flow, input) { return { value: input.value }; },
});
`, { fileName: "/private-control.flow.ts" });
let status = "";
let pid = 0;
const result = await evaluateWorkflowControl({
  workflow, flow: {}, args: { value: "declared control returned this input" },
  authority: new WorkflowControlAuthorityRegistry("private-control"),
  signal: AbortSignal.timeout(10_000),
  rootContext: undefined, currentContext: () => undefined, runInContext: (_context, body) => body(),
  onControlStart(value) { pid = value; status = fs.readFileSync(`/proc/${value}/status`, "utf8"); },
});
assert.deepEqual(result, Object.assign(Object.create(null), {
  value: "declared control returned this input",
}));
for (const field of ["Uid", "Gid"]) assert.match(status, new RegExp(`^${field}:\\s+65534\\s+65534\\s+65534\\s+65534$`, "mu"));
assert.match(status, /^Groups:\s*$/mu);
assert.match(status, /^NoNewPrivs:\s+1$/mu);
for (const field of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
  assert.match(status, new RegExp(`^${field}:\\s+0+$`, "mu"));
}
console.log(JSON.stringify({ productionAdmission: false, result, auditPid: pid, status }));
