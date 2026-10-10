import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  requestShellAnalysis,
  requestShellAnalyses,
  resetShellAnalysisServiceForTests,
  shellAnalysisEnvironmentsMatch,
  shellAnalysisServiceStats,
} from "../src/shell-analysis/service.ts";
import { shellEventCwd } from "../src/shell-analysis/normalize.ts";

test("prepared analyses are reused only across semantically equivalent environments", () => {
  assert.equal(
    shellAnalysisEnvironmentsMatch(
      "cat input",
      { HOME: "/home/me" },
      { HOME: "/home/me", PI_SESSION_ID: "new" },
    ),
    true,
  );
  assert.equal(
    shellAnalysisEnvironmentsMatch(
      'cat "$TARGET"',
      { HOME: "/home/me", TARGET: "one" },
      { HOME: "/home/me", TARGET: "two" },
    ),
    false,
  );
  assert.equal(
    shellAnalysisEnvironmentsMatch(
      "cat ~/input",
      { HOME: "/home/one" },
      { HOME: "/home/two" },
    ),
    false,
  );
});

test("shell analysis uses one asynchronous persistent worker and caches full analyses", async (t) => {
  resetShellAnalysisServiceForTests();
  t.after(resetShellAnalysisServiceForTests);

  let eventLoopTurnRan = false;
  const first = requestShellAnalysis("sed -n '1,3p' README.md");
  setImmediate(() => {
    eventLoopTurnRan = true;
  });

  const firstAnalysis = await first;
  assert.equal(eventLoopTurnRan, true);
  assert.equal(firstAnalysis.completeness, "complete");
  assert.equal(firstAnalysis.events[0]?.kind, "read");

  const growingCommands = Array.from(
    { length: 40 },
    (_, index) => `rg -F needle README.md ${"#".repeat(index)}`,
  );
  const analyses = await requestShellAnalyses(
    growingCommands.map((command) => ({ command })),
  );
  assert.equal(analyses.length, growingCommands.length);

  const cached = await requestShellAnalysis("sed -n '1,3p' README.md");
  assert.deepEqual(cached, firstAnalysis);

  const stats = shellAnalysisServiceStats();
  assert.equal(stats.workerStarts, 1);
  assert.equal(stats.workerBatches, 2);
  assert.equal(stats.workerJobs, 41);
  assert.ok(stats.cacheHits >= 1);
  assert.equal(stats.workerRestarts, 0);
  assert.equal(stats.workerTimeouts, 0);
  assert.equal(stats.workerCrashes, 0);
  assert.equal(stats.transportFallbackBatches, 0);
  assert.equal(stats.transportFallbackJobs, 0);
  assert.equal(stats.pendingRequests, 0);
});

test("shell analysis worker preserves symbolic ls scopes and cached certainty", async (t) => {
  resetShellAnalysisServiceForTests();
  t.after(resetShellAnalysisServiceForTests);

  const command = "ls -lt /tmp/jobradar*.log | tail -20";
  const analysis = await requestShellAnalysis(command);
  assert.deepEqual(analysis, {
    completeness: "complete",
    effects: "read_only",
    events: [{
      kind: "list",
      tool: "ls",
      scope: [{
        path: { kind: "dynamic", expression: "/tmp/jobradar*.log", reason: "glob" },
        pathKind: "unknown",
        observedRanges: null,
      }],
      resultRecords: { kind: "last", count: 20 },
      execution: "always",
      certainty: "exact",
    }],
  });
  assert.deepEqual(await requestShellAnalysis(command), analysis);
  assert.equal(shellAnalysisServiceStats().workerJobs, 1);
});

test("shell analysis worker results keep the cwd of every event", async (t) => {
  resetShellAnalysisServiceForTests();
  t.after(resetShellAnalysisServiceForTests);

  const analysis = await requestShellAnalysis(
    "cat a; cd sub && cat b; cat c",
    { cwd: "/workspace", env: { HOME: "/home/test" } },
  );
  assert.equal(shellAnalysisServiceStats().workerJobs, 1);
  assert.deepEqual(
    analysis.events.map((event) => [event.path, shellEventCwd(event), event.assumes]),
    [
      ["a", "/workspace", undefined],
      ["b", "/workspace/sub", undefined],
      ["c", "/workspace/sub", ["cd sub"]],
    ],
  );
  const flowEvents = [];
  const visit = (nodes) => {
    for (const node of nodes) {
      if (node.kind === "action") flowEvents.push(node.event);
      else visit([...node.left, ...node.right]);
    }
  };
  visit(analysis.controlFlow);
  assert.ok(flowEvents.length > 0);
  assert.ok(flowEvents.every((event) => shellEventCwd(event) !== undefined));
});

