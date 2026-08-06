// Strict compile fixture for the proposal-native workflow runtime contract.
import { agent, schema as s, workflow, type Infer } from "pi/workflows";

const ProducerResult = s.object({
  summary: s.string({ minLength: 1, maxLength: 4_000 }),
});

const produce = agent({
  profile: "builtin:implementer",
  access: "write",
  network: "research",
  output: ProducerResult,
});

export default workflow({
  description:
    "Produce one durable proposal; the runtime curates, verifies, settles, and applies it automatically.",
  input: s.object({
    objective: s.string({ minLength: 1, maxLength: 20_000 }),
  }),
  output: ProducerResult,
  concurrency: 1,

  async run(flow, { objective }): Promise<Infer<typeof ProducerResult>> {
    const produced = await flow.agent(produce, {
      prompt: [
        objective,
        "Implement the complete change in the proposal workspace.",
        "Run relevant checks and finish with a concise downstream handoff. The runtime owns final capture and settlement.",
      ].join("\n\n"),
    });

    return produced.output;
  },
});
