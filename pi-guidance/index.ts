import {
  type ExtensionAPI,
  getDocsPath,
  getExamplesPath,
  getReadmePath,
} from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import {
  buildDocumentation,
  replaceDocumentation,
  rewriteAnthropicSystemPrompt,
} from "./prompt.ts";

export default function piGuidance(pi: ExtensionAPI): void {
  const documentation = buildDocumentation({
    readme: getReadmePath(),
    docs: getDocsPath(),
    examples: getExamplesPath(),
    runtime: fileURLToPath(new URL("./runtime.md", import.meta.url)),
  });
  let warned = false;

  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.model?.provider === "anthropic") {
      const systemPrompt = rewriteAnthropicSystemPrompt(
        event.systemPrompt,
        event.systemPromptOptions,
      );
      if (systemPrompt !== event.systemPrompt) return { systemPrompt };
      return;
    }

    const systemPrompt = replaceDocumentation(
      event.systemPrompt,
      event.systemPromptOptions,
      documentation,
    );
    if (systemPrompt === undefined) {
      if (!warned) {
        warned = true;
        const message =
          "pi-guidance: built-in documentation block not found; override skipped. " +
          "Review the matcher if Pi or another prompt extension changed the block.";
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        else process.stderr.write(`${message}\n`);
      }
      return;
    }
    if (systemPrompt !== event.systemPrompt) return { systemPrompt };
  });
}
