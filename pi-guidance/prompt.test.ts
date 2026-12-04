import assert from "node:assert/strict";
import test from "node:test";
import { buildDocumentation, replaceDocumentation } from "./prompt.ts";

// Documentation block from Pi v0.85.1. Keep this fixture independent of the matcher.
const builtin = `Pi documentation (read only when the user asks about pi itself, its SDK, extensions, themes, skills, or TUI):
- Main documentation: /opt/pi-coding-agent/README.md
- Additional docs: /opt/pi-coding-agent/docs
- Examples: /opt/pi-coding-agent/examples (extensions, custom tools, SDK)
- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory
- When asked about: extensions (docs/extensions.md, examples/extensions/), themes (docs/themes.md), skills (docs/skills.md), prompt templates (docs/prompt-templates.md), TUI components (docs/tui.md), keybindings (docs/keybindings.md), SDK integrations (docs/sdk.md), custom providers (docs/custom-provider.md), adding models (docs/models.md), pi packages (docs/packages.md), environment variables (docs/environment-variables.md)
- When working on pi topics, read the docs and examples, and follow .md cross-references before implementing
- Always read pi .md files completely and follow links to related docs (e.g., tui.md for TUI API details)`;

// Documentation section from Pi v1.5.0, independent of the matcher.
const current = `<docs>
Pi documentation (read only when the user asks about the harness itself, its SDK, extensions, themes, skills, or TUI):
- Main documentation: /opt/pi-coding-agent/README.md
- Additional docs: /opt/pi-coding-agent/docs
- Examples: /opt/pi-coding-agent/examples (extensions, custom tools, SDK)
- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory
- When asked about: extensions (docs/extensions.md, examples/extensions/), themes (docs/themes.md), skills (docs/skills.md), prompt templates (docs/prompt-templates.md), TUI components (docs/tui.md), keybindings (docs/keybindings.md), SDK integrations (docs/sdk.md), custom providers (docs/custom-provider.md), adding models (docs/models.md), packages (docs/packages.md), environment variables (docs/environment-variables.md), MCP servers (docs/mcp.md), codemode scripts and non-LLM models such as classifiers and image models (docs/codemode.md)
- Before implementing harness changes, read the relevant docs and examples in full, following related cross-references.
</docs>`;

const documentation = buildDocumentation({
  readme: "/opt/pi-coding-agent/README.md",
  docs: "/opt/pi-coding-agent/docs",
  examples: "/opt/pi-coding-agent/examples",
  runtime: "/home/user/$&/runtime.md",
});
const prefix = "Earlier extension instructions\n\nAvailable tools:\n- bash: Execute commands\n\n";
const suffix = "\n\n<project_context>\nUser rules\n</project_context>\nCurrent working directory: /tmp\n\nLater extension instructions";

test("replaces the documentation block and preserves the rest byte for byte", () => {
  const result = replaceDocumentation(prefix + builtin + suffix, {}, documentation);
  assert.equal(result, prefix + documentation + suffix);
  assert.ok(result?.includes("/home/user/$&/runtime.md"));
  assert.ok(!result?.includes("Always read pi .md files completely"));
  assert.ok(result?.includes("Read the sections and examples needed for the current task."));
});

test("replaces the current documentation and preserves its section tags", () => {
  assert.equal(
    replaceDocumentation(prefix + current + suffix, {}, documentation),
    prefix + `<docs>\n${documentation}\n</docs>` + suffix,
  );
});

test("matches documentation by its path fields rather than exact heading wording", () => {
  const changed = current.replace(
    "the harness itself, its SDK, extensions, themes, skills, or TUI",
    "Pi or its extension APIs",
  );
  assert.equal(
    replaceDocumentation(prefix + changed + suffix, {}, documentation),
    prefix + `<docs>\n${documentation}\n</docs>` + suffix,
  );
});

test("preserves quoted documentation in tagged user-controlled sections", () => {
  for (const section of ["addendum", "project_context", "skills", "cwd"]) {
    const tail = `\n\n<${section}>\nQuoted documentation:\n${current}\n</${section}>`;
    assert.equal(
      replaceDocumentation(prefix + current + tail, {}, documentation),
      prefix + `<docs>\n${documentation}\n</docs>` + tail,
    );
    assert.equal(replaceDocumentation(prefix + tail, {}, documentation), undefined);
  }
});

test("preserves appended user content even when it quotes the original block", () => {
  const append = `User instructions quoting Pi:\n\n${builtin}`;
  const tail = `\n\n${append}${suffix}`;
  assert.equal(
    replaceDocumentation(prefix + builtin + tail, { appendSystemPrompt: append }, documentation),
    prefix + documentation + tail,
  );
});

test("does not search user content when the generated block is missing", () => {
  const append = `User instructions:\n\n${builtin}`;
  assert.equal(
    replaceDocumentation(prefix + `\n\n${append}` + suffix, { appendSystemPrompt: append }, documentation),
    undefined,
  );
  for (const boundary of [
    "\n\n<project_context>",
    "\n\nThe following skills provide specialized instructions for specific tasks.",
    "\nCurrent working directory: /tmp",
  ]) {
    assert.equal(replaceDocumentation(prefix + boundary + `\n\n${builtin}`, {}, documentation), undefined);
  }
});

test("leaves explicit custom system prompts alone", () => {
  const prompt = prefix + builtin + suffix;
  assert.equal(replaceDocumentation(prompt, { customPrompt: prompt }, documentation), prompt);
});

test("is idempotent and also handles a documentation block at the end of the prompt", () => {
  const result = replaceDocumentation(prefix + builtin, {}, documentation);
  assert.equal(result, prefix + documentation);
  assert.equal(replaceDocumentation(result!, {}, documentation), result);
});

test("is idempotent with a tagged documentation section at the end", () => {
  const result = replaceDocumentation(prefix + current, {}, documentation);
  assert.equal(result, prefix + `<docs>\n${documentation}\n</docs>`);
  assert.equal(replaceDocumentation(result!, {}, documentation), result);
});

test("reports an unrecognized upstream block instead of guessing", () => {
  const changed = builtin.replace("- Main documentation:", "- Documentation home:");
  assert.equal(replaceDocumentation(prefix + changed + suffix, {}, documentation), undefined);
  assert.equal(replaceDocumentation("No documentation here", {}, documentation), undefined);
});
