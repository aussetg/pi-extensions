import assert from "node:assert/strict";
import { registerHooks } from "node:module";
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
  useSynchronousShellAnalysisForTests,
} = await import("../src/shell-analysis/service.ts");
useSynchronousShellAnalysisForTests();

const {
  beginBashCoalescingAssistantMessage,
  clearBashCoalescingState,
  endBashCoalescingRun,
  markBashPatchOperations,
  rememberToolExecutionEnd,
  rememberToolExecutionStart,
  renderBashCall,
  rememberBashCdOutcome,
  rememberEmptySearch,
  renderBashResult,
  restoreBashCoalescingGroupsFromMessages,
  startBashCoalescingRun,
  syncBashCoalescingAssistantMessage,
  withRecordedBashDuration,
} = await import("../src/rich-tools/bash-render.ts");

const backgroundCodes = {
  toolPendingBg: 45,
  toolSuccessBg: 42,
  toolErrorBg: 41,
};

const theme = {
  fg: (_color, text) => text,
  bg: (color, text) => `\x1b[${backgroundCodes[color] ?? 40}m${text}\x1b[49m`,
  getFgAnsi: () => "",
  getBgAnsi: (color) => `\x1b[${backgroundCodes[color] ?? 40}m`,
  bold: (text) => text,
};

const coordinateTheme = {
  ...theme,
  fg: (color, text) =>
    color === "dim"
      ? `\x1b[2m${text}\x1b[22m`
      : text,
};

const syntaxCodes = {
  syntaxFunction: 31,
  syntaxString: 32,
  syntaxOperator: 33,
  syntaxKeyword: 34,
  toolOutput: 37,
};
const syntaxCategories = new Map(
  Object.entries(syntaxCodes).map(([category, code]) => [String(code), category]),
);
const syntaxTheme = {
  ...theme,
  fg: (color, text) => {
    const code = syntaxCodes[color];
    return code === undefined ? text : `\x1b[${code}m${text}\x1b[39m`;
  },
};

function callContext(overrides = {}) {
  return {
    argsComplete: true,
    cwd: process.cwd(),
    executionStarted: true,
    expanded: false,
    isError: false,
    isPartial: true,
    toolCallId: "bash-cache-call",
    ...overrides,
  };
}

function hasBackground(lines, color) {
  return lines.some((line) => line.includes(`\x1b[${backgroundCodes[color]}m`));
}

function plainAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function bashMessage(calls) {
  return {
    role: "assistant",
    content: calls.map(([id, args]) => ({
      type: "toolCall",
      id,
      name: "bash",
      arguments: args,
    })),
  };
}

function liveBashRow(toolCallId, args, overrides = {}) {
  const row = {
    args,
    context: callContext({ toolCallId, ...overrides }),
    component: undefined,
    invalidations: 0,
    update(args = row.args, context = {}) {
      row.args = args;
      Object.assign(row.context, context);
      row.component = renderBashCall(row.args, theme, {
        ...row.context,
        lastComponent: row.component,
      });
    },
    lines() {
      return row.component.render(120);
    },
    text() {
      return plainAnsi(row.lines().join("\n"));
    },
  };
  // Pi's invalidate callback synchronously runs the slot renderers again.
  row.context.invalidate = () => {
    row.invalidations += 1;
    row.update();
  };
  row.update();
  return row;
}

