import assert from "node:assert/strict";
import test from "node:test";
import { fetchQuota } from "./quota.ts";

test("quota requests preserve supplied auth headers and fill missing headers", async (t) => {
  const cases = [
    {
      name: "Headers",
      headers: new Headers({ Authorization: "Bearer supplied", "User-Agent": "custom" }),
      authorization: "Bearer supplied",
      userAgent: "custom",
    },
    {
      name: "header tuples",
      headers: [["AUTHORIZATION", "Bearer supplied"], ["USER-AGENT", "custom"]],
      authorization: "Bearer supplied",
      userAgent: "custom",
    },
    {
      name: "header object",
      headers: { Authorization: "Bearer supplied", "User-Agent": "custom" },
      authorization: "Bearer supplied",
      userAgent: "custom",
    },
    {
      name: "API key fallback",
      headers: undefined,
      authorization: "Bearer fallback",
      userAgent: "pi-codex-quota-extension",
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async (t) => {
      t.mock.method(globalThis, "fetch", async (_url, { headers }) => {
        assert.equal(headers.get("authorization"), entry.authorization);
        assert.equal(headers.get("user-agent"), entry.userAgent);
        return Response.json({ plan_type: "test", rate_limit: {} });
      });
      const quota = await fetchQuota({
        model: { provider: "openai-codex", id: "test" },
        modelRegistry: {
          getApiKeyAndHeaders: async () => ({
            ok: true,
            headers: entry.headers,
            apiKey: "fallback",
          }),
        },
      });
      assert.equal(quota.planType, "test");
    });
  }
});
