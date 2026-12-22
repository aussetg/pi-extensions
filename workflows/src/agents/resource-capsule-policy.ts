import { stableHash } from "../utils/hashes.js";

/**
 * Static policy shared by capsule construction and release verification.
 *
 * Keep this module free of Pi runtime imports. The privileged launch broker
 * verifies this policy and must not pull the coding-agent SDK into its bundle.
 */
export const AGENT_CAPSULE_PI_VERSION = "1.11.0";

export const AGENT_CAPSULE_VIRTUAL_MODULES = Object.freeze([
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-ai/compat",
  "@earendil-works/pi-ai/oauth",
  "@earendil-works/pi-ai/providers/all",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "@mariozechner/pi-agent-core",
  "@mariozechner/pi-ai",
  "@mariozechner/pi-ai/compat",
  "@mariozechner/pi-ai/oauth",
  "@mariozechner/pi-ai/providers/all",
  "@mariozechner/pi-coding-agent",
  "@mariozechner/pi-tui",
  "@sinclair/typebox",
  "@sinclair/typebox/compile",
  "@sinclair/typebox/value",
  "typebox",
  "typebox/compile",
  "typebox/value",
] as const);

export function agentCapsuleVirtualModulesHash(): string {
  return stableHash([...AGENT_CAPSULE_VIRTUAL_MODULES].sort());
}

export function agentCapsulePiVersion(): string {
  return AGENT_CAPSULE_PI_VERSION;
}