function renderedSyntaxSpans(command) {
  clearBashCoalescingState();
  const component = renderBashCall(
    { command },
    syntaxTheme,
    callContext({ toolCallId: `bash-unicode-${command}` }),
  );
  const rendered = component.render(200).join("\n");
  return [...rendered.matchAll(/\x1b\[(31|32|33|34|37)m([\s\S]*?)\x1b\[39m/g)]
    .map((match) => [syntaxCategories.get(match[1]), match[2]]);
}

test("Bash call and result components reuse rendered rows until their state changes", () => {
  clearBashCoalescingState();

  const call = renderBashCall(
    { command: "printf '%s' hello" },
    theme,
    callContext(),
  );
  const firstCallRows = call.render(80);
  assert.strictEqual(call.render(80), firstCallRows);

  call.invalidate();
  const invalidatedCallRows = call.render(80);
  assert.notStrictEqual(invalidatedCallRows, firstCallRows);
  assert.strictEqual(call.render(80), invalidatedCallRows);

  const updatedCall = renderBashCall(
    { command: "printf '%s' goodbye" },
    theme,
    callContext({ lastComponent: call }),
  );
  assert.strictEqual(updatedCall, call);
  assert.notStrictEqual(updatedCall.render(80), invalidatedCallRows);

  const resultContext = callContext({
    args: { command: "printf '%s' hello" },
    isPartial: false,
    toolCallId: "bash-cache-result",
  });
  const result = renderBashResult(
    { content: [{ type: "text", text: "hello\nworld" }], details: {} },
    { expanded: false, isPartial: false },
    theme,
    resultContext,
  );
  const firstResultRows = result.render(80);
  assert.strictEqual(result.render(80), firstResultRows);

  const updatedResult = renderBashResult(
    { content: [{ type: "text", text: "goodbye" }], details: {} },
    { expanded: false, isPartial: false },
    theme,
    { ...resultContext, lastComponent: result },
  );
  assert.strictEqual(updatedResult, result);
  assert.notStrictEqual(updatedResult.render(80), firstResultRows);
});

test("Bash timeout timing appears only after 30 seconds", () => {
  clearBashCoalescingState();

  const realDateNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;

  try {
    const implicitId = "bash-implicit-timeout";
    const implicitArgs = { command: "sleep 1" };
    const implicitContext = callContext({ args: implicitArgs, toolCallId: implicitId });
    rememberToolExecutionStart("bash", implicitId, implicitArgs);
    now += 30_000;

    let implicitCall = renderBashCall(implicitArgs, theme, implicitContext);
    const runningImplicit = implicitCall.render(80).join("\n");
    assert.match(runningImplicit, /Running sleep 1/);
    assert.doesNotMatch(runningImplicit, /300s|Took|\//);

    rememberToolExecutionEnd("bash", implicitId, false);
    implicitCall = renderBashCall(
      implicitArgs,
      theme,
      { ...implicitContext, isPartial: false, lastComponent: implicitCall },
    );
    const settledImplicit = implicitCall.render(80).join("\n");
    assert.match(settledImplicit, /Ran sleep 1/);
    assert.doesNotMatch(settledImplicit, /300s|timeout|Took|\//);

    const shortId = "bash-short-explicit-timeout";
    const shortArgs = { command: "sleep 2", timeout: 45 };
    const shortContext = callContext({ args: shortArgs, toolCallId: shortId });
    rememberToolExecutionStart("bash", shortId, shortArgs);
    now += 29_999;

    let shortCall = renderBashCall(shortArgs, theme, shortContext);
    assert.doesNotMatch(shortCall.render(80).join("\n"), /45s|timeout|Took|\//);

    rememberToolExecutionEnd("bash", shortId, false);
    shortCall = renderBashCall(
      shortArgs,
      theme,
      { ...shortContext, isPartial: false, lastComponent: shortCall },
    );
    assert.doesNotMatch(shortCall.render(80).join("\n"), /45s|timeout|Took|\//);

    const explicitId = "bash-explicit-timeout-render";
    const explicitArgs = {
      command: `printf '%s' ${"x".repeat(45)}`,
      timeout: 45,
    };
    const explicitContext = callContext({
      args: explicitArgs,
      toolCallId: explicitId,
    });
    rememberToolExecutionStart("bash", explicitId, explicitArgs);
    let explicitCall = renderBashCall(explicitArgs, theme, explicitContext);
    assert.doesNotMatch(explicitCall.render(80).join("\n"), /45s|timeout|Took|\//);

    now += 30_000;
    explicitCall = renderBashCall(
      explicitArgs,
      theme,
      { ...explicitContext, lastComponent: explicitCall },
    );
    const runningCallRows = explicitCall.render(80);
    const runningStatusIndex = runningCallRows.findIndex((line) => line.includes("/ 45s"));
    const runningStatusLine = plainAnsi(
      runningCallRows[runningStatusIndex] ?? "",
    );
    assert.ok(runningCallRows.length > 1);
    assert.equal(runningStatusIndex, runningCallRows.findIndex((line) => line.includes("Running")));
    assert.match(runningStatusLine, /x {2,}\(30\.0s \/ 45s\)/);
    assert.equal(runningStatusLine.lastIndexOf(")"), 78);

    const explicitResult = renderBashResult(
      { content: [] },
      { expanded: false, isPartial: true },
      theme,
      explicitContext,
    );
    assert.deepEqual(explicitResult.render(80), []);

    rememberToolExecutionEnd("bash", explicitId, false);
    explicitCall = renderBashCall(
      explicitArgs,
      theme,
      { ...explicitContext, isPartial: false, lastComponent: explicitCall },
    );
    const settledCallRows = explicitCall.render(80);
    const settledStatusIndex = settledCallRows.findIndex((line) => line.includes("Took"));
    const settledStatusLine = plainAnsi(
      settledCallRows[settledStatusIndex] ?? "",
    );
    assert.match(settledCallRows.join("\n"), /Ran/);
    assert.equal(settledStatusIndex, settledCallRows.findIndex((line) => line.includes("Ran")));
    assert.match(settledStatusLine, /x {2,}\(Took 30\.0s\)/);
    assert.equal(settledStatusLine.lastIndexOf(")"), 78);

    const settledExplicitResult = renderBashResult(
      { content: [{ type: "text", text: "explicit done" }] },
      { expanded: false, isPartial: false },
      theme,
      { ...explicitContext, isPartial: false, lastComponent: explicitResult },
    );
    const explicitResultText = settledExplicitResult.render(80).join("\n");
    assert.match(explicitResultText, /explicit done/);
    assert.doesNotMatch(explicitResultText, /Took|45s/);
  } finally {
    Date.now = realDateNow;
  }
});

test("coalesced exploratory Bash calls omit timeout and running-time metadata", () => {
  clearBashCoalescingState();
  startBashCoalescingRun();

  const firstId = "bash-timed-exploration-first";
  const secondId = "bash-timed-exploration-second";
  const firstArgs = { command: "cat first.txt" };
  const secondArgs = { command: "rg needle ." };
  rememberToolExecutionStart("bash", firstId, firstArgs);
  rememberToolExecutionStart("bash", secondId, secondArgs);

  const firstContext = callContext({ args: firstArgs, toolCallId: firstId });
  const secondContext = callContext({ args: secondArgs, toolCallId: secondId });
  const leader = renderBashCall(firstArgs, theme, firstContext);
  renderBashCall(secondArgs, theme, secondContext);
  const leaderText = leader.render(80).join("\n");
  assert.match(leaderText, /Exploring/);
  assert.doesNotMatch(leaderText, /timeout|Took|\d+\.\ds/);

  const leaderResult = renderBashResult(
    { content: [{ type: "text", text: "first" }] },
    { expanded: false, isPartial: true },
    theme,
    firstContext,
  );
  assert.deepEqual(leaderResult.render(80), []);

  const continuationResult = renderBashResult(
    { content: [{ type: "text", text: "second" }] },
    { expanded: false, isPartial: true },
    theme,
    secondContext,
  );
  assert.deepEqual(continuationResult.render(80), []);

  rememberToolExecutionEnd("bash", firstId, false);
  rememberToolExecutionEnd("bash", secondId, false);
  endBashCoalescingRun();
  clearBashCoalescingState();
});

test("Bash exploration renders provenance, conditional actions, and result coordinates", () => {
  clearBashCoalescingState();

  const pipeline = renderBashCall(
    { command: "sed -n '20,100p' /workspace/file | rg -F needle | head -n 10" },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: "bash-provenance-summary",
    }),
  ).render(120).join("\n");

  assert.match(pipeline, /Exploring/);
  assert.match(pipeline, /Search "needle" in file:20–100/);
  assert.match(pipeline, /first 10 results/);
  assert.doesNotMatch(pipeline, /Read file/);

  const conditional = renderBashCall(
    { command: "cat primary || cat fallback" },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: "bash-conditional-summary",
    }),
  ).render(120).join("\n");

  assert.match(conditional, /Read primary/);
  assert.match(conditional, /On non-zero exit/);
  assert.match(conditional, /Read fallback/);
  assert.doesNotMatch(conditional, /May read/);

  const statusOnly = plainAnsi(renderBashCall(
    { command: "false || sed -n '20,22p' fallback" },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: "bash-status-only-conditional-summary",
    }),
  ).render(120).join("\n"));

  assert.match(
    statusOnly,
    /└─ On non-zero exit of `false`[\s\S]*└─ Read fallback:20–22/,
  );

  const successful = plainAnsi(renderBashCall(
    { command: "cat primary && rg needle fallback" },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: "bash-success-conditional-summary",
    }),
  ).render(120).join("\n"));

  assert.match(
    successful,
    /├─ Read primary[\s\S]*└─ Search "needle" in fallback/,
  );
  assert.doesNotMatch(successful, /On successful exit/);

  const failedAnd = plainAnsi(renderBashCall(
    { command: "cat primary && rg needle fallback" },
    theme,
    callContext({
      cwd: "/workspace",
      isError: true,
      isPartial: false,
      toolCallId: "bash-failed-success-conditional-summary",
    }),
  ).render(120).join("\n"));

  assert.match(
    failedAnd,
    /└─ Read primary[\s\S]*└─ On successful exit[\s\S]*└─ Search "needle" in fallback/,
  );
});

