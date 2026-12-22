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

  assert.deepEqual(
    analyzeShellCommand(
      String.raw`printf '%s\n' '--- files ---'; printf '\n%s\n' '--- status ---'`,
      options,
    ).events,
    [
      {
        kind: "print",
        text: "--- files ---\n",
        execution: "always",
        certainty: "exact",
      },
      {
        kind: "print",
        text: "\n--- status ---\n",
        execution: "always",
        certainty: "exact",
      },
    ],
  );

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
    "printf '%s\\n' one two",
    "printf '%b\\n' heading",
    "printf '%10s\\n' heading",
    "printf '\\nheading\\n' | cat",
  ]) {
    assert.equal(
      analyzeShellCommand(command, options).completeness,
      "unknown",
      command,
    );
  }
});

test("echo separators are neutral, literal echo text is a heading, and options fail closed", () => {
  const separated = analyzeShellCommand(
    "sed -n 1,2p a; echo ----; sed -n 5,6p a; echo; printf '%s\\n' '===='; echo -- x",
    options,
  );
  assert.equal(separated.completeness, "complete");
  assert.deepEqual(
    separated.events.map((event) => [event.kind, event.observedRanges ?? event.text]),
    [["read", [[1, 2], [5, 6]]], ["print", "-- x\n"]],
  );

  assert.deepEqual(
    analyzeShellCommand("echo '== world.rs =='", options).events.map((event) => event.text),
    ["== world.rs ==\n"],
  );

  for (const command of [
    "echo -n heading",
    "echo -neE heading",
    "echo 'a\\tb'",
    "echo \"$x\"",
    "echo heading | cat",
  ]) {
    assert.equal(analyzeShellCommand(command, options).completeness, "unknown", command);
  }
});

test("bare pwd is neutral while unsupported pwd forms fail closed", () => {
  assert.deepEqual(
    analyzeShellCommand("pwd", options),
    {
      events: [],
      completeness: "complete",
      effects: "read_only",
    },
  );

  for (const command of ["pwd -P", "pwd | cat"]) {
    assert.equal(analyzeShellCommand(command, options).completeness, "unknown");
  }
});

test("bare env is an exact environment read and searches retain that domain", () => {
  assert.deepEqual(
    analyzeShellCommand("env", options),
    {
      events: [{
        kind: "environment",
        execution: "always",
        certainty: "exact",
      }],
      completeness: "complete",
      effects: "read_only",
    },
  );

  assert.deepEqual(
    analyzeShellCommand(
      "env | sort | rg '^(PI_|PWD|HOME)'",
      options,
    ),
    {
      events: [{
        kind: "search",
        tool: "rg",
        patterns: [{
          text: "^(PI_|PWD|HOME)",
          syntax: "regex",
          source: "argument",
        }],
        scope: [],
        domain: "environment",
        execution: "always",
        certainty: "exact",
      }],
      completeness: "complete",
      effects: "read_only",
      emptySearchStatus: "last",
    },
  );

  for (const command of [
    "env -0",
    "env FOO=bar",
    "env sh -c true",
    "cat file | env",
    "env | rg needle file",
    "env | grep -r needle",
  ]) {
    assert.equal(
      analyzeShellCommand(command, options).completeness,
      "unknown",
      command,
    );
  }
});

test("ls retains directory-qualified glob operands as exact symbolic scopes", () => {
  for (const expression of [
    "/tmp/jobradar*.log",
    "./*.log",
    "src/components/Button?.tsx",
    "logs/2026-*/run-*.txt",
  ]) {
    assert.deepEqual(analyzeShellCommand(`ls -lt ${expression}`, options), {
      events: [{
        kind: "list",
        tool: "ls",
        scope: [{
          path: { kind: "dynamic", expression, reason: "glob" },
          pathKind: "unknown",
          observedRanges: null,
        }],
        execution: "always",
        certainty: "exact",
      }],
      completeness: "complete",
      effects: "read_only",
    }, expression);
  }
});

test("ls keeps literal and glob operands distinct across options and --", () => {
  const analysis = analyzeShellCommand(
    "ls README.md ./part?.log -lt -- /tmp/run*.log -literal '*.log' \"./quoted*.log\"",
    options,
  );
  assert.equal(analysis.completeness, "complete");
  assert.equal(analysis.events[0].certainty, "exact");
  assert.deepEqual(analysis.events[0].scope.map((scope) => scope.path), [
    "README.md",
    { kind: "dynamic", expression: "./part?.log", reason: "glob" },
    { kind: "dynamic", expression: "/tmp/run*.log", reason: "glob" },
    "-literal",
    "*.log",
    "./quoted*.log",
  ]);

  for (const option of ["-I '*.bak'", "--ignore '*.bak'", "--ignore='*.bak'"]) {
    const filtered = analyzeShellCommand(`ls ${option} /tmp/*.log`, options);
    assert.equal(filtered.completeness, "complete", option);
    assert.deepEqual(filtered.events[0].filters, { excludeGlobs: ["*.bak"] });
  }
});

