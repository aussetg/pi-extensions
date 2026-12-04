import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { intakeFixture } from "./workspace-intake-fixture.js";
import { storageAdmissionFixture } from "./storage-admission-fixture.js";
import { prepareWorkflowWorkspaceIntake } from "../../src/runtime/workspace-intake.js";

const stage = process.argv[2]!;
assert(["directory", "intent", "copied", "validated"].includes(stage));
if (process.argv[3] === "retry") {
  const f = storageAdmissionFixture(`intake-crash-${stage}`, true, true);
  const intake = path.join(f.policy.bindingRoot, `${f.runId}.workspace-intake`);
  const before = fs.readdirSync(intake).sort();
  await assert.rejects(prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release }), /EEXIST/u);
  assert.deepEqual(fs.readdirSync(intake).sort(), before);
  assert.equal(fs.existsSync(path.join(intake, "input.json")), stage === "validated");
  fs.writeFileSync(path.join(f.policy.bindingRoot, "intake-crash-assessment.json"),
    `${JSON.stringify({ stage, before, disposition: "retain-and-refuse", productionAdmission: false })}\n`, { mode: 0o600, flag: "wx" });
} else {
  const f = await intakeFixture(`crash-${stage}`);
  await prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release, onStage(observed) {
    if (observed === stage) process.kill(process.pid, "SIGKILL");
  } });
  throw new Error("Crash stage was not reached");
}
