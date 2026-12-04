// Strict compile fixture for the proposal-native workflow runtime contract.
import {
  agent,
  schema as s,
  workflow,
  type AgentResult,
  type Infer,
} from "pi/workflows";

const Check = s.string({ minLength: 1, maxLength: 2_000 });

const PlanPoint = s.object({
  id: s.id(),
  objective: s.string({ minLength: 1, maxLength: 2_000 }),
  checks: s.array(Check, { maxItems: 16 }),
});
type PlanPoint = Infer<typeof PlanPoint>;

const Plan = s.object({
  summary: s.string({ minLength: 1, maxLength: 8_000 }),
  points: s.array(PlanPoint, { maxItems: 24 }),
  finalChecks: s.array(Check, { maxItems: 32 }),
});
type Plan = Infer<typeof Plan>;

const PointEvidence = s.object({
  id: s.id(),
  summary: s.string({ minLength: 1, maxLength: 2_000 }),
});

const PointOutcome = s.object({
  outcome: s.enum(["completed", "skipped", "blocked", "replan", "failed"]),
  pointId: s.id(),
  summary: s.string({ minLength: 1, maxLength: 8_000 }),
  evidence: s.array(PointEvidence, { maxItems: 32 }),
  nextWork: s.array(
    s.string({ minLength: 1, maxLength: 2_000 }),
    { maxItems: 16 },
  ),
  blocker: s.nullable(s.string({ minLength: 1, maxLength: 4_000 })),
});
type PointOutcome = Infer<typeof PointOutcome>;

interface LedgerEntry {
  planRevision: number;
  pointId: string;
  outcome: PointOutcome["outcome"];
  summary: string;
}

const Summary = s.object({
  summary: s.string({ minLength: 1, maxLength: 8_000 }),
});
const WorkflowResult = s.object({
  status: s.enum(["completed", "incomplete", "blocked", "failed", "budget-exhausted"]),
  summary: s.string({ minLength: 1, maxLength: 8_000 }),
  executionSummary: s.string({ minLength: 1, maxLength: 8_000 }),
  nextWork: s.array(Check, { maxItems: 64 }),
  ledger: s.array(s.object({
    planRevision: s.integer({ minimum: 1, maximum: 9 }),
    pointId: s.id(),
    outcome: s.enum(["completed", "skipped", "blocked", "replan", "failed"]),
    summary: s.string({ minLength: 1, maxLength: 8_000 }),
  }), { maxItems: 64 }),
});

const createPlan = agent({
  profile: "builtin:researcher",
  network: "research",
  output: Plan,
});

const executePoint = agent({
  profile: "builtin:implementer",
  access: "write",
  network: "research",
  output: PointOutcome,
});

const revisePlan = agent({
  profile: "builtin:implementer",
  access: "read",
  network: "research",
  output: Plan,
});

const finalize = agent({
  profile: "builtin:implementer",
  access: "read",
  network: "research",
  output: Summary,
});

function duplicatePointId(
  points: readonly PlanPoint[],
): string | undefined {
  return points.find((point, index) =>
    points.findIndex(other => other.id === point.id) !== index)?.id;
}

