import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type {
  ClassifierContext,
  ClassifierOptions,
  Provider,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { classify } from "../decisions.ts";
import registerPerplexity, { decisionModels } from "../index.ts";

const model = decisionModels[0]!;
const context: ClassifierContext = {
  state: { review: "Great sound, but the battery no longer charges." },
  questions: {
    defect: {
      type: "bool",
      instructions: "Does the review report a defect?",
      criteria: { true: "Broken product", false: "Working product" },
    },
    sentiment: {
      type: "choice",
      instructions: "What is the sentiment?",
      criteria: { positive: "Satisfied", mixed: "Praise and complaints" },
    },
    severity: {
      type: "score",
      instructions: "How severe is the problem?",
      criteria: ["Cosmetic", "Inconvenient", "Unusable"],
    },
  },
};
const responseBody = {
  model: model.id,
  answers: {
    defect: { type: "noul", noul: 0.94 },
    sentiment: {
      type: "choice",
      choice: "mixed",
      probabilities: { positive: 0.05, mixed: 0.95 },
      confidence: 0.93,
    },
    severity: {
      type: "score",
      score: 1.78,
      confidence: 0.78,
      probabilities: { "0": 0.02, "1": 0.18, "2": 0.8 },
      legend: { "0": "Cosmetic", "1": "Inconvenient", "2": "Unusable" },
    },
  },
  usage: { input_tokens: 367, output_tokens: 3 },
};

function options(
  fetch: ClassifierOptions["fetch"],
  overrides: Partial<ClassifierOptions> = {},
): ClassifierOptions {
  return { apiKey: "test-only-secret", fetch, maxRetries: 0, ...overrides };
}

test("registers both published classifier models with input-only pricing", () => {
  assert.deepEqual(
    decisionModels.map((entry) => entry.id),
    ["pplx-decider-v1.1-27b", "pplx-decider-v1-27b"],
  );
  for (const entry of decisionModels) {
    assert.equal(entry.type, "classifier");
    assert.deepEqual(entry.input, ["text", "image"]);
    assert.equal(entry.cost.input, 0.02);
    assert.equal(entry.cost.output, 0);
  }
});

test("exposes Pi's native secret-key /login flow", async () => {
  let registered: Provider | undefined;
  registerPerplexity({
    registerProvider: (provider: Provider) => { registered = provider; },
    registerTool: () => {},
    registerCommand: () => {},
    on: () => () => {},
  } as unknown as ExtensionAPI);
  assert.equal(registered?.name, "Perplexity");
  const login = registered?.auth.apiKey?.login;
  assert.ok(login);
  const credential = await login({
    signal: new AbortController().signal,
    prompt: async (prompt) => {
      assert.equal(prompt.type, "secret");
      assert.equal(prompt.message, "Enter Perplexity API key");
      return "login-test-only";
    },
    notify: () => {},
  });
  assert.deepEqual(credential, { type: "api_key", key: "login-test-only" });
});

test("sends the documented wire format and normalizes all three answer types", async () => {
  const observed: unknown[] = [];
  const result = await classify(
    model,
    context,
    options(async (url, init) => {
      assert.equal(String(url), "https://api.perplexity.ai/v1/decisions");
      assert.equal(init?.method, "POST");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer test-only-secret");
      assert.equal(headers.get("x-api-key"), null);
      assert.equal(headers.get("content-type"), "application/json");
      assert.ok(init?.signal);
      assert.deepEqual(JSON.parse(String(init?.body)), {
        model: model.id,
        state: context.state,
        questions: {
          defect: { ...context.questions.defect, type: "noul" },
          sentiment: context.questions.sentiment,
          severity: context.questions.severity,
        },
      });
      return Response.json(responseBody, {
        headers: { "x-request-id": "test-request-id" },
      });
    }, {
      temperature: 2, // Unsupported Pi options must not become unknown wire fields.
      onResponse: (response) => { observed.push(response); },
    }),
  );
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(result.answers, {
    defect: { type: "bool", probability: 0.94 },
    sentiment: responseBody.answers.sentiment,
    severity: { type: "score", score: 1.78, confidence: 0.78 },
  });
  assert.equal(result.model, model.id);
  assert.equal(result.provider, "perplexity");
  assert.equal(result.usage?.input, 367);
  assert.equal(result.usage?.output, 3);
  assert.equal(result.usage?.totalTokens, 370);
  assert.equal(result.usage?.cost.total, 367 * 0.02 / 1_000_000);
  assert.deepEqual(observed, [{
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-request-id": "test-request-id",
    },
  }]);
});

