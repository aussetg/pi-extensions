// Strict compile fixture for the proposal-native workflow runtime contract.
import {
  agent,
  schema as s,
  workflow,
  type AgentResult,
  type Infer,
} from "pi/workflows";

const OutputDescriptor = s.object({
  id: s.id(),
  kind: s.enum(["finding", "decision", "change", "check", "other"]),
  summary: s.string({ minLength: 1, maxLength: 2_000 }),
});
type OutputDescriptor = Infer<typeof OutputDescriptor>;

const WorkerOutcome = s.object({
  outcome: s.enum(["completed", "handoff", "blocked"]),
  summary: s.string({ minLength: 1, maxLength: 8_000 }),
  outputs: s.array(OutputDescriptor, { maxItems: 16 }),
  nextWork: s.array(
    s.string({ minLength: 1, maxLength: 2_000 }),
    { maxItems: 16 },
  ),
  nextWorkspace: s.enum(["read-only", "proposal"]),
  blocker: s.nullable(s.string({ minLength: 1, maxLength: 4_000 })),
});
type WorkerOutcome = Infer<typeof WorkerOutcome>;

const ReviewOutcome = s.object({
  status: s.enum(["passed", "correction", "blocked"]),
  summary: s.string({ minLength: 1, maxLength: 8_000 }),
  nextWork: s.array(
    s.string({ minLength: 1, maxLength: 2_000 }),
    { maxItems: 16 },
  ),
});
type ReviewOutcome = Infer<typeof ReviewOutcome>;

const Summary = s.object({
  summary: s.string({ minLength: 1, maxLength: 8_000 }),
});
const WorkflowResult = s.object({
  status: s.enum(["completed", "blocked", "budget-exhausted"]),
  summary: s.string({ minLength: 1, maxLength: 8_000 }),
  executionSummary: s.string({ minLength: 1, maxLength: 8_000 }),
  blocker: s.nullable(s.string({ minLength: 1, maxLength: 4_000 })),
  nextWork: s.array(s.string({ minLength: 1, maxLength: 2_000 }), { maxItems: 16 }),
  outputs: s.array(OutputDescriptor, { maxItems: 64 }),
});

const inspectGoal = agent({
  profile: "builtin:researcher",
  network: "research",
  output: WorkerOutcome,
});

const implementGoal = agent({
  profile: "builtin:implementer",
  access: "write",
  network: "research",
  output: WorkerOutcome,
});

const reviewGoal = agent({
  profile: "builtin:reviewer",
  access: "read",
  output: ReviewOutcome,
});

const finalize = agent({
  profile: "builtin:implementer",
  access: "read",
  network: "research",
  output: Summary,
});

