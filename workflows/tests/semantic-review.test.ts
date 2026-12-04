import { describe, expect, it, vi } from "vitest";
import { semanticRuntimeFixture, SEMANTIC_TEST_AT as AT } from "./fixtures/semantic-runtime.js";
import path from "node:path";
import { WorkflowSemanticEngine, WorkflowSemanticEngineCrashError } from "../src/runtime/semantic-engine.js";
import { WorkflowProductionAskExecutor } from "../src/runtime/production-effects.js";
import { DatabaseSync } from "../src/persistence/sqlite.js";
import type { WorkflowControlRequestRecord } from "../src/persistence/run-database-types.js";

const SOURCE = `
import { schema as s, workflow } from "pi/workflows";
export default workflow({
  description: "Semantic boundary regression.", input: s.object({}), output: s.object({}),
  async run(_flow, _input) { return {}; }
});`;
const COMMAND = `
import { command, schema as s, workflow } from "pi/workflows";
const inspect = command({ profile: "user:probe", effect: "read-only", output: "text" });
export default workflow({
  description: "Command boundary regression.", input: s.object({}), output: s.object({}),
  async run(flow, _input) { await flow.command(inspect); return {}; }
});`;
const ASK = `
import { schema as s, workflow } from "pi/workflows";
export default workflow({
  description: "Worklist human boundary.", input: s.object({}), output: s.object({}),
  async run(flow, _input) {
    await flow.unroll([{ key: "one", label: "One" }, { key: "two", label: "Two" }], async () => {
      await flow.item("one", async () => {
        await flow.ask({ prompt: "Continue?", response: s.object({ yes: s.boolean() }) });
      });
      await flow.item("two", async () => true);
    });
    return {};
  }
});`;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

