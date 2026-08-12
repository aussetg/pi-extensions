import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  readProviderCredential,
  writeRefreshedProviderCredential,
} from "../src/agents/credential-snapshot.js";
import {
  parseAgentProtocolClientMessage,
  parseAgentProtocolServerMessage,
} from "../src/agents/sdk-protocol.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("provider credential channel", () => {
  test("reads only the pinned provider", async () => {
    const agentDir = await fixture();
    await expect(readProviderCredential(agentDir, "provider_a"))
      .resolves.toEqual(oauth("access-a", "refresh-a", 1));
    await expect(readProviderCredential(agentDir, "missing"))
      .rejects.toThrow(/No pinned credential/u);
  });

  test("preserves bounded OpenAI Codex account identity", async () => {
    const agentDir = await fixture({
      provider_a: {
        ...oauth("access-a", "refresh-a", 1),
        accountId: "account-a",
      },
    });
    await expect(readProviderCredential(agentDir, "provider_a"))
      .resolves.toEqual({
        ...oauth("access-a", "refresh-a", 1),
        accountId: "account-a",
      });
  });

  test("transports bounded OpenAI Codex account identity", () => {
    const credential = {
      ...oauth("access-a", "refresh-a", 1),
      accountId: "account-a",
    };
    expect(parseAgentProtocolServerMessage({
      type: "authenticated",
      ok: true,
      credential: { provider: "openai-codex", value: credential },
    })).toEqual({
      type: "authenticated",
      ok: true,
      credential: { provider: "openai-codex", value: credential },
    });
    expect(parseAgentProtocolClientMessage({
      type: "credential-refresh",
      requestId: "request-1",
      provider: "openai-codex",
      prior: credential,
      credential: { ...credential, expires: 2 },
    })).toMatchObject({
      type: "credential-refresh",
      provider: "openai-codex",
      prior: credential,
      credential: { ...credential, expires: 2 },
    });
  });

  test("serializes OAuth compare-and-swap refresh", async () => {
    const agentDir = await fixture();
    const expected = oauth("access-a", "refresh-a", 1);
    const replacements = [
      oauth("access-b", "refresh-b", 2),
      oauth("access-c", "refresh-c", 3),
    ];
    const settled = await Promise.allSettled(replacements.map(replacement =>
      writeRefreshedProviderCredential(
        agentDir,
        "provider_a",
        expected,
        replacement,
      )));
    expect(settled.filter(result => result.status === "fulfilled"))
      .toHaveLength(1);
    expect(settled.filter(result => result.status === "rejected"))
      .toHaveLength(1);
    const stored = await readProviderCredential(agentDir, "provider_a");
    expect(replacements).toContainEqual(stored);
    await expect(readProviderCredential(agentDir, "provider_b"))
      .resolves.toEqual({
        type: "api_key",
        key: "other-secret",
      });
  });
});

async function fixture(
  credentials?: Record<string, unknown>,
): Promise<string> {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-workflow-credential-test-"),
  );
  roots.push(root);
  const agentDir = path.join(root, "agent");
  await fs.promises.mkdir(agentDir, { mode: 0o700 });
  await fs.promises.writeFile(
    path.join(agentDir, "auth.json"),
    `${JSON.stringify(credentials ?? {
      provider_a: oauth("access-a", "refresh-a", 1),
      provider_b: { type: "api_key", key: "other-secret" },
    }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return agentDir;
}

function oauth(access: string, refresh: string, expires: number) {
  return {
    type: "oauth" as const,
    access,
    refresh,
    expires,
  };
}
