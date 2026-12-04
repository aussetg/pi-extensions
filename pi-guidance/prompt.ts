interface DocumentationPaths {
  readme: string;
  docs: string;
  examples: string;
  runtime: string;
}

interface PromptOptions {
  customPrompt?: string;
  appendSystemPrompt?: string;
}

const PI_IDENTITY =
  "You are an expert coding assistant operating inside pi, a coding agent harness.";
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

// Match stable path fields and contiguous bullets, not the heading's topic list.
// Replacing only the text also preserves Pi's <docs> wrapper.
const BUILTIN_DOCUMENTATION =
  /^Pi documentation \(read only when [^\n]+\):\n- Main documentation: [^\n]+\n- Additional docs: [^\n]+\n- Examples: [^\n]+(?:\n- [^\n]+)*/m;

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

export function replaceDocumentation(
  systemPrompt: string,
  options: PromptOptions,
  documentation: string,
): string | undefined {
  if (options.customPrompt) return systemPrompt;

  // Restrict the edit to the generated portion, before appended user content.
  const boundaries = [
    "\n\n<addendum>",
    "\n\n<project_context>",
    "\n\n<skills>",
    "\n\n<cwd>",
    "\n\nThe following skills provide specialized instructions for specific tasks.",
    "\nCurrent working directory:",
  ];
  if (options.appendSystemPrompt) boundaries.push(`\n\n${options.appendSystemPrompt}`);
  const end = Math.min(
    systemPrompt.length,
    ...boundaries.map((boundary) => systemPrompt.indexOf(boundary)).filter((index) => index >= 0),
  );
  const generated = systemPrompt.slice(0, end);
  const match = BUILTIN_DOCUMENTATION.exec(generated);
  if (!match) return generated.includes(documentation) ? systemPrompt : undefined;

  return (
    systemPrompt.slice(0, match.index) +
    documentation +
    systemPrompt.slice(match.index + match[0].length)
  );
}
