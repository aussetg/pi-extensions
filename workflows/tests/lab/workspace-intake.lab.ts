import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vitest";
import { intakeFixture } from "./workspace-intake-fixture.js";
import { prepareWorkflowWorkspaceIntake } from "../../src/runtime/workspace-intake.js";
import { prepareWorkflowPrivilegedStorageRun } from "../../src/runtime/privileged-run-binding.js";
import { WorkflowRunDatabase } from "../../src/persistence/run-database.js";
import { recordAdmissionProgress } from "./storage-admission-fixture.js";
import { WORKFLOW_RUN_PROJECT_FILE, workflowRunProjectSource } from "../../src/persistence/run-project-root.js";

const read = (p: string) => JSON.parse(fs.readFileSync(p, "utf8"));
test("actual workspace input format becomes private input, not storage or worker authority", async () => {
  const f = await intakeFixture("valid");
  const before = fs.statSync(f.databasePath);
  const result = await prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release });
  expect(result).toMatchObject({ disposition: "storage-unadmitted", projectRelative: "project", productionAdmission: false });
  expect(read(path.join(f.intake, "input.json"))).toEqual(result);
  expect(fs.statSync(f.databasePath).ino).toBe(before.ino);
  expect(fs.statSync(f.databasePath).uid).toBe(1000);
  expect(fs.statSync(path.join(f.intake, "run.sqlite")).uid).toBe(0);
  expect(spawnSync("runuser", ["-u", "lab", "--", "cat", path.join(f.intake, "run.sqlite")]).status).not.toBe(0);
  for (const name of ["trees", "admitted.json", "coordinator", "worker"]) expect(fs.existsSync(path.join(f.intake, name))).toBe(false);
  const db = WorkflowRunDatabase.open(path.join(f.intake, "run.sqlite"));
  try { expect(db.listSubvolumeObjects()).toEqual([]); expect(db.listRunStorageQuotas()).toEqual([]); }
  finally { db.close(); }
  await expect(prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release })).rejects.toThrow("EEXIST");
});

