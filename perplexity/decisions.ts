import { setTimeout as sleep } from "node:timers/promises";
import {
  calculateCost,
  type ClassifierAnswer,
  type ClassifierContext,
  type ClassifierFunction,
  type ClassifierQuestion,
  type ClassifierResult,
} from "@earendil-works/pi-ai";
import { resizeImage } from "@earendil-works/pi-coding-agent";

const LABEL = "Perplexity Decisions";
const MAX_BODY_BYTES = 32 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberInRange(value: unknown, max: number, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > max
  ) {
    throw new Error(`Invalid ${field} in Decisions response`);
  }
  return value;
}

function wireQuestions(context: ClassifierContext): Record<string, unknown> {
  const entries = Object.entries(context.questions);
  if (entries.length < 1 || entries.length > 128) {
    throw new Error("Decisions requires 1–128 questions");
  }
  return Object.fromEntries(
    entries.map(([name, question]) => {
      if (!name) throw new Error("Decisions question names must not be empty");
      if (question.type === "choice") {
        const count = Object.keys(question.criteria).length;
        if (count < 1 || count > 255) {
          throw new Error(`Choice question ${name} requires 1–255 options`);
        }
      } else if (question.type === "score") {
        if (question.criteria.length < 2 || question.criteria.length > 10) {
          throw new Error(`Score question ${name} requires 2–10 levels`);
        }
      } else if (question.type !== "bool") {
        throw new Error(`Unsupported Decisions question type for ${name}`);
      }
      return [
        name,
        {
          type: question.type === "bool" ? "noul" : question.type,
          instructions: question.instructions,
          criteria: question.criteria,
        },
      ];
    }),
  );
}

async function wireState(context: ClassifierContext): Promise<unknown> {
  if (!isRecord(context.state)) {
    throw new Error("Pi classifier state must be a JSON object");
  }
  if (!context.images?.length) return context.state;
  const state: unknown[] = [context.state];
  for (const image of context.images) {
    if (!["image/png", "image/jpeg", "image/webp"].includes(image.mimeType)) {
      throw new Error("Decisions images must be PNG, JPEG, or WebP");
    }
    // 45 × 45 tiles is below the API's 2,048-tile limit, including rounded edges.
    // Also resize historical images: model metadata only affects new attachments.
    const resized = await resizeImage(
      Buffer.from(image.data, "base64"),
      image.mimeType,
      { maxWidth: 1440, maxHeight: 1440 },
    );
    if (!resized) throw new Error("Could not decode or resize Decisions image");
    state.push({
      type: "image_url",
      image_url: { url: `data:${resized.mimeType};base64,${resized.data}` },
    });
  }
  return state;
}

function parseAnswer(
  name: string,
  question: ClassifierQuestion,
  answer: unknown,
): ClassifierAnswer {
  const type = question.type === "bool" ? "noul" : question.type;
  if (!isRecord(answer) || answer.type !== type) {
    throw new Error(`Missing or mistyped Decisions answer for ${name}`);
  }
  if (question.type === "bool") {
    return {
      type: "bool",
      probability: numberInRange(answer.noul, 1, `${name}.noul`),
    };
  }
  const confidence = numberInRange(answer.confidence, 1, `${name}.confidence`);
  if (question.type === "score") {
    return {
      type: "score",
      score: numberInRange(
        answer.score,
        question.criteria.length - 1,
        `${name}.score`,
      ),
      confidence,
    };
  }
  if (
    typeof answer.choice !== "string" ||
    !Object.hasOwn(question.criteria, answer.choice) ||
    !isRecord(answer.probabilities)
  ) {
    throw new Error(`Invalid Decisions choice for ${name}`);
  }
  const probabilities = answer.probabilities;
  return {
    type: "choice",
    choice: answer.choice,
    probabilities: Object.fromEntries(
      Object.keys(question.criteria).map((option) => [
        option,
        numberInRange(probabilities[option], 1, `${name}.${option}`),
      ]),
    ),
    confidence,
  };
}

function retryDelay(response: Response, attempt: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const delay = Number.isFinite(seconds)
      ? seconds * 1000
      : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(delay)) return Math.max(0, delay);
  }
  return Math.min(500 * 2 ** attempt, 8000);
}

