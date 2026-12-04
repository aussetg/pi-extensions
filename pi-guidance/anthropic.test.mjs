import assert from "node:assert/strict";
import test from "node:test";
import { rewriteAnthropicSystemPrompt } from "./prompt.ts";

const identity =
  "You are an expert coding assistant operating inside pi, a coding agent harness.";
const claudeIdentity =
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
const prefix = `${identity} You help users by reading files.

<tools>
- bash: Execute commands
</tools>

<rules>
Keep pi paths intact: /home/user/.pi/agent.
</rules>`;
const builtinDocs = `<docs>
Pi documentation (read only when the user asks about pi itself, its SDK, extensions, themes, skills, or TUI):
- Main documentation: /opt/pi-coding-agent/README.md
- Additional docs: /opt/pi-coding-agent/docs
- Examples: /opt/pi-coding-agent/examples
</docs>`;
const guidanceDocs = `<docs>
Pi documentation and runtime (for tasks about Pi or its extensions):
- Documentation index: /opt/pi-coding-agent/README.md
- For Pi internals, consult /home/user/runtime.md.
</docs>`;
const suffix = `

<addendum>
User instructions.
</addendum>

<project_context>
Project instructions.
</project_context>

<skills>
Available skills.
</skills>

<cwd>
/home/user/project
</cwd>`;

test("rewrites the identity and removes only the built-in documentation section", () => {
  assert.equal(
    rewriteAnthropicSystemPrompt(`${prefix}\n\n${builtinDocs}${suffix}`),
    prefix.replace(identity, claudeIdentity) + suffix,
  );
});

test("also removes the documentation supplied by pi-guidance", () => {
  assert.equal(
    rewriteAnthropicSystemPrompt(`${prefix}\n\n${guidanceDocs}${suffix}`),
    prefix.replace(identity, claudeIdentity) + suffix,
  );
});

test("works without project context or documentation", () => {
  assert.equal(
    rewriteAnthropicSystemPrompt(`${prefix}\n\n${builtinDocs}`),
    prefix.replace(identity, claudeIdentity),
  );
  assert.equal(
    rewriteAnthropicSystemPrompt(prefix + suffix),
    prefix.replace(identity, claudeIdentity) + suffix,
  );
});

test("preserves quoted documentation and identities in user-controlled sections", () => {
  for (const section of ["addendum", "project_context", "skills", "cwd"]) {
    const userContent = `\n\n<${section}>\n${identity}\n\n${builtinDocs}\n</${section}>`;
    assert.equal(
      rewriteAnthropicSystemPrompt("Custom identity." + userContent),
      "Custom identity." + userContent,
    );
  }
});

test("leaves unrelated custom prompts and docs unchanged", () => {
  const custom = "Custom identity.\n\n<docs>\nProject documentation:\n- Read README.md\n</docs>";
  assert.equal(rewriteAnthropicSystemPrompt(custom), custom);
  assert.equal(rewriteAnthropicSystemPrompt("Custom identity."), "Custom identity.");
});

test("is idempotent and preserves earlier extension instructions", () => {
  const original = `Earlier extension.\n\n${prefix}\n\n${builtinDocs}${suffix}`;
  const rewritten = rewriteAnthropicSystemPrompt(original);
  assert.ok(rewritten.startsWith(`Earlier extension.\n\n${claudeIdentity}`));
  assert.equal(rewriteAnthropicSystemPrompt(rewritten), rewritten);
});

test("leaves explicit custom system prompts alone even when they match Pi's prompt", () => {
  const custom = `${prefix}\n\n${builtinDocs}${suffix}`;
  assert.equal(
    rewriteAnthropicSystemPrompt(custom, { customPrompt: custom }),
    custom,
  );
});
