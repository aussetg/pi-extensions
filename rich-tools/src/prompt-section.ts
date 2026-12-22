import type { BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";

/**
 * Add a system prompt section without forcing the whole prompt, so Pi keeps
 * updating the others (`model`, tools) during the run. Pi ignores sections
 * once another extension has forced the prompt: append to that text as well.
 */
export function addPromptSection(event: BeforeAgentStartEvent, name: string, content: string): void {
  const options = event.systemPromptOptions;
  options.sections[name] = content;
  if (options.forceSystemPrompt !== undefined) {
    options.forceSystemPrompt += `\n\n<${name}>\n${content}\n</${name}>`;
  }
}
