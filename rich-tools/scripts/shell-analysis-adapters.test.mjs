import assert from "node:assert/strict";
import test from "node:test";
import { analyzeShellCommand } from "../src/shell-analysis/analyze.ts";

const options = {
  cwd: "/workspace",
  env: { HOME: "/home/test" },
};

test("provenance-preserving line selectors compose through pipelines", () => {
  const analysis = analyzeShellCommand(
    "cat file | sed -n '5,10p' | head -n 2",
    options,
  );

  assert.deepEqual(analysis, {
    events: [{
      kind: "read",
      path: "file",
      observedRanges: [[5, 6]],
      coverage: "subset",
      outputMapping: "preserved",
      execution: "always",
      certainty: "exact",
    }],
    completeness: "complete",
    effects: "read_only",
  });
});

test("head and tail retain source coordinates distinct from result records", () => {
  assert.deepEqual(
    analyzeShellCommand("tail -n +20 file", options).events,
    [{
      kind: "read",
      path: "file",
      observedRanges: [[20, null]],
      coverage: "subset",
      outputMapping: "preserved",
      execution: "always",
      certainty: "exact",
    }],
  );

  assert.deepEqual(
    analyzeShellCommand("rg TODO file | head -n 3", options).events[0]
      .resultRecords,
    { kind: "first", count: 3 },
  );
});

test("head, tail, and sed parse clustered flags and attached values", () => {
  assert.deepEqual(
    analyzeShellCommand("head -qvn2 file", options).events,
    [{
      kind: "read",
      path: "file",
      observedRanges: [[1, 2]],
      coverage: "subset",
      outputMapping: "preserved",
      execution: "always",
      certainty: "exact",
    }],
  );
  assert.deepEqual(
    analyzeShellCommand("tail -qn+3 file", options).events,
    [{
      kind: "read",
      path: "file",
      observedRanges: [[3, null]],
      coverage: "subset",
      outputMapping: "preserved",
      execution: "always",
      certainty: "exact",
    }],
  );
  assert.deepEqual(
    analyzeShellCommand("sed -nEe1,3p file", options).events,
    [{
      kind: "read",
      path: "file",
      observedRanges: [[1, 3]],
      coverage: "subset",
      outputMapping: "preserved",
      execution: "always",
      certainty: "exact",
    }],
  );
});

test("sed retains disjoint numeric print ranges", () => {
  assert.deepEqual(
    analyzeShellCommand(
      "nl -ba file | sed -n '128,220p;500,592p'",
      options,
    ).events,
    [{
      kind: "read",
      path: "file",
      observedRanges: [[128, 220], [500, 592]],
      coverage: "subset",
      outputMapping: "preserved",
      execution: "always",
      certainty: "exact",
    }],
  );
});

test("literal printf headings become exact section events and bare echo is ignored", () => {
  const analysis = analyzeShellCommand(
    [
      "sed -n '1,10p' first",
      String.raw`printf '\n—— second file ——\n'`,
      "cat second",
    ].join("; "),
    options,
  );

  assert.deepEqual(analysis.events, [
    {
      kind: "read",
      path: "first",
      observedRanges: [[1, 10]],
      coverage: "subset",
      outputMapping: "preserved",
      execution: "always",
      certainty: "exact",
    },
    {
      kind: "print",
      text: "\n—— second file ——\n",
      execution: "always",
      certainty: "exact",
    },
    {
      kind: "read",
      path: "second",
      observedRanges: null,
      coverage: "all",
      outputMapping: "preserved",
      execution: "always",
      certainty: "exact",
    },
  ]);
  assert.equal(analysis.completeness, "complete");
  assert.equal(analysis.effects, "read_only");

  const spacedReads = analyzeShellCommand(
    "cat first && echo && cat second",
    options,
  );
  assert.deepEqual(
    spacedReads.events.filter((event) => event.kind === "read").map((event) => event.path),
    ["first", "second"],
  );
  assert.equal(spacedReads.completeness, "complete");
  assert.equal(spacedReads.effects, "read_only");

  for (const command of [
    "printf plain",
    "printf '%s\\n' heading",
    "printf '\\nheading\\n' | cat",
  ]) {
    assert.equal(
      analyzeShellCommand(command, options).completeness,
      "unknown",
      command,
    );
  }
});

test("ripgrep without a path uses its recursive current-directory scope", () => {
  const analysis = analyzeShellCommand("rg needle", options);

  assert.deepEqual(analysis.events, [{
    kind: "search",
    tool: "rg",
    patterns: [{
      text: "needle",
      syntax: "regex",
      source: "argument",
    }],
    scope: [{
      path: ".",
      pathKind: "directory",
      observedRanges: null,
    }],
    execution: "always",
    certainty: "exact",
  }]);
});

test("ripgrep parses clustered flags, attached values, filters, and repeated patterns", () => {
  const analysis = analyzeShellCommand(
    "rg -nF -efoo -ebar -g'*.ts' -g'!vendor/**' -tjs -Trust -d3 -m2 a b",
    options,
  );

  assert.deepEqual(analysis, {
    events: [{
      kind: "search",
      tool: "rg",
      patterns: [
        { text: "foo", syntax: "fixed", source: "argument" },
        { text: "bar", syntax: "fixed", source: "argument" },
      ],
      scope: [
        { path: "a", pathKind: "file", observedRanges: null },
        { path: "b", pathKind: "file", observedRanges: null },
      ],
      filters: {
        includeGlobs: ["*.ts"],
        excludeGlobs: ["vendor/**"],
        fileTypes: ["js"],
        excludeFileTypes: ["rust"],
        maxDepth: 3,
      },
      maxResultsPerFile: 2,
      execution: "always",
      certainty: "exact",
    }],
    completeness: "complete",
    effects: "read_only",
  });
});