describe("reviewed semantic boundaries", () => {
  it("retains a terminal command attempt and refuses relaunch before settlement", async () => {
    const f = await semanticRuntimeFixture(COMMAND, "attempt-boundary");
    const execute = vi.fn(async () => ({ ok: true, exitCode: 0, durationMs: 1, output: "result" }));
    const settle = vi.spyOn(f.database, "settleEffect").mockImplementation(() => {
      throw new WorkflowSemanticEngineCrashError("after-effect-settled");
    });
    try {
      await expect(f.runtime({ command: { execute } }).run()).rejects.toBeInstanceOf(WorkflowSemanticEngineCrashError);
      expect(execute).toHaveBeenCalledOnce();
      expect(f.database.listAttempts()).toMatchObject([{ status: "completed" }]);
      const attempt = f.database.listAttempts()[0]!;
      settle.mockRestore();
      await expect(f.runtime({ command: { execute } }).run()).rejects.toThrow("requires reconciliation");
      expect(execute).toHaveBeenCalledOnce();
      expect(f.database.readAttempt(attempt.attemptId)).toEqual(attempt);
      expect(f.database.readEffectSettlement(attempt.operationId)).toBeUndefined();
      f.database.validateIntegrity();
    } finally { settle.mockRestore(); await f.close(); }
  });

  it.each(["root", "nested"] as const)("drains %s host effects before returning cancellation", async where => {
    const source = where === "root" ? COMMAND : COMMAND.replace(
      "await flow.command(inspect);",
      'await flow.parallel({ first: async () => await flow.command(inspect), second: async () => true });',
    );
    const f = await semanticRuntimeFixture(source, `drain-${where}`);
    const controller = new AbortController(), entered = deferred(), release = deferred();
    let active = false, returned = false;
    const pending = f.runtime({
      signal: controller.signal,
      command: { async execute() {
        active = true; entered.resolve();
        await release.promise; // Deliberately noncooperative shutdown.
        active = false;
        return { ok: true, exitCode: 0, durationMs: 1, output: "late" };
      } },
    }).run().then(outcome => { returned = true; return outcome; });
    try {
      await entered.promise;
      controller.abort(new Error("cancel while issued"));
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(active).toBe(true);
      expect(returned).toBe(false);
      release.resolve();
      expect(await pending).toMatchObject({ status: "paused" });
      expect(active).toBe(false);
      f.database.validateIntegrity();
    } finally { release.resolve(); await pending; await f.close(); }
  });

  it("propagates control-process failure to the issued effect and drains it", async () => {
    const source = COMMAND.replace(
      "await flow.command(inspect);",
      "await flow.parallel({ issued: async () => await flow.command(inspect), spins: async () => { while (true) {} } }, { concurrency: 2 });",
    );
    const f = await semanticRuntimeFixture(source, "control-drain");
    const entered = deferred(), cancelled = deferred(), release = deferred();
    let returned = false;
    const pending = f.runtime({
      segmentTimeoutMs: 100,
      command: { async execute(request) {
        request.signal.addEventListener("abort", cancelled.resolve, { once: true });
        entered.resolve();
        await release.promise;
        return { ok: true, exitCode: 0, durationMs: 1, output: "late" };
      } },
    }).run().then(outcome => { returned = true; return outcome; });
    try {
      await entered.promise;
      await cancelled.promise;
      expect(returned).toBe(false);
      release.resolve();
      expect(await pending).toMatchObject({ status: "paused" });
    } finally { release.resolve(); await pending; await f.close(); }
  });

  it("observes cancellation after the completion intent", async () => {
    const f = await semanticRuntimeFixture(SOURCE, "completion-boundary");
    const controller = new AbortController();
    try {
      const outcome = await f.runtime({
        signal: controller.signal,
        faultInjector(point) {
          if (point === "after-completion-intent") controller.abort(new Error("cancel final completion"));
        },
      }).run();
      expect(outcome).toMatchObject({ status: "paused" });
      expect(f.database.readScope(f.database.readRun().rootScopeId)?.status).toBe("active");
      expect(f.database.readRun().result).toBeUndefined();
      f.database.validateIntegrity();
    } finally { await f.close(); }
  });

  it.each(["pause", "stop"] as const)("preserves a durable %s received after the completion intent", async kind => {
    const f = await semanticRuntimeFixture(SOURCE, `completion-${kind}`);
    try {
      expect(await f.runtime({ faultInjector: async point => {
        if (point !== "after-completion-intent") return;
        f.database.enqueueControlRequest({
          requestId: `completion_${kind}`, runId: f.runId, kind,
          actor: "human:test", status: "pending", requestedAt: AT,
        });
        expect(f.database.processControlRequest(`completion_${kind}`, AT).status).toBe("processed");
      } }).run()).toMatchObject({ status: kind === "pause" ? "paused" : "stopped" });
      expect(f.database.readRun().result).toBeUndefined();
      expect(f.database.readScope(f.database.readRun().rootScopeId)?.status)
        .toBe(kind === "pause" ? "active" : "cancelled");
      f.database.validateIntegrity();
    } finally { await f.close(); }
  });

  it("resumes an ask in a worklist from the same item and cursor", async () => {
    const f = await semanticRuntimeFixture(ASK, "worklist-ask");
    try {
      expect(await f.runtime({ ask: new WorkflowProductionAskExecutor(f.database) }).run())
        .toMatchObject({ status: "waiting" });
      const interaction = f.database.listWaitingHumanInteractions()[0]!;
      const worklist = f.database.listWorklists()[0]!;
      expect(worklist.status).toBe("active");
      expect(f.database.listWorklistItems(worklist.worklistId).map(item => item.status)).toEqual(["active", "pending"]);
      f.database.enqueueControlRequest({
        requestId: "response_worklist", runId: f.runId, kind: "ask-response",
        targetId: interaction.interactionId, challengeHash: interaction.challengeHash, value: { yes: true },
        actor: "human:test", status: "pending", requestedAt: AT,
      });
      expect(f.database.processControlRequest("response_worklist", AT).status).toBe("processed");
      expect(await f.runtime({ ask: new WorkflowProductionAskExecutor(f.database) }).run())
        .toMatchObject({ status: "completed", result: {} });
      expect(f.database.listWorklists()).toMatchObject([{ worklistId: worklist.worklistId, status: "completed" }]);
      expect(f.database.listOperations()).toHaveLength(1);
      f.database.validateIntegrity();
    } finally { await f.close(); }
  });

  it.each(["item", "between-items"] as const)("preserves worklist cancellation at %s", async where => {
    const source = ASK.replace(
      'await flow.ask({ prompt: "Continue?", response: s.object({ yes: s.boolean() }) });',
      where === "item" ? "await flow.command(inspect);" : "return true;",
    ).replace(
      'await flow.item("two", async () => true);',
      where === "item" ? 'await flow.item("two", async () => true);'
        : 'await flow.command(inspect); await flow.item("two", async () => true);',
    ).replace('import { schema', 'import { command, schema').replace(
      "export default workflow", 'const inspect = command({ profile: "user:probe", effect: "read-only", output: "text" });\nexport default workflow',
    );
    const f = await semanticRuntimeFixture(source, `worklist-cancel-${where}`);
    const controller = new AbortController(), entered = deferred(), release = deferred();
    const pending = f.runtime({
      signal: controller.signal,
      command: { async execute() {
        entered.resolve(); await release.promise;
        return { ok: true, exitCode: 0, durationMs: 1, output: "late" };
      } },
    }).run();
    try {
      await entered.promise;
      controller.abort(new Error("worklist cancel"));
      release.resolve();
      expect(await pending).toMatchObject({ status: "paused" });
      expect(f.database.listWorklists()).toMatchObject([{ status: "active" }]);
      expect(f.database.listWorklistItems(f.database.listWorklists()[0]!.worklistId).map(item => item.status))
        .toEqual(where === "item" ? ["active", "pending"] : ["completed", "pending"]);
    } finally { release.resolve(); await pending; await f.close(); }
  });

  it.each(["collect", "fail-fast"] as const)("keeps empty maps as identity joins through workspace hooks (%s)", async errors => {
    const f = await semanticRuntimeFixture(SOURCE, `empty-${errors}`);
    const calls: Array<[string, number]> = [];
    const empty = async () => {
      const engine = new WorkflowSemanticEngine(f.database, [], {
        workspaceStructure: {
          fork: async ({ childScopes }) => { calls.push(["fork", childScopes.length]); },
          join: async ({ lanes }) => { calls.push(["join", lanes.length]); },
          completeLane: async () => { throw new Error("Empty maps never create lanes"); },
        },
      });
      return engine.run(async flow => ({
        empty: await flow.map([], async () => { throw new Error("Empty callback"); },
          { sourceSite: "map-empty", key: () => "unused", errors }),
      }));
    };
    try {
      expect(await empty()).toMatchObject({ status: "completed", result: { empty: [] } });
      expect(calls).toEqual([["fork", 0], ["join", 0]]);
      expect(f.database.listPhysicalWorkspaceCheckpoints()).toEqual([]);
      expect(f.database.listWorkspaceEdges()).toEqual([]);
      f.database.validateIntegrity();
    } finally { await f.close(); }
  });

  it("restores a committed empty join after interruption without a new snapshot", async () => {
    const f = await semanticRuntimeFixture(SOURCE, "empty-recovery");
    let interrupted = false;
    const execute = () => new WorkflowSemanticEngine(f.database, [], {
      workspaceStructure: {
        fork: async () => {},
        join: async () => {},
        completeLane: async () => { throw new Error("Unexpected lane"); },
      },
      faultInjector(point) {
        if (point === "after-structural-join" && !interrupted) {
          interrupted = true;
          throw new WorkflowSemanticEngineCrashError(point);
        }
      },
    }).run(async flow => await flow.map([], async () => 1, { sourceSite: "empty", key: () => "unused" }));
    try {
      await expect(execute()).rejects.toBeInstanceOf(WorkflowSemanticEngineCrashError);
      expect(await execute()).toMatchObject({ status: "completed", result: [] });
      expect(f.database.listOperations()).toHaveLength(1);
      expect(f.database.listPhysicalWorkspaceCheckpoints()).toEqual([]);
      f.database.validateIntegrity();
    } finally { await f.close(); }
  });

  it.each(["stop-first", "response-first", "late-write-error"] as const)("applies a human response atomically (%s)", async order => {
    const f = await semanticRuntimeFixture(ASK, `response-${order}`);
    try {
      await f.runtime({ ask: new WorkflowProductionAskExecutor(f.database) }).run();
      const interaction = f.database.listWaitingHumanInteractions()[0]!;
      function apply(requestId: string, kind: WorkflowControlRequestRecord["kind"]) {
        f.database.enqueueControlRequest({
          requestId, runId: f.runId, kind,
          ...(kind === "ask-response" ? { targetId: interaction.interactionId,
            challengeHash: interaction.challengeHash, value: { yes: true } } : {}),
          actor: "human:test", status: "pending", requestedAt: AT,
        });
        return f.database.processControlRequest(requestId, AT);
      }
      if (order === "stop-first") {
        apply("request_stop", "stop");
        const before = f.database.readHumanInteraction(interaction.interactionId);
        expect(apply("request_response", "ask-response").status).toBe("rejected");
        expect(f.database.readHumanInteraction(interaction.interactionId)).toEqual(before);
        expect(f.database.readRun().status).toBe("stopped");
        expect(before?.status).toBe("cancelled");
        expect(f.database.listWaitingHumanInteractions()).toEqual([]);
      } else if (order === "response-first") {
        expect(apply("request_response", "ask-response").status).toBe("processed");
        apply("request_stop", "stop");
        expect(f.database.readHumanInteraction(interaction.interactionId)?.status).toBe("answered");
      } else {
        const before = f.database.readHumanInteraction(interaction.interactionId);
        // Force a failure after the interaction UPDATE. The rejection must
        // roll back its payload, operation state and any intermediate writes.
        const injection = new DatabaseSync(path.join(f.runDirectory, "run.sqlite"));
        try {
          injection.exec(`CREATE TRIGGER reject_response BEFORE UPDATE OF status ON operations
            WHEN NEW.status = 'running' BEGIN SELECT RAISE(ABORT, 'injected operation failure'); END`);
        } finally { injection.close(); }
        expect(apply("request_response", "ask-response").status).toBe("rejected");
        expect(f.database.readHumanInteraction(interaction.interactionId)).toEqual(before);
        expect(f.database.readRun().status).toBe("waiting");
        expect(f.database.readOperation(interaction.operationId)?.status).toBe("waiting");
      }
      f.database.validateIntegrity();
    } finally { await f.close(); }
  });
});
