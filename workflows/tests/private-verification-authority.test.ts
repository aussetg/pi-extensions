import { expect, it } from "vitest";
import { privateVerificationAuthority } from "../src/runtime/private-verification-authority.js";
import { normalizeProposalVerificationProfile } from "../src/proposals/verification.js";
import { normalizeVerificationProfile } from "../src/verification/profiles.js";
import { privateCommandExecutorDescriptor } from "../src/commands/executor-descriptor.js";
import { DEFAULT_WORKFLOW_SAFETY_CONFIGURATION as safety } from "../src/runtime/workflow-run-materializer.js";
import { stableHash } from "../src/utils/hashes.js";
import { privateVerificationCommandOutcome } from "../src/runtime/private-final-candidate.js";

function fixture() {
  const definition = normalizeVerificationProfile({
    name: "coding", description: "Pinned verification",
    tests: [{ id: "suite", argv: ["/usr/bin/node", "test.js"], timeoutMs: 5000 }],
    diagnostics: { notApplicable: "No separate diagnostic command in this fixture" },
  });
  const profile = { ...structuredClone(definition), namespace: "builtin", id: "builtin:coding", path: "<builtin:coding>",
    hash: stableHash({ namespace: "builtin", definition }) };
  const authority = { profile, profileHash: profile.hash,
    commandExecutor: privateCommandExecutorDescriptor(), environmentHash: "" };
  authority.environmentHash = stableHash({
    profileHash: authority.profileHash, commandExecutor: authority.commandExecutor,
  });
  const binding = { selector: "builtin:coding", authority, hash: "" };
  const bind = () => { binding.hash = stableHash({ selector: binding.selector, authority }); };
  bind();
  const workflow = { review: { capabilities: ["proposal-write"], verificationProfiles: ["builtin:coding"] } };
  const resources = { verifications: { "builtin:coding": binding } };
  return { profile, authority, binding, bind, workflow, resources,
    resolve: () => privateVerificationAuthority(workflow as never, resources as never,
      { ...safety, commandTimeoutMs: 1000, outputBytes: 4096 })! };
}

it("preserves command and explicit not-applicable gates in one pinned snapshot", () => {
  const input = fixture();
  const plan = input.resolve();
  expect(plan.checks).toMatchObject([
    { name: "tests:suite", notApplicable: null, command: {
      invocation: { argv: ["/usr/bin/node", "test.js"], effect: "temporary" },
      limits: { timeoutMs: 1000, outputBytes: 4096 },
    } },
    { name: "diagnostics:not-applicable", command: null,
      notApplicable: "No separate diagnostic command in this fixture" },
  ]);
  if (!Array.isArray(input.profile.tests)) throw new Error("Missing command fixture");
  input.profile.tests[0]!.argv[0] = "/usr/bin/false";
  expect(plan.checks[0]!.command?.invocation.argv[0]).toBe("/usr/bin/node");
});

it("rejects changed binding, environment, profile and writer-profile admission", () => {
  for (const corrupt of [
    (f: ReturnType<typeof fixture>) => { f.binding.hash = stableHash("wrong"); },
    (f: ReturnType<typeof fixture>) => { f.authority.environmentHash = stableHash("wrong"); f.bind(); },
    (f: ReturnType<typeof fixture>) => { f.profile.description = "Changed"; f.bind(); },
    (f: ReturnType<typeof fixture>) => { f.workflow.review.verificationProfiles = []; },
  ]) {
    const input = fixture();
    corrupt(input);
    expect(input.resolve).toThrow();
  }
});

it("does not grant final verification to read-only admission", () => {
  const input = fixture();
  input.workflow.review.capabilities = ["read-project"];
  expect(input.resolve()).toBeUndefined();
});

it("validates unknown profile input before returning a typed snapshot", () => {
  for (const value of [undefined, null, false, 1, "profile", [], {}]) {
    expect(() => normalizeProposalVerificationProfile(value)).toThrow();
  }
  expect(normalizeProposalVerificationProfile(fixture().profile).id).toBe("builtin:coding");
});

it("does not turn command or kernel resource failures into passing verification", () => {
  const clean = { pids: "max 0\n", memory: "oom 0\noom_kill 0\n" };
  expect(privateVerificationCommandOutcome("completed", 0, clean)).toBe("passed");
  expect(privateVerificationCommandOutcome("completed", 7, clean)).toBe("failed");
  for (const status of ["timed-out", "output-limited"]) {
    expect(privateVerificationCommandOutcome(status, 0, clean)).toBe("error");
  }
  expect(privateVerificationCommandOutcome("completed", -1, clean)).toBe("error");
  expect(privateVerificationCommandOutcome("completed", 0, { ...clean, pids: "max 1\n" })).toBe("error");
  expect(privateVerificationCommandOutcome("completed", 0, { ...clean, memory: "oom 1\noom_kill 1\n" })).toBe("error");
  expect(privateVerificationCommandOutcome("completed", 0, { pids: "", memory: "" })).toBe("error");
});
