import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "pi-perplexity-smoke-"));
try {
  const probe = join(root, "probe.ts");
  writeFileSync(probe, `
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
export default function (pi) {
  const faux = fauxProvider({ provider: "perplexity-smoke" });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { code: \`
      const result = await models.classify({
        state: { text: "The deployment succeeded." },
        questions: {
          success: {
            type: "bool", instructions: "Did the deployment succeed?",
            criteria: { true: "Successful deployment", false: "Failed deployment" },
          },
        },
      });
      text(JSON.stringify({
        stopReason: result.stopReason,
        model: result.model,
        answerTypes: Object.fromEntries(Object.entries(result.answers).map(([id, answer]) => [id, answer.type])),
        usageFields: Object.keys(result.usage ?? {}),
      }));
      if (result.stopReason !== "stop") throw new Error("Classifier smoke test failed");
    \` }), { stopReason: "toolUse" }),
    (context) => {
      const output = context.messages.findLast(message => message.role === "toolResult");
      if (!output || output.isError) throw new Error("Codemode smoke test failed");
      const shape = output.content.find(block => block.type === "text" && block.text.includes('"stopReason"'));
      if (!shape) throw new Error("Missing classifier response shape");
      return fauxAssistantMessage(shape.text);
    },
  ]);
  pi.registerProvider(faux.provider);
  pi.on("session_start", async (_event, ctx) => {
    const model = ctx.modelRegistry.findOfType("classifier", "perplexity", "pplx-decider-v1.1-27b");
    if (!model) { process.exit(2); }
    if (!await ctx.modelRegistry.getProviderAuth("perplexity")) {
      console.error("Perplexity is not authenticated. Create a key at https://console.perplexity.ai, then use /login → Perplexity or set PERPLEXITY_API_KEY in your terminal.");
      process.exit(1);
    }
    const requestFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const response = await requestFetch(url, init);
      if (String(url) === "https://api.perplexity.ai/v1/decisions") {
        console.log(JSON.stringify({
          status: response.status,
          requestId: response.headers.get("x-request-id"),
        }));
      }
      return response;
    };
  });
}`);
  // Never forward the managed patch bridge's authority to subprocesses.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("PI_PATCH_BRIDGE_")),
  );
  const result = spawnSync("/usr/bin/pi", [
    "--offline", "--no-session", "--no-extensions", "--no-mcp", "--no-skills",
    "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
    "-e", fileURLToPath(new URL("../index.ts", import.meta.url)),
    "-e", fileURLToPath(new URL("../classifier-codemode.ts", import.meta.url)),
    "-e", probe, "--tools", "codemode",
    "--provider", "perplexity-smoke", "--model", "faux-1",
    "-p", "Smoke test",
  ], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 180_000,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
