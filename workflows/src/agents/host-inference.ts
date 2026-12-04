import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { snapshotAgentResourceModel } from "./resource-capsule-contract.js";
import { assertHostInferenceInput, HOST_INFERENCE_LIMITS, type HostInferencePolicy, type HostInferenceRoute } from "./host-inference-contract.js";
import { stableJson } from "../utils/stable-json.js";
import type { SdkWorkerInference } from "./sdk-inference.js";
import { assertPublicModelEndpoint } from "./model-endpoint.js";
import { assertSharedAuthStore } from "./shared-auth-store.js";
import { inferenceFailure, inferenceProviderCode, type InferenceFailureStage, type InferenceFailure } from "./inference-diagnostic.js";

/** `session` is the lane's prompt-cache key, chosen by the host entry. */
export type HostInference = (input: Parameters<SdkWorkerInference>[0] & { session: string }) => Promise<AssistantMessage>;

/** No session, resource loader, extension, or tool executor exists here.
 * Authentication is resolved only in this ordinary-user process. The host's
 * own catalog must agree with admission; a worker model is never a credential
 * destination. Unsupported APIs fail closed rather than selecting a fallback. */
export function createHostInference(agentDir: string, policy: HostInferencePolicy): HostInference {
  if (process.geteuid?.() === 0) throw new Error("Host inference must run unprivileged");
  const pinned = structuredClone(policy);
  // Validate every original route before opening any credential store. A later
  // agent must not introduce an unsupported transport halfway through a run.
  for (const route of pinned.routes) inferenceEndpoint(route);
  return async input => {
    let stage: InferenceFailureStage = "admission";
    let observed: InferenceFailure | undefined;
    let httpStatus: number | undefined;
    const status = () => httpStatus === undefined ? {} : { httpStatus };
    try {
      const request = assertHostInferenceInput({
        model: input.model, thinking: input.thinking, context: input.context,
      }, pinned);
      const endpoint = inferenceEndpoint(request);
      // A request without its cache key would silently pay full input price.
      if (typeof input.session !== "string" || !/^[\w-]{1,64}$/u.test(input.session)) {
        throw inferenceFailure(stage, "refused");
      }
      input.signal.throwIfAborted();
      stage = "authentication";
      await assertSharedAuthStore(agentDir);
      input.signal.throwIfAborted();
      stage = "model-runtime";
      // Reopen the SDK store per admitted request. Failed refreshes must not
      // leave speculative cached credentials usable by the next request.
      const host = await ModelRuntime.create({
        authPath: path.join(agentDir, "auth.json"),
        modelsPath: path.join(agentDir, "models.json"),
        modelsStorePath: path.join(agentDir, "models-store.json"),
        allowModelNetwork: false, signal: input.signal,
      });
      input.signal.throwIfAborted();
      stage = "model-catalog";
      const model = host.getModel(request.model.provider, request.model.id);
      if (!model || stableJson(snapshotAgentResourceModel(model)) !== stableJson(request.model)) {
        throw inferenceFailure(stage, "model-drift");
      }
      // The SDK performs authentication and payload preparation before the
      // HTTP hook. Do not infer an HTTP status from a free-form SDK error.
      stage = "preparation";
      let fetches = 0;
      const result = await host.completeSimple(model, request.context, {
        ...(request.thinking === "off" ? {} : { reasoning: request.thinking }),
        // Prompt caching as interactive Pi does it: short retention and one
        // cache key per lane. Longer retention adds request fields that only
        // some endpoints accept, so it is not the default here.
        transport: "sse", cacheRetention: "short", sessionId: input.session, maxRetries: 0,
        maxTokens: Math.min(model.maxTokens, HOST_INFERENCE_LIMITS.maxOutputTokens),
        timeoutMs: pinned.timeoutMs, signal: input.signal,
        onPayload(_payload, selected) {
          if (stableJson(snapshotAgentResourceModel(selected)) !== stableJson(request.model)) {
            observed = inferenceFailure("model-catalog", "model-drift");
            throw observed;
          }
        },
        onProviderStreamEvent(value) {
          stage = "provider-response";
          const event = value as { type?: unknown; code?: unknown; error?: { code?: unknown };
            response?: { error?: { code?: unknown } } } | null;
          if (event?.type === "error" || event?.type === "response.failed") {
            const providerCode = inferenceProviderCode(event.type === "error"
              ? event.code ?? event.error?.code : event.response?.error?.code);
            observed ??= inferenceFailure(stage, "stream-error", undefined,
              { ...status(), ...(providerCode ? { providerCode } : {}) });
          }
        },
        fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
          stage = "provider-request";
          const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
          if (++fetches !== 1 || target !== endpoint || init?.method !== "POST") {
            observed = inferenceFailure(stage, "transport-refused");
            throw observed;
          }
          input.signal.throwIfAborted();
          try {
            // Manual redirects retain the 3xx status without forwarding auth.
            const response = await globalThis.fetch(url, { ...init, redirect: "manual",
              signal: init.signal ? AbortSignal.any([input.signal, init.signal]) : input.signal });
            if (Number.isInteger(response.status) && response.status >= 100 && response.status <= 599) httpStatus = response.status;
            if (!response.ok) observed = inferenceFailure("provider-response", "http-error", undefined, status());
            stage = "provider-response";
            return response;
          } catch (error) {
            observed = inferenceFailure(stage, input.signal.aborted ? "cancelled" : "network-error", error, status());
            throw observed;
          }
        }) as typeof fetch,
      });
      if (observed) throw observed;
      if (result.stopReason === "error" || result.stopReason === "aborted") {
        throw inferenceFailure(stage, result.stopReason === "aborted" ? "cancelled" : "failed", undefined, status());
      }
      return result;
    } catch (error) {
      throw observed ?? inferenceFailure(stage, input.signal.aborted ? "cancelled" : stage === "admission" ? "refused" : "failed", error, status());
    }
  };
}

export function inferenceEndpoint(policy: HostInferenceRoute): string {
  assertPublicModelEndpoint(policy.model.baseUrl);
  const suffix = {
    "openai-codex-responses": "/codex/responses",
    "openai-responses": "/responses",
    "openai-completions": "/chat/completions",
    "anthropic-messages": "/v1/messages",
  }[policy.model.api];
  if (!suffix) throw new Error("Unsupported host inference API");
  return `${policy.model.baseUrl.replace(/\/+$/u, "")}${suffix}`;
}
