import type { Context } from "@earendil-works/pi-ai";
import type { AgentThinkingLevel } from "./executor.js";
import { assertAgentResourceCapsuleBinding, type AgentResourceCapsuleModel } from "./resource-capsule-contract.js";
import { isThinkingLevel } from "../thinking.js";
import { sha256Hex, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import type { SafetyConfiguration } from "../runtime/durable-types.js";

/** Transport bounds. Run-dependent numbers come from hostInferenceRunLimits. */
export const HOST_INFERENCE_LIMITS = Object.freeze({
  consecutiveFailures: 2,
  // One frame carries a whole context; a large-window model compacts below this.
  bytes: 8 * 1024 * 1024,
  maxOutputTokens: 32_768,
});
/** Research keeps its own run journal, but its frames share the inference channel. */
export const HOST_RESEARCH_REQUESTS = 20;
/** Root-issued SDK slots per run. */
export const PRIVATE_AGENT_SLOTS = 64;

export interface HostInferenceRunLimits {
  /** Run-wide inference reservations: every slot may spend its own allowance. */
  requests: number;
  timeoutMs: number;
  /** A stop before the next request, not an in-flight billing ceiling. */
  estimatedCostStopUsd: number;
}

export function hostInferenceRunLimits(safety: SafetyConfiguration): HostInferenceRunLimits {
  return {
    requests: safety.inferenceRequestsPerAgent * Math.min(PRIVATE_AGENT_SLOTS, safety.maximumAgentLaunches),
    timeoutMs: safety.inferenceTimeoutMs,
    estimatedCostStopUsd: safety.inferenceCostStopCents / 100,
  };
}

/** Frames the owner may relay and the host may answer in one run. */
export function hostRequestFrames(limits: HostInferenceRunLimits): number {
  return limits.requests + HOST_RESEARCH_REQUESTS;
}

/** Root selects these from admitted run safety and passes them as one argv word. */
export function parseHostInferenceRunLimits(text: string | undefined): HostInferenceRunLimits {
  const value = JSON.parse(text ?? "null") as HostInferenceRunLimits;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).sort().join(",") !== "estimatedCostStopUsd,requests,timeoutMs"
    || !Number.isSafeInteger(value.requests) || value.requests < 1 || value.requests > 999_999
    || !Number.isSafeInteger(value.timeoutMs) || value.timeoutMs < 1
    || typeof value.estimatedCostStopUsd !== "number" || !Number.isFinite(value.estimatedCostStopUsd)
    || value.estimatedCostStopUsd <= 0) throw new Error("Invalid host inference run limits");
  return value;
}

export interface HostInferenceInput {
  model: AgentResourceCapsuleModel;
  thinking: AgentThinkingLevel;
  context: Context;
}

export interface HostInferencePolicy {
  format: string;
  routes: readonly HostInferenceRoute[];
  requests: number;
  consecutiveFailures: number;
  timeoutMs: number;
  bytes: number;
  estimatedCostStopUsd: number;
}

export interface HostInferenceRoute {
  model: AgentResourceCapsuleModel;
  thinking: string;
}

/** Only original, privately held admission bytes may call this. Never derive
 * credential/model authority from an inference request or execution SQLite. */
export function admittedHostInferencePolicy(source: Buffer, limits: HostInferenceRunLimits) {
  return {
    format: "pi-workflow-host-inference",
    ...admittedInferenceRoutes(source),
    ...HOST_INFERENCE_LIMITS,
    ...parseHostInferenceRunLimits(JSON.stringify(limits)),
    transport: "sse" as const,
    providerRetries: 0,
  };
}