test("shell analysis worker failure resolves conservatively", async (t) => {
  resetShellAnalysisServiceForTests();
  const previousNode = process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE;
  process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE = "/bin/false";
  t.after(() => {
    if (previousNode === undefined) {
      delete process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE;
    } else {
      process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE = previousNode;
    }
    resetShellAnalysisServiceForTests();
  });

  const analysis = await requestShellAnalysis("cat README.md");
  assert.equal(analysis.completeness, "unknown");
  assert.equal(analysis.effects, "unknown");
  assert.equal(analysis.events[0]?.kind, "unknown");
  const stats = shellAnalysisServiceStats();
  assert.equal(stats.cachedAnalyses, 0);
  assert.equal(stats.workerRestarts, 1);
  assert.equal(stats.workerTimeouts, 0);
  assert.equal(stats.transportFallbackBatches, 1);
  assert.equal(stats.transportFallbackJobs, 1);
});

test("transient shell analysis worker failures do not poison the settled cache", async (t) => {
  resetShellAnalysisServiceForTests();
  const directory = await mkdtemp(path.join(tmpdir(), "rich-tools-shell-worker-"));
  const markerPath = path.join(directory, "started");
  const wrapperPath = path.join(directory, "node");
  const previousNode = process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE;
  process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE = wrapperPath;

  await writeFile(
    wrapperPath,
    [
      "#!/bin/sh",
      `if test ! -e ${shellSingleQuote(markerPath)}; then`,
      `  : > ${shellSingleQuote(markerPath)}`,
      "  exec /bin/sleep 0.05",
      "fi",
      `exec ${shellSingleQuote(process.execPath)} "$@"`,
      "",
    ].join("\n"),
  );
  await chmod(wrapperPath, 0o755);

  t.after(async () => {
    if (previousNode === undefined) {
      delete process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE;
    } else {
      process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE = previousNode;
    }
    resetShellAnalysisServiceForTests();
    await rm(directory, { recursive: true, force: true });
  });

  const command = "cat README.md";
  const failed = await requestShellAnalysis(command);
  assert.equal(failed.completeness, "unknown");
  assert.equal(shellAnalysisServiceStats().cachedAnalyses, 0);

  const recovered = await requestShellAnalysis(command);
  assert.equal(recovered.completeness, "complete");
  assert.equal(recovered.events[0]?.kind, "read");

  const cached = await requestShellAnalysis(command);
  assert.deepEqual(cached, recovered);

  const stats = shellAnalysisServiceStats();
  assert.equal(stats.workerStarts, 2);
  assert.equal(stats.workerBatches, 2);
  assert.equal(stats.workerJobs, 2);
  assert.equal(stats.cachedAnalyses, 1);
  assert.ok(stats.cacheHits >= 1);
  assert.equal(stats.workerRestarts, 1);
  assert.equal(stats.workerTimeouts, 0);
  assert.equal(stats.workerCrashes, 1);
  assert.equal(stats.transportFallbackBatches, 1);
  assert.equal(stats.transportFallbackJobs, 1);
});

test("shell analysis worker timeouts and their conservative fallbacks are counted", async (t) => {
  resetShellAnalysisServiceForTests();
  const directory = await mkdtemp(path.join(tmpdir(), "rich-tools-shell-timeout-"));
  const wrapperPath = path.join(directory, "node");
  const previousNode = process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE;
  const previousTimeout =
    process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_WORKER_TIMEOUT_MS;
  process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE = wrapperPath;
  process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_WORKER_TIMEOUT_MS = "50";

  await writeFile(wrapperPath, "#!/bin/sh\nexec /bin/sleep 30\n");
  await chmod(wrapperPath, 0o755);

  t.after(async () => {
    if (previousNode === undefined) {
      delete process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE;
    } else {
      process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE = previousNode;
    }
    if (previousTimeout === undefined) {
      delete process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_WORKER_TIMEOUT_MS;
    } else {
      process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_WORKER_TIMEOUT_MS =
        previousTimeout;
    }
    resetShellAnalysisServiceForTests();
    await rm(directory, { recursive: true, force: true });
  });

  const analysis = await requestShellAnalysis("cat README.md");
  assert.equal(analysis.completeness, "unknown");

  const stats = shellAnalysisServiceStats();
  assert.equal(stats.workerStarts, 1);
  assert.equal(stats.workerRestarts, 1);
  assert.equal(stats.workerTimeouts, 1);
  assert.equal(stats.workerCrashes, 0);
  assert.equal(stats.transportFallbackBatches, 1);
  assert.equal(stats.transportFallbackJobs, 1);
  assert.equal(stats.cachedAnalyses, 0);
  assert.equal(stats.pendingRequests, 0);
});

function shellSingleQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
