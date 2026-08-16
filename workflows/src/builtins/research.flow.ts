// Strict compile fixture for the workflow runtime contract.
import { agent, schema as s, workflow } from "pi/workflows";

const Angle = s.object({
  id: s.id(),
  title: s.string({ minLength: 1, maxLength: 192 }),
});

const Evidence = s.object({
  claim: s.string({ maxLength: 1_000 }),
  source: s.string({ maxLength: 2_000 }),
});

const Finding = s.object({
  summary: s.string({ minLength: 1, maxLength: 8_000 }),
  evidence: s.array(Evidence, { maxItems: 32 }),
});

const Claim = s.object({
  claim: s.string({ maxLength: 1_000 }),
  sources: s.array(s.string({ maxLength: 2_000 }), { maxItems: 8 }),
});

const Report = s.object({
  answer: s.string({ minLength: 1, maxLength: 20_000 }),
  claims: s.array(Claim, { maxItems: 64 }),
  openQuestions: s.array(s.string({ maxLength: 1_000 }), { maxItems: 32 }),
});

const Critique = s.object({
  passed: s.boolean(),
  problems: s.array(s.string({ maxLength: 1_000 }), { maxItems: 32 }),
});

const researchAngle = agent({
  profile: "builtin:researcher",
  network: "research",
  output: Finding,
});

const writeReport = agent({
  profile: "builtin:synthesizer",
  output: Report,
});

const critiqueReport = agent({
  profile: "builtin:reviewer",
  network: "research",
  output: Critique,
});

const defaultAngles = [
  { id: "architecture", title: "Architecture and mechanism" },
  { id: "evidence", title: "Primary evidence" },
  { id: "risks", title: "Risks and counterarguments" },
];

export default workflow({
  description: "Research independent angles, synthesize, and challenge the result.",
  input: s.object({
    question: s.string({ minLength: 1, maxLength: 20_000 }),
    angles: s.optional(s.array(Angle, { minItems: 1, maxItems: 8 })),
  }),
  output: Report,
  concurrency: 4,

  async run(flow, { question, angles = defaultAngles }) {
    const results = await flow.map(angles, async angle => ({
      angle,
      finding: await flow.agent(researchAngle, {
        title: angle.title,
        prompt: [
          `Question: ${question}`,
          `Research angle: ${angle.title}`,
          "Return claims with concrete source URLs or project paths.",
        ].join("\n\n"),
      }),
    }), {
      key: angle => angle.id,
      title: "Research angles",
      concurrency: 4,
      errors: "collect",
    });

    const findings = results.flatMap(result => result.ok ? [result.value] : []);
    const unavailable = results.flatMap(result => result.ok ? [] : [result.error.summary]);
    if (findings.length === 0) throw new Error("all research angles failed");

    const draft = await flow.agent(writeReport, {
      title: "Synthesize report",
      prompt: [
        `Answer: ${question}`,
        `Finding index: ${JSON.stringify(findings.map(({ angle, finding }) => ({
          angle: angle.id,
          summary: finding.output.summary,
        })))}`,
        `Unavailable angles: ${JSON.stringify(unavailable)}`,
        "Read complete branch evidence from the incoming evidence filesystems.",
      ].join("\n\n"),
    });

    const review = await flow.agent(critiqueReport, {
      title: "Review research report",
      prompt: [
        `Research goal: ${question}`,
        `Draft answer: ${draft.output.answer}`,
        "The report under review is the complete output of the immediately preceding “Synthesize report” agent. It is mounted as incoming evidence.",
        "Review only whether that report answers the research goal and whether its claims are supported by the mounted research findings.",
        "Do not reinterpret “report” as a project document or review unrelated project source. Inspect /workspace only to verify a project-path citation made by the report.",
        `Unavailable angles: ${JSON.stringify(unavailable)}`,
      ].join("\n\n"),
    });

    if (review.output.passed) return draft.output;

    return (await flow.agent(writeReport, {
      title: "Revise report",
      prompt: [
        `Research goal: ${question}`,
        `Previous draft answer: ${draft.output.answer}`,
        `Critique: ${JSON.stringify(review.output.problems)}`,
        "The report to revise is the complete output of the preceding “Synthesize report” agent. It is mounted as incoming evidence.",
        "Return a corrected report that directly answers the research goal and uses only the mounted research findings.",
        "Fix supported critique of that report, but ignore critique unrelated to the research goal or prior report. Do not create, publish, or revise project documents.",
      ].join("\n\n"),
    })).output;
  },
});
