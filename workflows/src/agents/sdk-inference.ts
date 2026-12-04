import {
  createAssistantMessageEventStream,
  createProvider,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type AssistantMessage,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AgentThinkingLevel } from "./executor.js";
import { snapshotAgentResourceModel, type AgentResourceCapsuleModel } from "./resource-capsule-contract.js";
import { inferenceFailure } from "./inference-diagnostic.js";
import { stableJson } from "../utils/stable-json.js";

/**
 * Trusted execution transport, never deserialized from worker configuration.
 * It owns provider authentication outside the worker. Context and returned
 * messages are data, not permission to execute tools or settle a workspace.
 */
export type SdkWorkerInference = (input: {
  model: Readonly<AgentResourceCapsuleModel>;
  context: Context;
  thinking: AgentThinkingLevel;
  signal: AbortSignal;
}) => Promise<AssistantMessage>;

/** Below the 8 MiB host frame, which also carries the model and thinking level.
 * Requests per agent come from run safety. No SDK-side deadline: lanes share one
 * sequential provider channel, the host times out each request and the owner
 * enforces the lane's wall clock. */
export const SDK_INFERENCE_LIMITS = Object.freeze({
  contextBytes: 8 * 1024 * 1024 - 64 * 1024,
  responseBytes: 8 * 1024 * 1024 - 64 * 1024,
});

/** Same Pi session and tool loop; only provider dispatch leaves the worker. */
export async function createCredentialFreeSdkRuntime(
  inputModel: AgentResourceCapsuleModel,
  thinking: AgentThinkingLevel,
  infer: SdkWorkerInference,
  finished: () => boolean,
  maximumRequests: number,
): Promise<{ runtime: ModelRuntime; failure(): unknown }> {
  const pinned = snapshotAgentResourceModel(inputModel);
  const identity = stableJson(pinned);
  let requests = 0;
  let pending = false;
  let failed = false;
  let failure: unknown;
  const dispatch = (model: Model<any>, context: Context, options?: SimpleStreamOptions) => {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      let acquired = false;
      try {
        if (failed || pending) throw new Error("SDK inference scope is unavailable");
        if (finished()) throw new Error("SDK inference after finish_work is forbidden");
        if (stableJson(snapshotAgentResourceModel(model)) !== identity) {
          throw new Error("SDK inference changed pinned model");
        }
        // No request options (headers, endpoints, credentials, callbacks or
        // provider retry settings) cross this boundary.
        const copied = boundedCopy(context, SDK_INFERENCE_LIMITS.contextBytes);
        if (++requests > maximumRequests) throw new Error("SDK inference request limit reached");
        pending = acquired = true;
        const signal = options?.signal ?? new AbortController().signal;
        signal.throwIfAborted();
        const response = boundedCopy(await infer({
          model: structuredClone(pinned), context: copied, thinking, signal,
        }), SDK_INFERENCE_LIMITS.responseBytes);
        // Cancellation is cooperative here. The lifecycle owner must fence a
        // non-cooperating transport/worker; timeout is not absence evidence.
        signal.throwIfAborted();
        if (failed) throw new Error("SDK inference scope failed during request");
        validateResponse(response, pinned);
        if (response.stopReason === "error" || response.stopReason === "aborted") {
          failed = true;
          failure = new Error("SDK inference returned a terminal failure", { cause: response });
          stream.push({ type: "error", reason: response.stopReason, error: response });
        } else if (response.stopReason === "stop" || response.stopReason === "length" || response.stopReason === "toolUse") {
          stream.push({ type: "done", reason: response.stopReason, message: response });
        } else {
          throw new Error("SDK inference has no terminal stop reason");
        }
      } catch (error) {
        failed = true;
        const cause = error instanceof Error ? error : new Error("SDK inference threw a non-error value", { cause: error });
        failure = failure === undefined ? cause
          : acquired ? new AggregateError([failure, cause], "SDK inference operation and scope both failed")
            : failure;
        // Do not copy transport exceptions into model context: they can carry
        // provider headers, endpoint details or credential-bearing diagnostics.
        const message: AssistantMessage = {
          role: "assistant", api: pinned.api, provider: pinned.provider, model: pinned.id,
          content: [], stopReason: options?.signal?.aborted ? "aborted" : "error",
          errorMessage: "Credential-free SDK inference refused or failed",
          timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        stream.push({ type: "error", reason: message.stopReason as "error" | "aborted", error: message });
      } finally {
        if (acquired) pending = false;
        stream.end();
      }
    })();
    return stream;
  };
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    allowModelNetwork: false,
  });
  runtime.registerNativeProvider(createProvider({
    id: pinned.provider,
    name: "Credential-free worker inference",
    auth: { apiKey: {
      name: "Externally held inference authority",
      async resolve() { return { auth: {}, source: "trusted execution transport; no worker credential" }; },
    } },
    models: [structuredClone(pinned) as Model<any>],
    api: { stream: dispatch, streamSimple: dispatch },
  }));
  return { runtime, failure: () => failure };
}

function boundedCopy<T>(value: T, maximum: number): T {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== "string" || Buffer.byteLength(serialized) > maximum) {
    throw new Error("SDK inference data exceeds bound");
  }
  return JSON.parse(serialized) as T;
}

function validateResponse(message: AssistantMessage, model: AgentResourceCapsuleModel): void {
  if (!message || message.role !== "assistant" || message.provider !== model.provider
    || message.model !== model.id || message.api !== model.api
    || !["stop", "length", "toolUse", "error", "aborted"].includes(message.stopReason)
    || !Array.isArray(message.content) || !Number.isFinite(message.timestamp)) {
    throw inferenceFailure("worker-validation", "invalid-response");
  }
  const usage = message.usage;
  if (!usage || !usage.cost
    || [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens,
      usage.cost.input, usage.cost.output, usage.cost.cacheRead, usage.cost.cacheWrite, usage.cost.total]
      .some(v => typeof v !== "number" || !Number.isFinite(v) || v < 0)) {
    throw inferenceFailure("worker-validation", "invalid-usage");
  }
  const ids = new Set<string>();
  const calls = message.content.filter(block => block.type === "toolCall");
  if (calls.some(call => call.name === "finish_work")
    && (calls.length !== 1 || message.stopReason !== "toolUse")) {
    throw inferenceFailure("worker-validation", "finish-work-batch");
  }
  for (const block of message.content) {
    if (block.type === "text" && typeof block.text === "string") continue;
    if (block.type === "thinking" && typeof block.thinking === "string") continue;
    if (block.type !== "toolCall" || typeof block.id !== "string" || !block.id
      || ids.has(block.id) || typeof block.name !== "string" || !block.name
      || !block.arguments || typeof block.arguments !== "object" || Array.isArray(block.arguments)) {
      throw inferenceFailure("worker-validation", "invalid-response");
    }
    ids.add(block.id);
  }
}
