import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { PROBE_LABEL as goalLabel } from "./goal-probe.mjs";
import { PROBE_LABEL as planLabel } from "./plan-probe.mjs";

test("live workflows preserve the original module exports", () => {
  assert.equal(goalLabel, "goal-baseline");
  assert.equal(planLabel, "plan-baseline");
});

test("the optimization fixture retains its correctness guardrail", () => {
  const subject = JSON.parse(
    fs.readFileSync(new URL("./optimizer.json", import.meta.url), "utf8"),
  );
  assert.equal(subject.correctness, 1);
  assert.ok(Number.isFinite(subject.cost) && subject.cost >= 0);
  assert.equal(typeof subject.strategy, "string");
});
