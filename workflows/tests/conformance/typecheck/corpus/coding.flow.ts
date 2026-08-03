// Strict compile fixture for the proposal-native workflow runtime contract.
import { agent, schema as s, workflow, type Infer } from "pi/workflows";

const ProducerResult = s.object({
  summary: s.string({ minLength: 1, maxLength: 4_000 }),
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
    "Produce one durable proposal, curate it once, verify clean F, settle once, and apply without overwriting conflicts.",
  input: s.object({
    objective: s.string({ minLength: 1, maxLength: 20_000 }),
  }),
  output: ReceiverResult,
  concurrency: 1,

  async run(flow, { objective }): Promise<Infer<typeof ReceiverResult>> {
    await flow.agent(produce, {
      prompt: [
        objective,
        "Implement the complete change in the proposal workspace.",
        "Before finish_work, call producer_handoff exactly once with your intent, artifacts, known noise, checks, and unresolved questions.",
      ].join("\n\n"),
    });

    const curated = await flow.agent(receive, {
      prompt: [
        objective,
        "Curate the immutable producer proposal through the active typed tools.",
        "Inspect changes lazily. Classify every non-protected observed change.",
        "Call changes_finalize once coverage is complete. Review clean verification, then call exactly one verification disposition tool.",
        "Report the durable live-application outcome returned by that disposition.",
      ].join("\n\n"),
    });
    return curated.output;
  },
});
