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

const ProducerResult = s.object({
  summary: s.string({ minLength: 1, maxLength: 8_000 }),
});

const ReceiverResult = s.object({
  status: s.enum(["applied", "conflicted", "rejected"]),
  changedPaths: s.array(s.safePath(), {
    maxItems: 256,
    uniqueItems: true,
  }),
  reason: s.optional(s.string({ minLength: 1, maxLength: 2_000 })),
});

const createPlan = agent({
  profile: "builtin:researcher",
  network: "research",
  output: Plan,
});

const executePoint = agent({
  profile: "builtin:implementer",
  workspace: "proposal",
  network: "research",
  output: PointOutcome,
});

const revisePlan = agent({
  profile: "builtin:implementer",
  workspace: "proposal",
  network: "research",
  output: Plan,
});

const finalize = agent({
  profile: "builtin:proposal-producer",
  workspace: "proposal",
  network: "research",
  output: ProducerResult,
});

const receive = agent({
  profile: "builtin:proposal-receiver",
  output: ReceiverResult,
});

function duplicatePointId(
  points: readonly PlanPoint[],
): string | undefined {
  return points.find((point, index) =>
    points.findIndex(other => other.id === point.id) !== index)?.id;
}

export default workflow({
  description:
    "Plan stable sequential points, execute them in one durable proposal, replan from evidence, curate once, verify clean F, settle once, and apply safely.",
  input: s.object({
    objective: s.string({ minLength: 1, maxLength: 20_000 }),
  }),
  output: ReceiverResult,
  concurrency: 1,

  async run(flow, { objective }): Promise<Infer<typeof ReceiverResult>> {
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
    let planArtifact = initial;
    let latestPoint: AgentResult<PointOutcome, "proposal"> | null = null;
    let planRevision = 1;
    let pointIndex = 0;
    let replans = 0;
    let admissions = 0;
    let status: "ready" | "blocked" | "failed" = "ready";
    let summary = plan.summary;
    let ledger: LedgerEntry[] = [];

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
        async (): Promise<AgentResult<PointOutcome, "proposal"> | null> => {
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
                  "Do not call producer_handoff; a later finalizer owns the single proposal handoff.",
                ].join("\n\n"),
                artifacts: {
                  currentPlan: planArtifact,
                  ...(latestPoint ? { priorPoint: latestPoint } : {}),
                },
              }));

            latestPoint = result;
            const matches = result.output.pointId === point.id;
            const outcome: PointOutcome["outcome"] = matches
              ? result.output.outcome
              : "failed";
            summary = matches
              ? result.output.summary
              : `Point agent returned ${result.output.pointId} while executing ${point.id}.`;
            ledger = [...ledger, {
              planRevision,
              pointId: point.id,
              outcome,
              summary,
            }].slice(-64);

            if (outcome === "completed" || outcome === "skipped") {
              pointIndex++;
              continue;
            }
            if (outcome === "replan" && replans < 8) {
              admissions++;
              return result;
            }
            status = outcome === "failed" ? "failed" : "blocked";
            summary = result.output.blocker ?? summary;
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
          "Omit completed point IDs unless new evidence genuinely requires revisiting them.",
          "Do not call producer_handoff.",
        ].join("\n\n"),
        artifacts: {
          currentPlan: planArtifact,
          completedPoint: replanRequest,
        },
      });
      const duplicate = duplicatePointId(replanned.output.points);
      if (duplicate !== undefined) {
        status = "failed";
        summary = `Replanned plan contains duplicate point ID ${duplicate}.`;
        continue;
      }
      plan = replanned.output;
      planArtifact = replanned;
      planRevision++;
      replans++;
      pointIndex = 0;
      summary = plan.summary;
    }

    if (
      status === "ready"
      && pointIndex < plan.points.length
      && admissions >= 64
    ) {
      status = "blocked";
      summary = "The point admission limit was reached.";
    }

    const produced = await flow.agent(finalize, {
      prompt: [
        `Objective: ${objective}`,
        `Execution status: ${status}`,
        `Execution summary: ${summary}`,
        `Plan revision: ${planRevision}`,
        `Ledger: ${JSON.stringify(ledger)}`,
        `Final checks: ${JSON.stringify(plan.finalChecks)}`,
        "Inspect the accumulated proposal W and run any still-relevant bounded final checks.",
        "Do not redo completed point work.",
        "Call producer_handoff exactly once with all actual intended paths, checks, known noise, and unresolved questions.",
        "If the host workspace is exactly unchanged from Q, make an explicit empty handoff with intendedPaths: [].",
      ].join("\n\n"),
      artifacts: {
        currentPlan: planArtifact,
        latestEvidence: latestPoint ?? planArtifact,
      },
    });

    const curated = await flow.agent(receive, {
      prompt: [
        `Objective: ${objective}`,
        `Plan revision: ${planRevision}`,
        `Execution status: ${status}`,
        `Ledger: ${JSON.stringify(ledger)}`,
        "Curate the one immutable execute-plan proposal through the active typed tools.",
        "Classify every non-protected observed change and retain useful completed point work.",
        "Finalize complete coverage, review clean verification and execution evidence, then commit exactly one disposition.",
        "An empty proposal is valid only when host inventory proves Q and P are identical.",
        "Report the durable live-application outcome returned by that disposition.",
      ].join("\n\n"),
      artifacts: {
        currentPlan: planArtifact,
        producer: produced,
        latestEvidence: latestPoint ?? planArtifact,
      },
    });
    return curated.output;
  },
});
