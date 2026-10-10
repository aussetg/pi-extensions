import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeShellCommand,
  parseShellScript,
  resolveShellAnalysisLimits,
} from "../src/shell-analysis/analyze.ts";

test("strict shell frontend preserves sequences, assignments, and literal word syntax", () => {
  const parsed = success('f=/tmp/a; printf "%s\\n" "$f"\ncat -- file');

  assert.equal(parsed.body.length, 3);
  assert.deepEqual(projectStatement(parsed.body[0]), {
    kind: "assignment",
    source: "f=/tmp/a",
    name: "f",
    append: false,
    value: { form: "word", source: "/tmp/a" },
  });
  assert.deepEqual(projectStatement(parsed.body[1]), {
    kind: "command",
    source: 'printf "%s\\n" "$f"',
    assignments: [],
    name: { form: "word", source: "printf" },
    arguments: [
      { form: "string", source: '"%s\\n"' },
      { form: "string", source: '"$f"' },
    ],
    redirections: [],
  });
  assert.equal(
    parsed.body[1].arguments[1].parts.some((part) =>
      part.nodeType === "simple_expansion" &&
      part.children.some((child) => child.nodeType === "variable_name")
    ),
    true,
  );
  assert.equal(parsed.source, 'f=/tmp/a; printf "%s\\n" "$f"\ncat -- file');
});

test("strict shell frontend flattens standalone assignment lists in source order", () => {
  const parsed = success('a=one b="$a two"');

  assert.deepEqual(parsed.body.map(projectStatement), [
    {
      kind: "assignment",
      source: "a=one",
      name: "a",
      append: false,
      value: { form: "word", source: "one" },
    },
    {
      kind: "assignment",
      source: 'b="$a two"',
      name: "b",
      append: false,
      value: { form: "string", source: '"$a two"' },
    },
  ]);
});

test("strict shell frontend preserves and/or associativity and pipeline operators", () => {
  const parsed = success("a && b || c | d |& e");
  assert.equal(parsed.body.length, 1);

  const root = parsed.body[0];
  assert.equal(root.kind, "and_or");
  assert.equal(root.operator, "||");
  assert.equal(root.left.kind, "and_or");
  assert.equal(root.left.operator, "&&");
  assert.equal(root.right.kind, "pipeline");
  assert.deepEqual(root.right.operators, ["|", "|&"]);
  assert.deepEqual(
    root.right.stages.map((stage) => stage.source),
    ["c", "d", "e"],
  );
});

test("strict shell frontend restores Bash precedence around redirected pipelines", () => {
  const parsed = success(
    "ls -la && find src -type f -print 2>/dev/null | sort | head -n 20",
  );
  assert.equal(parsed.body.length, 1);

  const root = parsed.body[0];
  assert.equal(root.kind, "and_or");
  assert.equal(root.operator, "&&");
  assert.equal(root.left.source, "ls -la");
  assert.equal(root.right.kind, "pipeline");
  assert.deepEqual(
    root.right.stages.map((stage) => stage.kind),
    ["redirected", "command", "command"],
  );
  assert.equal(root.right.stages[0].body.source, "find src -type f -print");
  assert.equal(root.right.stages[0].redirections[0].source, "2>/dev/null");
});

test("strict shell frontend restores Bash precedence before trailing and/or lists", () => {
  const parsed = success(
    String.raw`find src -type f -print | sort | sed -n '1,15p' && printf '\n—— files ——\n' && cat README.md`,
  );
  assert.equal(parsed.body.length, 1);

  const root = parsed.body[0];
  assert.equal(root.kind, "and_or");
  assert.equal(root.operator, "&&");
  assert.equal(root.right.source, "cat README.md");
  assert.equal(root.left.kind, "and_or");
  assert.equal(root.left.right.source, String.raw`printf '\n—— files ——\n'`);
  assert.equal(root.left.left.kind, "pipeline");
  assert.deepEqual(
    root.left.left.stages.map((stage) => stage.source),
    ["find src -type f -print", "sort", "sed -n '1,15p'"],
  );

  const analysis = analyzeShellCommand(parsed.source, {
    cwd: "/workspace",
    env: { HOME: "/home/test" },
  });
  assert.equal(analysis.completeness, "complete");
  assert.equal(analysis.effects, "read_only");
  assert.deepEqual(
    analysis.events.map((event) => event.kind),
    ["list", "print", "read"],
  );
});