test("uses the selected model ID, strips base URL slashes, and honors request hooks", async () => {
  const selected = {
    ...decisionModels[1]!,
    baseUrl: `${model.baseUrl}///`,
    headers: { "x-extra": "model", "x-remove": "default" },
  };
  const result = await classify(selected, context, options(async (url, init) => {
    assert.equal(String(url), "https://api.perplexity.ai/v1/decisions");
    assert.equal(JSON.parse(String(init?.body)).model, selected.id);
    assert.deepEqual(JSON.parse(String(init?.body)).state, { replacement: true });
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-extra"), "caller");
    assert.equal(headers.get("x-remove"), null);
    return Response.json(responseBody);
  }, {
    headers: { "X-Extra": "caller", "X-Remove": null },
    onPayload: (payload) => ({
      ...(payload as Record<string, unknown>),
      state: { replacement: true },
    }),
  }));
  assert.equal(result.stopReason, "stop");
});

for (const [status, body] of [
  [401, '{"error":{"message":"do not echo authentication details"}}'],
  [404, ""],
  [405, ""],
  [429, '{"error":{"message":"Rate limited"}}'],
  [504, "<html>Gateway timeout</html>"],
] as const) {
  test(`handles HTTP ${status} before parsing answers`, async () => {
    let calls = 0;
    const observed: number[] = [];
    const result = await classify(model, context, options(async () => {
      calls++;
      return new Response(body, { status });
    }, {
      onResponse: (response) => { observed.push(response.status); },
    }));
    assert.equal(calls, 1);
    assert.equal(result.stopReason, "error");
    assert.deepEqual(result.answers, {});
    assert.match(result.errorMessage!, new RegExp(`HTTP ${status}`));
    assert.doesNotMatch(result.errorMessage!, /JSON|<html>|test-only-secret/);
    assert.deepEqual(observed, [status]);
  });
}

test("honors Retry-After, observes each response, and retries within the bound", async () => {
  let calls = 0;
  const observed: number[] = [];
  const start = performance.now();
  const result = await classify(model, context, options(async () => {
    calls++;
    return calls === 1
      ? new Response("", {
        status: 429,
        headers: { "retry-after": "0.03", "x-request-id": "limited" },
      })
      : Response.json(responseBody);
  }, {
    maxRetries: 1,
    onResponse: (response) => { observed.push(response.status); },
  }));
  assert.equal(result.stopReason, "stop");
  assert.equal(calls, 2);
  assert.ok(performance.now() - start >= 25);
  assert.deepEqual(observed, [429, 200]);
});

test("reports a retry delay above Pi's cap without retrying early", async () => {
  let calls = 0;
  const result = await classify(model, context, options(async () => {
    calls++;
    return new Response("", {
      status: 429,
      headers: { "retry-after": "120", "x-request-id": "rate-request" },
    });
  }, { maxRetries: 2 }));
  assert.equal(calls, 1);
  assert.match(result.errorMessage!, /120000ms retry delay/);
  assert.match(result.errorMessage!, /x-request-id: rate-request/);
});

test("retries service failures, stops at the retry bound, and never retries 504", async () => {
  for (const [status, expectedCalls] of [[503, 3], [504, 1]]) {
    let calls = 0;
    const result = await classify(model, context, options(async () => {
      calls++;
      return new Response("", { status, headers: { "retry-after": "0" } });
    }, { maxRetries: 2 }));
    assert.equal(calls, expectedCalls);
    assert.equal(result.stopReason, "error");
  }
});

test("redacts credentials in errors and keeps request IDs", async () => {
  const result = await classify(model, context, options(async () =>
    Response.json(
      { error: { message: "Bad test-only-secret value" } },
      { status: 400, headers: { "x-request-id": "failure-request" } },
    ),
  ));
  assert.doesNotMatch(result.errorMessage!, /test-only-secret/);
  assert.match(result.errorMessage!, /\[redacted\]/);
  assert.match(result.errorMessage!, /x-request-id: failure-request/);
});

test("missing authentication fails before sending", async () => {
  let called = false;
  const result = await classify(model, context, {
    fetch: async () => { called = true; return Response.json(responseBody); },
  });
  assert.equal(called, false);
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage!, /PERPLEXITY_API_KEY/);
});