export default workflow({
  description:
    "Plan stable sequential points, execute them in one durable proposal, replan from evidence, and submit it for automatic settlement.",
  input: s.object({
    objective: s.string({ minLength: 1, maxLength: 20_000 }),
  }),
  output: WorkflowResult,
  concurrency: 1,

  async run(flow, { objective }): Promise<Infer<typeof WorkflowResult>> {
    const initial = await flow.agent(createPlan, {
      prompt: [
        `Objective: ${objective}`,
        "Inspect the immutable project and return an executable sequential plan.",
        "Every point needs a stable lowercase ID, one bounded objective, and concrete checks.",
        "Keep points independently finishable and order them by dependency.",
        "Final checks must cover the whole plan. Return an empty point list when the objective is already satisfied.",
      ].join("\n\n"),
    });

    let plan: Plan = initial.output;
    let planRevision = 1;
    let pointIndex = 0;
    let replans = 0;
    let admissions = 0;
    let status: "ready" | "blocked" | "failed" = "ready";
    let summary = plan.summary;
    let ledger: LedgerEntry[] = [];
    const completed = new Map<string, PlanPoint>();
    let nextWork: string[] = [];
    let budgetExhausted = false;

    const initialDuplicate = duplicatePointId(plan.points);
    if (initialDuplicate !== undefined) {
      status = "failed";
      summary = `Initial plan contains duplicate point ID ${initialDuplicate}.`;
    }

    for (
      let pass = 0;
      pass < 9
      && admissions < 64
      && status === "ready"
      && pointIndex < plan.points.length;
      pass++
    ) {
      const remaining = plan.points.slice(pointIndex).filter(point =>
        !ledger.some(entry =>
          entry.pointId === point.id && entry.outcome === "completed"));
      const replanRequest = await flow.unroll(
        remaining.map(point => ({
          key: point.id,
          label: point.objective,
        })),
        async (): Promise<AgentResult<PointOutcome> | null> => {
          for (
            ;
            admissions < 64
            && status === "ready"
            && pointIndex < plan.points.length;
            admissions++
          ) {
            const point = plan.points[pointIndex];
            if (!point) throw new Error(`Plan point ${pointIndex} disappeared.`);
            if (ledger.some(entry =>
              entry.pointId === point.id && entry.outcome === "completed")) {
              pointIndex++;
              continue;
            }

            const result = await flow.item(point.id, async () =>
              await flow.agent(executePoint, {
                title: `Point ${point.id}`,
                prompt: [
                  `Overall objective: ${objective}`,
                  `Plan revision ${planRevision}; point ${pointIndex + 1}/${plan.points.length}.`,
                  `Stable point ID: ${point.id}`,
                  `Point objective: ${point.objective}`,
                  `Point checks: ${JSON.stringify(point.checks)}`,
                  `Whole-plan final checks: ${JSON.stringify(plan.finalChecks)}`,
                  `Completed-point ledger: ${JSON.stringify(ledger)}`,
                  "Work only on this bounded point in the current proposal W.",
                  "Preserve completed work from earlier points and run relevant checks.",
                  "Return completed only with evidence. Otherwise return skipped, blocked, replan, or failed.",
                ].join("\n\n"),
              }));

            const matches = result.output.pointId === point.id;
            const outcome: PointOutcome["outcome"] = matches
              ? result.output.outcome
              : "failed";
            summary = matches
              ? result.output.summary
              : `Point agent returned ${result.output.pointId} while executing ${point.id}.`;
            nextWork = [...result.output.nextWork];
            ledger = [...ledger, {
              planRevision,
              pointId: point.id,
              outcome,
              summary,
            }].slice(-64);

            if (outcome === "completed" || outcome === "skipped") {
              if (outcome === "completed") completed.set(point.id, point);
              pointIndex++;
              continue;
            }
            if (outcome === "replan" && replans < 8) {
              admissions++;
              return result;
            }
            status = outcome === "failed" ? "failed" : "blocked";
            if (matches) summary = result.output.blocker ?? summary;
            budgetExhausted = outcome === "replan" && replans >= 8;
            admissions++;
            return null;
          }
          return null;
        },
        { title: `Plan r${planRevision}` },
      );

      if (!replanRequest) continue;
      const replanned = await flow.agent(revisePlan, {
        title: `Replan ${planRevision + 1}`,
        prompt: [
          `Overall objective: ${objective}`,
          `Current plan revision: ${planRevision}.`,
          `Replan request: ${JSON.stringify(replanRequest.output.nextWork)}`,
          `Completed-point ledger: ${JSON.stringify(ledger)}`,
          "Inspect current proposal W but do not edit it.",
          "Return a fresh plan for only the remaining work.",
          "Completed point IDs are final. Use a new ID for any correction to completed work.",
          "A retained completed ID must keep its exact objective and checks.",
        ].join("\n\n"),
      });
      const duplicate = duplicatePointId(replanned.output.points);
      if (duplicate !== undefined) {
        status = "failed";
        summary = `Replanned plan contains duplicate point ID ${duplicate}.`;
        continue;
      }
      const changedCompleted = replanned.output.points.find(point => {
        const prior = completed.get(point.id);
        return prior && (prior.objective !== point.objective
          || JSON.stringify(prior.checks) !== JSON.stringify(point.checks));
      });
      if (changedCompleted) {
        status = "failed";
        summary = `Replan changes completed point ${changedCompleted.id}; correction work requires a new ID.`;
        nextWork = [changedCompleted.objective, ...nextWork].slice(0, 64);
        continue;
      }
      plan = replanned.output;
      planRevision++;
      replans++;
      pointIndex = 0;
      summary = plan.summary;
    }

    if (
      status === "ready"
      && pointIndex < plan.points.length
    ) {
      status = "blocked";
      budgetExhausted = true;
      summary = "The point admission limit was reached.";
    }

    const remainingWork = [
      ...nextWork,
      ...plan.points.filter(point => !completed.has(point.id)).map(point => point.objective),
    ].filter((work, index, all) => all.indexOf(work) === index).slice(0, 64);
    const outcome = budgetExhausted ? "budget-exhausted"
      : status !== "ready" ? status
      : remainingWork.length ? "incomplete" : "completed";
    const produced = await flow.agent(finalize, {
      prompt: [
        `Objective: ${objective}`,
        `Execution status: ${outcome}`,
        `Execution summary: ${summary}`,
        `Plan revision: ${planRevision}`,
        `Ledger: ${JSON.stringify(ledger)}`,
        `Final checks: ${JSON.stringify(plan.finalChecks)}`,
        "Inspect the accumulated proposal W without editing it.",
        "Summarize existing check evidence and disclose checks that remain unrun.",
        "Do not redo completed point work.",
        "Finish with a concise downstream handoff. The runtime owns final capture and settlement.",
      ].join("\n\n"),
    });

    return {
      status: outcome,
      summary: produced.output.summary,
      executionSummary: summary,
      nextWork: remainingWork,
      ledger,
    };
  },
});