test("Bash exploration visually separates source coordinates from file names", () => {
  clearBashCoalescingState();

  for (const [toolCallId, command] of [
    ["bash-styled-read-coordinates", "sed -n '14,30p' /workspace/file"],
    ["bash-styled-search-coordinates", "sed -n '14,30p' /workspace/file | rg needle"],
  ]) {
    const rendered = renderBashCall(
      { command },
      coordinateTheme,
      callContext({
        cwd: "/workspace",
        toolCallId,
      }),
    ).render(120).join("\n");

    assert.match(rendered, /file\x1b\[2m:14–30\x1b\[22m/, command);
    assert.doesNotMatch(rendered, /\x1b\[2mfile/, command);
  }
});

test("coalescing keeps status-only branches independent from prior Bash calls", () => {
  clearBashCoalescingState();
  startBashCoalescingRun();

  rememberToolExecutionStart("bash", "bash-independent-list", {
    command: "find src -type f",
  });
  rememberToolExecutionStart("bash", "bash-independent-branch", {
    command: "false || cat fallback",
  });

  const rendered = plainAnsi(renderBashCall(
    { command: "find src -type f" },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: "bash-independent-list",
    }),
  ).render(120).join("\n"));

  assert.match(
    rendered,
    /├─ List src \(type: file\)[\s\S]*└─ On non-zero exit of `false`[\s\S]*   └─ Read fallback/,
  );

  endBashCoalescingRun();
  clearBashCoalescingState();
});

test("coalesced Bash exploration merges compatible source ranges", () => {
  clearBashCoalescingState();
  startBashCoalescingRun();

  const calls = [
    ["bash-range-first", "sed -n '1,10p' file"],
    ["bash-range-second", "sed -n '11,20p' file"],
    ["bash-range-third", "sed -n '50,60p' file"],
  ];
  for (const [toolCallId, command] of calls) {
    rememberToolExecutionStart("bash", toolCallId, { command });
  }

  const [leaderId, leaderCommand] = calls[0];
  const leader = renderBashCall(
    { command: leaderCommand },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: leaderId,
    }),
  );
  const rendered = leader.render(120).join("\n");

  assert.match(rendered, /Read file:1–20,50–60/);
  assert.equal((rendered.match(/Read file/g) ?? []).length, 1);

  endBashCoalescingRun();
  clearBashCoalescingState();
});

test("successful final && chains merge reads across operands and calls", () => {
  clearBashCoalescingState();

  const single = plainAnsi(renderBashCall(
    {
      command: [
        "cat Cargo.toml 2>/dev/null; cat package.json | head -40; cd crates/core",
        "cat examples/army.rs",
        "sed -n 1,60p examples/bench.rs",
        "sed -n 110,175p examples/bench.rs",
        "sed -n 280,320p examples/bench.rs",
      ].join(" && "),
    },
    theme,
    callContext({ cwd: "/workspace", isPartial: false, toolCallId: "bash-and-chain-merge" }),
  ).render(160).join("\n"));
  assert.match(single, /Read crates\/core\/examples\/bench\.rs:1–60,110–175,280–320/);
  assert.equal((single.match(/bench\.rs/g) ?? []).length, 1);
  assert.doesNotMatch(single, /On successful exit/);

  const trailing = plainAnsi(renderBashCall(
    { command: "cd sub && sed -n 1,2p f; sed -n 5,6p f" },
    theme,
    callContext({ cwd: "/workspace", isPartial: false, toolCallId: "bash-and-chain-trailing" }),
  ).render(160).join("\n"));
  assert.match(trailing, /On successful exit of `cd sub`/);

  startBashCoalescingRun();
  for (const [toolCallId, command] of [
    ["bash-and-chain-first", "cd sub && sed -n 1,10p f"],
    ["bash-and-chain-second", "cd sub && sed -n 11,20p f"],
    ["bash-and-chain-third", "sed -n 30,40p sub/f"],
  ]) {
    rememberToolExecutionStart("bash", toolCallId, { command });
    rememberToolExecutionEnd("bash", toolCallId, false);
  }
  const coalesced = plainAnsi(renderBashCall(
    { command: "cd sub && sed -n 1,10p f" },
    theme,
    callContext({ cwd: "/workspace", isPartial: false, toolCallId: "bash-and-chain-first" }),
  ).render(160).join("\n"));
  assert.match(coalesced, /Read sub\/f:1–20,30–40/);
  assert.equal((coalesced.match(/Read sub\/f/g) ?? []).length, 1);

  endBashCoalescingRun();
  clearBashCoalescingState();
});

test("paths after an unconfirmed cd carry a note until the output confirms it", () => {
  clearBashCoalescingState();
  const command = "cd core && cat a.rs; sed -n 1,5p b.rs";
  const render = (toolCallId, overrides = {}) => plainAnsi(renderBashCall(
    { command },
    theme,
    callContext({ cwd: "/workspace", isPartial: false, toolCallId, ...overrides }),
  ).render(120).join("\n"));
  const note = /paths after `cd core` may be wrong if it failed/;

  assert.doesNotMatch(render("bash-cd-running", { isPartial: true }), note);
  assert.match(render("bash-cd-unchecked"), note);

  rememberBashCdOutcome("bash-cd-clean", "fn main() {}\n", { exitCode: 0 });
  const clean = render("bash-cd-clean");
  assert.doesNotMatch(clean, note);
  assert.match(clean, /Read core\/b\.rs:1–5/);

  const failedOutput = "bash: ligne 1 : cd: core: Aucun fichier ou dossier de ce nom\n";
  rememberBashCdOutcome("bash-cd-failed", failedOutput, { exitCode: 0 });
  const failed = render("bash-cd-failed");
  assert.doesNotMatch(failed, note);
  assert.match(failed, /`cd core` failed: paths after it are wrong/);
  const failedResult = renderBashResult(
    { content: [{ type: "text", text: failedOutput }], details: { exitCode: 0 } },
    { expanded: false, isPartial: false },
    theme,
    callContext({ args: { command }, cwd: "/workspace", isPartial: false, toolCallId: "bash-cd-failed" }),
  );
  assert.match(plainAnsi(failedResult.render(120).join("\n")), /cd: core: Aucun fichier/);

  rememberBashCdOutcome("bash-cd-clean-result", "fn main() {}\n", { exitCode: 0 });
  assert.deepEqual(renderBashResult(
    { content: [{ type: "text", text: "fn main() {}\n" }], details: { exitCode: 0 } },
    { expanded: false, isPartial: false },
    theme,
    callContext({ args: { command }, cwd: "/workspace", isPartial: false, toolCallId: "bash-cd-clean-result" }),
  ).render(120), []);

  rememberBashCdOutcome("bash-cd-truncated", "tail\n", {
    truncation: { truncated: true },
    fullOutputPath: "/tmp/bash-output",
  });
  assert.match(render("bash-cd-truncated"), note);

  rememberBashCdOutcome("bash-cd-binary", "[Binary output omitted: 80 decoded chars]\n", {});
  assert.match(render("bash-cd-binary"), note);
});