test("pre-aborted calls do not send or run payload hooks", async () => {
  const controller = new AbortController();
  controller.abort();
  const fail = () => { assert.fail("must not run"); };
  const result = await classify(model, context, options(fail, {
    signal: controller.signal,
    onPayload: fail,
  }));
  assert.equal(result.stopReason, "aborted");
});

test("distinguishes a client timeout from caller cancellation", async () => {
  // Keep a timer referenced: AbortSignal.timeout alone does not keep Node alive.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    for (const cancel of [false, true]) {
      const controller = new AbortController();
      const result = await classify(model, context, options(async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          if (cancel) controller.abort();
          if (init?.signal?.aborted) reject(init.signal.reason);
          else init?.signal?.addEventListener(
            "abort", () => reject(init.signal?.reason), { once: true },
          );
        }),
      { timeoutMs: 10, signal: controller.signal }));
      assert.equal(result.stopReason, cancel ? "aborted" : "error");
      assert.ok(result.errorMessage);
    }
  } finally {
    clearTimeout(keepAlive);
  }
});

for (const mutate of [
  (body: any) => { delete body.answers.defect; },
  (body: any) => { body.answers.defect.type = "bool"; },
  (body: any) => { body.answers.defect.noul = 1.01; },
  (body: any) => { body.answers.sentiment.choice = "unknown"; },
  (body: any) => { delete body.answers.sentiment.probabilities.mixed; },
  (body: any) => { body.answers.severity.score = 3; },
  (body: any) => { body.answers.severity.confidence = "high"; },
]) {
  test(`rejects malformed answers while keeping billed usage: ${mutate}`, async () => {
    const body = structuredClone(responseBody);
    mutate(body);
    const result = await classify(model, context, options(async () => Response.json(body)));
    assert.equal(result.stopReason, "error");
    assert.deepEqual(result.answers, {});
    assert.equal(result.usage?.input, 367);
  });
}

test("handles malformed successful JSON and missing usage without throwing", async () => {
  for (const response of [
    new Response("not JSON"),
    Response.json({ answers: responseBody.answers }),
    Response.json({ ...responseBody, usage: { input_tokens: -1 } }),
  ]) {
    const result = await classify(model, context, options(async () => response));
    assert.equal(result.stopReason, "error");
    assert.deepEqual(result.answers, {});
  }
});

test("validates question and body limits before fetching", async () => {
  const bool = context.questions.defect!;
  const invalid: ClassifierContext[] = [
    { ...context, questions: {} },
    { ...context, questions: { "": bool } },
    {
      ...context,
      questions: Object.fromEntries(Array.from({ length: 129 }, (_, i) => [String(i), bool])),
    },
    {
      ...context,
      questions: { q: { type: "choice", instructions: "", criteria: {} } },
    },
    {
      ...context,
      questions: {
        q: { type: "score", instructions: "", criteria: ["Only one level"] },
      },
    },
    { ...context, state: { text: "x".repeat(32 * 1024 * 1024) } },
  ];
  for (const input of invalid) {
    const result = await classify(model, input, options(async () => {
      assert.fail("invalid requests must not be sent");
    }));
    assert.equal(result.stopReason, "error");
  }
});

test("unsupported and undecodable images fail locally", async () => {
  for (const mimeType of ["image/gif", "image/png"]) {
    const result = await classify(model, {
      ...context,
      images: [{ type: "image", mimeType, data: "bm90IGFuIGltYWdl" }],
    }, options(async () => { assert.fail("invalid image must not be sent"); }));
    assert.equal(result.stopReason, "error");
  }
});

test("resizes oversized image input and sends base64 image_url state parts", async () => {
  const data = (await readFile(new URL("./fixtures/large.png", import.meta.url))).toString("base64");
  const result = await classify(model, {
    ...context,
    images: [{ type: "image", mimeType: "image/png", data }],
  }, options(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.state[0], context.state);
    const url = body.state[1].image_url.url as string;
    assert.match(url, /^data:image\/(png|jpeg);base64,/);
    assert.notEqual(url, `data:image/png;base64,${data}`);
    const { resizeImage } = await import("@earendil-works/pi-coding-agent");
    const resized = await resizeImage(Buffer.from(url.split(",")[1]!, "base64"), "image/png");
    assert.ok(resized);
    assert.ok(Math.ceil(resized.width / 32) * Math.ceil(resized.height / 32) <= 2048);
    return Response.json(responseBody);
  }));
  assert.equal(result.stopReason, "stop", result.errorMessage);
});