test("search option modes apply globally and pattern-file order is retained", () => {
  const analysis = analyzeShellCommand(
    "rg -e first -fpatterns --regexp=third -F --glob='*.rs' --type=rust src tests",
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
      tool: "rg",
      patterns: [
        { text: "first", syntax: "fixed", source: "argument" },
        { path: "patterns", syntax: "fixed", source: "file" },
        { text: "third", syntax: "fixed", source: "argument" },
      ],
      scope: [
        { path: "src", pathKind: "file", observedRanges: null },
        { path: "tests", pathKind: "file", observedRanges: null },
      ],
      filters: {
        includeGlobs: ["*.rs"],
        fileTypes: ["rust"],
      },
      execution: "always",
      certainty: "exact",
    },
  ]);
});

test("grep parses clustered flags, attached pattern sources, filters, and context", () => {
  const analysis = analyzeShellCommand(
    "grep -nF -efoo -fpatterns --include='*.ts' --exclude='vendor*' -r -C2 -m3 src tests",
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
      patterns: [
        { text: "foo", syntax: "fixed", source: "argument" },
        { path: "patterns", syntax: "fixed", source: "file" },
      ],
      scope: [
        { path: "src", pathKind: "directory", observedRanges: null },
        { path: "tests", pathKind: "directory", observedRanges: null },
      ],
      filters: {
        includeGlobs: ["*.ts"],
        excludeGlobs: ["vendor*"],
      },
      context: { before: 2, after: 2 },
      maxResultsPerFile: 3,
      execution: "always",
      certainty: "exact",
    },
  ]);
});

test("double dash protects dash-prefixed patterns and every remaining scope", () => {
  assert.deepEqual(
    analyzeShellCommand("rg -- -needle a b", options).events[0],
    {
      kind: "search",
      tool: "rg",
      patterns: [{ text: "-needle", syntax: "regex", source: "argument" }],
      scope: [
        { path: "a", pathKind: "file", observedRanges: null },
        { path: "b", pathKind: "file", observedRanges: null },
      ],
      execution: "always",
      certainty: "exact",
    },
  );
  assert.deepEqual(
    analyzeShellCommand("grep -- -needle a b", options).events[0],
    {
      kind: "search",
      tool: "grep",
      patterns: [{ text: "-needle", syntax: "regex", source: "argument" }],
      scope: [
        { path: "a", pathKind: "file", observedRanges: null },
        { path: "b", pathKind: "file", observedRanges: null },
      ],
      execution: "always",
      certainty: "exact",
    },
  );
});

test("grep matcher conflicts and unknown options fail closed", () => {
  for (const [command, reason] of [
    ["grep -EF needle file", "ambiguous_semantics"],
    ["grep --definitely-unknown needle file", "unsupported_option"],
    ["rg --definitely-unknown needle file", "unsupported_option"],
    ["rg -f - needle file", "ambiguous_semantics"],
  ]) {
    const analysis = analyzeShellCommand(command, options);
    assert.equal(analysis.completeness, "unknown", command);
    assert.equal(analysis.effects, "unknown", command);
    assert.equal(analysis.events[0].kind, "unknown", command);
    assert.equal(analysis.events[0].reason, reason, command);
  }
});

test("explicit regex dialects are retained without changing default contracts", () => {
  assert.deepEqual(
    analyzeShellCommand("grep -E 'one|two' file", options).events[0].patterns,
    [{
      text: "one|two",
      syntax: "regex",
      dialect: "extended",
      source: "argument",
    }],
  );
  assert.deepEqual(
    analyzeShellCommand("rg -P '(?=needle)' file", options).events[0].patterns,
    [{
      text: "(?=needle)",
      syntax: "regex",
      dialect: "pcre2",
      source: "argument",
    }],
  );
});

test("dynamic commands and output redirections fail closed for policy callers", () => {
  const dynamic = analyzeShellCommand('rg "$PATTERN" file', options);
  assert.equal(dynamic.completeness, "unknown");
  assert.equal(dynamic.effects, "unknown");
  assert.equal(dynamic.events[0].kind, "unknown");
  assert.equal(dynamic.events[0].reason, "dynamic_word");

  const redirected = analyzeShellCommand("cat file > output", options);
  assert.equal(redirected.completeness, "complete");
  assert.equal(redirected.effects, "side_effecting");
  assert.equal(redirected.events[0].kind, "read");
});

test("semantic event generation obeys the configured event bound", () => {
  const analysis = analyzeShellCommand("cat one two", {
    ...options,
    limits: { maxEvents: 1 },
  });

  assert.deepEqual(analysis, {
    events: [{
      kind: "unknown",
      command: "cat one two",
      reason: "analysis_limit",
      execution: "always",
      certainty: "unknown",
    }],
    completeness: "unknown",
    effects: "unknown",
  });
});
