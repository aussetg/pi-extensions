import type { ParsedWorkflow } from "../definition/workflow-types.js";
import type { WorkflowInvocationSnapshot } from "../persistence/workflow-invocation.js";
import type { WorkflowStaticEffectResources } from "./effect-adapters.js";
import { normalizeExperimentWritePaths } from "../proposals/experiment-domain.js";
import { normalizeMetricDefinition, normalizeMetricDefinitions, normalizeMetricSampling } from "../measurements/metric-definition.js";
import { measurementCommandProfile } from "../measurements/environment.js";
import { normalizeMeasurementProfile } from "../measurements/profiles.js";
import { privateCommandExecutorDescriptor } from "../commands/executor-descriptor.js";
import { resolveCommandInvocation } from "../commands/profiles.js";
import { resolveCommandExecutionLimits } from "../commands/run-safety.js";
import type { SafetyConfiguration } from "./durable-types.js";
import { stableHash } from "../utils/hashes.js";
import { assertIndependentEvaluator } from "../measurements/evaluator-bundle.js";

/** Constructed before control starts. Dynamic evaluator, policy, sampling and
 * write paths belong to the caller's immutable admission, not authored calls. */
export function privateMeasurementAuthority(workflow: ParsedWorkflow, resources: WorkflowStaticEffectResources,
  invocation: WorkflowInvocationSnapshot, safety: SafetyConfiguration) {
  const original = structuredClone({ workflow, resources, invocation, safety });
  return (site: unknown, selector: unknown, metrics: unknown, samplingInput: unknown, paths: unknown) => {
    const { workflow, resources, invocation, safety } = original;
    if (!workflow.operations.some(s => s.sourceSite === site && s.method === "measureProposal")
      || typeof selector !== "string"
      || resources.measurementRuntime?.executorHash !== stableHash(privateCommandExecutorDescriptor())
      || resources.measurementRuntime?.environmentHash !== stableHash({ id: "linux-host" })) {
      throw new Error("Private measurement runtime or site is not admitted");
    }
    const dynamic = invocation.resources.find(r => r.identity.selector === selector
      && r.uses.some(u => u.operationSite === site));
    const use = dynamic?.uses.find(u => u.operationSite === site);
    const profile = dynamic?.profile;
    if (!profile || !use || profile.id !== selector || profile.id !== `${profile.namespace}:${profile.name}`) {
      throw new Error("Private evaluator has no caller-bound admitted use");
    }
    const { id: _id, namespace, path, hash, ...definition } = profile;
    if (hash !== stableHash({ namespace, definition: normalizeMeasurementProfile(definition, path) })) {
      throw new Error("Private evaluator definition changed");
    }
    const sampling = normalizeMetricSampling(samplingInput);
    const writePaths = normalizeExperimentWritePaths(paths);
    const evaluator = assertIndependentEvaluator(profile, writePaths);
    if (stableHash(writePaths) !== stableHash(normalizeExperimentWritePaths(invocation.input.writePaths))
      || stableHash(metrics) !== stableHash(use.policy)
      || stableHash(sampling) !== stableHash(normalizeMetricSampling(use.sampling ?? invocation.input.sampling))) {
      throw new Error("Private experiment changed caller policy, sampling or write paths");
    }
    if (!metrics || typeof metrics !== "object" || Array.isArray(metrics)) throw new Error("Invalid private metric policy");
    const policy = metrics as Record<string, unknown>;
    if (Object.keys(policy).some(k => !["primary", "guardrails", "observe"].includes(k))) throw new Error("Invalid private metric fields");
    const definitions = [normalizeMetricDefinition(policy.primary, "primary", sampling)];
    for (const [key, role] of [["guardrails", "guardrail"], ["observe", "observe"]] as const) {
      const list = policy[key] ?? [];
      if (!Array.isArray(list) || list.length > 8) throw new Error("Private metric bound exceeded");
      definitions.push(...list.map(value => normalizeMetricDefinition(value, role, sampling)));
    }
    const normalized = normalizeMetricDefinitions(definitions);
    if (normalized.some(d => !profile.outputs[d.output])) throw new Error("Private evaluator lacks an output");
    const commandProfile = measurementCommandProfile({
      ...profile, argv: ["/usr/bin/node", `/inputs/evaluator/${evaluator.entry}`],
    });
    const command = resolveCommandInvocation(commandProfile, {}, "read-only");
    const limits = resolveCommandExecutionLimits("measurement", safety, command.timeoutMs, command.outputLimitBytes);
    return { profile, definitions: normalized, sampling, writePaths,
      command: { invocation: command, limits: { timeoutMs: limits.timeoutMs, outputBytes: limits.outputBytes } } };
  };
}