test("ordinary route still refuses read-project", async () => {
  const f = await intakeFixture("ordinary-guard");
  await expect(prepareWorkflowPrivilegedStorageRun(f.runId, f.policy, { preverifiedRelease: f.release })).rejects.toThrow("failed validation");
  expect(fs.existsSync(f.intake)).toBe(false);
});
test("workspace intake refuses ordinary capabilities", async () => {
  const f = await intakeFixture("wrong-route", true);
  await expect(prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release })).rejects.toThrow("failed validation");
  expect(fs.existsSync(f.intake)).toBe(false);
});
test("imported physical accounting is not fresh workspace input", async () => {
  const f = await intakeFixture("imported-quota");
  const db = WorkflowRunDatabase.open(f.databasePath);
  try { recordAdmissionProgress(db); db.checkpointForHandoff(); } finally { db.close(); }
  await expect(prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release })).rejects.toThrow("failed validation");
  expect(fs.existsSync(f.intake)).toBe(false);
});
for (const kind of ["symlink", "hardlink", "fifo", "oversize"] as const) test(`unsafe input ${kind} is retained, never admitted`, async () => {
  const f = await intakeFixture(kind), target = path.join(f.runDirectory, "source.flow.ts");
  fs.renameSync(target, `${target}.retained`);
  if (kind === "symlink") fs.symlinkSync(`${target}.retained`, target);
  else if (kind === "hardlink") fs.linkSync(`${target}.retained`, target);
  else if (kind === "fifo") { expect(spawnSync("mkfifo", [target]).status).toBe(0); fs.chownSync(target, 1000, 1000); }
  else { fs.writeFileSync(target, Buffer.alloc(4 * 1024 * 1024 + 1), { mode: 0o600 }); fs.chownSync(target, 1000, 1000); }
  await expect(prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release })).rejects.toThrow();
  expect(fs.existsSync(path.join(f.intake, "input.json"))).toBe(false);
  expect(fs.existsSync(path.join(f.intake, "intent.json"))).toBe(true);
});
test("public mutation after copying cannot replace private review inputs", async () => {
  const f = await intakeFixture("post-copy");
  const result = await prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release, onStage(stage) {
    if (stage === "copied") fs.writeFileSync(path.join(f.runDirectory, "source.flow.ts"), "invalid public replacement");
  } });
  expect(result.disposition).toBe("storage-unadmitted");
  expect(fs.readFileSync(path.join(f.intake, "source.flow.ts"), "utf8")).toContain("read");
});
test("changed copied source fails actual invocation reconstruction", async () => {
  const f = await intakeFixture("invalid-source");
  fs.appendFileSync(path.join(f.runDirectory, "source.flow.ts"), "\n// changed");
  await expect(prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release })).rejects.toThrow();
  expect(fs.existsSync(path.join(f.intake, "input.json"))).toBe(false);
});
test("a project outside the admitted binding is refused", async () => {
  const f = await intakeFixture("changed-project");
  fs.writeFileSync(path.join(f.runDirectory, WORKFLOW_RUN_PROJECT_FILE), workflowRunProjectSource("/tmp"));
  await expect(prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release })).rejects.toThrow("must lie inside");
});
test("public run replacement is rejected without touching either directory's ownership", async () => {
  const f = await intakeFixture("run-replacement"), old = `${f.runDirectory}.retained`;
  await expect(prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release, onStage(stage) {
    if (stage === "copied") {
      fs.renameSync(f.runDirectory, old); fs.mkdirSync(f.runDirectory, { mode: 0o700 }); fs.chownSync(f.runDirectory, 1000, 1000);
    }
  } })).rejects.toThrow("input name changed identity");
  expect(fs.statSync(old).uid).toBe(1000); expect(fs.statSync(f.runDirectory).uid).toBe(1000);
});
for (const stage of ["directory", "intent", "copied", "validated"] as const) test(`interrupted ${stage} refuses fresh retry`, async () => {
  const f = await intakeFixture(`interrupted-${stage}`);
  await expect(prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release, onStage(observed) {
    if (observed === stage) throw new Error(`interrupted ${stage}`);
  } })).rejects.toThrow(`interrupted ${stage}`);
  await expect(prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release })).rejects.toThrow("EEXIST");
  expect(fs.existsSync(path.join(f.intake, "input.json"))).toBe(stage === "validated");
});
test("operation and cleanup failures remain independent", async () => {
  const f = await intakeFixture("combined");
  const rm = fs.promises.rm.bind(fs.promises);
  const spy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
    if (String(target).includes(".validate-") && !String(target).endsWith("-wal") && !String(target).endsWith("-shm")) {
      throw new Error("validation cleanup fault");
    }
    return rm(target, options);
  });
  try {
    await expect(prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release, onStage(stage) {
      if (stage === "intent") throw new Error("primary intake fault");
    } })).rejects.toMatchObject({ errors: [expect.objectContaining({ message: "primary intake fault" }), expect.objectContaining({ message: "validation cleanup fault" })] });
  } finally { spy.mockRestore(); }
});
test("preparation rejection and cleanup failure remain independent", async () => {
  const f = await intakeFixture("prepare-combined", true);
  const rm = fs.promises.rm.bind(fs.promises);
  const spy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
    if (String(target).includes(".validate-") && String(target).endsWith(".sqlite")) throw new Error("prepare cleanup fault");
    return rm(target, options);
  });
  try {
    await expect(prepareWorkflowWorkspaceIntake(f.runId, f.policy, { release: f.release })).rejects.toMatchObject({
      errors: [expect.objectContaining({ code: "run-invalid", cause: expect.objectContaining({
        message: "Run database is not awaiting private workspace intake",
      }) }), expect.objectContaining({ message: "prepare cleanup fault" })],
    });
  } finally { spy.mockRestore(); }
});
test("ordinary process cannot inject legacy root-bypass test options into workspace preparation", async () => {
  const f = await intakeFixture("root-options");
  const module = pathToFileURL(path.resolve("test-native/src/runtime/privileged-run-binding.js")).href;
  const code = `import { prepareWorkflowPrivilegedWorkspaceInput } from ${JSON.stringify(module)};
    try { await prepareWorkflowPrivilegedWorkspaceInput(${JSON.stringify(f.runId)}, ${JSON.stringify(f.policy)},
      { preverifiedRelease: ${JSON.stringify(f.release)}, requireRoot: false, requireRootOwnership: false }); }
    catch (error) { console.log(error.message); process.exit(error.code === "peer-not-authorized" ? 42 : 1); }`;
  const result = spawnSync("runuser", ["-u", "lab", "--", "node", "--input-type=module", "-e", code], { encoding: "utf8" });
  expect(result.status).toBe(42);
  expect(result.stdout).toContain("Privileged storage admission requires root");
  expect(fs.existsSync(f.intake)).toBe(false);
});
