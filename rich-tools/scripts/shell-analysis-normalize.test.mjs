import assert from "node:assert/strict";
import test from "node:test";
import { analyzeShellCommand } from "../src/shell-analysis/analyze.ts";
import {
  normalizeLineRanges,
  normalizeShellEvents,
  shellEventsFromStream,
} from "../src/shell-analysis/normalize.ts";

const options = {
  cwd: "/workspace",
  env: { HOME: "/home/test" },
};

test("listing certainty admits only literal paths and narrow symbolic globs", () => {
  for (const [path, certainty] of [
    ["./literal*.log", "exact"],
    [{ kind: "dynamic", expression: "./part?.log", reason: "glob" }, "exact"],
    [{ kind: "dynamic", expression: "*.log", reason: "glob" }, "partial"],
    [{ kind: "dynamic", expression: "./**/*.log", reason: "glob" }, "partial"],
    [{ kind: "dynamic", expression: "./part?.log", reason: "parameter_expansion" }, "partial"],
  ]) {
    const scope = [
      { path: "README.md", pathKind: "unknown", observedRanges: null },
      { path, pathKind: "unknown", observedRanges: null },
    ];
    const [event] = shellEventsFromStream(
      { type: "file_paths", tool: "ls", scope },
      "always",
    );
    assert.equal(event.certainty, certainty, JSON.stringify(path));
    assert.deepEqual(event.scope, scope);
  }
});

test("symbolic listing scopes do not relax content-search certainty", () => {
  const [event] = shellEventsFromStream({
    type: "search_results",
    search: {
      tool: "rg",
      patterns: [{ text: "needle", syntax: "regex", source: "argument" }],
      scope: [{
        path: { kind: "dynamic", expression: "./*.log", reason: "glob" },
        pathKind: "file",
        observedRanges: null,
      }],
    },
  }, "always");
  assert.equal(event.certainty, "partial");
});

test("line ranges are sorted, deduplicated, and coalesced", () => {
  assert.deepEqual(
    normalizeLineRanges([
      [50, 60],
      [5, 10],
      [1, 4],
      [8, 20],
      [70, null],
      [61, 69],
    ]),
    [[1, 20], [50, null]],
  );
});

test("compatible reads merge adjacent and disjoint source ranges", () => {
  const analysis = analyzeShellCommand(
    [
      "sed -n '1,10p' file",
      "sed -n '11,20p' file",
      "sed -n '50,60p' file",
    ].join("; "),
    options,
  );

  assert.deepEqual(analysis, {
    events: [{
      kind: "read",
      path: "file",
      observedRanges: [[1, 20], [50, 60]],
      coverage: "subset",
      outputMapping: "preserved",
      execution: "always",
      certainty: "exact",
    }],
    completeness: "complete",
    effects: "read_only",
  });
});

test("printed headings keep otherwise compatible reads in separate sections", () => {
  const analysis = analyzeShellCommand(
    [
      "sed -n '1,10p' file",
      String.raw`printf '\n—— later ——\n'`,
      "sed -n '11,20p' file",
    ].join("; "),
    options,
  );

  assert.deepEqual(
    analysis.events.map((event) =>
      event.kind === "read"
        ? [event.kind, event.observedRanges]
        : [event.kind, event.text]
    ),
    [
      ["read", [[1, 10]]],
      ["print", "\n—— later ——\n"],
      ["read", [[11, 20]]],
    ],
  );
});

test("read normalization keeps roles, execution, and mappings separate", () => {
  const analysis = analyzeShellCommand(
    "cat patterns; grep -f patterns target; false || cat patterns; sort patterns",
    options,
  );

  assert.deepEqual(
    analysis.events.map((event) => [
      event.kind,
      event.kind === "read" ? event.path : undefined,
      event.kind === "read" ? event.role : undefined,
      event.execution,
      event.kind === "read" ? event.outputMapping : undefined,
    ]),
    [
      ["read", "patterns", undefined, "always", "preserved"],
      ["read", "patterns", "search_patterns", "always", "preserved"],
      ["search", undefined, undefined, "always", undefined],
      ["read", "patterns", undefined, "conditional", "preserved"],
      ["read", "patterns", undefined, "always", "destroyed"],
    ],
  );
});