export function admittedInferenceRoutes(source: Buffer) {
  if (source.length > 4 * 1024 * 1024) throw new Error("Inference admission exceeds bound");
  const resources = JSON.parse(source.toString());
  const { hash, ...body } = resources;
  if (hash !== stableHash(body) || !resources.agents || Array.isArray(resources.agents)
    || typeof resources.agents !== "object"
    || Object.keys(resources.agents).length < 1
    || Object.keys(resources.agents).length > 64) throw new Error("Inference requires bounded admitted agents");
  const routes = new Map<string, HostInferenceRoute>();
  const bindings = new Map<string, { bindingHash: string; route: HostInferenceRoute }>();
  for (const binding of Object.values(resources.agents) as any[]) {
    if (!binding || binding.hash !== stableHash({ selector: binding.selector, authority: binding.authority })) {
      throw new Error("Inference agent binding changed");
    }
    const authority = binding.authority;
    const capsule = assertAgentResourceCapsuleBinding(authority.capsule);
    const route = authority.route;
    if (!route || !isThinkingLevel(route.thinking)
      || route.profileId !== binding.selector
      || authority.capsuleHash !== capsule.hash || authority.routeHash !== route.hash
      || route.provider !== capsule.model.provider
      || route.model !== `${capsule.model.provider}/${capsule.model.id}`) {
      throw new Error("Inference route differs from admitted capsule");
    }
    const { id, hash: routeHash, ...routeBody } = route;
    if (routeHash !== stableHash(routeBody) || id !== `route_${routeHash.slice(7, 39)}`) {
      throw new Error("Inference route changed");
    }
    const pinned = { model: capsule.model, thinking: route.thinking };
    routes.set(stableJson(pinned), pinned);
    bindings.set(binding.hash, { bindingHash: binding.hash, route: pinned });
  }
  return {
    resourcesHash: hash as string,
    routes: [...routes].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, route]) => route),
    bindings: [...bindings].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, binding]) => binding),
  };
}

/** Issuer-selected metadata, outside the worker's opaque request bytes. */
export interface HostRequestAuthority {
  kind: "inference" | "research";
  bindingHash: string;
  /** The root-issued SDK lane, 1 to `PRIVATE_AGENT_SLOTS`. */
  lane: number;
}

export function frameHostRequest(bytes: Buffer, authority: HostRequestAuthority): Buffer {
  if (!["inference", "research"].includes(authority.kind)
    || !/^sha256:[a-f0-9]{64}$/u.test(authority.bindingHash)
    || !Number.isInteger(authority.lane) || authority.lane < 1 || authority.lane > PRIVATE_AGENT_SLOTS
    || bytes.length > HOST_INFERENCE_LIMITS.bytes || bytes.includes(10)) {
    throw new Error("Invalid host inference authority or frame");
  }
  return Buffer.concat([Buffer.from(`${authority.kind} ${authority.bindingHash} ${authority.lane} `), bytes]);
}

/** Unprivileged host only. Root creates the prefix but never parses the body. */
export function readHostRequestFrame(frame: Buffer): { authority: HostRequestAuthority; bytes: Buffer } {
  const prefix = /^(inference|research) (sha256:[a-f0-9]{64}) ([1-9]\d?) /u.exec(frame.subarray(0, 128).toString());
  const lane = Number(prefix?.[3]);
  if (!prefix || lane > PRIVATE_AGENT_SLOTS || frame.length > HOST_INFERENCE_LIMITS.bytes + prefix[0].length) {
    throw new Error("Missing issued host request authority");
  }
  return { authority: { kind: prefix[1] as HostRequestAuthority["kind"], bindingHash: prefix[2]!, lane },
    bytes: frame.subarray(prefix[0].length) };
}

/** One agent lane's provider prompt-cache key. The host derives it from the
 * run and the issuer's lane, never from worker bytes. It is shaped as a
 * version 8 UUID because providers receive it where Pi sends a session id. */
export function hostCacheSession(runId: string, lane: number): string {
  const hex = sha256Hex(`pi-workflow-prompt-cache ${runId} ${lane}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function assertBoundHostRequest(
  value: unknown, authority: HostRequestAuthority, policy: ReturnType<typeof admittedHostInferencePolicy>,
): unknown {
  const binding = policy.bindings.find(binding => binding.bindingHash === authority.bindingHash);
  if (!binding) throw new Error("Unadmitted host request binding");
  if (authority.kind === "inference") return assertHostInferenceInput(value, { ...policy, routes: [binding.route] });
  const input = value as { kind?: unknown; bindingHash?: unknown } | undefined;
  if (authority.kind !== "research" || input?.kind !== "web_search" || input.bindingHash !== binding.bindingHash) {
    throw new Error("Unadmitted host request kind or binding");
  }
  return value;
}

export function assertHostInferenceInput(input: unknown, policy: HostInferencePolicy): HostInferenceInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Unadmitted inference request");
  const value = input as HostInferenceInput;
  if (Object.keys(value).sort().join(",") !== "context,model,thinking"
    || !policy.routes.some(route => stableJson(value.model) === stableJson(route.model)
      && value.thinking === route.thinking)
    || !value.context || !Array.isArray(value.context.messages)
    || Buffer.byteLength(JSON.stringify(value)) > policy.bytes) {
    throw new Error("Unadmitted inference request");
  }
  return structuredClone(value);
}
