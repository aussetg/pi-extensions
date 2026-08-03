// Strict compile fixture for the proposal-native workflow runtime contract.
import { agent, schema as s, workflow, type Infer } from "pi/workflows";

const Check = s.string({ minLength: 1, maxLength: 2_000 });

const PlanPoint = s.object({
  id: s.id(),
  objective: s.string({ minLength: 1, maxLength: 2_000 }),
  checks: s.array(Check, { maxItems: 16 }),
});

const Plan = s.object({
  summary: s.string({ minLength: 1, maxLength: 8_000 }),
  points: s.array(PlanPoint, { maxItems: 24 }),
  finalChecks: s.array(Check, { maxItems: 32 }),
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

const plan = agent({
  profile: "builtin:researcher",
  network: "research",
  output: Plan,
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
    "Plan stable sequential points, execute them in one durable proposal, curate once, verify clean F, settle once, and apply safely.",
  input: s.object({
    objective: s.string({ minLength: 1, maxLength: 20_000 }),
  }),
  output: ReceiverResult,
  concurrency: 1,

  async run(flow, { objective }): Promise<Infer<typeof ReceiverResult>> {
    const prepared = await flow.agent(plan, {
      prompt: [
        objective,
        "Inspect the immutable project and produce a concise executable plan.",
        "Use stable lowercase point IDs, bounded objectives, concrete checks, dependency order, and whole-plan final checks.",
        "Do not edit the project.",
      ].join("\n\n"),
    });

    await flow.agent(produce, {
      prompt: [
        objective,
        "Execute the supplied plan sequentially in the proposal workspace.",
        "Preserve completed point work, revise the remaining plan locally when evidence requires it, and run the declared final checks.",
        "Before finish_work, call producer_handoff exactly once with your intent, artifacts, known noise, checks, and unresolved questions.",
      ].join("\n\n"),
      artifacts: { plan: prepared },
    });

    const curated = await flow.agent(receive, {
      prompt: [
        objective,
        "Curate the immutable execute-plan proposal through the active typed tools.",
        "Classify every non-protected observed change and retain useful completed plan work.",
        "Finalize complete coverage, review clean verification and plan evidence, then commit exactly one disposition.",
        "Report the durable live-application outcome returned by that disposition.",
      ].join("\n\n"),
      artifacts: { plan: prepared },
    });
    return curated.output;
  },
});