function httpError(response: Response, body: string): string {
  let detail = response.statusText || "Request failed";
  // 404/405 can be empty and 504 can be HTML. Never include a raw response body.
  try {
    const parsed: unknown = JSON.parse(body);
    if (
      isRecord(parsed) &&
      isRecord(parsed.error) &&
      typeof parsed.error.message === "string"
    ) {
      detail = parsed.error.message.slice(0, 1000);
    }
  } catch {}
  if (response.status === 401) {
    detail = "Authentication failed; check your Perplexity API key";
  } else if (response.status === 504) {
    detail = "Gateway timeout; reduce the input before retrying";
  }
  const retryAfter = response.headers.get("retry-after");
  return `${LABEL} HTTP ${response.status}: ${detail}${retryAfter ? `; Retry-After: ${retryAfter}` : ""}`;
}

/** Pi's classifier contract: failures are results, never rejected promises. */
export const classify: ClassifierFunction = async (model, context, options) => {
  const result: ClassifierResult = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    answers: {},
    stopReason: "stop",
    timestamp: Date.now(),
  };
  let requestId: string | null = null;
  try {
    options?.signal?.throwIfAborted();
    if (!options?.apiKey) {
      throw new Error("Set PERPLEXITY_API_KEY or use /login → Perplexity");
    }
    const questions = wireQuestions(context);
    let payload: unknown = {
      model: model.id,
      state: await wireState(context),
      questions,
    };
    const replacement = await options.onPayload?.(payload, model);
    if (replacement !== undefined) payload = replacement;
    const body = JSON.stringify(payload);
    if (body === undefined || Buffer.byteLength(body) > MAX_BODY_BYTES) {
      throw new Error("Decisions request body must fit within 32 MiB");
    }
    const headers = new Headers({
      authorization: `Bearer ${options.apiKey}`,
      "content-type": "application/json",
    });
    for (const source of [model.headers, options.headers]) {
      for (const [name, value] of Object.entries(source ?? {})) {
        if (value === null) headers.delete(name);
        else headers.set(name, value);
      }
    }
    const url = new URL("decisions", `${model.baseUrl.replace(/\/+$/u, "")}/`);
    const requestFetch = options.fetch ?? globalThis.fetch;
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      options.signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
      const signal = options.signal
        ? AbortSignal.any([options.signal, timeout])
        : timeout;
      response = await requestFetch(url, {
        method: "POST",
        headers,
        body,
        signal,
      });
      requestId = response.headers.get("x-request-id");
      // Pi's observer receives request IDs on errors as well as successes.
      await options.onResponse?.(
        {
          status: response.status,
          headers: Object.fromEntries(response.headers),
        },
        model,
      );
      if (response.ok) break;
      const message = httpError(response, await response.text());
      const retryable =
        response.status === 429 ||
        (response.status >= 500 && response.status !== 504);
      if (!retryable || attempt >= (options.maxRetries ?? 2)) {
        throw new Error(message);
      }
      const delay = retryDelay(response, attempt);
      const cap = options.maxRetryDelayMs ?? 60_000;
      if (cap > 0 && delay > cap) {
        throw new Error(`Server requested ${delay}ms retry delay; ${message}`);
      }
      await sleep(delay, undefined, { signal: options.signal });
    }
    const responseBody: unknown = await response.json();
    if (!isRecord(responseBody) || !isRecord(responseBody.usage)) {
      throw new Error("Decisions returned an invalid response or missing usage");
    }
    const input = numberInRange(
      responseBody.usage.input_tokens,
      Number.MAX_SAFE_INTEGER,
      "usage.input_tokens",
    );
    const output = numberInRange(
      responseBody.usage.output_tokens ?? 0,
      Number.MAX_SAFE_INTEGER,
      "usage.output_tokens",
    );
    result.usage = {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    calculateCost(model, result.usage);
    const answers = responseBody.answers;
    if (!isRecord(answers)) throw new Error("Decisions returned invalid answers");
    result.answers = Object.fromEntries(
      Object.entries(context.questions).map(([name, question]) => [
        name,
        parseAnswer(name, question, answers[name]),
      ]),
    );
  } catch (error) {
    result.answers = {};
    result.stopReason = options?.signal?.aborted ? "aborted" : "error";
    let message = `${error instanceof Error ? error.message : String(error)}${requestId ? ` (x-request-id: ${requestId})` : ""}`;
    if (options?.apiKey) {
      message = message.replaceAll(options.apiKey, "[redacted]");
    }
    result.errorMessage = message;
  }
  return result;
};
