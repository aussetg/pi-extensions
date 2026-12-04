import { spawnSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { WorkflowRunDatabase } from "../src/persistence/run-database.js";
import { DatabaseSync } from "../src/persistence/sqlite.js";
import { WorkflowArtifactStore } from "../src/artifacts/store.js";
import { WorkflowLaunchAuthority } from "../src/runtime/launch-authority.js";
import { WorkflowControlAuthorityRegistry } from "../src/runtime/control-authority.js";
import { WorkflowExecutableRuntime } from "../src/runtime/executable-runtime.js";
import { WorkflowSemanticEngine, WorkflowSemanticEngineCrashError } from "../src/runtime/semantic-engine.js";
import { WorkflowRunCoordinator } from "../src/runtime/run-coordinator.js";
import { semanticRuntimeFixture, SEMANTIC_TEST_AT as AT } from "./fixtures/semantic-runtime.js";

afterEach(() => vi.restoreAllMocks());

function source(value: unknown) {
  return `
import { command, schema as s, workflow } from "pi/workflows";
const inspect = command({ profile: "user:probe", effect: "read-only", output: "text" });
export default workflow({
  description: "Durable completion regression.", input: s.object({}), output: s.literal(${JSON.stringify(value)}),
  async run(flow, _input) { await flow.command(inspect); return ${JSON.stringify(value)}; }
});`;
}

it.each([false, null, 0, ""])("recovers exact %j after completion-intent commitment without control or executors", async value => {
  const f = await semanticRuntimeFixture(source(value), "completion-result");
  const execute = vi.fn(async () => ({ ok: true, exitCode: 0, durationMs: 1, output: "once" }));
  try {
    await expect(f.runtime({
      command: { execute },
      faultInjector(point) {
        if (point === "after-completion-intent") throw new WorkflowSemanticEngineCrashError(point);
      },
    }).run()).rejects.toBeInstanceOf(WorkflowSemanticEngineCrashError);
    expect(execute).toHaveBeenCalledOnce();
    const saved = f.database.readCompletionIntent()!;
    expect(saved.result).toBe(value);
    const databasePath = f.database.databasePath;
    f.database.close();
    // A fresh process reads the durable record; no in-memory result survives.
    const child = spawnSync("/usr/bin/node", ["--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1], {readOnly:true});
      console.log(db.prepare("SELECT record_json FROM run_completion_intents").get().record_json);
      db.close();
    `, databasePath], { encoding: "utf8", timeout: 10_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual(saved);
    const database = WorkflowRunDatabase.open(databasePath);
    try {
      const authority = new WorkflowControlAuthorityRegistry(f.runId);
      const runtime = new WorkflowExecutableRuntime({
        workflow: f.workflow, invocation: f.invocation, resources: f.resources, database, authority,
        artifacts: new WorkflowArtifactStore(f.runDirectory, database),
        launchAuthority: new WorkflowLaunchAuthority(database, authority, f.launchAuthority.launchAuthority() as { objectId: string; authorityHash: string }),
      });
      expect(await runtime.run()).toEqual({ status: "completed", result: value, terminalKey: saved.terminalKey });
      expect(database.readCompletionIntent()).toEqual(saved);
      expect(database.listOperations()).toHaveLength(1);
      expect(database.listAttempts()).toHaveLength(1);
      database.validateIntegrity();
    } finally { database.close(); }
    expect(execute).toHaveBeenCalledOnce();
  } finally { await f.close(); }
});

it.each(["after-completion-intent", "after-root-scope-complete"] as const)(
  "fresh owner finishes %s with the saved result and never calls authored body", async boundary => {
    const f = await semanticRuntimeFixture(source(false), "completion-boundary");
    try {
      await expect(f.runtime({
        command: { async execute() { return { ok: true, exitCode: 0, durationMs: 1, output: "once" }; } },
        faultInjector(point) { if (point === boundary) throw new WorkflowSemanticEngineCrashError(point); },
      }).run()).rejects.toBeInstanceOf(WorkflowSemanticEngineCrashError);
      const body = vi.fn(() => { throw new Error("Authored control must not run"); });
      expect(await new WorkflowSemanticEngine(f.database, []).run(body))
        .toMatchObject({ status: "completed", result: false });
      expect(body).not.toHaveBeenCalled();
      expect(await new WorkflowSemanticEngine(f.database, []).run(body))
        .toMatchObject({ status: "completed", result: false });
      f.database.validateIntegrity();
    } finally { await f.close(); }
  },
);

it("a failure after the completion intent stays recoverable through the actual coordinator", async () => {
  const f = await semanticRuntimeFixture(source(false), "completion-coordinator");
  try {
    await expect(f.runtime({
      command: { async execute() { return { ok: true, exitCode: 0, durationMs: 1, output: "once" }; } },
      faultInjector(point) { if (point === "after-completion-intent") throw new Error("lost owner after acceptance"); },
    }).run()).rejects.toThrow("lost owner");
    expect(f.database.readRun().status).toBe("running");
    const saved = f.database.readCompletionIntent();
    // Ordinary process identity is disabled for this SQLite regression.
    const first = new WorkflowRunCoordinator(f.runDirectory, {
      processIdentityCheck: false, inbox: false,
      execute: async database => {
        expect(database.readCompletionIntent()).toEqual(saved);
        throw new Error("publication still unavailable");
      },
    });
    await expect(first.run()).rejects.toThrow("publication still unavailable");
    expect(f.database.readRun().status).toBe("running");
    expect(f.database.readScope(f.database.readRun().rootScopeId)?.status).toBe("active");
    const body = vi.fn(() => { throw new Error("Must not execute"); });
    const next = new WorkflowRunCoordinator(f.runDirectory, {
      processIdentityCheck: false, inbox: false,
      execute: async database => await new WorkflowSemanticEngine(database, []).run(body),
    });
    expect(await next.run()).toMatchObject({ status: "completed" });
    expect(body).not.toHaveBeenCalled();
    f.database.validateIntegrity();
  } finally { await f.close(); }
});

it("refuses changed completion results, terminal keys and post-return operation/worklist admission", async () => {
  const f = await semanticRuntimeFixture(source(false), "completion-fence");
  try {
    await expect(f.runtime({
      command: { async execute() { return { ok: true, exitCode: 0, durationMs: 1, output: "once" }; } },
      faultInjector(point) { if (point === "after-completion-intent") throw new Error("retain intent"); },
    }).run()).rejects.toThrow("retain intent");
    const saved = f.database.readCompletionIntent()!;
    const revision = f.database.readRun().revision;
    expect(() => f.database.recordCompletionIntent({ result: true, terminalKey: saved.terminalKey, at: AT })).toThrow("changed on retry");
    expect(() => f.database.recordCompletionIntent({ result: false, terminalKey: `sha256:${"f".repeat(64)}`, at: AT })).toThrow("changed on retry");
    expect(f.database.recordCompletionIntent({ result: false, terminalKey: saved.terminalKey, at: AT })).toEqual(saved);
    expect(() => f.database.claimOperation({
      expectedRevision: revision, scopeId: saved.rootScopeId, cursor: 1, kind: "command",
      sourceSite: "late", semanticInputHash: saved.intentHash, at: AT,
    })).toThrow("fences new operations");
    expect(() => f.database.registerWorklist({
      expectedRevision: revision, sourceSite: "late", occurrence: 0, items: [{ key: "late", label: "Late" }], at: AT,
    })).toThrow("fences new worklists");
    expect(f.database.readRun().revision).toBe(revision);
    expect(f.database.listOperations()).toHaveLength(1);
    expect(f.database.listWorklists()).toHaveLength(0);
  } finally { await f.close(); }
});

it.each(["record", "authority", "terminal", "unsettled"] as const)("refuses %s corruption before completing", async mode => {
  const f = await semanticRuntimeFixture(source(false), "completion-integrity");
  try {
    await expect(f.runtime({
      command: { async execute() { return { ok: true, exitCode: 0, durationMs: 1, output: "once" }; } },
      faultInjector(point) { if (point === "after-completion-intent") throw new Error("retain intent"); },
    }).run()).rejects.toThrow("retain intent");
    const sql = new DatabaseSync(f.database.databasePath);
    try {
      if (mode === "record") sql.exec("UPDATE run_completion_intents SET record_json = json_set(record_json, '$.result', 1)");
      if (mode === "authority") sql.exec(`UPDATE runs SET context_identity_hash = 'sha256:${"f".repeat(64)}'`);
      if (mode === "terminal") sql.exec(`UPDATE operations SET call_key = 'sha256:${"f".repeat(64)}'`);
      if (mode === "unsettled") sql.exec("UPDATE attempts SET status = 'running', ended_at = NULL");
    } finally { sql.close(); }
    await expect(new WorkflowSemanticEngine(f.database, []).run(() => false)).rejects.toThrow();
    expect(f.database.readRun().status).not.toBe("completed");
  } finally { await f.close(); }
});

it("cannot record completion before a live effect or active worklist settles", async () => {
  const f = await semanticRuntimeFixture(source(false), "completion-quiescence");
  try {
    f.database.transitionRun(f.database.readRun().revision, { status: "running", at: AT });
    const root = f.database.readScope(f.database.readRun().rootScopeId)!;
    f.database.registerWorklist({ expectedRevision: f.database.readRun().revision,
      sourceSite: "active", occurrence: 0, items: [{ key: "one", label: "One" }], at: AT });
    expect(() => f.database.recordCompletionIntent({ terminalKey: root.seedKey, result: false, at: AT }))
      .toThrow("unsettled semantic work");
    expect(f.database.readCompletionIntent()).toBeUndefined();
  } finally { await f.close(); }
});

it("cancellation and explicit stop preserve the saved result without completing", async () => {
  const f = await semanticRuntimeFixture(source(false), "completion-cancel");
  const signal = new AbortController();
  try {
    expect(await f.runtime({
      signal: signal.signal,
      command: { async execute() { return { ok: true, exitCode: 0, durationMs: 1, output: "once" }; } },
      faultInjector(point) { if (point === "after-completion-intent") signal.abort(new Error("owner cancelled")); },
    }).run()).toMatchObject({ status: "paused" });
    expect(f.database.readCompletionIntent()?.result).toBe(false);
    f.database.transitionRun(f.database.readRun().revision, { status: "stopped", reason: { message: "explicit stop" }, at: AT });
    await expect(new WorkflowSemanticEngine(f.database, []).run(() => false))
      .rejects.toThrow("already stopped");
    f.database.validateIntegrity();
  } finally { await f.close(); }
});
