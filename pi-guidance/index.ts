import {
  type ExtensionAPI,
  getDocsPath,
  getExamplesPath,
  getReadmePath,
} from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import {
  buildDocumentation,
  rewriteAnthropicSystemPrompt,
} from "./prompt.ts";

export default function piGuidance(pi: ExtensionAPI): void {
  const documentation = buildDocumentation({
    readme: getReadmePath(),
    docs: getDocsPath(),
    examples: getExamplesPath(),
    runtime: fileURLToPath(new URL("./runtime.md", import.meta.url)),
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.model?.provider === "anthropic") {
      const systemPrompt = rewriteAnthropicSystemPrompt(
        event.systemPrompt,
        event.systemPromptOptions,
      );
      if (systemPrompt !== event.systemPrompt) return { systemPrompt };
      return;
    }

    // A section, unlike a returned prompt, leaves the others live: Pi keeps
    // updating `model`, and later handlers can still add theirs.
    const { customPrompt, sections } = event.systemPromptOptions;
    if (!customPrompt) sections.docs ??= documentation;
  });
}
