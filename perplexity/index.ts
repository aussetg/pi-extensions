import {
  createProvider,
  envApiKeyAuth,
  type ClassifierModel,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { classify } from "./decisions.ts";

export const decisionModels: ClassifierModel<"perplexity-decisions">[] = [
  "pplx-decider-v1.1-27b",
  "pplx-decider-v1-27b",
].map((id) => ({
  type: "classifier",
  id,
  name: `Perplexity ${id}`,
  provider: "perplexity",
  api: "perplexity-decisions",
  baseUrl: "https://api.perplexity.ai/v1",
  input: ["text", "image"],
  contextWindow: 262144,
  inputLimits: {
    maxRequestBytes: 32 * 1024 * 1024,
    images: { resize: { maxWidth: 1440, maxHeight: 1440 } },
  },
  cost: { input: 0.02, output: 0, cacheRead: 0, cacheWrite: 0 },
}));

export default function perplexity(pi: ExtensionAPI): void {
  pi.registerProvider(
    createProvider({
      id: "perplexity",
      name: "Perplexity",
      auth: {
        apiKey: envApiKeyAuth("Perplexity API key", ["PERPLEXITY_API_KEY"]),
      },
      models: decisionModels,
      classifiers: { "perplexity-decisions": { classify } },
    }),
  );
}