test("ls rejects dynamic option values and unsupported expansions", () => {
  for (const command of [
    "ls *.log",
    "ls -- *.log",
    "ls src/**/file.log",
    "ls src/[ab].log",
    "ls -dir/*.log",
    "ls $FILES",
    "ls $HOME/*.log",
    "ls $(pwd)/*.log",
    "ls ./file{1,2}.log",
    "ls -I /tmp/*.log",
    "ls -lI /tmp/*.log",
    "ls -I/tmp/*.log",
    "ls --ignore /tmp/*.log",
    "ls --ignore=*.bak",
    "ls --hide /tmp/*.log",
    "ls --sort /tmp/*.log",
    "ls --width /tmp/*.log",
    "ls -w /tmp/*.log",
    "ls -T /tmp/*.log",
    "ls --unsupported /tmp/*.log",
  ]) {
    assert.equal(analyzeShellCommand(command, options).completeness, "unknown", command);
  }
});

test("searches around a glob listing retain their scopes and result limits", () => {
  const analysis = analyzeShellCommand(
    "rg -n 'log_path' .pi/skills/job-search-radar/config/jobradar.yml; " +
      "ls -lt /tmp/jobradar*.log; " +
      "rg -n '400|exceed|context|truncat|error' /tmp/jobradar-semantic.log | tail -20",
    options,
  );
  assert.equal(analysis.completeness, "complete");
  assert.equal(analysis.effects, "read_only");
  assert.deepEqual(analysis.events.map((event) => [event.kind, event.certainty]), [
    ["search", "exact"],
    ["list", "exact"],
    ["search", "exact"],
  ]);
  assert.equal(analysis.events[0].scope[0].path, ".pi/skills/job-search-radar/config/jobradar.yml");
  assert.equal(analysis.events[1].scope[0].path.expression, "/tmp/jobradar*.log");
  assert.equal(analysis.events[2].scope[0].path, "/tmp/jobradar-semantic.log");
  assert.deepEqual(analysis.events[2].resultRecords, { kind: "last", count: 20 });
});

test("wc accepts only narrow directory-qualified path globs", () => {
  assert.deepEqual(
    analyzeShellCommand("wc -l src/sections/*.html", options),
    {
      events: [{
        kind: "read",
        path: {
          kind: "dynamic",
          expression: "src/sections/*.html",
          reason: "glob",
        },
        observedRanges: null,
        coverage: "all",
        outputMapping: "destroyed",
        execution: "always",
        certainty: "exact",
      }],
      completeness: "complete",
      effects: "read_only",
    },
  );

  for (const command of [
    "wc -l *.html",
    "wc -l src/**/file.html",
    "wc -l src/[ab].html",
    "wc -l $FILES",
    "cat src/sections/*.html",
  ]) {
    assert.notEqual(
      analyzeShellCommand(command, options).completeness,
      "complete",
      command,
    );
  }
});

test("ripgrep filters newline path streams instead of becoming a content search", () => {
  const analysis = analyzeShellCommand(
    "find src scripts -type f | sort | rg -i 'shell|bash' | sed -n '1,400p'",
    options,
  );

  assert.deepEqual(analysis, {
    events: [{
      kind: "list",
      tool: "find",
      scope: [
        { path: "src", pathKind: "directory", observedRanges: null },
        { path: "scripts", pathKind: "directory", observedRanges: null },
      ],
      filters: {
        namePatterns: [{
          text: "shell|bash",
          syntax: "regex",
          target: "path",
          caseSensitive: false,
        }],
        entryTypes: ["file"],
      },
      resultRecords: { kind: "range", start: 1, end: 400 },
      execution: "always",
      certainty: "exact",
    }],
    completeness: "complete",
    effects: "read_only",
    emptySearchStatus: "last",
  });

  for (const command of [
    "find src -type f | grep needle",
    "find src -type f | head -n 5 | rg needle",
    "find src -type f | rg -v needle",
    "find src -type f | sort -z | rg needle",
    "find src -type f | sort --check | rg needle",
    "find src -type f | uniq -c | rg '^src/'",
    "find src -type f | uniq --zero-terminated | rg needle",
    String.raw`find src -type f -print0 | rg needle`,
    String.raw`find src -type f -printf '%y %p\n' | rg needle`,
    String.raw`find src -type f -ls -printf '%p\n' | rg needle`,
    String.raw`find src -type f -print0 -printf '%p\n' | rg needle`,
  ]) {
    const rejected = analyzeShellCommand(command, options);
    assert.equal(rejected.completeness, "unknown", command);
    assert.equal(rejected.events.some((event) => event.kind === "search"), false, command);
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
    emptySearchStatus: "last",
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