export default workflow({
  description:
    "Pursue an open-ended objective through bounded handoffs and corrections in one durable proposal, then submit it for automatic settlement.",
  input: s.object({
    objective: s.string({ minLength: 1, maxLength: 20_000 }),
  }),
  output: WorkflowResult,
  concurrency: 1,

  async run(flow, { objective }): Promise<Infer<typeof WorkflowResult>> {
    let summary = "Goal work has not started.";
    let nextWork: readonly string[] = [objective];
    let outputs: OutputDescriptor[] = [];
    let readCompleted = false;
    let mutationRequired = false;
    let readLimitReached = false;
    let status: "completed" | "blocked" | "budget-exhausted" = "budget-exhausted";
    let blocker: string | null = null;

    for (
      let iteration = 0;
      iteration < 8 && !readCompleted && !mutationRequired;
      iteration++
    ) {
      const worker: AgentResult<WorkerOutcome> =
        await flow.agent(inspectGoal, {
        prompt: [
          `Objective: ${objective}`,
          `Read-only handoff ${iteration + 1} of at most 8.`,
          `Explicit next work: ${JSON.stringify(nextWork)}`,
          `Accumulated outputs: ${JSON.stringify(outputs)}`,
          "Inspect, research, or synthesize without editing the project.",
          "Return completed only when the objective needs no project mutation.",
          "Return handoff with nextWorkspace=proposal when remaining work needs mutation or project commands.",
          "Return handoff with nextWorkspace=read-only only for a genuinely fresh read-only task.",
          "Return blocked only for a concrete unresolved blocker.",
        ].join("\n\n"),
      });
      summary = worker.output.summary;
      nextWork = worker.output.nextWork;
      outputs = [...outputs, ...worker.output.outputs].slice(-64);

      if (worker.output.outcome === "completed") {
        readCompleted = true;
        status = "completed";
      } else if (
        worker.output.outcome === "handoff"
        && worker.output.nextWorkspace === "proposal"
      ) {
        mutationRequired = true;
      } else if (worker.output.outcome === "blocked") {
        status = "blocked";
        blocker = worker.output.blocker ?? summary.slice(0, 4_000);
        readLimitReached = true;
        break;
      }
    }
    if (!readCompleted && !mutationRequired && !readLimitReached) {
      readLimitReached = true;
      summary =
        "The read-only handoff limit was reached without evidence of completion.";
    }

    let correctionCount = 0;
    let proposalCompleted = false;
    let latestProposalWorker: AgentResult<WorkerOutcome> | null = null;
    let latestReview: AgentResult<ReviewOutcome> | null = null;

    if (mutationRequired) {
      for (
        let attempt = 0;
        attempt < 3 && !proposalCompleted;
        attempt++
      ) {
        let workerNextWork = nextWork;
        let attemptCompleted = false;

        for (
          let workerIndex = 0;
          workerIndex < 3 && !attemptCompleted;
          workerIndex++
        ) {
          const worker: AgentResult<WorkerOutcome> =
            await flow.agent(implementGoal, {
            title: `Goal attempt ${attempt + 1}.${workerIndex + 1}`,
            prompt: [
              `Objective: ${objective}`,
              `Proposal correction attempt ${attempt + 1} of at most 3.`,
              `Worker handoff ${workerIndex + 1} of at most 3 in this attempt.`,
              `Corrections already requested: ${correctionCount}.`,
              `Explicit next work: ${JSON.stringify(workerNextWork)}`,
              `Accumulated outputs: ${JSON.stringify(outputs)}`,
              latestReview
                ? `Prior review: ${JSON.stringify(latestReview.output)}`
                : "No prior proposal review exists.",
              "Work in the current shared proposal W and preserve useful prior progress.",
              "Run relevant bounded checks.",
              "Return completed only when this attempt is ready for independent review.",
              "Return handoff for one fresh worker or blocked with an exact reason.",
            ].join("\n\n"),
          });
          latestProposalWorker = worker;
          summary = worker.output.summary;
          nextWork = worker.output.nextWork;
          workerNextWork = worker.output.nextWork;
          outputs = [...outputs, ...worker.output.outputs].slice(-64);
          attemptCompleted = worker.output.outcome !== "handoff";
        }

        if (!latestProposalWorker) {
          throw new Error("Proposal worker loop produced no evidence.");
        }
        if (latestProposalWorker.output.outcome === "blocked") {
          status = "blocked";
          blocker = latestProposalWorker.output.blocker ?? summary.slice(0, 4_000);
          break;
        }
        if (!attemptCompleted) {
          summary =
            "The shared proposal worker handoff limit was reached.";
          nextWork = [
            "Review the accumulated work and complete the remaining objective.",
          ];
          break;
        }

        const review: AgentResult<ReviewOutcome> =
          await flow.agent(reviewGoal, {
          title: `Goal review ${attempt + 1}`,
          prompt: [
            `Objective: ${objective}`,
            `Proposal attempt ${attempt + 1} of at most 3.`,
            `Proposal summary: ${summary}`,
            `Claimed next work: ${JSON.stringify(nextWork)}`,
            `Accumulated outputs: ${JSON.stringify(outputs)}`,
            "Inspect current proposal W without editing it.",
            "Review objective coverage, scope, correctness, and available check evidence.",
            "Return passed only when the accumulated work is ready for fixed host selection and clean verification.",
            "Otherwise return a concrete bounded correction plan.",
          ].join("\n\n"),
        });
        latestReview = review;
        summary = review.output.summary;
        nextWork = review.output.nextWork;
        if (review.output.status === "passed") {
          proposalCompleted = true;
          status = "completed";
        } else if (review.output.status === "blocked") {
          status = "blocked";
          blocker = summary.slice(0, 4_000);
          break;
        } else {
          correctionCount++;
        }
      }
      if (!proposalCompleted && status === "budget-exhausted") {
        summary =
          `Goal correction limit reached. Last review: ${summary}`.slice(0, 8_000);
      }
    }

    const produced = await flow.agent(finalize, {
      prompt: [
        `Objective: ${objective}`,
        `Read-only completion: ${readCompleted}`,
        `Proposal completion: ${proposalCompleted}`,
        `Read limit or blocker: ${readLimitReached}`,
        `Final summary: ${summary}`,
        `Accumulated outputs: ${JSON.stringify(outputs)}`,
        `Remaining work: ${JSON.stringify(nextWork)}`,
        `Execution status: ${status}`,
        "Inspect accumulated W without editing it. Summarize existing check evidence and disclose checks that remain unrun.",
        "Do not redo completed work.",
        "Finish with a concise downstream handoff. The runtime owns final capture and settlement.",
      ].join("\n\n"),
    });

    return {
      status,
      summary: produced.output.summary,
      executionSummary: summary,
      blocker,
      nextWork: [...nextWork],
      outputs,
    };
  },
});
