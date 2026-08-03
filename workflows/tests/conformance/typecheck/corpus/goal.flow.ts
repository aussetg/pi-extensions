// Strict compile fixture for the proposal-native workflow runtime contract.
import { agent, schema as s, workflow, type Infer } from "pi/workflows";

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
    "Pursue one open-ended objective through a durable proposal, curate it once, verify clean F, settle once, and apply safely.",
  input: s.object({
    objective: s.string({ minLength: 1, maxLength: 20_000 }),
  }),
  output: ReceiverResult,
  concurrency: 1,

  async run(flow, { objective }): Promise<Infer<typeof ReceiverResult>> {
    await flow.agent(produce, {
      prompt: [
        objective,
        "Pursue the objective to a useful, complete stopping point in the proposal workspace.",
        "Inspect and research as needed, preserve useful incidental work, and run relevant checks.",
        "Before finish_work, call producer_handoff exactly once with your intent, artifacts, known noise, checks, and unresolved questions.",
      ].join("\n\n"),
    });

    const curated = await flow.agent(receive, {
      prompt: [
        objective,
        "Curate the immutable goal proposal through the active typed tools.",
        "Inspect lazily and classify every non-protected observed change.",
        "Retain useful completed work even when the producer did not mention it. Exclude caches, logs, reports, and generated noise.",
        "Finalize complete coverage, review clean verification, and commit exactly one disposition.",
        "Report the durable live-application outcome returned by that disposition.",
      ].join("\n\n"),
    });
    return curated.output;
  },
});
