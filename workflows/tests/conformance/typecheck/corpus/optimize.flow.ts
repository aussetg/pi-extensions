// Strict compile fixture for the proposal-native workflow runtime contract.
import { agent, schema as s, workflow, type Infer } from "pi/workflows";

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

const produce = agent({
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
    "Optimize trusted caller-selected paths in one durable proposal, curate once, verify clean F, settle once, and apply safely.",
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
    await flow.agent(produce, {
      prompt: [
        args.objective,
        `Trusted evaluator: ${args.evaluator}`,
        `Metric policy: ${JSON.stringify(args.metrics)}`,
        `Sampling policy: ${JSON.stringify(args.sampling ?? { warmups: 0, samples: 1 })}`,
        `Maximum coherent attempts: ${args.maxIterations ?? 8}`,
        `Exact admitted write paths: ${JSON.stringify(args.writePaths)}`,
        "Measure a baseline, make bounded experiments only within the admitted paths, retain the best acceptable result, and run final measurements and checks.",
        "Do not retain rejected experiments, benchmark outputs, caches, or logs as selected source.",
        "Before finish_work, call producer_handoff exactly once with the accepted experiment, metric evidence, known noise, checks, and unresolved questions.",
      ].join("\n\n"),
    });

    const curated = await flow.agent(receive, {
      prompt: [
        args.objective,
        `Trusted evaluator: ${args.evaluator}`,
        `Metric policy: ${JSON.stringify(args.metrics)}`,
        `Exact admitted write paths: ${JSON.stringify(args.writePaths)}`,
        "Curate the immutable optimization proposal through the active typed tools.",
        "Promote only the best policy-compliant experiment within the admitted paths. Exclude rejected attempts and generated measurement noise.",
        "Finalize complete coverage, review clean verification and metric evidence, then commit exactly one disposition.",
        "Report the durable live-application outcome returned by that disposition.",
      ].join("\n\n"),
    });
    return curated.output;
  },
});
