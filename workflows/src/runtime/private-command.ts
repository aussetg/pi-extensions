import type { ParsedWorkflow } from "../definition/workflow-types.js";
import type { WorkflowStaticEffectResources } from "./effect-adapters.js";
import { normalizeCommandProfile, resolveCommandInvocation, type CommandProfileSnapshot } from "../commands/profiles.js";
import { resolveCommandExecutionLimits } from "../commands/run-safety.js";
import type { SafetyConfiguration } from "./durable-types.js";
import { stableHash } from "../utils/hashes.js";
import { privateCommandExecutorDescriptor } from "../commands/executor-descriptor.js";
import path from "node:path";

/** Only original admission supplies a program, environment or access mode.
 * Wire arguments can fill whole argv tokens, never introduce shell syntax. */
export function privateCommandAuthority(workflow: ParsedWorkflow, resources: WorkflowStaticEffectResources,
  safety: SafetyConfiguration) {
  const admitted = new Map(workflow.descriptors.flatMap(descriptor => {
    if (descriptor.kind !== "command-task") return [];
    const binding = resources.commands[descriptor.identity.sourceSite];
    const profile = binding?.authority.profile as unknown as CommandProfileSnapshot;
    if (!binding || !profile || binding.selector !== descriptor.profile || profile.id !== binding.selector
      || stableHash({ selector: binding.selector, authority: binding.authority }) !== binding.hash
      || profile.id !== `${profile.namespace}:${profile.name}`
      || profile.hash !== binding.authority.profileHash
      || stableHash(binding.authority.executor!) !== binding.authority.executorHash
      || binding.authority.executorHash !== stableHash(privateCommandExecutorDescriptor())) {
      throw new Error("Private command profile lost admission");
    }
    const { id: _id, namespace, path, hash, ...definition } = profile;
    if (stableHash({ namespace, definition: normalizeCommandProfile(definition, path) }) !== hash) {
      throw new Error("Private command profile changed definition");
    }
    return [[descriptor.identity.sourceSite, structuredClone({ descriptor, binding, profile })] as const];
  }));
  return (site: unknown, bindingHash: unknown, args: unknown) => {
    const selected = typeof site === "string" ? admitted.get(site) : undefined;
    if (!selected || selected.binding.hash !== bindingHash) throw new Error("Private command is not admitted");
    const { hash: _hash, ...body } = resolveCommandInvocation(selected.profile, args, selected.descriptor.effect);
    // A project-path is relative to the project, not a nested launch cwd.
    // String arguments and the reviewed program retain their exact spelling.
    body.argv = selected.profile.argv.map((token, index) => {
      const name = /^\$\{([^}]+)\}$/u.exec(token)?.[1];
      return name && selected.profile.arguments?.[name]?.type === "project-path"
        ? path.posix.join("/workspace", String(body.arguments[name])) : body.argv[index]!;
    });
    const invocation = { ...body, hash: stableHash(body) };
    const limits = resolveCommandExecutionLimits("command", safety, invocation.timeoutMs, invocation.outputLimitBytes);
    return {
      descriptor: structuredClone(selected.descriptor), bindingHash: selected.binding.hash,
      invocation, limits: { timeoutMs: limits.timeoutMs, outputBytes: limits.outputBytes },
    };
  };
}
