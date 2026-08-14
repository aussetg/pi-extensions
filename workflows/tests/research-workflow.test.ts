import fs from "node:fs";
import { describe, expect, it } from "vitest";

const source = fs.readFileSync(
  new URL("../src/builtins/research.flow.ts", import.meta.url),
  "utf8",
);

describe("builtin research grounding", () => {
  it("keeps review and revision bound to the original research goal", () => {
    expect(source.match(/`Research goal: \$\{question\}`/gu)).toHaveLength(2);
    expect(source).toContain(
      "The report under review is the complete output of the immediately preceding",
    );
    expect(source).toContain(
      "`Critique: ${JSON.stringify(review.output.problems)}`",
    );
    expect(source).toContain(
      "ignore critique unrelated to the research goal or prior report",
    );
    expect(source).toContain(
      "Do not create, publish, or revise project documents.",
    );
  });
});
