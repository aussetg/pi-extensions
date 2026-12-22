import fs from "node:fs";

const result = JSON.parse(
  fs.readFileSync(process.env.WORKFLOW_BENCHMARK_SUBJECT ?? "workflow-live-fixture/optimizer.json", "utf8"),
);

process.stdout.write(
  `${JSON.stringify({
    type: "metric",
    id: "cost",
    value: result.cost,
  })}\n${JSON.stringify({
    type: "metric",
    id: "correctness",
    value: result.correctness,
  })}\n`,
);
