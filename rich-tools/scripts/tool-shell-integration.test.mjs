import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";

const codingAgentStub = new URL("./test-pi-coding-agent.mjs", import.meta.url).href;
const toolDependencyStub = new URL("./test-tool-dependencies.mjs", import.meta.url).href;
const workflowRequire = createRequire(new URL("../../workflows/package.json", import.meta.url));
const actualTui = pathToFileURL(workflowRequire.resolve("@earendil-works/pi-tui")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-ai") {
      return nextResolve(specifier, { ...context, parentURL: new URL("../../workflows/package.json", import.meta.url).href });
    }
    if (specifier === "@earendil-works/pi-coding-agent") {
      return { shortCircuit: true, url: codingAgentStub };
    }
    if (specifier === "@earendil-works/pi-tui") {
      return { shortCircuit: true, url: actualTui };
    }
    if (specifier === "typebox" && context.parentURL?.includes("/rich-tools/src/")) {
      return { shortCircuit: true, url: toolDependencyStub };
    }
    return nextResolve(specifier, context);
  },
});

const {
  useSynchronousShellAnalysisForTests,
} = await import("../src/shell-analysis/service.ts");
useSynchronousShellAnalysisForTests();

const { registerRichToolRenderers } = await import("../src/rich-tools/extension.ts");
const { clearBashCoalescingState } = await import("../src/rich-tools/bash-render.ts");
const { registerViewImageTool } = await import("../src/view-image-tool.ts");
const { registerToolProfileTools } = await import("../src/tool-profiles.ts");
const tui = await import(actualTui);
const actualCodingAgent = await import(
  "../../workflows/node_modules/@earendil-works/pi-coding-agent/dist/index.js"
);