test("strict shell frontend preserves groups, subshells, and negation", () => {
  const parsed = success("{ cat a; }; (! cat b)");
  assert.deepEqual(
    parsed.body.map((statement) => statement.kind),
    ["group", "subshell"],
  );

  const group = parsed.body[0];
  assert.equal(group.kind, "group");
  assert.equal(group.body[0].source, "cat a");

  const subshell = parsed.body[1];
  assert.equal(subshell.kind, "subshell");
  assert.equal(subshell.body[0].kind, "negated");
  assert.equal(subshell.body[0].body.source, "cat b");
});

test("strict shell frontend retains redirection operators, descriptors, targets, and heredocs", () => {
  const parsed = success([
    "cat < in > out 2>> err 4>&1 <<EOF",
    "hello",
    "EOF",
  ].join("\n"));
  const redirected = parsed.body[0];

  assert.equal(redirected.kind, "redirected");
  assert.equal(redirected.body.kind, "command");
  assert.deepEqual(
    redirected.redirections.map((item) => ({
      kind: item.redirectionKind,
      operator: item.operator,
      fd: item.fileDescriptor,
      target: item.target?.source,
      body: item.heredocBody,
    })),
    [
      { kind: "input", operator: "<", fd: undefined, target: "in", body: undefined },
      { kind: "output", operator: ">", fd: undefined, target: "out", body: undefined },
      { kind: "append", operator: ">>", fd: 2, target: "err", body: undefined },
      { kind: "file_descriptor", operator: ">&", fd: 4, target: "1", body: undefined },
      { kind: "heredoc", operator: "<<", fd: undefined, target: "EOF", body: "hello\n" },
    ],
  );

  const hereString = success('cat <<< "$value"').body[0];
  assert.equal(hereString.kind, "command");
  assert.deepEqual(
    hereString.redirections.map((item) => [
      item.redirectionKind,
      item.operator,
      item.target?.source,
    ]),
    [["here_string", "<<<", '"$value"']],
  );
});

test("strict shell frontend rejects malformed and unsupported syntax without guessing", () => {
  const cases = [
    ["cat 'unterminated", "parse_error"],
    ["a & b", "unsupported_syntax"],
    ["if test -f a; then cat a; fi", "unsupported_syntax"],
    ["for f in a b; do cat \"$f\"; done", "unsupported_syntax"],
    ["echo $(date)", "unsupported_syntax"],
    ["cat <(generate_filename)", "unsupported_syntax"],
  ];

  for (const [command, reason] of cases) {
    const parsed = parseShellScript(command);
    assert.equal(parsed.ok, false, command);
    assert.equal(parsed.reason, reason, command);
    assert.equal(parsed.command, command);
  }
});

test("strict shell frontend enforces command, AST, and pipeline bounds", () => {
  assert.deepEqual(
    projectFailure(parseShellScript("echo hello", {
      limits: { maxCommandChars: 4 },
    })),
    {
      reason: "analysis_limit",
      detail: "command has 10 characters; limit is 4",
    },
  );

  assert.equal(
    parseShellScript("echo hello", {
      limits: { maxAstNodes: 2 },
    }).reason,
    "analysis_limit",
  );

  assert.equal(
    parseShellScript("a | b | c", {
      limits: { maxPipelineStages: 2 },
    }).reason,
    "analysis_limit",
  );
});

test("shell analysis limits ignore invalid overrides and truncate finite values", () => {
  const limits = resolveShellAnalysisLimits({
    maxCommandChars: Number.NaN,
    maxAstNodes: 2.9,
    maxPipelineStages: 0,
  });

  assert.equal(limits.maxCommandChars, 16 * 1024);
  assert.equal(limits.maxAstNodes, 2);
  assert.equal(limits.maxPipelineStages, 1);
});

test("strict shell analysis remains an in-process, non-spawning frontend", () => {
  const previousNode = process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE;
  process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE = "/bin/false";
  try {
    const analysis = analyzeShellCommand(
      "rg -F needle README.md | head -n 3",
    );
    assert.equal(analysis.completeness, "complete");
    assert.equal(analysis.effects, "read_only");
    assert.equal(analysis.events[0]?.kind, "search");
    assert.equal(analysis.events[0]?.resultRecords?.count, 3);
  } finally {
    if (previousNode === undefined) {
      delete process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE;
    } else {
      process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE = previousNode;
    }
  }
});

function success(command) {
  const parsed = parseShellScript(command);
  assert.equal(parsed.ok, true, parsed.ok ? undefined : parsed.detail);
  return parsed.script;
}

