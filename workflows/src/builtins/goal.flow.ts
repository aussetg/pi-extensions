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

const inspectGoal = agent({
  profile: "builtin:researcher",
  network: "research",
  output: WorkerOutcome,
});

const implementGoal = agent({
  profile: "builtin:implementer",
  workspace: "proposal",
  network: "research",
  output: WorkerOutcome,
});

const reviewGoal = agent({
  profile: "builtin:reviewer",
  workspace: "proposal",
  output: ReviewOutcome,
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

export default workflow({
  description:
    "Pursue an open-ended objective through bounded handoffs and corrections in one durable proposal, then curate, verify, settle, and apply once.",
  input: s.object({
    objective: s.string({ minLength: 1, maxLength: 20_000 }),
  }),
  output: ReceiverResult,
  concurrency: 1,

  async run(flow, { objective }): Promise<Infer<typeof ReceiverResult>> {
    let summary = "Goal work has not started.";
    let nextWork: readonly string[] = [objective];
    let outputs: OutputDescriptor[] = [];
    let latestReadWorker: AgentResult<
      WorkerOutcome,
      "snapshot"
    > | null = null;
    let readCompleted = false;
    let mutationRequired = false;
    let readLimitReached = false;

    for (
      let iteration = 0;
      iteration < 8 && !readCompleted && !mutationRequired;
      iteration++
    ) {
      const worker: AgentResult<WorkerOutcome, "snapshot"> =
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
        ...(latestReadWorker
          ? { artifacts: { priorWorker: latestReadWorker } }
          : {}),
      });
      latestReadWorker = worker;
      summary = worker.output.summary;
      nextWork = worker.output.nextWork;
      outputs = [...outputs, ...worker.output.outputs].slice(-64);

      if (worker.output.outcome === "completed") {
        readCompleted = true;
      } else if (
        worker.output.outcome === "handoff"
        && worker.output.nextWorkspace === "proposal"
      ) {
        mutationRequired = true;
      } else if (worker.output.outcome === "blocked") {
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
    let latestProposalWorker: AgentResult<
      WorkerOutcome,
      "proposal"
    > | null = null;
    let latestReview: AgentResult<ReviewOutcome, "proposal"> | null = null;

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
          const worker: AgentResult<WorkerOutcome, "proposal"> =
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
              "Do not call producer_handoff; the finalizer owns the single handoff.",
            ].join("\n\n"),
            artifacts: {
              priorEvidence:
                latestProposalWorker ?? latestReadWorker!,
            },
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
        if (!attemptCompleted) {
          summary =
            "The shared proposal worker handoff limit was reached.";
          nextWork = [
            "Review the accumulated work and complete the remaining objective.",
          ];
        }

        const review: AgentResult<ReviewOutcome, "proposal"> =
          await flow.agent(reviewGoal, {
          title: `Goal review ${attempt + 1}`,
          prompt: [
            `Objective: ${objective}`,
            `Proposal attempt ${attempt + 1} of at most 3.`,
            `Producer summary: ${summary}`,
            `Claimed next work: ${JSON.stringify(nextWork)}`,
            `Accumulated outputs: ${JSON.stringify(outputs)}`,
            "Inspect current proposal W without editing it.",
            "Review objective coverage, scope, correctness, and available check evidence.",
            "Return passed only when the accumulated work is ready for final host curation and clean verification.",
            "Otherwise return a concrete bounded correction plan.",
          ].join("\n\n"),
          artifacts: { proposalWorker: latestProposalWorker },
        });
        latestReview = review;
        summary = review.output.summary;
        nextWork = review.output.nextWork;
        if (review.output.status === "passed") {
          proposalCompleted = true;
        } else {
          correctionCount++;
        }
      }
      if (!proposalCompleted) {
        summary =
          `Goal correction limit reached. Last review: ${summary}`;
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
        "Inspect accumulated W and run any still-relevant bounded final checks.",
        "Do not redo completed work.",
        "Call producer_handoff exactly once with actual intended paths, checks, known noise, and unresolved questions.",
        "If the objective required no mutation and W is exactly Q, make an explicit empty handoff with intendedPaths: [].",
      ].join("\n\n"),
      artifacts: {
        evidence:
          latestReview ?? latestProposalWorker ?? latestReadWorker!,
      },
    });

    const curated = await flow.agent(receive, {
      prompt: [
        `Objective: ${objective}`,
        `Final summary: ${summary}`,
        `Remaining work: ${JSON.stringify(nextWork)}`,
        "Curate the one immutable goal proposal through the active typed tools.",
        "Retain useful completed work, classify every non-protected observed change, and exclude generated noise.",
        "Finalize complete coverage, review clean verification, and commit exactly one disposition.",
        "An empty proposal is valid only when host inventory proves Q and P are identical.",
        "Report the durable live-application outcome returned by that disposition.",
      ].join("\n\n"),
      artifacts: {
        producer: produced,
        evidence:
          latestReview ?? latestProposalWorker ?? latestReadWorker!,
      },
    });
    return curated.output;
  },
});
