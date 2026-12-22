import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const codingAgentStub = new URL("./test-pi-coding-agent.mjs", import.meta.url).href;
const toolDependencyStub = new URL("./test-tool-dependencies.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    // Everything gets the stub except this file, which imports the real package below.
    if (specifier === "@earendil-works/pi-coding-agent" && context.parentURL !== import.meta.url) {
      return { shortCircuit: true, url: codingAgentStub };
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
const { effectiveBashTimeoutSeconds, explainBashTimeout, holdBashDeadline, withBashDeadline } = await import("../src/rich-tools/bash-timeout.ts");
const { INSTALLED_SHELLS } = await import("../src/rich-tools/bash-command.ts");
const { clearBashCoalescingState } = await import("../src/rich-tools/bash-render.ts");
const { registerViewImageTool } = await import("../src/view-image-tool.ts");
const { registerToolProfileTools } = await import("../src/tool-profiles.ts");
const tui = await import("@earendil-works/pi-tui");
const actualCodingAgent = await import("@earendil-works/pi-coding-agent");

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
    const sections = {};
    await hooks.get("before_agent_start").at(-1)({ systemPromptOptions: { sections } }, ctx);
    assert.match(sections.tool_profile, /Prefer the native apply_patch tool for directly authored file edits/);
    assert.match(sections.tool_profile, /only when bash advertises the managed bridge/);
    assert.match(sections.tool_profile, /both routes share the same edit pipeline/);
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

test("Bash keeps the timeout to itself: Pi's own timer could not wait for a PIN", async () => {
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
  const onUpdate = () => {};
  const context = { cwd: process.cwd() };
  const defaulted = await bash.execute("bash-default-timeout", params, undefined, onUpdate, context);
  const [id, passed, signal, ...rest] = defaulted.details.executeArgs;
  assert.deepEqual([id, passed, ...rest], ["bash-default-timeout", { command: "sleep 1" }, onUpdate, context]);
  assert.equal(signal.aborted, false);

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
    { command: "sleep 1" },
  ]);
  assert.equal(effectiveBashTimeoutSeconds({ timeout: 45 }), 45);
  assert.equal(effectiveBashTimeoutSeconds({}), 300);
  await assert.rejects(bash.execute("bash-zero-timeout", { command: "true", timeout: 0 }), /Invalid Bash timeout/);
});

test("the shell parameter offers what is installed and stays out of Pi's own parameters", async () => {
  const tools = new Map();
  registerRichToolRenderers({ registerTool(definition) { tools.set(definition.name, definition); }, on() {} });
  const bash = tools.get("bash");
  const { shell } = bash.parameters.properties;
  assert.deepEqual(shell?.enum ?? ["bash"], INSTALLED_SHELLS);

  const context = { cwd: process.cwd() };
  await assert.rejects(bash.execute("shell-unknown", { command: "ls", shell: "zsh" }, undefined, undefined, context),
    /Shell not available. Installed: bash/);
  for (const name of INSTALLED_SHELLS) {
    const result = await bash.execute(`shell-${name}`, { command: "ls", shell: name }, undefined, undefined, context);
    assert.deepEqual(result.details.executeArgs[1], { command: "ls" });
  }
});

test("a Bash deadline stands still while it is held", async () => {
  const until = (signal) => new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(new Error("Command aborted"))));
  const started = Date.now();
  const run = withBashDeadline("held", 0.1, undefined, until);
  const first = holdBashDeadline("held"), second = holdBashDeadline("held");
  setTimeout(() => { first(); first(); }, 100);
  setTimeout(second, 300);
  await assert.rejects(run, { message: "Command aborted\nCommand timed out after 0.1 seconds" });
  assert(Date.now() - started >= 380, `${Date.now() - started} ms`);
  holdBashDeadline("held")(); // ended: nothing to hold

  const user = new AbortController();
  const aborted = withBashDeadline("aborted", 60, user.signal, until);
  user.abort();
  await assert.rejects(aborted, { message: "Command aborted" });
  assert.equal(await withBashDeadline("done", 60, undefined, async () => 7), 7);
});

test("a Bash timeout says what it killed; other failures are untouched", () => {
  for (const message of [
    "partial\n\nCommand timed out after 5 seconds",
    "Command aborted\nCommand timed out after 2.5 seconds",
    "Command timed out after 5 seconds. The shell exited with code 0 after 1 seconds, but background processes kept writing.",
  ]) {
    const explained = explainBashTimeout(new Error(message));
    assert.ok(explained.message.startsWith(`${message}\n`));
    assert.match(explained.message, /background jobs were killed.*setsid -f/);
  }
  for (const error of [new Error("Command aborted"), new Error("Command timed out after 5 seconds\n\nCommand exited with code 1"), "text"]) {
    assert.equal(explainBashTimeout(error), error);
  }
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
  assert.equal(viewImage.executionMode, "sequential");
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
      { type: "text", text: `Read image file ${imagePath} [image/png]` },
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
  assert.match(rendered, /Read image file \/tmp\/view-image-tool-shell\.png \[image\/png\]/);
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
    const sections = {};
    await hooks.get("before_agent_start").at(-1)({ systemPromptOptions: { sections } }, ctx);
    assert.deepEqual(active, ["edit", "bash", "analyze_image"]);
    assert.match(sections.tool_profile, /Use bash to read text files/);
    assert.match(sections.tool_profile, /Use analyze_image with a path and a specific prompt/);
    assert.doesNotMatch(sections.tool_profile, /Use view_image|OpenAI|native apply_patch/);
  } finally {
    if (previous === undefined) delete globalThis[key];
    else globalThis[key] = previous;
  }
});
