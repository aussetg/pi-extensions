import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { WorkflowNamedService } from "../../src/runtime/named-workflow-service.js";
import { WorkflowRunCatalog, workflowRunPaths } from "../../src/persistence/run-catalog.js";
import { WorkflowRunDatabaseReader } from "../../src/persistence/run-database.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowNamedResult } from "../../src/runtime/named-workflow-types.js";
import type { WorkflowRunRecord } from "../../src/persistence/run-database-types.js";
import type { WorkflowCoordinatorRuntime } from "../../src/runtime/coordinator-service.js";
import { PrivateRunPresentation } from "../../src/runtime/private-run-publication.js";

// Used after actual launcher runs and by the separate publication DAC test.
// The expected answer is only an assertion here, never input to an SDK worker.
if (process.geteuid?.() !== 1000) throw new Error("Result reader requires ordinary identity");
const [runDirectory, bindingRoot, status, expected] = process.argv.slice(2);
if (!runDirectory || !bindingRoot || !["completed", "waiting", "failed", "stopped"].includes(status!)) throw new Error("Invalid result reader arguments");
const catalog = new WorkflowRunCatalog(path.dirname(runDirectory), {
  privateRuns: new PrivateRunPresentation({ bindingRoot, active: async () => false }),
});
const reader = WorkflowRunDatabaseReader.open(path.join(runDirectory, "run.sqlite"));
let original: WorkflowRunRecord;
try { original = reader.readRun(); assert.equal(original.status, "queued"); }
finally { reader.close(); }
let launches = 0;
const service = new WorkflowNamedService({ getThinkingLevel: () => "off" } as unknown as ExtensionAPI, {
  catalog,
  coordinator: {
    inspect: async () => ({ activeState: "inactive" }),
    launch: async () => { launches++; throw new Error("Private result must not relaunch"); },
  } as unknown as WorkflowCoordinatorRuntime,
});
const entry = { runId: original.runId, paths: workflowRunPaths(catalog.root, original.runId), run: original };
// This run was already materialized and launched by the actual native/service
// fixture. Exercise the normal caller's wait/result methods without creating
// another run or substituting any semantic process stage.
const waiting = service as unknown as {
  awaitSettled(value: { entry: typeof entry; run: WorkflowRunRecord }): Promise<WorkflowRunRecord>;
  result(value: { entry: typeof entry; run: WorkflowRunRecord }): Promise<WorkflowNamedResult>;
};
const run = await waiting.awaitSettled({ entry, run: original });
const result = await waiting.result({ entry, run });
assert.equal(result.status, status);
assert.equal(launches, 0);
if (status === "completed") assert.deepEqual(result.result, JSON.parse(expected!));
else if (status === "waiting") assert.equal(result.summary.reason?.code, expected?.startsWith("private-") ? expected : "private-run-reconciliation-required");
else assert(result.summary.reason);
const ctx = {} as ExtensionContext;
assert.equal((await service.list(ctx))[0]!.status, status);
const projection = await service.open(original.runId, ctx);
assert.equal(projection.status, status);
assert.equal(projection.privateExecution?.details, "retained-privately");
await assert.rejects(fs.promises.readFile(path.join(bindingRoot,
  `${original.runId}.workspace-intake/workspace/execution`, original.runId, "run.sqlite")),
  (error: NodeJS.ErrnoException) => error.code === "EACCES" || error.code === "ENOENT");
process.stdout.write(JSON.stringify({ productionAdmission: false, result, launches, originalStatus: original.status }) + "\n");
