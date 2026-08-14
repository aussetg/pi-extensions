import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { parseShellScript } from "../src/shell-analysis/analyze.ts";
import {
  applyShellAssignments,
  createInitialShellState,
  createShellExpansionBudget,
  expandShellCommand,
  expandShellRedirection,
  expandShellWord,
  expandShellWords,
  resolveLiteralCd,
} from "../src/shell-analysis/expand.ts";

test("initial shell state snapshots the supplied environment and canonical cwd", () => {
  const state = createInitialShellState({
    cwd: "/workspace/project/..",
    env: { HOME: "/home/test", OMITTED: undefined },
  });

  assert.equal(state.cwd, path.resolve("/workspace"));
  assert.deepEqual(state.variables, {
    HOME: "/home/test",
    PWD: path.resolve("/workspace"),
  });
});

test("bounded expansion removes quotes and resolves literals, variables, and home", () => {
  const command = commandSyntax(
    String.raw`show plain a\ b 'raw $x' "double $x" pre"$x"post ~/src key=~/src PATH=/bin:~/bin \*`,
  );
  const state = createInitialShellState({
    cwd: "/workspace",
    env: { HOME: "/home/test", x: "value" },
  });
  const budget = createShellExpansionBudget(20);
  const expanded = expandShellWords(command.arguments, state, budget);

  assert.equal(expanded.ok, true);
  assert.deepEqual(expanded.value, [
    "plain",
    "a b",
    "raw $x",
    "double value",
    "prevaluepost",
    "/home/test/src",
    "key=/home/test/src",
    "PATH=/bin:/home/test/bin",
    "*",
  ]);
  assert.equal(budget.expandedWords, 9);
});

test("unresolved and environment-dependent words stay symbolic", () => {
  const command = commandSyntax(
    `show "$UNKNOWN" $SPACED '*.ts' *.ts {a,b} \${SPACED:-fallback}`,
  );
  const state = createInitialShellState({
    cwd: "/workspace",
    env: { HOME: "/home/test", SPACED: "one two" },
  });
  const expanded = expandShellWords(
    command.arguments,
    state,
    createShellExpansionBudget(20),
  );

  assert.equal(expanded.ok, true);
  assert.deepEqual(expanded.value, [
    {
      kind: "dynamic",
      expression: "$UNKNOWN",
      reason: "parameter_expansion",
    },
    {
      kind: "dynamic",
      expression: "$SPACED",
      reason: "word_splitting",
    },
    "*.ts",
    {
      kind: "dynamic",
      expression: "*.ts",
      reason: "glob",
    },
    {
      kind: "dynamic",
      expression: "{a,b}",
      reason: "unsupported_expansion",
    },
    {
      kind: "dynamic",
      expression: "${SPACED:-fallback}",
      reason: "unsupported_expansion",
    },
  ]);
});

test("standalone assignments update state in order and append exact values", () => {
  const assignments = scriptSyntax(
    'f=/tmp/a; f+=/b; label="$f suffix"; a=one b="$a two"',
  ).body;
  assert.equal(assignments.every((item) => item.kind === "assignment"), true);

  const initial = createInitialShellState({
    cwd: "/workspace",
    env: { HOME: "/home/test" },
  });
  const applied = applyShellAssignments(
    initial,
    assignments,
    createShellExpansionBudget(20),
  );

  assert.equal(applied.ok, true);
  assert.equal(applied.value.variables.f, "/tmp/a/b");
  assert.equal(applied.value.variables.label, "/tmp/a/b suffix");
  assert.equal(applied.value.variables.a, "one");
  assert.equal(applied.value.variables.b, "one two");
  assert.equal(initial.variables.f, undefined);
});

test("command assignments build a local state without changing argv expansion order", () => {
  const command = commandSyntax(
    String.raw`HOME=/tmp x=one show "$HOME" "$x"`,
  );
  const initial = createInitialShellState({
    cwd: "/workspace",
    env: { HOME: "/home/test", x: "old" },
  });
  const expanded = expandShellCommand(
    command,
    initial,
    createShellExpansionBudget(20),
  );

  assert.equal(expanded.ok, true);
  assert.deepEqual(expanded.value.argv, ["show", "/home/test", "old"]);
  assert.equal(expanded.value.commandState.variables.HOME, "/tmp");
  assert.equal(expanded.value.commandState.variables.x, "one");
  assert.deepEqual(expanded.value.redirections, []);
  assert.equal(initial.variables.HOME, "/home/test");

  const redirected = scriptSyntax('show > "$HOME/out"').body[0];
  assert.equal(redirected.kind, "redirected");
  const redirection = expandShellRedirection(
    redirected.redirections[0],
    initial,
    createShellExpansionBudget(10),
  );
  assert.deepEqual(redirection, {
    ok: true,
    value: { kind: "output", operator: ">", target: "/home/test/out" },
  });
});