test("relative paths from different cd states are not merged", () => {
  const analysis = analyzeShellCommand(
    [
      "cd a",
      "sed -n '1,10p' file",
      "cd ../b",
      "sed -n '11,20p' file",
      "rg foo src",
      "cd ../c",
      "rg foo src",
    ].join("; "),
    { ...options, env: { ...options.env, CDPATH: "" } },
  );

  assert.deepEqual(
    analysis.events.map((event) => [
      event.kind,
      event.kind === "read" ? event.path : event.scope[0].path,
    ]),
    [
      ["read", "file"],
      ["read", "file"],
      ["search", "src"],
      ["search", "src"],
    ],
  );
});

test("absolute paths remain mergeable across cd states", () => {
  const analysis = analyzeShellCommand(
    "sed -n '1,10p' /tmp/file; cd a; sed -n '11,20p' /tmp/file",
    { ...options, env: { ...options.env, CDPATH: "" } },
  );

  assert.deepEqual(analysis.events[0].observedRanges, [[1, 20]]);
  assert.equal(analysis.events.length, 1);
});

test("compatible searches merge and normalize their source scopes", () => {
  const analysis = analyzeShellCommand(
    [
      "sed -n '1,10p' a | rg foo",
      "sed -n '11,20p' a | rg foo",
      "rg foo b",
      "rg bar c",
    ].join("; "),
    options,
  );

  assert.equal(analysis.events.length, 2);
  assert.deepEqual(analysis.events[0], {
    kind: "search",
    tool: "rg",
    patterns: [{ text: "foo", syntax: "regex", source: "argument" }],
    scope: [
      { path: "a", pathKind: "file", observedRanges: [[1, 20]] },
      { path: "b", pathKind: "file", observedRanges: null },
    ],
    execution: "always",
    certainty: "exact",
  });
  assert.deepEqual(analysis.events[1].patterns, [
    { text: "bar", syntax: "regex", source: "argument" },
  ]);
});

test("search filters and result-record selections are merge boundaries", () => {
  const analysis = analyzeShellCommand(
    [
      "rg -g '*.ts' foo src",
      "rg -g '*.rs' foo src",
      "rg foo a | head -n 1",
      "rg foo b | head -n 2",
    ].join("; "),
    options,
  );

  assert.equal(analysis.events.length, 4);
});

test("environment and filesystem searches remain separate", () => {
  const analysis = analyzeShellCommand(
    "env | rg foo; rg foo .",
    options,
  );

  assert.equal(analysis.events.length, 2);
  assert.equal(analysis.events[0].domain, "environment");
  assert.equal(analysis.events[1].domain, undefined);
});

test("compatible list events merge scopes without losing filters", () => {
  const analysis = analyzeShellCommand(
    "find a -type f; find b -type f",
    options,
  );

  assert.deepEqual(analysis.events, [{
    kind: "list",
    tool: "find",
    scope: [
      { path: "a", pathKind: "directory", observedRanges: null },
      { path: "b", pathKind: "directory", observedRanges: null },
    ],
    filters: { entryTypes: ["file"] },
    execution: "always",
    certainty: "exact",
  }]);
});

test("pattern-file reads remain separate while compatible searches merge", () => {
  const analysis = analyzeShellCommand(
    "grep -f patterns a; grep -f patterns b",
    options,
  );

  assert.deepEqual(analysis.events, [
    {
      kind: "read",
      path: "patterns",
      observedRanges: null,
      coverage: "all",
      outputMapping: "preserved",
      role: "search_patterns",
      execution: "always",
      certainty: "exact",
    },
    {
      kind: "search",
      tool: "grep",
      patterns: [{
        path: "patterns",
        syntax: "regex",
        source: "file",
      }],
      scope: [
        { path: "a", pathKind: "file", observedRanges: null },
        { path: "b", pathKind: "file", observedRanges: null },
      ],
      execution: "always",
      certainty: "exact",
    },
  ]);
});

test("normalization does not mutate caller-owned events", () => {
  const events = [{
    kind: "read",
    path: "file",
    observedRanges: [[10, 20], [1, 9]],
    coverage: "subset",
    outputMapping: "preserved",
    execution: "always",
    certainty: "exact",
  }];
  const snapshot = structuredClone(events);

  assert.deepEqual(normalizeShellEvents(events), [{
    ...events[0],
    observedRanges: [[1, 20]],
  }]);
  assert.deepEqual(events, snapshot);
});
