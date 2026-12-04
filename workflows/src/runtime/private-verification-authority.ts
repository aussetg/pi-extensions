import type { ParsedWorkflow } from "../definition/workflow-types.js";
import type { WorkflowStaticEffectResources } from "./effect-adapters.js";
import type { SafetyConfiguration } from "./durable-types.js";
import { normalizeProposalVerificationProfile } from "../proposals/verification.js";
import { verificationCommandProfile } from "../verification/environment.js";
import { resolveCommandInvocation, type ResolvedCommandInvocation } from "../commands/profiles.js";
import { resolveCommandExecutionLimits } from "../commands/run-safety.js";
import { privateCommandExecutorDescriptor } from "../commands/executor-descriptor.js";
import { PROPOSAL_VERIFICATION_LIMITS } from "../proposals/verification-policy.js";
import { stableHash } from "../utils/hashes.js";

export type PrivateVerificationCheck = {
  name: string;
  gate: "tests" | "diagnostics";
} & ({
  notApplicable: string;
  command: null;
} | {
  notApplicable: null;
  command: {
    invocation: ResolvedCommandInvocation;
    limits: { timeoutMs: number; outputBytes: number };
  };
});

/** Resolve before any worker starts. Edited project files and worker-selected
 * commands cannot replace the caller's pinned final-verification profile. */
export function privateVerificationAuthority(
  workflow: ParsedWorkflow, resources: WorkflowStaticEffectResources, safety: SafetyConfiguration,
) {
  if (!workflow.review.capabilities.includes("proposal-write")) return undefined;
  const binding = resources.verifications["builtin:coding"];
  if (!workflow.review.verificationProfiles.includes("builtin:coding")
    || !binding || binding.selector !== "builtin:coding"
    || binding.hash !== stableHash({ selector: binding.selector, authority: binding.authority })
    || stableHash(binding.authority.commandExecutor) !== stableHash(privateCommandExecutorDescriptor())
    || binding.authority.environmentHash !== stableHash({
      profileHash: binding.authority.profileHash, commandExecutor: binding.authority.commandExecutor,
    })) throw new Error("Private verification lost original admission");
  const profile = normalizeProposalVerificationProfile(binding.authority.profile);
  if (profile.id !== binding.selector || profile.hash !== binding.authority.profileHash) {
    throw new Error("Private verification profile changed identity");
  }
  const checks = (["tests", "diagnostics"] as const).flatMap<PrivateVerificationCheck>(gate => {
    const configured = profile[gate];
    if (!Array.isArray(configured)) return [{
      name: `${gate}:not-applicable`, gate, notApplicable: configured.notApplicable, command: null,
    }];
    return configured.map(configured => {
      const invocation = resolveCommandInvocation(
        verificationCommandProfile(profile.id, gate, configured, "temporary"), {}, "temporary");
      const limits = resolveCommandExecutionLimits("verification", safety, invocation.timeoutMs, invocation.outputLimitBytes);
      return { name: `${gate}:${configured.id}`, gate, notApplicable: null,
        command: { invocation, limits: { timeoutMs: limits.timeoutMs, outputBytes: limits.outputBytes } } };
    });
  });
  if (!checks.length || checks.length > PROPOSAL_VERIFICATION_LIMITS.maximumChecks) {
    throw new Error("Private verification exceeds its check bound");
  }
  return structuredClone({ profile, bindingHash: binding.hash, checks,
    maximumAttemptMs: PROPOSAL_VERIFICATION_LIMITS.maximumAttemptMilliseconds });
}