function projectStatement(statement) {
  if (statement.kind === "assignment") {
    return {
      kind: statement.kind,
      source: statement.source,
      name: statement.name,
      append: statement.append,
      value: statement.value && projectWord(statement.value),
    };
  }
  if (statement.kind === "command") {
    return {
      kind: statement.kind,
      source: statement.source,
      assignments: statement.assignments.map(projectStatement),
      name: statement.name && projectWord(statement.name),
      arguments: statement.arguments.map(projectWord),
      redirections: statement.redirections,
    };
  }
  return statement;
}

function projectWord(word) {
  return { form: word.form, source: word.source };
}

function projectFailure(result) {
  assert.equal(result.ok, false);
  return { reason: result.reason, detail: result.detail };
}

test("strict shell frontend binds trailing redirections to the last command", () => {
  for (const [command, kind, rightSource] of [
    ["cd /ab && cat x 2>/dev/null", "and_or", "cat x 2>/dev/null"],
    ["cat a && cat x >out 2>&1", "and_or", "cat x >out 2>&1"],
    ["cat a && ! cat x 2>/dev/null", "and_or", "! cat x 2>/dev/null"],
  ]) {
    const root = success(command).body[0];
    assert.equal(root.kind, kind, command);
    assert.equal(root.left.kind, "command", command);
    assert.equal(root.right.source, rightSource, command);
  }

  const doubled = success("cat a && cat x >out 2>&1").body[0].right;
  assert.equal(doubled.kind, "redirected");
  assert.deepEqual(doubled.redirections.map((item) => item.source), [">out", "2>&1"]);

  const pipeline = success("cat a | cat x 2>/dev/null").body[0];
  assert.equal(pipeline.kind, "pipeline");
  assert.deepEqual(pipeline.stages.map((stage) => stage.kind), ["command", "redirected"]);

  // Braces are real grouping: the redirection stays on the group.
  const group = success("{ cat a && cat b; } 2>/dev/null").body[0];
  assert.equal(group.kind, "redirected");
  assert.equal(group.body.kind, "group");

  const analysis = analyzeShellCommand("cd sub && cat x 2>/dev/null", {
    cwd: "/workspace",
    env: { HOME: "/home/test" },
  });
  assert.equal(analysis.completeness, "complete");
  assert.equal(analysis.effects, "read_only");
});

test("success proves every action ran only for a final pure && chain", () => {
  const options = { cwd: "/workspace", env: { HOME: "/home/test" } };
  for (const [command, expected] of [
    ["cat a && cat b", true],
    ["cat a; cd x && cat b && cat c 2>/dev/null", true],
    ["cat a | head && cat b", true],
    ["{ cat a && cat b; } && cat c", true],
    ["cd x && cat a; cat b", undefined],
    ["cat a && cat b; true", undefined],
    ["cat a || cat b", undefined],
    ["! { cat a && cat b; }", undefined],
  ]) {
    assert.equal(analyzeShellCommand(command, options).successRunsAll, expected, command);
  }
});

test("relative paths record the cd commands they assume succeeded", () => {
  const options = { cwd: "/w", env: { HOME: "/h" } };
  const project = (command) => {
    const analysis = analyzeShellCommand(command, options);
    return {
      completeness: analysis.completeness,
      reads: analysis.events.map((event) => [event.path, event.assumes ?? []]),
    };
  };

  assert.deepEqual(project("cd x; cat f").reads, [["f", ["cd x"]]]);
  assert.deepEqual(project("cd x && cat f").reads, [["f", []]]);
  assert.deepEqual(project("cd x && cat a; cat b").reads, [["a", []], ["b", ["cd x"]]]);
  assert.deepEqual(project("{ cd x && cat a; } && cat b").reads, [["a", []], ["b", []]]);
  assert.deepEqual(project("cd x; cd y && cat f").reads, [["f", ["cd x"]]]);
  assert.deepEqual(project("(cd x && cat a); cat b").reads, [["a", []], ["b", []]]);
  assert.deepEqual(project("cd x; cat /abs; cat ~/r").reads, [["/abs", []], ["/h/r", []]]);

  // These branches run after a failure, possibly of the cd itself.
  assert.deepEqual(project("cd x || cat f").reads, [["f", ["cd x"]]]);
  assert.deepEqual(project("! cd x && cat f").reads, [["f", ["cd x"]]]);
  assert.deepEqual(project("cd x && cat a || cat b").reads, [["a", []], ["b", ["cd x"]]]);
  assert.equal(project("cd x && cat a || true").completeness, "complete");
});
