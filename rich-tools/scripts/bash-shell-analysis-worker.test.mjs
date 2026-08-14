import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const codingAgentStub = new URL("./test-pi-coding-agent.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-coding-agent") {
      return { shortCircuit: true, url: codingAgentStub };
    }
    return nextResolve(specifier, context);
  },
});

const {
  resetShellAnalysisServiceForTests,
  shellAnalysisServiceStats,
} = await import("../src/shell-analysis/service.ts");
const {
  registerRichToolRenderers,
} = await import("../src/rich-tools/extension.ts");
const {
  beginBashCoalescingAssistantMessage,
  clearBashCoalescingState,
  renderBashCall,
  startBashCoalescingRun,
  syncBashCoalescingAssistantMessage,
} = await import("../src/rich-tools/bash-render.ts");

const theme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  getFgAnsi: () => "",
  getBgAnsi: () => "",
  bold: (text) => text,
};

test("streamed Bash classification awaits an asynchronous worker and retains the stable frame", async (t) => {
  resetShellAnalysisServiceForTests();
  clearBashCoalescingState();
  startBashCoalescingRun();
  beginBashCoalescingAssistantMessage();
  t.after(() => {
    clearBashCoalescingState();
    resetShellAnalysisServiceForTests();
  });

  const toolCallId = "bash-worker-stream";
  const context = {
    argsComplete: false,
    cwd: process.cwd(),
    executionStarted: false,
    expanded: false,
    isError: false,
    isPartial: true,
    toolCallId,
  };
  const message = (command) => ({
    role: "assistant",
    content: [{
      type: "toolCall",
      name: "bash",
      id: toolCallId,
      arguments: { command },
    }],
  });

  let eventLoopTurnRan = false;
  const first = syncBashCoalescingAssistantMessage(
    message("rg -n needle"),
    false,
    context.cwd,
  );
  assert.ok(first instanceof Promise);
  setImmediate(() => {
    eventLoopTurnRan = true;
  });

  const pendingFrame = renderBashCall(
    { command: "rg -n needle" },
    theme,
    context,
  );
  assert.deepEqual(pendingFrame.render(80), []);

  await first;
  assert.equal(eventLoopTurnRan, true);

  const stable = renderBashCall(
    { command: "rg -n needle" },
    theme,
    context,
  );
  const stableRows = stable.render(80);
  assert.match(stableRows.join("\n"), /Exploring/);

  const incomplete = syncBashCoalescingAssistantMessage(
    message('rg -n needle "'),
    false,
    context.cwd,
  );
  assert.ok(incomplete instanceof Promise);
  await incomplete;

  const retained = renderBashCall(
    { command: 'rg -n needle "' },
    theme,
    { ...context, lastComponent: stable },
  );
  assert.strictEqual(retained, stable);
  assert.deepEqual(retained.render(80), stableRows);

  const stats = shellAnalysisServiceStats();
  assert.equal(stats.workerStarts, 1);
  assert.equal(stats.workerBatches, 2);
  assert.equal(stats.workerJobs, 2);
  assert.equal(stats.workerRestarts, 0);
  assert.equal(stats.workerTimeouts, 0);
  assert.equal(stats.workerCrashes, 0);
  assert.equal(stats.transportFallbackBatches, 0);
  assert.equal(stats.transportFallbackJobs, 0);
});

test("Bash execution carries settled worker analysis through the synchronous spawn hook", async (t) => {
  resetShellAnalysisServiceForTests();
  const variable = "PI_RICH_TOOLS_EXECUTION_BRIDGE_TARGET";
  const previousTarget = process.env[variable];
  const previousColorMode = process.env.PI_RICH_TOOLS_COLOR_PTY;
  const previousDisableColor = process.env.PI_RICH_TOOLS_DISABLE_COLOR_PTY;
  process.env[variable] = "README.md";
  process.env.PI_RICH_TOOLS_COLOR_PTY = "auto";
  delete process.env.PI_RICH_TOOLS_DISABLE_COLOR_PTY;

  t.after(() => {
    restoreEnv(variable, previousTarget);
    restoreEnv("PI_RICH_TOOLS_COLOR_PTY", previousColorMode);
    restoreEnv("PI_RICH_TOOLS_DISABLE_COLOR_PTY", previousDisableColor);
    resetShellAnalysisServiceForTests();
  });

  const tools = new Map();
  registerRichToolRenderers({
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    on() {},
  });
  const bash = tools.get("bash");
  assert.ok(bash);

  const command = `cat "$${variable}"`;
  let eventLoopTurnRan = false;
  const execution = bash.execute(
    "bash-worker-execution-bridge",
    { command },
    undefined,
    undefined,
    { cwd: process.cwd() },
  );
  setImmediate(() => {
    eventLoopTurnRan = true;
  });

  const result = await execution;
  assert.equal(eventLoopTurnRan, true);
  assert.equal(result.details.spawnContext.env.TERM, "xterm-256color");
  assert.equal(
    result.details.spawnContext.env.FORCE_COLOR,
    process.env.FORCE_COLOR ?? "3",
  );
  assert.match(result.details.spawnContext.command, /^\/usr\/bin\/script -qefc /);

  const preparedStats = shellAnalysisServiceStats();
  assert.equal(preparedStats.workerStarts, 1);
  assert.equal(preparedStats.workerBatches, 1);
  assert.equal(preparedStats.workerJobs, 1);
  assert.equal(preparedStats.cachedAnalyses, 1);
  assert.equal(preparedStats.pendingRequests, 0);

  const mismatched = await bash.execute(
    "bash-worker-execution-environment-mismatch",
    { command },
    undefined,
    undefined,
    {
      cwd: process.cwd(),
      spawnEnv: {
        ...process.env,
        [variable]: "package.json",
      },
    },
  );
  assert.equal(mismatched.details.spawnContext.env.TERM, "dumb");
  assert.equal(mismatched.details.spawnContext.env.FORCE_COLOR, "0");
  assert.doesNotMatch(
    mismatched.details.spawnContext.command,
    /\/usr\/bin\/script/,
  );

  const mismatchedStats = shellAnalysisServiceStats();
  assert.equal(mismatchedStats.workerStarts, 1);
  assert.equal(mismatchedStats.workerBatches, 1);
  assert.equal(mismatchedStats.workerJobs, 1);
  assert.ok(mismatchedStats.cacheHits >= 1);
});

