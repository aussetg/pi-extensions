import fs from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Execute the actual authored control; agents/worklists are deterministic
// adapters here, not SDK/physical authority. Registry tests validate schemas.
function builtin(name: string): any {
  const source = fs.readFileSync(`src/builtins/${name}.flow.ts`, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  const api = {
    schema: new Proxy({}, { get: () => () => ({}) }),
    agent: (value: unknown) => value,
    workflow: (value: unknown) => value,
  };
  new Function("require", "exports", compiled)((module: string) => {
    if (module !== "pi/workflows") throw new Error(`Unexpected import ${module}`);
    return api;
  }, exports);
  return (exports as any).default;
}

const point = (id: string, objective = id) => ({ id, objective, checks: ["Check"] });
const plan = (...points: any[]) => ({ summary: "Plan", points, finalChecks: [] });
const pointResult = (pointId: string, outcome: string, nextWork: string[] = []) => ({
  pointId, outcome, summary: outcome, evidence: [], nextWork, blocker: null,
});
const goalResult = (outcome: string, nextWorkspace = "read-only") => ({
  outcome, nextWorkspace, summary: "Work evidence", outputs: [],
  nextWork: outcome === "completed" ? [] : ["Remaining objective"],
  blocker: outcome === "blocked" ? "Concrete blocker" : null,
});

it("optimizer's final summarizer cannot mutate the accepted measured best", async () => {
  let state = 10, calls = 0;
  let best = state;
  const finalizers: any[] = [];
  const result = await builtin("optimize").run({
    measureProposal: async () => ({ observations: { cost: state },
      evaluation: { acceptable: state <= best, targetReached: false } }),
    settleExperiment: async (value: any) => {
      if (value.disposition === "accepted") best = state;
      else state = best;
    },
    agent: async (descriptor: any, invocation: any) => {
      if (invocation.title?.startsWith("Experiment ")) {
        state = ++calls === 1 ? 5 : 20;
        return { output: { hypothesis: "Lower cost", changeSummary: "One edit",
          expectedEffect: "Faster", conclusion: "Host measured", nextFocus: "Check next" } };
      }
      finalizers.push(descriptor);
      if (descriptor.access === "write") state = 99;
      return { output: { summary: "Retained the measured best." } };
    },
  }, { objective: "Improve", evaluator: "project:probe", writePaths: ["src/value"],
    metrics: { primary: { output: "cost", direction: "minimize" } }, maxIterations: 2 });
  expect(finalizers).toMatchObject([{ access: "read" }]);
  expect(state).toBe(5);
  expect(result.summary).toBe("Retained the measured best.");
});

async function executePlan(plans: any[], outcomes: any[]) {
  const executed: string[] = [];
  const finalizers: any[] = [];
  const result = await builtin("execute-plan").run({
    unroll: async (_items: any, body: any) => await body(),
    item: async (_key: string, body: any) => await body(),
    agent: async (descriptor: any, invocation: any) => {
      if (invocation.title?.startsWith("Point ")) {
        executed.push(invocation.title.slice(6));
        return { output: outcomes.shift() };
      }
      if (descriptor.profile === "builtin:researcher" || invocation.title?.startsWith("Replan ")) {
        return { output: plans.shift() };
      }
      finalizers.push(descriptor);
      return { output: { summary: "Done" } };
    },
  }, { objective: "Finish the objective" });
  expect(finalizers).toMatchObject([{ access: "read" }]);
  return { result, executed };
}

describe("workflow-owned builtin outcomes", () => {
  it.each(["objective", "checks"])("refuses changed %s under a completed point ID", async field => {
    const changed = { ...point("a"), [field]: field === "checks" ? ["New check"] : "Correction" };
    const { result, executed } = await executePlan(
      [plan(point("a"), point("b")), plan(changed, point("c"))],
      [pointResult("a", "completed"), pointResult("b", "replan", ["Correction"])],
    );
    expect(executed).toEqual(["a", "b"]);
    expect(result).toMatchObject({ status: "failed", summary: "Done" });
    expect(result.executionSummary).toContain("requires a new ID");
    expect(result.nextWork).toContain("Correction");
  });

  it("allows unchanged completed IDs and new correction IDs without reexecution", async () => {
    const { result, executed } = await executePlan(
      [plan(point("a"), point("b")), plan(point("a"), point("a-fix"))],
      [pointResult("a", "completed"), pointResult("b", "replan"), pointResult("a-fix", "completed")],
    );
    expect(executed).toEqual(["a", "b", "a-fix"]);
    expect(result.status).toBe("completed");
    expect(result.ledger).toHaveLength(3);
  });

  it.each([
    ["duplicate", [plan(point("a"), point("a"))], [], "failed"],
    ["wrong-id", [plan(point("a"))], [pointResult("other", "completed")], "failed"],
    ["skipped", [plan(point("a"))], [pointResult("a", "skipped")], "incomplete"],
    ["blocked", [plan(point("a"))], [{ ...pointResult("a", "blocked"), blocker: "No access" }], "blocked"],
    ["empty", [plan()], [], "completed"],
  ])("retains %s despite an optimistic summary", async (_name, plans, outcomes, status) => {
    const { result } = await executePlan(plans as any[], outcomes as any[]);
    expect(result).toMatchObject({ status, summary: "Done" });
    if (status !== "completed") expect(result.nextWork.length).toBeGreaterThan(0);
  });

  it("retains the exact wrong-ID failure even when the agent supplies a blocker", async () => {
    const { result } = await executePlan([plan(point("a"))], [{
      ...pointResult("other", "blocked"), blocker: "Overwrite failure",
    }]);
    expect(result.executionSummary).toContain("other while executing a");
  });

  it("retains replan budget exhaustion", async () => {
    const { result } = await executePlan(
      Array.from({ length: 9 }, () => plan(point("a"))),
      Array.from({ length: 9 }, () => pointResult("a", "replan", ["Still needed"])),
    );
    expect(result.status).toBe("budget-exhausted");
    expect(result.nextWork).toContain("Still needed");
  });

  it.each([
    ["read-blocked", "blocked", 1, 0],
    ["read-limit", "budget-exhausted", 8, 0],
    ["proposal-blocked", "blocked", 2, 0],
    ["worker-limit", "budget-exhausted", 4, 0],
    ["review-blocked", "blocked", 2, 1],
    ["correction-limit", "budget-exhausted", 4, 3],
    ["read-completed", "completed", 1, 0],
    ["proposal-completed", "completed", 2, 1],
  ])("goal retains %s and remaining work", async (scenario, status, workers, reviews) => {
    let workerCalls = 0, reviewCalls = 0;
    const result = await builtin("goal").run({
      agent: async (descriptor: any, invocation: any) => {
        if (descriptor.profile === "builtin:researcher") {
          workerCalls++;
          return { output: goalResult(scenario === "read-completed" ? "completed"
            : scenario === "read-blocked" ? "blocked" : "handoff",
          scenario.startsWith("read-") ? "read-only" : "proposal") };
        }
        if (invocation.title?.startsWith("Goal attempt")) {
          workerCalls++;
          return { output: goalResult(scenario === "proposal-blocked" ? "blocked"
            : scenario === "worker-limit" ? "handoff" : "completed", "proposal") };
        }
        if (descriptor.profile === "builtin:reviewer") {
          expect(descriptor.access).toBe("read");
          reviewCalls++;
          return { output: {
            status: scenario === "review-blocked" ? "blocked"
              : scenario === "correction-limit" ? "correction" : "passed",
            summary: "Review evidence", nextWork: status === "completed" ? [] : ["Required correction"],
          } };
        }
        expect(descriptor.access).toBe("read");
        return { output: { summary: "Done" } };
      },
    }, { objective: "Finish" });
    expect({ workerCalls, reviewCalls }).toEqual({ workerCalls: workers, reviewCalls: reviews });
    expect(result).toMatchObject({ status, summary: "Done" });
    if (status !== "completed") expect(result.nextWork.length).toBeGreaterThan(0);
    if (status === "blocked") expect(result.blocker).toBeTruthy();
  });
});
