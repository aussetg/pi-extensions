// Strict compile fixture for the proposal-native workflow runtime contract.
import {
  agent,
  schema as s,
  workflow,
  type Infer,
  type ProposalMeasurement,
} from "pi/workflows";

const MetricTarget = s.object({
  kind: s.enum(["value", "relativeGain", "absoluteGain"]),
  value: s.number(),
});

const MetricImprovement = s.object({
  minimumAbsolute: s.optional(s.number({ minimum: 0 })),
  minimumRelative: s.optional(s.number({ minimum: 0 })),
});

const PrimaryMetric = s.object({
  output: s.id(),
  title: s.optional(s.string({ minLength: 1, maxLength: 192 })),
  direction: s.enum(["minimize", "maximize"]),
  unit: s.optional(s.string({ minLength: 1, maxLength: 192 })),
  format: s.optional(s.enum(["number", "percent", "duration", "bytes"])),
  aggregate: s.optional(s.enum(["median", "mean", "min", "max"])),
  target: s.optional(MetricTarget),
  improvement: s.optional(MetricImprovement),
});

const GuardrailMetric = s.object({
  output: s.id(),
  title: s.optional(s.string({ minLength: 1, maxLength: 192 })),
  direction: s.enum(["minimize", "maximize"]),
  unit: s.optional(s.string({ minLength: 1, maxLength: 192 })),
  format: s.optional(s.enum(["number", "percent", "duration", "bytes"])),
  aggregate: s.optional(s.enum(["median", "mean", "min", "max"])),
  reference: s.enum(["baseline", "best"]),
  maximumAbsoluteRegression: s.optional(s.number({ minimum: 0 })),
  maximumRelativeRegression: s.optional(s.number({ minimum: 0 })),
});

const ObservedMetric = s.object({
  output: s.id(),
  title: s.optional(s.string({ minLength: 1, maxLength: 192 })),
  direction: s.enum(["minimize", "maximize"]),
  unit: s.optional(s.string({ minLength: 1, maxLength: 192 })),
  format: s.optional(s.enum(["number", "percent", "duration", "bytes"])),
  aggregate: s.optional(s.enum(["median", "mean", "min", "max"])),
});

const ExperimentOutcome = s.object({
  hypothesis: s.string({ minLength: 1, maxLength: 4_000 }),
  changeSummary: s.string({ minLength: 1, maxLength: 8_000 }),
  expectedEffect: s.string({ minLength: 1, maxLength: 4_000 }),
  learned: s.string({ minLength: 1, maxLength: 8_000 }),
  nextFocus: s.string({ minLength: 1, maxLength: 4_000 }),
});
type ExperimentOutcome = Infer<typeof ExperimentOutcome>;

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

