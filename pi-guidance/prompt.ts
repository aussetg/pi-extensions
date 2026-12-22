interface DocumentationPaths {
  readme: string;
  docs: string;
  examples: string;
  runtime: string;
}

interface PromptOptions {
  customPrompt?: string;
}

// Pi 1.5+ identity sentence; the rewrite is a no-op if Pi changes it again.
const PI_IDENTITY =
  "You are a coding assistant running inside pi, a coding agent harness.";
const CLAUDE_AGENT_IDENTITY =
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

// Adapted from https://gist.github.com/badlogic/69eb807f951fafcc35f8d864e091763e.
export function rewriteAnthropicSystemPrompt(
  systemPrompt: string,
  options: PromptOptions = {},
): string {
  if (options.customPrompt) return systemPrompt;

  // Only edit the generated prefix, never project instructions or user additions.
  const boundary = systemPrompt.search(/\n\n<(?:addendum|project_context|skills|cwd)>/);
  const end = boundary === -1 ? systemPrompt.length : boundary;
  let prompt = systemPrompt.slice(0, end).replace(PI_IDENTITY, CLAUDE_AGENT_IDENTITY);

  // Pi 1.1 wraps documentation in its own section. Preserve the other sections.
  prompt = prompt.replace(
    /(?:^|\n\n)<docs>\nPi documentation[^\n]*\n[\s\S]*?\n<\/docs>(?=\n\n|$)/,
    "",
  );

  return prompt + systemPrompt.slice(end);
}

export function buildDocumentation(paths: DocumentationPaths): string {
  return [
    "Pi documentation and runtime (for tasks about Pi or its extensions):",
    `- Documentation index: ${paths.readme}; topic guides: ${paths.docs}; examples: ${paths.examples}.`,
    "- Read the sections and examples needed for the current task. Follow cross-references when they resolve a relevant question; expand reading when needed to understand an API contract or constraint.",
    "- Resolve docs/... and examples/... against those installed directories.",
    "- Use docs/extensions.md for extension APIs, docs/tui.md for TUI components, docs/sdk.md for SDK integrations, and the documentation index for other topics.",
    `- For Pi internals or extension development, consult ${paths.runtime} for this host's standalone Bun runtime and matching-version source instructions.`,
  ].join("\n");
}