test("file redirections keep globs and unquoted splitting symbolic", () => {
  const state = createInitialShellState({
    cwd: "/workspace",
    env: { HOME: "/home/test", TARGET: "one two" },
  });
  const redirected = scriptSyntax("show > *.txt").body[0];
  const splitRedirected = scriptSyntax("show > $TARGET").body[0];
  const hereString = commandSyntax("show <<< *.txt");
  assert.equal(redirected.kind, "redirected");
  assert.equal(splitRedirected.kind, "redirected");

  assert.deepEqual(
    expandShellRedirection(
      redirected.redirections[0],
      state,
      createShellExpansionBudget(10),
    ),
    {
      ok: true,
      value: {
        kind: "output",
        operator: ">",
        target: {
          kind: "dynamic",
          expression: "*.txt",
          reason: "glob",
        },
      },
    },
  );
  assert.deepEqual(
    expandShellRedirection(
      splitRedirected.redirections[0],
      state,
      createShellExpansionBudget(10),
    ),
    {
      ok: true,
      value: {
        kind: "output",
        operator: ">",
        target: {
          kind: "dynamic",
          expression: "$TARGET",
          reason: "word_splitting",
        },
      },
    },
  );
  assert.deepEqual(
    expandShellCommand(hereString, state, createShellExpansionBudget(10)),
    {
      ok: true,
      value: {
        argv: ["show"],
        redirections: [{
          kind: "here_string",
          operator: "<<<",
          target: "*.txt",
        }],
        commandState: state,
      },
    },
  );
});

test("literal cd resolution updates PWD and OLDPWD without claiming filesystem success", () => {
  const initial = createInitialShellState({
    cwd: "/workspace/project",
    env: { HOME: "/home/test", CDPATH: "" },
  });
  const resolved = resolveLiteralCd(initial, ["../other"]);

  assert.equal(resolved.ok, true);
  assert.equal(resolved.target, "/workspace/other");
  assert.equal(resolved.state.cwd, "/workspace/other");
  assert.equal(resolved.state.variables.PWD, "/workspace/other");
  assert.equal(resolved.state.variables.OLDPWD, "/workspace/project");

  const home = resolveLiteralCd(resolved.state, []);
  assert.equal(home.ok, true);
  assert.equal(home.target, "/home/test");

  assert.deepEqual(
    resolveLiteralCd(initial, [{
      kind: "dynamic",
      expression: "$DIR",
      reason: "parameter_expansion",
    }]),
    {
      ok: false,
      reason: "dynamic_word",
      detail: "cd target is dynamic: $DIR",
    },
  );
});

test("expanded-word budget is shared across words and fails closed", () => {
  const command = commandSyntax("show one two");
  const budget = createShellExpansionBudget(1);
  const expanded = expandShellWords(command.arguments, createInitialShellState({
    cwd: "/workspace",
    env: {},
  }), budget);

  assert.deepEqual(expanded, {
    ok: false,
    reason: "analysis_limit",
    detail: "word expansion exceeds 1 expanded words",
  });
  assert.equal(budget.expandedWords, 1);
});

test("an unquoted known empty expansion can disappear while a quoted one remains", () => {
  const command = commandSyntax('show $EMPTY "$EMPTY"');
  const state = createInitialShellState({
    cwd: "/workspace",
    env: { EMPTY: "" },
  });
  const budget = createShellExpansionBudget(10);
  const first = expandShellWord(command.arguments[0], state, budget);
  const second = expandShellWord(command.arguments[1], state, budget);

  assert.deepEqual(first, { ok: true, value: { values: [] } });
  assert.deepEqual(second, { ok: true, value: { values: [""] } });
  assert.equal(budget.expandedWords, 1);
});

function scriptSyntax(source) {
  const parsed = parseShellScript(source);
  assert.equal(parsed.ok, true, parsed.ok ? undefined : parsed.detail);
  return parsed.script;
}

function commandSyntax(source) {
  const statement = scriptSyntax(source).body[0];
  assert.equal(statement.kind, "command");
  return statement;
}