test("restored sessions recheck cd outcomes from tool results", () => {
  clearBashCoalescingState();
  const call = (id) => ({
    role: "assistant",
    content: [{ type: "toolCall", id, name: "bash", arguments: { command: "cd core; cat a" } }],
  });
  restoreBashCoalescingGroupsFromMessages([
    call("bash-restored-cd-clean"),
    {
      role: "toolResult",
      toolCallId: "bash-restored-cd-clean",
      toolName: "bash",
      content: [{ type: "text", text: "contents" }],
      details: { exitCode: 0 },
    },
    { role: "user", content: "next" },
    call("bash-restored-cd-failed"),
    {
      role: "toolResult",
      toolCallId: "bash-restored-cd-failed",
      toolName: "bash",
      content: [{ type: "text", text: "bash: line 1: cd: core: No such file or directory\ncontents" }],
      details: { exitCode: 0 },
    },
  ], "/workspace");

  const render = (toolCallId) => plainAnsi(renderBashCall(
    { command: "cd core; cat a" },
    theme,
    callContext({ cwd: "/workspace", isPartial: false, toolCallId }),
  ).render(120).join("\n"));
  assert.doesNotMatch(render("bash-restored-cd-clean"), /may be wrong/);
  assert.match(render("bash-restored-cd-failed"), /`cd core` failed: paths after it are wrong/);
  clearBashCoalescingState();
});

test("a call whose cd failed leaves its exploration group", () => {
  clearBashCoalescingState();
  startBashCoalescingRun();
  // Parallel calls: all three are grouped before any result arrives.
  const calls = [
    ["bash-cd-group-first", "sed -n 1,5p README.md"],
    ["bash-cd-group-failed", "cd core; sed -n 1,5p a"],
    ["bash-cd-group-after", "sed -n 6,9p README.md"],
  ];
  for (const [toolCallId, command] of calls) {
    rememberToolExecutionStart("bash", toolCallId, { command });
  }
  rememberBashCdOutcome("bash-cd-group-first", "readme\n", {});
  rememberToolExecutionEnd("bash", "bash-cd-group-first", false);
  rememberBashCdOutcome("bash-cd-group-failed", "bash: line 1: cd: core: No such file or directory\n", {});
  rememberToolExecutionEnd("bash", "bash-cd-group-failed", false);
  rememberBashCdOutcome("bash-cd-group-after", "readme\n", {});
  rememberToolExecutionEnd("bash", "bash-cd-group-after", false);

  const render = (toolCallId, command) => plainAnsi(renderBashCall(
    { command },
    theme,
    callContext({ cwd: "/workspace", isPartial: false, toolCallId }),
  ).render(120).join("\n"));
  const leader = render(...calls[0]);
  assert.match(leader, /Read README\.md:1–5 *$/m);
  assert.doesNotMatch(leader, /core|6–9/);
  const failed = render(...calls[1]);
  assert.match(failed, /Read core\/a:1–5[\s\S]*`cd core` failed: paths after it are wrong/);
  assert.match(render(...calls[2]), /Read README\.md:6–9/);

  endBashCoalescingRun();
  clearBashCoalescingState();
});

test("reads after an unconfirmed cd never merge with confirmed reads", () => {
  clearBashCoalescingState();
  const rendered = plainAnsi(renderBashCall(
    { command: "sed -n 1,5p sub/f; cd sub; sed -n 6,9p f" },
    theme,
    callContext({ cwd: "/workspace", isPartial: false, toolCallId: "bash-cd-no-merge" }),
  ).render(120).join("\n"));
  assert.match(rendered, /Read sub\/f:1–5[\s\S]*Read sub\/f:6–9/);
  assert.match(rendered, /paths after `cd sub` may be wrong if it failed/);
});

test("Bash exploration resolves relative paths from analyzed cd state", () => {
  clearBashCoalescingState();

  const rendered = renderBashCall(
    { command: "pwd; cd src; sed -n '1,5p' file.ts" },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: "bash-cd-summary",
    }),
  ).render(120).join("\n");

  assert.match(rendered, /Read src\/file\.ts:1–5/);
  assert.doesNotMatch(rendered, /Working directory|pwd|cd src/);
});

test("Bash exploration renders pattern-file roles, lists, and destroyed mappings", () => {
  clearBashCoalescingState();

  const rendered = renderBashCall(
    {
      command: [
        "grep -f patterns a b",
        "find src -type f",
        "sort file",
      ].join("; "),
    },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: "bash-event-kinds-summary",
    }),
  ).render(160).join("\n");

  assert.match(rendered, /Read patterns \(search patterns\)/);
  assert.match(rendered, /Search patterns from patterns in a, b/);
  assert.match(rendered, /List src \(type: file\)/);
  assert.match(rendered, /Read file \(all lines; line mapping destroyed\)/);
});

test("Bash exploration turns literal prints into visual sections", () => {
  clearBashCoalescingState();

  const rendered = plainAnsi(renderBashCall(
    {
      command: [
        "sed -n '1,10p' first.ts",
        String.raw`printf '\n—— second file ——\n'`,
        "sed -n '20,30p' second.ts",
        String.raw`printf '\n—— final search ——\n'`,
        "rg needle third.ts",
      ].join("; "),
    },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: "bash-printed-sections",
    }),
  ).render(160).join("\n"));

  assert.match(
    rendered,
    /├─ Read first\.ts:1–10[\s\S]*├─ —— second file ——[\s\S]*│  └─ Read second\.ts:20–30[\s\S]*└─ —— final search ——[\s\S]*   └─ Search "needle" in third\.ts/,
  );
});

test("Bash exploration omits pwd while rendering printf substitutions and path filters", () => {
  clearBashCoalescingState();

  const rendered = plainAnsi(renderBashCall(
    {
      command: [
        "pwd",
        String.raw`printf '%s\n' '--- shell files ---'`,
        "find src scripts -xdev -type f | sort | rg -i 'shell|bash'",
      ].join("; "),
    },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: "bash-safe-edge-cases",
    }),
  ).render(160).join("\n"));

  assert.match(rendered, /Exploring/);
  assert.doesNotMatch(rendered, /Working directory|\/workspace/);
  assert.match(rendered, /--- shell files ---/);
  assert.match(
    rendered,
    /List src, scripts \(match shell\|bash; type: file; one filesystem\)/,
  );
  assert.doesNotMatch(rendered, /Search "shell\|bash" in \./);
});

test("Bash exploration renders environment searches and narrow wc globs", () => {
  clearBashCoalescingState();

  const rendered = plainAnsi(renderBashCall(
    {
      command: [
        String.raw`printf '%s\n' '--- environment ---'`,
        "env | sort | rg '^(PI_|PWD|HOME)'",
        String.raw`printf '%s\n' '--- sections ---'`,
        "wc -l src/sections/*.html",
      ].join("; "),
    },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: "bash-environment-and-glob",
    }),
  ).render(160).join("\n"));

  assert.match(rendered, /Exploring/);
  assert.match(rendered, /Search "\^\(PI_\|PWD\|HOME\)" in environment/);
  assert.match(rendered, /Read src\/sections\/\*\.html/);
  assert.doesNotMatch(rendered, /Search "\^\(PI_\|PWD\|HOME\)" in \./);
});

