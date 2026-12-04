export const documents = {
  index: {
    generated_utc: "2026-10-12T13:25:35Z",
    categories: [
      { id: "tools", label: "Tools & Automation" },
      { id: "knowledge", label: "Knowledge & Reasoning" },
    ],
    suite: {
      areas: { tools: [1], knowledge: [25] },
      index_notes: [{ id: 6, note: "Excluded: the prompt reveals the best route." }],
    },
    benchmarks: {
      "1": { dataset: "BFCL", group: "tools", metric: "case exact accuracy", lower: false },
      "6": { dataset: "RouterBench", group: "tools", metric: "selected quality", lower: false, in_suite: true },
      "25": { dataset: "GPQA Diamond", group: "knowledge", metric: "accuracy", lower: false },
    },
    jev: {
      engine: "jev",
      version: "jev-1.13.0",
      categories: [
        { id: "tools", combined: 0.7371 },
        { id: "knowledge", combined: 0.4617 },
      ],
      benchmarks: {
        "1": { raw: 0.9575, skill: 0.9426, combined: 0.8773, private_eq: 0.8903, coverage: 1 },
      },
      calibration: { ece: 0.074 },
      latency: { median: 524.1, note: "Hosted API with HTTPS round-trip." },
    },
    models: [{
      engine: "pplx-decider-v1.1-27b",
      categories: [
        { id: "tools", combined: 0.8064 },
        { id: "knowledge", combined: 0.4575 },
      ],
      benchmarks: {
        "1": { raw: 0.9717, skill: 0.9617, combined: 0.9704, private_eq: 0.9801, coverage: 1 },
        "6": { raw: 0.8, skill: 0.5, coverage: 0.99, tracks: [
          { track: "zero-shot", score: 0.7, headline: false },
          { track: "few-shot", raw: 0.9, headline: true },
        ] },
        "25": { raw: 0, skill: 0, combined: 0, coverage: 0 },
      },
      calibration: { ece: 0.0713 },
      latency: { median: 104.1 },
    }],
  },
  v03: {
    label: "Decision Index 0.3.2",
    generated_utc: "2026-10-12T13:25:35Z",
    models: [
      { engine: "jev", v: 60.11, pub: 57.96, same_skills: 58.04, new_domains: 54.98 },
      { engine: "pplx-decider-v1.1-27b", v: 62.75, pub: 62.25, same_skills: 61.1, new_domains: 55.57 },
    ],
  },
  vision: {
    generated_utc: "2026-10-12T13:25:37Z",
    entrants: [{
      engine: "pplx-decider-v1.1-27b",
      full: 70.58,
      pub: 73.21,
      priv: 67.94,
      cal: { ece: 0.0439 },
      caveat: "Checkpoint measurement, not the hosted API.",
      bench: {
        "Mind2Web": { pub: 83.14, private: 66 },
        "R-Bench-M": { pub: 30.52, private: null },
      },
    }],
  },
};

export function cacheContents(fetchedAt = "2026-10-13T12:00:00Z"): string {
  return JSON.stringify({ version: 1, fetchedAt, ...documents });
}