test("Bash execution falls back to a plain shell when worker transport fails", async (t) => {
  resetShellAnalysisServiceForTests();
  const previousNode = process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE;
  const previousColorMode = process.env.PI_RICH_TOOLS_COLOR_PTY;
  const previousDisableColor = process.env.PI_RICH_TOOLS_DISABLE_COLOR_PTY;
  process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE = "/bin/false";
  process.env.PI_RICH_TOOLS_COLOR_PTY = "auto";
  delete process.env.PI_RICH_TOOLS_DISABLE_COLOR_PTY;

  t.after(() => {
    restoreEnv("PI_RICH_TOOLS_SHELL_ANALYSIS_NODE", previousNode);
    restoreEnv("PI_RICH_TOOLS_COLOR_PTY", previousColorMode);
    restoreEnv("PI_RICH_TOOLS_DISABLE_COLOR_PTY", previousDisableColor);
    resetShellAnalysisServiceForTests();
  });

  const tools = new Map();
  registerRichToolRenderers({
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    on() {},
  });
  const bash = tools.get("bash");
  assert.ok(bash);

  const result = await within(
    bash.execute(
      "bash-worker-execution-fallback",
      { command: "cat README.md" },
      undefined,
      undefined,
      { cwd: process.cwd() },
    ),
    1_000,
  );
  assert.equal(result.details.spawnContext.env.TERM, "dumb");
  assert.equal(result.details.spawnContext.env.FORCE_COLOR, "0");
  assert.doesNotMatch(result.details.spawnContext.command, /\/usr\/bin\/script/);

  const stats = shellAnalysisServiceStats();
  assert.equal(stats.workerStarts, 1);
  assert.equal(stats.workerBatches, 1);
  assert.equal(stats.workerJobs, 1);
  assert.equal(stats.cachedAnalyses, 0);
  assert.equal(stats.pendingRequests, 0);
  assert.equal(stats.workerRestarts, 1);
  assert.equal(stats.workerTimeouts, 0);
  assert.equal(stats.transportFallbackBatches, 1);
  assert.equal(stats.transportFallbackJobs, 1);
});

test("aborted Bash execution does not wait for an unhealthy analysis worker", async (t) => {
  resetShellAnalysisServiceForTests();
  const directory = await mkdtemp(path.join(tmpdir(), "rich-tools-abort-worker-"));
  const wrapperPath = path.join(directory, "node");
  const previousNode = process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE;
  const previousTimeout =
    process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_WORKER_TIMEOUT_MS;
  process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE = wrapperPath;
  process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_WORKER_TIMEOUT_MS = "5000";

  await writeFile(
    wrapperPath,
    "#!/bin/sh\nexec /bin/sleep 30\n",
  );
  await chmod(wrapperPath, 0o755);

  t.after(async () => {
    restoreEnv(
      "PI_RICH_TOOLS_SHELL_ANALYSIS_NODE",
      previousNode,
    );
    restoreEnv(
      "PI_RICH_TOOLS_SHELL_ANALYSIS_WORKER_TIMEOUT_MS",
      previousTimeout,
    );
    resetShellAnalysisServiceForTests();
    await rm(directory, { recursive: true, force: true });
  });

  const tools = new Map();
  registerRichToolRenderers({
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    on() {},
  });
  const bash = tools.get("bash");
  assert.ok(bash);

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  const immediate = await within(
    bash.execute(
      "bash-already-aborted-analysis",
      { command: "cat already-aborted.txt" },
      alreadyAborted.signal,
      undefined,
      { cwd: process.cwd() },
    ),
    1_000,
  );
  assert.equal(shellAnalysisServiceStats().workerStarts, 0);
  assert.equal(immediate.details.spawnContext.env.TERM, "dumb");
  assert.doesNotMatch(immediate.details.spawnContext.command, /\/usr\/bin\/script/);

  const controller = new AbortController();
  const execution = bash.execute(
    "bash-in-flight-aborted-analysis",
    { command: "cat in-flight-aborted.txt" },
    controller.signal,
    undefined,
    { cwd: process.cwd() },
  );
  setImmediate(() => controller.abort());

  const interrupted = await within(execution, 1_000);
  assert.equal(controller.signal.aborted, true);
  assert.equal(interrupted.details.spawnContext.env.TERM, "dumb");
  assert.doesNotMatch(interrupted.details.spawnContext.command, /\/usr\/bin\/script/);

  const stats = shellAnalysisServiceStats();
  assert.equal(stats.workerStarts, 1);
  assert.equal(stats.pendingRequests, 1);
  assert.equal(stats.cachedAnalyses, 0);
  assert.equal(stats.workerRestarts, 0);
  assert.equal(stats.workerTimeouts, 0);
  assert.equal(stats.workerCrashes, 0);
  assert.equal(stats.transportFallbackBatches, 0);
  assert.equal(stats.transportFallbackJobs, 0);
});

async function within(promise, timeoutMs) {
  let timeout;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`operation did not settle within ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