test("Bash renders searches around an ls glob as one settled exploration", () => {
  clearBashCoalescingState();
  const args = {
    command: "rg -n 'log_path' .pi/skills/job-search-radar/config/jobradar.yml; " +
      "ls -lt /tmp/jobradar*.log; " +
      "rg -n '400|exceed|context|truncat|error' /tmp/jobradar-semantic.log | tail -20",
  };
  const toolCallId = "bash-ls-glob";
  const context = callContext({ args, cwd: "/workspace", toolCallId });
  rememberToolExecutionStart("bash", toolCallId, args);
  const call = renderBashCall(args, theme, context);
  assert.match(plainAnsi(call.render(160).join("\n")), /Exploring/);

  rememberToolExecutionEnd("bash", toolCallId, false);
  const settledContext = { ...context, isPartial: false };
  const settled = renderBashCall(args, theme, { ...settledContext, lastComponent: call });
  const rendered = plainAnsi(settled.render(160).join("\n"));
  assert.match(rendered, /Explored/);
  assert.match(rendered, /Search "log_path" in \.pi\/skills\/job-search-radar\/config\/jobradar\.yml/);
  assert.match(rendered, /List \/tmp\/jobradar\*\.log/);
  assert.match(rendered, /Search "400\|exceed\|context\|truncat\|error" in \/tmp\/jobradar-semantic\.log/);
  assert.match(rendered, /last 20/);
  assert.doesNotMatch(rendered, /\bRan\b/);

  const result = { content: [{ type: "text", text: "raw-listing-output" }], details: { exitCode: 0 } };
  for (const expanded of [false, true]) {
    assert.deepEqual(renderBashResult(
      result,
      { expanded, isPartial: false },
      theme,
      { ...settledContext, expanded },
    ).render(160), []);
  }
});

test("streamed commands beginning with neutral shell context retain their stable frame", () => {
  clearBashCoalescingState();

  const context = callContext({
    argsComplete: false,
    executionStarted: false,
    toolCallId: "bash-streamed-neutral-prefix",
  });
  const command = String.raw`pwd; printf '%s\n' '--- files ---'; find src -type f`;
  const call = renderBashCall({ command }, theme, context);
  const stableRows = call.render(120);
  assert.match(stableRows.join("\n"), /Exploring/);

  const incomplete = renderBashCall(
    { command: `${command} "` },
    theme,
    { ...context, lastComponent: call },
  );
  assert.strictEqual(incomplete, call);
  assert.deepEqual(incomplete.render(120), stableRows);
});

test("Bash exploration flattens linear && chains around printed sections", () => {
  clearBashCoalescingState();

  const rendered = plainAnsi(renderBashCall(
    {
      command: [
        "sed -n '1,20p' first.ts",
        String.raw`printf '\n—— search ——\n'`,
        "rg needle second.ts",
        String.raw`printf '\n—— final read ——\n'`,
        "sed -n '30,40p' third.ts",
      ].join(" && "),
    },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: "bash-flat-printed-sections",
    }),
  ).render(160).join("\n"));

  assert.doesNotMatch(rendered, /On successful exit/);
  assert.match(
    rendered,
    /├─ Read first\.ts:1–20[\s\S]*├─ —— search ——[\s\S]*│  └─ Search "needle" in second\.ts[\s\S]*└─ —— final read ——[\s\S]*   └─ Read third\.ts:30–40/,
  );
});

test("Bash exploration keeps fallback print headings with their actions", () => {
  clearBashCoalescingState();

  const rendered = plainAnsi(renderBashCall(
    {
      command: [
        "sed -n '1,8p' missing 2>/dev/null || {",
        String.raw`printf '\n—— fallback ——\n';`,
        "sed -n '20,30p' actual;",
        "}",
      ].join(" "),
    },
    theme,
    callContext({
      cwd: "/workspace",
      toolCallId: "bash-printed-fallback",
    }),
  ).render(160).join("\n"));

  assert.match(
    rendered,
    /└─ Read missing:1–8[\s\S]*└─ On non-zero exit[\s\S]*└─ —— fallback ——[\s\S]*└─ Read actual:20–30/,
  );
  assert.doesNotMatch(rendered, /├─ —— fallback ——/);
});

test("uncertain and side-effecting Bash calls keep their output visible", () => {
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
    "ls *.log",
    "ls -I /tmp/*.log",
    "ls --ignore /tmp/*.log",
  ];

  for (const [index, command] of commands.entries()) {
    clearBashCoalescingState();
    const marker = `visible-output-${index}`;
    const result = renderBashResult(
      { content: [{ type: "text", text: marker }], details: { exitCode: 0 } },
      { expanded: false, isPartial: false },
      theme,
      callContext({
        args: { command },
        isPartial: false,
        toolCallId: `bash-visible-uncertain-${index}`,
      }),
    );

    assert.match(result.render(100).join("\n"), new RegExp(marker), command);
  }
});

test("explicit Bash durations survive session restore and old calls omit stale timeout metadata", () => {
  clearBashCoalescingState();

  restoreBashCoalescingGroupsFromMessages([
    {
      role: "assistant",
      content: [{
        type: "toolCall",
        id: "bash-restored-duration",
        name: "bash",
        arguments: { command: "sleep 1", timeout: 45 },
      }],
    },
    {
      role: "toolResult",
      toolCallId: "bash-restored-duration",
      toolName: "bash",
      details: { durationMs: 30_000 },
    },
    {
      role: "assistant",
      content: [{
        type: "toolCall",
        id: "bash-restored-old",
        name: "bash",
        arguments: { command: "sleep 2" },
      }],
    },
    {
      role: "toolResult",
      toolCallId: "bash-restored-old",
      toolName: "bash",
      details: { exitCode: 0 },
    },
  ]);

  const restoredContext = callContext({
    args: { command: "sleep 1", timeout: 45 },
    isPartial: false,
    toolCallId: "bash-restored-duration",
  });
  const restoredCall = renderBashCall(
    { command: "sleep 1", timeout: 45 },
    theme,
    restoredContext,
  ).render(80).join("\n");
  assert.match(restoredCall, /Ran sleep 1/);
  assert.match(restoredCall, /\(Took 30\.0s\)/);
  const restoredResult = renderBashResult(
    { content: [] },
    { expanded: false, isPartial: false },
    theme,
    restoredContext,
  );
  assert.deepEqual(restoredResult.render(80), []);

  const oldContext = callContext({
    args: { command: "sleep 2" },
    isPartial: false,
    toolCallId: "bash-restored-old",
  });
  const oldCall = renderBashCall(
    { command: "sleep 2" },
    theme,
    oldContext,
  ).render(80).join("\n");
  assert.match(oldCall, /Ran sleep 2/);
  assert.doesNotMatch(oldCall, /timeout|Took/);
  const oldResult = renderBashResult(
    { content: [] },
    { expanded: false, isPartial: false },
    theme,
    oldContext,
  );
  assert.deepEqual(oldResult.render(80), []);
});