const experiment = agent({
  profile: "builtin:implementer",
  workspace: "proposal",
  network: "research",
  output: ExperimentOutcome,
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

interface ExperimentLedgerEntry {
  iteration: number;
  disposition: "accepted" | "rejected";
  hypothesis: string;
  changeSummary: string;
  learned: string;
  observations: ProposalMeasurement["observations"];
  evaluation: ProposalMeasurement["evaluation"];
}

export default workflow({
  description:
    "Optimize trusted caller-selected paths through host-measured proposal experiments, exact rollback to the best state, and one final Q→W→P→C→F proposal.",
  input: s.object({
    objective: s.string({ minLength: 1, maxLength: 20_000 }),
    writePaths: s.array(s.safePath(), {
      minItems: 1,
      maxItems: 32,
      uniqueItems: true,
    }),
    evaluator: s.measurementProfile(),
    metrics: s.object({
      primary: PrimaryMetric,
      guardrails: s.optional(s.array(GuardrailMetric, { maxItems: 8 })),
      observe: s.optional(s.array(ObservedMetric, { maxItems: 8 })),
    }),
    sampling: s.optional(s.object({
      warmups: s.integer({ minimum: 0, maximum: 16 }),
      samples: s.integer({ minimum: 1, maximum: 64 }),
    })),
    maxIterations: s.optional(s.integer({ minimum: 1, maximum: 32 })),
  }),
  output: ReceiverResult,
  concurrency: 1,

  async run(flow, args): Promise<Infer<typeof ReceiverResult>> {
    const sampling = args.sampling ?? { warmups: 0, samples: 1 };
    const baseline = await flow.measureProposal(
      args.evaluator,
      args.metrics,
      sampling,
      args.writePaths,
    );
    await flow.settleExperiment({
      measurement: baseline,
      disposition: "accepted",
      learned: "Established the immutable host-measured baseline.",
    });

    let best = baseline;
    let ledger: ExperimentLedgerEntry[] = [];
    let nextFocus = args.objective;
    const maximum = args.maxIterations ?? 8;

    for (
      let iteration = 0;
      iteration < maximum && !best.evaluation.targetReached;
      iteration++
    ) {
      const candidate = await flow.agent(experiment, {
        title: `Experiment ${iteration + 1}`,
        prompt: [
          `Optimization objective: ${args.objective}`,
          `Experiment ${iteration + 1} of at most ${maximum}.`,
          `Exact admitted write paths: ${JSON.stringify(args.writePaths)}`,
          `Metric policy: ${JSON.stringify(args.metrics)}`,
          `Current best observations: ${JSON.stringify(best.observations)}`,
          `Current focus: ${nextFocus}`,
          `Prior experiment ledger: ${JSON.stringify(ledger)}`,
          "Form one explicit hypothesis and make one coherent bounded change in current proposal W.",
          "Modify only the admitted write paths.",
          "Do not retain benchmark outputs, caches, logs, or reports as source changes.",
          "Run only checks needed to make the experiment measurable.",
          "Do not call producer_handoff; the finalizer owns the single handoff.",
        ].join("\n\n"),
      });

      const measured = await flow.measureProposal(
        args.evaluator,
        args.metrics,
        sampling,
        args.writePaths,
      );
      const disposition = measured.evaluation.acceptable
        ? "accepted" as const
        : "rejected" as const;
      const learned = [
        candidate.output.learned,
        measured.evaluation.summary,
      ].join(" ");
      await flow.settleExperiment({
        measurement: measured,
        disposition,
        learned,
      });
      ledger = [...ledger, {
        iteration: iteration + 1,
        disposition,
        hypothesis: candidate.output.hypothesis,
        changeSummary: candidate.output.changeSummary,
        learned,
        observations: measured.observations,
        evaluation: measured.evaluation,
      }].slice(-32);
      if (disposition === "accepted") {
        best = measured;
      }
      nextFocus = candidate.output.nextFocus;
    }

    const produced = await flow.agent(finalize, {
      prompt: [
        `Optimization objective: ${args.objective}`,
        `Exact admitted write paths: ${JSON.stringify(args.writePaths)}`,
        `Baseline observations: ${JSON.stringify(baseline.observations)}`,
        `Best observations: ${JSON.stringify(best.observations)}`,
        `Best evaluation: ${JSON.stringify(best.evaluation)}`,
        `Experiment ledger: ${JSON.stringify(ledger)}`,
        "The host has already restored W after every rejected experiment. Current W is the exact accepted best state.",
        "Run any final bounded source checks, but do not perform another optimization experiment.",
        "Call producer_handoff exactly once with the accepted experiment, metric evidence, actual intended paths, known noise, checks, and unresolved questions.",
        "If no experiment was accepted and W is exactly Q, make an explicit empty handoff with intendedPaths: [].",
      ].join("\n\n"),
    });

    const curated = await flow.agent(receive, {
      prompt: [
        `Optimization objective: ${args.objective}`,
        `Exact admitted write paths: ${JSON.stringify(args.writePaths)}`,
        `Baseline observations: ${JSON.stringify(baseline.observations)}`,
        `Best observations: ${JSON.stringify(best.observations)}`,
        `Experiment ledger: ${JSON.stringify(ledger)}`,
        "Curate the one immutable optimization proposal through the active typed tools.",
        "Promote only source changes from the host-accepted best state and only within admitted paths.",
        "Exclude rejected experiments and generated measurement noise.",
        "Finalize complete coverage, review clean verification and metric evidence, then commit exactly one disposition.",
        "Report the durable live-application outcome returned by that disposition.",
      ].join("\n\n"),
      artifacts: { producer: produced },
    });
    return curated.output;
  },
});
