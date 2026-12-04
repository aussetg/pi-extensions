import type { AgentResourceCapsuleModel } from "../../src/agents/resource-capsule.js";

// Synthetic, unsigned subscription credential. Never a host/account token.
export const sdkLabCodexAccess = `e30.${Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
})).toString("base64url")}.signature`;

// Offline, explicitly scripted inference for the controlled SDK ABI test.
// Never registered as Luna or represented as a provider response.
export const sdkLabModel: AgentResourceCapsuleModel = {
  provider: "openai-codex", id: "offline-private-sdk", name: "Scripted private SDK check",
  api: "openai-codex-responses", baseUrl: "https://example.invalid",
  reasoning: false, input: ["text"], contextWindow: 32768, maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