test("Bash duration is added to persisted result details", () => {
  clearBashCoalescingState();
  rememberToolExecutionStart("bash", "bash-persist-duration", { command: "sleep 1" });

  const details = withRecordedBashDuration("bash-persist-duration", { exitCode: 0 });
  assert.equal(details.exitCode, 0);
  assert.equal(typeof details.durationMs, "number");
  assert.ok(details.durationMs >= 0);
});

test("streamed Bash calls are re-coloured as the command grows", () => {
  clearBashCoalescingState();

  const context = callContext({ toolCallId: "bash-streamed-syntax" });
  const call = renderBashCall({ command: "prin" }, syntaxTheme, context);
  call.render(80);

  const updated = renderBashCall(
    { command: "printf '%s' hello" },
    syntaxTheme,
    { ...context, lastComponent: call },
  );
  const text = updated.render(80).join("\n");
  assert.match(text, /\x1b\[31mprintf\x1b\[39m/);
  assert.match(text, /\x1b\[32m'%s'\x1b\[39m/);
});

test("fish and nu calls that only explore are drawn like Bash ones", () => {
  for (const [shell, command, line] of [
    ["fish", "set f package.json; head -5 $f", /Read package\.json:1–5/],
    ["fish", "rg foo src; and ls", /Search "foo" in src[\s\S]*List \./],
    ["nu", "open package.json | get version", /Read package\.json \(get version\)/],
    ["nu", "open README.md --raw | lines | skip 2 | first 3", /Read README\.md:3–5/],
    ["nu", "ls src | where size > 1kb", /List src \(where size > 1kb\)/],
  ]) {
    clearBashCoalescingState();
    const args = { shell, command };
    const context = callContext({ toolCallId: `shell-${shell}`, args, isPartial: false });
    const call = plainAnsi(renderBashCall(args, theme, context).render(100).join("\n"));
    assert.match(call, /Explored/, command);
    assert.match(call, line);
    const result = renderBashResult({ content: [{ type: "text", text: "hidden" }], details: { exitCode: 0 } },
      { expanded: false, isPartial: false }, theme, context);
    assert.doesNotMatch(result.render(100).join("\n"), /hidden/);
  }
});

test("other fish and nu calls name their shell and keep their output", () => {
  for (const [shell, command] of [["fish", "for f in *.ts; wc -l $f; end"], ["nu", "ls | each {|f| $f.name }"]]) {
    clearBashCoalescingState();
    const args = { shell, command };
    const context = callContext({ toolCallId: `shell-${shell}`, args, isPartial: false });
    const call = plainAnsi(renderBashCall(args, theme, context).render(100).join("\n"));
    assert.ok(call.includes(`Ran in ${shell} ${command}`), call);
    const result = renderBashResult({ content: [{ type: "text", text: "visible" }], details: { exitCode: 0 } },
      { expanded: false, isPartial: false }, theme, context);
    assert.match(result.render(100).join("\n"), /visible/);
  }
});

test("calls of different shells share an exploration block", () => {
  clearBashCoalescingState();
  restoreBashCoalescingGroupsFromMessages([bashMessage([
    ["mixed-bash", { command: "cat package.json" }],
    ["mixed-nu", { shell: "nu", command: "open tsconfig.json" }],
  ])]);
  const text = plainAnsi(renderBashCall({ command: "cat package.json" }, theme,
    callContext({ toolCallId: "mixed-bash", isPartial: false })).render(100).join("\n"));
  assert.match(text, /Read package\.json[\s\S]*Read tsconfig\.json/);
});

test("a shell that arrives after the command, or in pieces, settles the call's analysis", () => {
  clearBashCoalescingState();
  // Nothing in Bash, a listing in nu.
  const command = "ls *.md | where size > 1kb";
  const row = liveBashRow("shell-streamed", { command });
  assert.match(row.text(), /Running ls/);
  row.update({ command, shell: "nu" });
  assert.match(row.text(), /Exploring[\s\S]*List \./);
  row.update({ command, shell: "ba" });
  assert.match(row.text(), /Running ls/);
  row.update({ command, shell: "bash" });
  assert.match(row.text(), /Running ls/);
});

test("a row drawn before the analysis worker answers is not stuck with that frame", async (t) => {
  resetShellAnalysisServiceForTests();
  t.after(() => {
    resetShellAnalysisServiceForTests();
    useSynchronousShellAnalysisForTests();
    clearBashCoalescingState();
  });
  for (const args of [
    { command: "f=package.json; cat $f" },
    { shell: "nu", command: "let f = 'package.json'\nopen $f | get nope" },
  ]) {
    clearBashCoalescingState();
    startBashCoalescingRun();
    beginBashCoalescingAssistantMessage();
    const id = `early-${args.shell ?? "bash"}`;
    const synced = syncBashCoalescingAssistantMessage(bashMessage([[id, args]]), true, process.cwd());
    const row = liveBashRow(id, args, { executionStarted: false });
    assert.match(row.text(), /Running/);
    await synced;
    await rememberToolExecutionStart("bash", id, args, process.cwd());
    rememberToolExecutionEnd("bash", id, false);
    endBashCoalescingRun();
    row.update(args, { executionStarted: true, isPartial: false });
    assert.match(row.text(), /Explored[\s\S]*Read package\.json/);
  }
});

test("streamed exploratory calls keep their last stable frame while syntax is incomplete", () => {
  clearBashCoalescingState();
  startBashCoalescingRun();

  const context = callContext({
    argsComplete: false,
    executionStarted: false,
    toolCallId: "bash-streamed-exploration",
  });
  const call = renderBashCall({ command: "rg -n needle" }, theme, context);
  const stableRows = call.render(80);
  assert.ok(stableRows.length > 0);

  const incomplete = renderBashCall(
    { command: "rg -n needle \"" },
    theme,
    { ...context, lastComponent: call },
  );
  assert.strictEqual(incomplete, call);
  assert.deepEqual(incomplete.render(80), stableRows);

  const complete = renderBashCall(
    { command: "rg -n needle \"src\"" },
    theme,
    { ...context, lastComponent: incomplete },
  );
  assert.strictEqual(complete, call);
  assert.match(complete.render(80).join("\n"), /needle/);

  clearBashCoalescingState();
});

test("Bash syntax highlighting keeps UTF-16 offsets aligned past non-ASCII text", () => {
  assert.deepEqual(renderedSyntaxSpans("printf '😀'; printf hi"), [
    ["syntaxFunction", "printf"],
    ["toolOutput", " "],
    ["syntaxString", "'😀'"],
    ["syntaxOperator", ";"],
    ["toolOutput", " "],
    ["syntaxFunction", "printf"],
    ["toolOutput", " hi"],
  ]);

  // Bash rejects `é` as a variable name; the lexer still splits the word.
  assert.deepEqual(renderedSyntaxSpans("é=1; if true; then echo ok; fi"), [
    ["syntaxFunction", "é"],
    ["syntaxOperator", "="],
    ["syntaxOperator", ";"],
    ["toolOutput", " "],
    ["syntaxKeyword", "if"],
    ["toolOutput", " "],
    ["syntaxFunction", "true"],
    ["syntaxOperator", ";"],
    ["toolOutput", " "],
    ["syntaxKeyword", "then"],
    ["toolOutput", " "],
    ["syntaxFunction", "echo"],
    ["toolOutput", " ok"],
    ["syntaxOperator", ";"],
    ["toolOutput", " "],
    ["syntaxKeyword", "fi"],
  ]);
});

test("an open coalesced Bash box does not flash success between adjacent calls", () => {
  clearBashCoalescingState();
  startBashCoalescingRun();

  const firstId = "bash-coalesced-first";
  const secondId = "bash-coalesced-second";
  const firstArgs = { command: "cat first.txt" };
  let invalidations = 0;
  const leaderContext = callContext({
    invalidate: () => { invalidations += 1; },
    toolCallId: firstId,
  });

  rememberToolExecutionStart("bash", firstId, firstArgs);
  let leader = renderBashCall(firstArgs, theme, leaderContext);
  assert.equal(hasBackground(leader.render(80), "toolPendingBg"), true);

  rememberToolExecutionEnd("bash", firstId, false);
  leader = renderBashCall(
    firstArgs,
    theme,
    { ...leaderContext, isPartial: false, lastComponent: leader },
  );
  const waitingRows = leader.render(80);
  assert.equal(hasBackground(waitingRows, "toolPendingBg"), true);
  assert.equal(hasBackground(waitingRows, "toolSuccessBg"), false);

  beginBashCoalescingAssistantMessage();
  syncBashCoalescingAssistantMessage({
    role: "assistant",
    content: [{
      type: "toolCall",
      id: secondId,
      name: "bash",
      arguments: { command: "c" },
    }],
  });
  leader = renderBashCall(
    firstArgs,
    theme,
    { ...leaderContext, isPartial: false, lastComponent: leader },
  );
  const partialCommandRows = leader.render(80);
  assert.deepEqual(partialCommandRows, waitingRows);
  assert.equal(hasBackground(partialCommandRows, "toolPendingBg"), true);
  assert.equal(hasBackground(partialCommandRows, "toolSuccessBg"), false);

  syncBashCoalescingAssistantMessage({
    role: "assistant",
    content: [{
      type: "toolCall",
      id: secondId,
      name: "bash",
      arguments: { command: "cat second.txt" },
    }],
  }, true);
  rememberToolExecutionStart("bash", secondId, { command: "cat second.txt" });
  leader = renderBashCall(
    firstArgs,
    theme,
    { ...leaderContext, isPartial: false, lastComponent: leader },
  );
  const growingRows = leader.render(80);
  assert.equal(hasBackground(growingRows, "toolPendingBg"), true);
  assert.equal(growingRows.some((line) => line.includes("second.txt")), true);
  assert.deepEqual(growingRows.slice(0, 2), waitingRows.slice(0, 2));

  rememberToolExecutionEnd("bash", secondId, false);
  endBashCoalescingRun();
  leader = renderBashCall(
    firstArgs,
    theme,
    { ...leaderContext, isPartial: false, lastComponent: leader },
  );
  const settledRows = leader.render(80);
  assert.equal(hasBackground(settledRows, "toolPendingBg"), false);
  assert.equal(hasBackground(settledRows, "toolSuccessBg"), true);
  assert.ok(invalidations > 0);

  clearBashCoalescingState();
});

test("a streamed call leaving exploration settles the old box without a manual redraw", (t) => {
  for (const finalArgs of [
    { command: "cat second.txt; git status --short" },
    { command: "cat second.txt", files: ["second.txt"] },
  ]) {
    clearBashCoalescingState();
    startBashCoalescingRun();
    t.after(clearBashCoalescingState);

    const firstArgs = { command: "cat first.txt" };
    rememberToolExecutionStart("bash", "first", firstArgs);
    const first = liveBashRow("first", firstArgs);
    rememberToolExecutionEnd("bash", "first", false);
    first.update(firstArgs, { isPartial: false });

    beginBashCoalescingAssistantMessage();
    const secondArgs = { command: "cat second.txt" };
    syncBashCoalescingAssistantMessage(bashMessage([["second", secondArgs]]));
    const second = liveBashRow("second", secondArgs, {
      argsComplete: false,
      executionStarted: false,
    });
    assert.match(first.text(), /Read second\.txt/);
    assert.deepEqual(second.lines(), []);

    second.args = finalArgs;
    syncBashCoalescingAssistantMessage(bashMessage([["second", finalArgs]]), true);
    rememberToolExecutionStart("bash", "second", finalArgs);
    rememberToolExecutionEnd("bash", "second", false);
    second.update(finalArgs, { argsComplete: true, executionStarted: true, isPartial: false });
    endBashCoalescingRun();

    assert.match(first.text(), /Explored/);
    assert.doesNotMatch(first.text(), /second\.txt|git status/);
    assert.equal(hasBackground(first.lines(), "toolSuccessBg"), true);
    assert.match(second.text(), /Ran cat second\.txt/);
  }
});

test("a streamed call moving between exploration groups redraws both groups", (t) => {
  clearBashCoalescingState();
  startBashCoalescingRun();
  t.after(clearBashCoalescingState);

  const firstArgs = { command: "cat first.txt" };
  rememberToolExecutionStart("bash", "first", firstArgs);
  const first = liveBashRow("first", firstArgs);
  rememberToolExecutionEnd("bash", "first", false);
  first.update(firstArgs, { isPartial: false });

  beginBashCoalescingAssistantMessage();
  const middleArgs = { command: "cat middle.txt" };
  const lastArgs = { command: "cat last.txt" };
  syncBashCoalescingAssistantMessage(bashMessage([
    ["middle", middleArgs],
    ["last", lastArgs],
  ]));
  const middle = liveBashRow("middle", middleArgs);
  const last = liveBashRow("last", lastArgs);
  assert.match(first.text(), /Read middle\.txt[\s\S]*Read last\.txt/);
  assert.deepEqual(middle.lines(), []);
  assert.deepEqual(last.lines(), []);

  middle.args = { command: "cat middle.txt; git status --short" };
  syncBashCoalescingAssistantMessage(bashMessage([
    ["middle", middle.args],
    ["last", lastArgs],
  ]), true);

  assert.match(first.text(), /Explored/);
  assert.doesNotMatch(first.text(), /middle\.txt|last\.txt|git status/);
  assert.match(last.text(), /Exploring[\s\S]*Read last\.txt/);
  assert.doesNotMatch(last.text(), /first\.txt|middle\.txt/);
  assert.ok(last.invalidations > 0);

  rememberToolExecutionStart("bash", "last", lastArgs);
  rememberToolExecutionEnd("bash", "last", false);
  last.update(lastArgs, { isPartial: false });
  endBashCoalescingRun();
  assert.match(last.text(), /Explored/);
  assert.equal(hasBackground(last.lines(), "toolSuccessBg"), true);
});

test("removing an exploration leader redraws and promotes its hidden successor", (t) => {
  clearBashCoalescingState();
  startBashCoalescingRun();
  t.after(clearBashCoalescingState);

  const firstArgs = { command: "cat first.txt" };
  const secondArgs = { command: "cat second.txt" };
  rememberToolExecutionStart("bash", "first", firstArgs);
  rememberToolExecutionStart("bash", "second", secondArgs);
  const first = liveBashRow("first", firstArgs);
  const second = liveBashRow("second", secondArgs);
  rememberToolExecutionEnd("bash", "first", false);
  rememberToolExecutionEnd("bash", "second", false);
  first.update(firstArgs, { isPartial: false });
  second.update(secondArgs, { isPartial: false });
  assert.deepEqual(second.lines(), []);

  assert.equal(markBashPatchOperations("first"), true);

  assert.match(first.text(), /Ran cat first\.txt/);
  assert.match(second.text(), /Explored[\s\S]*Read second\.txt/);
  assert.doesNotMatch(second.text(), /first\.txt/);
  assert.equal(hasBackground(second.lines(), "toolSuccessBg"), true);
  assert.ok(second.invalidations > 0);
});

test("a failed cd splits live parallel calls and redraws the new tail leader", (t) => {
  clearBashCoalescingState();
  startBashCoalescingRun();
  t.after(clearBashCoalescingState);

  const firstArgs = { command: "cat first.txt" };
  const failedArgs = { command: "cd missing; cat middle.txt" };
  const lastArgs = { command: "cat last.txt" };
  for (const [id, args] of [["first", firstArgs], ["failed", failedArgs], ["last", lastArgs]]) {
    rememberToolExecutionStart("bash", id, args);
  }
  const first = liveBashRow("first", firstArgs);
  const failed = liveBashRow("failed", failedArgs);
  const last = liveBashRow("last", lastArgs);
  for (const [id, row] of [["first", first], ["failed", failed], ["last", last]]) {
    rememberToolExecutionEnd("bash", id, false);
    row.update(row.args, { isPartial: false });
  }
  assert.deepEqual(last.lines(), []);

  const outcome = rememberBashCdOutcome("failed", "bash: cd: missing: No such file or directory\n", {});

  assert.equal(outcome.detached, true);
  assert.match(first.text(), /Explored[\s\S]*Read first\.txt/);
  assert.doesNotMatch(first.text(), /middle\.txt|last\.txt/);
  assert.match(failed.text(), /`cd missing` failed/);
  assert.match(last.text(), /Exploring[\s\S]*Read last\.txt/);
  assert.doesNotMatch(last.text(), /first\.txt|middle\.txt/);
  endBashCoalescingRun();
  assert.match(last.text(), /Explored/);
});

test("a search that finds nothing is not an error; a real one is", () => {
  const settle = (args, exitCode, printed, restored) => {
    clearBashCoalescingState();
    const id = "empty-search";
    // As Pi reports a failure: no exitCode in the details.
    const details = { durationMs: 5 };
    const output = `${printed || "(no output)"}\n\n${exitCode ? `Command exited with code ${exitCode}` : "Command aborted"}`;
    if (restored) {
      restoreBashCoalescingGroupsFromMessages([bashMessage([[id, args]]),
        { role: "toolResult", toolCallId: id, isError: true, content: [{ type: "text", text: output }], details }]);
    } else {
      startBashCoalescingRun();
      rememberToolExecutionStart("bash", id, args);
      rememberEmptySearch(id, output, details);
      rememberToolExecutionEnd("bash", id, true);
      endBashCoalescingRun();
    }
    const lines = renderBashCall(args, theme, callContext({ toolCallId: id, isPartial: false, isError: true })).render(120);
    assert.match(plainAnsi(lines.join("\n")), /Explored/, args.command);
    return { red: hasBackground(lines, "toolErrorBg"), text: plainAnsi(lines.join("\n")) };
  };
  for (const restored of [false, true]) {
    for (const [command, label, shell, output = ""] of [
      ["rg zz src", /"zz" in src \(no matches\)/],
      ["rg --files -g '*.zz'", /List \. \(.*no matches\)/],
      ["git grep zz", /\(no matches\)/],
      ["cat a | grep zz", /\(no matches\)/],
      ["rg a src; rg zz src", /"a" in src *\n.*"zz" in src \(no matches\)/, "bash", "src/x: a\n"],
      ["rg a src; find . | rg zz", /"a" in src *\n.*List \. \(.*no matches\)/],
      ["cd src && rg zz", /└─ Search "zz" in src \(no matches\)/],
      ["rg a src && rg b src", /On successful exit/],
      ["rg a src || rg b src", /On non-zero exit/],
      ["cd src; and rg zz", /└─ Search "zz" in src \(no matches\)/, "fish"],
      ["rg zz src | lines | length", /\(length; no matches\)/, "nu", "0\n"],
      ["rg zz src; ls", /Search "zz"/, "nu"],
    ]) {
      const { red, text } = settle({ command, ...(shell ? { shell } : {}) }, 1, output, restored);
      assert.equal(red, false, command);
      assert.match(text, label, command);
    }
    for (const [command, exitCode, output = "", shell] of [
      ["rg zz missing", 2, "rg: missing: No such file or directory"],
      ["cat missing", 1, "cat: missing: No such file or directory"],
      ["cat missing | rg zz", 1, "cat: missing: No such file or directory"],
      ["cat missing 2>/dev/null | rg zz", 1],
      ["cat missing 2>/dev/null && rg zz", 1],
      ["rg zz src; cat missing 2>/dev/null", 1],
      ["rg zz src; false", 1],
      ["! rg a src", 1],
      ["rg zz src", undefined],
      ["open missing", 1, "Error: nu::shell::io::file_not_found", "nu"],
      ["cd missing; rg zz", 1, "Error: nu::shell::io::directory_not_found", "nu"],
    ]) {
      const { red, text } = settle({ command, ...(shell ? { shell } : {}) }, exitCode, output, restored);
      assert.equal(red, true, command);
      assert.doesNotMatch(text, /no matches/, command);
    }
  }
  clearBashCoalescingState();
});

test("a settled exploratory Bash box is an error when every call failed", () => {
  clearBashCoalescingState();
  startBashCoalescingRun();

  const toolCallId = "bash-coalesced-all-failed";
  const args = { command: "rg needle missing-dir; cat missing-file" };
  const context = callContext({ toolCallId });

  rememberToolExecutionStart("bash", toolCallId, args);
  let call = renderBashCall(args, theme, context);
  assert.equal(hasBackground(call.render(80), "toolPendingBg"), true);

  rememberToolExecutionEnd("bash", toolCallId, true);
  endBashCoalescingRun();
  call = renderBashCall(args, theme, {
    ...context,
    isPartial: false,
    lastComponent: call,
  });

  const settledRows = call.render(80);
  assert.equal(hasBackground(settledRows, "toolErrorBg"), true);
  assert.equal(hasBackground(settledRows, "toolSuccessBg"), false);

  clearBashCoalescingState();
});