const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("OpenAI guidance distinguishes native edits from the optional generated-patch executable", async () => {
  const key = "__piRichToolsToolProfilePolicyState";
  const previous = globalThis[key];
  delete globalThis[key];
  try {
    let active = ["read", "edit", "bash"];
    const hooks = new Map();
    registerToolProfileTools({
      appendEntry() {},
      on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
      registerTool() {},
      getActiveTools() { return active; },
      setActiveTools(value) { active = value; },
    });
    const ctx = { model: { id: "gpt-6" }, sessionManager: { getBranch: () => [] } };
    for (const handler of hooks.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
    const result = await hooks.get("before_agent_start").at(-1)({ systemPrompt: "base" }, ctx);
    assert.match(result.systemPrompt, /Prefer the native apply_patch tool for directly authored file edits/);
    assert.match(result.systemPrompt, /only when bash advertises the managed bridge/);
    assert.match(result.systemPrompt, /both routes share the same edit pipeline/);
  } finally {
    if (previous === undefined) delete globalThis[key];
    else globalThis[key] = previous;
  }
});

test("the public self-shell contract suppresses hidden Bash continuation rows", () => {
  actualCodingAgent.initTheme("dark");
  clearBashCoalescingState();

  const tools = new Map();
  registerRichToolRenderers({
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    on() {},
  });

  const bash = tools.get("bash");
  assert.ok(bash, "Bash renderer was not registered");
  assert.equal(bash.renderShell, "self");

  const row = new actualCodingAgent.ToolExecutionComponent(
    "bash",
    "bash-hidden-continuation",
    { command: "c" },
    {},
    bash,
    { requestRender() {} },
    process.cwd(),
  );

  assert.deepEqual(row.render(80), []);
});

test("Bash defaults to a 300-second timeout without overriding explicit timeouts", async () => {
  const tools = new Map();
  registerRichToolRenderers({
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    on() {},
  });

  const bash = tools.get("bash");
  assert.ok(bash, "Bash renderer was not registered");
  assert.match(bash.description, /time out after 300 seconds when timeout is omitted/);
  assert.equal(
    bash.parameters.properties.timeout.description,
    "Timeout in seconds (optional, defaults to 300)",
  );

  const params = { command: "sleep 1" };
  const signal = new AbortController().signal;
  const onUpdate = () => {};
  const context = { cwd: process.cwd() };
  const defaulted = await bash.execute("bash-default-timeout", params, signal, onUpdate, context);
  assert.deepEqual(defaulted.details.executeArgs, [
    "bash-default-timeout",
    { command: "sleep 1", timeout: 300 },
    signal,
    onUpdate,
    context,
  ]);
  assert.deepEqual(params, { command: "sleep 1" });

  const compoundCommand = "printf '%s\\n' \"$HOME\" && cat -- ./input";
  const compound = await bash.execute(
    "bash-command-verbatim",
    { command: compoundCommand },
  );
  assert.equal(compound.details.executeArgs[1].command, compoundCommand);

  const explicit = await bash.execute(
    "bash-explicit-timeout",
    { command: "sleep 1", timeout: 45 },
  );
  assert.deepEqual(explicit.details.executeArgs.slice(0, 2), [
    "bash-explicit-timeout",
    { command: "sleep 1", timeout: 45 },
  ]);
});

test("uncertain and side-effecting commands never receive a color PTY", () => {
  const tools = new Map();
  registerRichToolRenderers({
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    on() {},
  });

  const bash = tools.get("bash");
  assert.ok(bash, "Bash renderer was not registered");
  assert.equal(typeof bash.spawnHook, "function");

  const commands = [
    'eval "$COMMAND"',
    "source some_script.sh",
    "company-cat --section authentication config.yaml",
    'grep "$PATTERN" "$FILE"',
    "cat <(generate_filename)",
    "cat input > output",
    "sed -i 's/a/b/' file",
    "rg foo | tee hits.txt",
    "find . -delete",
  ];

  for (const command of commands) {
    const spawned = bash.spawnHook({
      command,
      cwd: process.cwd(),
      env: { TERM: "xterm-256color" },
    });
    assert.equal(spawned.env.TERM, "dumb", command);
    assert.equal(spawned.env.FORCE_COLOR, "0", command);
    assert.doesNotMatch(spawned.command, /\/usr\/bin\/script/, command);
    assert.match(spawned.command, /^\/bin\/bash -c /, command);
  }
});

test("complete exact read-only analysis enables color PTY capture", () => {
  const tools = new Map();
  registerRichToolRenderers({
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    on() {},
  });

  const bash = tools.get("bash");
  assert.ok(bash, "Bash renderer was not registered");

  const spawned = bash.spawnHook({
    command: 'cat "$TARGET"',
    cwd: "/workspace",
    env: {
      TARGET: "input",
      TERM: "xterm-256color",
    },
  });

  assert.equal(spawned.env.TERM, "xterm-256color");
  assert.equal(spawned.env.FORCE_COLOR, "3");
  assert.match(spawned.command, /^\/usr\/bin\/script -qefc /);
  assert.match(spawned.command, /\/bin\/bash -c/);
});

test("Bash result interception preserves model-visible text apart from the existing exit footer", async () => {
  const handlers = new Map();
  registerRichToolRenderers({
    registerTool() {},
    on(event, handler) {
      const registered = handlers.get(event) ?? [];
      registered.push(handler);
      handlers.set(event, registered);
    },
  });

  const toolResultHandlers = handlers.get("tool_result") ?? [];
  assert.equal(toolResultHandlers.length, 3);

  const trailingContent = { type: "text", text: "second content block" };
  const event = {
    toolName: "bash",
    toolCallId: "bash-model-output-contract",
    content: [
      { type: "text", text: "plain command output" },
      trailingContent,
    ],
    details: { exitCode: 7 },
    isError: true,
  };
  assert.equal(await toolResultHandlers[0](event), undefined, "Inactive bridge leaves ordinary Bash results unchanged");
  assert.equal(await toolResultHandlers[2](event), undefined, "Codemode's nested views leave Bash results unchanged");
  const transformed = await toolResultHandlers[1](event);

  assert.deepEqual(transformed, {
    content: [
      {
        type: "text",
        text: "plain command output\n\nCommand exited with code 7",
      },
      trailingContent,
    ],
    details: { exitCode: 7 },
  });
});

test("view_image renders its image inside the self-painted tool shell", (t) => {
  actualCodingAgent.initTheme("dark");

  const previousCapabilities = tui.getCapabilities();
  tui.setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
  t.after(() => tui.setCapabilities(previousCapabilities));

  let viewImage;
  registerViewImageTool({
    registerTool(definition) {
      viewImage = definition;
    },
  });

  assert.ok(viewImage, "view_image was not registered");
  assert.equal(viewImage.renderShell, "self");
  assert.deepEqual(viewImage.constrainedSampling, {
    type: "json_schema",
    strict: "prefer",
  });

  const imagePath = "/tmp/view-image-tool-shell.png";
  const row = new actualCodingAgent.ToolExecutionComponent(
    "view_image",
    "view-image-self-shell",
    { path: imagePath },
    {},
    viewImage,
    { requestRender() {} },
    process.cwd(),
  );
  row.markExecutionStarted();
  row.setArgsComplete();
  row.updateResult({
    content: [
      { type: "text", text: "Read image file [image/png]" },
      { type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" },
    ],
    details: undefined,
    isError: false,
  });

  // The outer ToolExecutionComponent would append these below the self shell.
  // The custom result renderer owns the image instead.
  assert.equal(row.imageComponents.length, 0);

  const rendered = row.render(100).join("\n");
  assert.match(rendered, /view_image/);
  assert.match(rendered, /view-image-tool-shell\.png/);
  assert.match(rendered, /Read image file \[image\/png\]/);
  assert.match(rendered, /\x1b_G/);
});

test("view_image rejects text-only models before reading a file", async () => {
  let tool;
  registerViewImageTool({ registerTool(value) { tool = value; } });
  for (const model of [{ input: ["text"] }, undefined]) {
    await assert.rejects(
      tool.execute("test", { path: "/tmp/image.png" }, undefined, undefined, { model }),
      /Use analyze_image with a path and a prompt/,
    );
  }
});

test("tool guidance describes text reading and delegated image analysis for non-OpenAI models", async () => {
  const key = "__piRichToolsToolProfilePolicyState";
  const previous = globalThis[key];
  delete globalThis[key];
  try {
    let active = ["read", "edit", "bash"];
    const hooks = new Map();
    registerToolProfileTools({
      on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
      registerTool() {},
      getActiveTools() { return active; },
      setActiveTools(value) { active = value; },
    });
    const ctx = { model: { id: "glm-5", input: ["text"] }, sessionManager: { getBranch: () => [] } };
    for (const handler of hooks.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
    const result = await hooks.get("before_agent_start").at(-1)({ systemPrompt: "base" }, ctx);
    assert.deepEqual(active, ["edit", "bash", "analyze_image"]);
    assert.match(result.systemPrompt, /Use bash to read text files/);
    assert.match(result.systemPrompt, /Use analyze_image with a path and a specific prompt/);
    assert.doesNotMatch(result.systemPrompt, /Use view_image|OpenAI|native apply_patch/);
  } finally {
    if (previous === undefined) delete globalThis[key];
    else globalThis[key] = previous;
  }
});
