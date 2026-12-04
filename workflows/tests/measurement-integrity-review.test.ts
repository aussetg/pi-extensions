import { expect, it } from "vitest";
import { extractMeasurementInvocation } from "../src/measurements/extractors.js";
import type { HostCommandResult } from "../src/commands/executor.js";
import type { MeasurementProfileSnapshot } from "../src/measurements/profiles.js";
import type { ProposalMeasurementResult } from "../src/proposals/experiment-domain.js";
import { assertFinalExperimentState } from "../src/proposals/experiment-final-state.js";
import { sha256, stableHash } from "../src/utils/hashes.js";

function output(full: Buffer, limit = 65_536) {
  const stdout = full.subarray(0, limit), stderr = Buffer.alloc(0);
  return { stdout, stderr, stdoutEvidence: { bytes: full.length, inlineBytes: stdout.length,
    digest: sha256(full), truncated: false }, stderrEvidence: { bytes: 0, inlineBytes: 0,
    digest: sha256(stderr), truncated: false } } as HostCommandResult;
}
const profile: MeasurementProfileSnapshot = {
  name: "probe", description: "Exact output fixture", namespace: "project", id: "project:probe",
  path: "/profiles/probe.json", hash: stableHash("profile"), argv: ["/usr/bin/true"], timeoutMs: 1000,
  outputs: { score: { extract: { kind: "regex", pattern: "score=(\\d+)", group: 1 } } },
};

it("the complete private extraction detects the duplicate tail", () => {
  const result = output(Buffer.from("score=100\n".padEnd(65_536, " ") + "score=1\n"));
  expect(extractMeasurementInvocation(profile, ["score"], result.stdout).values.score).toBe(100);
  expect(() => extractMeasurementInvocation(profile, ["score"],
    Buffer.from("score=100\n".padEnd(65_536, " ") + "score=1\n"))).toThrow("Duplicate");
});

it.each(["exact", "allowed-regression", "outside-addition", "scope-invalid"])("binds final immutable capture to measured best: %s", mode => {
  const best = { checkpoint: { stateHash: stableHash({ "src/value": 5 }) },
    writePaths: ["src/value"], evaluation: { acceptable: true, scopeValid: true } } as ProposalMeasurementResult;
  const current = mode === "allowed-regression" ? stableHash({ "src/value": 99 })
    : mode === "outside-addition" ? stableHash({ "src/value": 5, "outside": "new" }) : best.checkpoint.stateHash;
  const changed = mode === "scope-invalid" ? ["outside"] : ["src/value"];
  const verify = () => assertFinalExperimentState(best, current, changed);
  if (mode === "exact") expect(verify).not.toThrow();
  else expect(verify).toThrow("exact accepted measured best");
});
