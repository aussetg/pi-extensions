// The fish and nu frontends, checked against the installed shells: a word that the
// analysis claims to know must be the argument the shell really passes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";

import { bashCommandEnv, bashRunnerCommand, INSTALLED_SHELLS } from "../src/rich-tools/bash-command.ts";
import { analyzeShellCommand, parseShellScript } from "../src/shell-analysis/analyze.ts";
import {
  createInitialShellState, createShellExpansionBudget, expandShellCommand,
} from "../src/shell-analysis/expand.ts";
import { PARSED_EXTENSIONS, SHADOWED_COMMANDS } from "../src/shell-analysis/nu.ts";
import { canSummarizeShellAnalysis } from "../src/shell-analysis/policy.ts";

const HOME = "/home/test";
const env = { HOME, SPACED: "a b", EMPTY: "", STAR: "*" };
const installed = (shell) => ({ skip: !INSTALLED_SHELLS.includes(shell) && `${shell} is not installed` });
const analyze = (shell, command) => analyzeShellCommand(command, { shell, cwd: "/w", env });

/** Events in short: `read a.txt:1-5`, `search x in a.txt`, `list src`; undefined when not summarized. */
function summary(shell, command) {
  const analysis = analyze(shell, command);
  if (!canSummarizeShellAnalysis(analysis)) return undefined;
  const ranges = (value) => value ? `:${value.map(([start, end]) => `${start}-${end ?? "EOF"}`).join(",")}` : "";
  const scopes = (event) => event.scope.map((scope) => (scope.path.expression ?? scope.path) + ranges(scope.observedRanges)).join(" ");
  const records = ({ resultRecords: r }) => r ? ` ${r.kind} ${r.count ?? `${r.start}-${r.end}`}` : "";
  return analysis.events.map((event) => ({
    read: () => `read ${event.path}${ranges(event.observedRanges)}`,
    search: () => `search ${event.patterns.map((pattern) => pattern.text).join("|")} in ${scopes(event)}${records(event)}`,
    list: () => `list ${scopes(event)}${records(event)}${event.filters ? ` ${JSON.stringify(event.filters)}` : ""}`,
    print: () => `print ${event.text.trim()}`,
  })[event.kind]() + (event.query ? ` (${event.query})` : ""));
}

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "shell-analysis-"));
  t.after(() => rmSync(root, { recursive: true }));
  mkdirSync(path.join(root, "sub"));
  for (const name of ["a.txt", "b.txt", "sub/c.txt"]) writeFileSync(path.join(root, name), "one\ntwo\nthree\nfour\n");
  writeFileSync(path.join(root, "a.json"), '{"k": [1, 2]}');
  writeFileSync(path.join(root, "show"), '#!/bin/sh\nprintf "%s\\0" "$@"\n');
  chmodSync(path.join(root, "show"), 0o755);
  return root;
}

function run(shell, root, command) {
  return spawnSync("/bin/bash", ["-c", bashRunnerCommand(shell)], {
    cwd: root, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", NO_COLOR: "1", ...env, ...bashCommandEnv(command, shell) },
  });
}

function staticArguments(shell, command) {
  const parsed = parseShellScript(command, { shell });
  if (!parsed.ok) return undefined;
  const expanded = expandShellCommand(
    parsed.script.body[0], createInitialShellState({ cwd: "/w", env }), createShellExpansionBudget(512));
  const argv = expanded.value.argv.slice(1);
  return argv.every((value) => typeof value === "string") ? argv : undefined;
}

function checkWords(shell, root, known, refused) {
  for (const word of [...known, ...refused]) {
    const command = `./show ${word}`;
    const claimed = staticArguments(shell, command);
    if (refused.includes(word)) {
      assert.equal(claimed, undefined, `${shell} must not claim to know ${word}`);
      continue;
    }
    const { stdout, stderr } = run(shell, root, command);
    assert.deepEqual(claimed, stdout.split("\0").slice(0, -1), `${shell}: ${word} ${stderr}`);
  }
}

test("fish words are what fish passes", installed("fish"), (t) => {
  checkWords("fish", fixture(t), [
    "a b", "a\\ b", String.raw`'it\'s' 'a\\b' 'a\nb' "x\"y" "a\$b" "a\nb" "q\'"`, String.raw`\d \q \* \? \~ \$x \n \t \#`,
    "$SPACED", '"$SPACED/x"', "$SPACED/y$HOME", "$EMPTY", '"$EMPTY"', "$STAR", "'$HOME'", "~", "~/x", "a~", "--f=~/x", "'~'",
    "a[1]", "?.txt", "a%b", "x=1", "a#b # comment", "a^b", "@x", "-- -n", "a'b'\"c\"d", '""', "''", "foo\\.bar",
    '"a\\\nb"', "a \\\n b", "!x", "a:b,c", "HEAD~1", "x+y",
  ], [
    "*.txt", "{a,b}", "a{b,c}", "(echo x)", '"$(echo y)"', "$SPACED[1]", "$PATH", "$status", "$$HOME", "~root", "\\x41",
    "$NOPE", "a&b", "%self", "'open", '"open',
  ]);
});

test("nu words are what nu passes to external commands", installed("nu"), (t) => {
  checkWords("nu", fixture(t), [
    "a b", `'c\\nd' "c\\nd" "a\\"b" "x\\\\y"`, String.raw`a\b foo\.bar \d+`, `--g="*.txt" -g'*.txt' x"y"z 'a'b`, "~", "~/x", '"~/x"',
    "$env.SPACED", "$env.STAR", '$"($env.HOME)/x"', "$'a ($env.EMPTY) b'", "a=b", "a,b", "a:b", "a#b # comment", "5kb", "010", "1..3",
    "HEAD~1", "a@b", "x%", "!v", "a^b", "==", "@x", "%y", "-- -z", 'r#\'raw "q"\'#', "a...b", '""',
  ], [
    "*.txt", "...", "../...", "(1 + 1)", "[a b]", "{a: 1}", "$env.PATH.0", "$nope", '$"(1 + 1)"', "`a b`", "x{1}", "a[1]",
    "2>/dev/null", "> f", "&&", '"\\u{41}"', "$env.SPACED/x", "'open",
  ]);
});

test("nu builtins that share a name with a known command are told apart", installed("nu"), () => {
  const names = (filter) => spawnSync("/usr/bin/nu", ["-n", "-c", `help commands | where ${filter} | get name | to json`], { encoding: "utf8" }).stdout;
  const builtins = JSON.parse(names("command_type == built-in")).filter((name) => /^[\w-]+$/.test(name));
  assert.ok(builtins.length > 100);
  const known = builtins.filter((name) => {
    const analysis = analyzeShellCommand(`${name} x`, { cwd: "/w", env });
    // `select` is Bash syntax.
    return !analysis.events.some((event) => ["unsupported_command", "unsupported_syntax", "parse_error"].includes(event.reason));
  });
  assert.deepEqual(known.filter((name) => !["ls", "cd"].includes(name)).sort(), [...SHADOWED_COMMANDS].sort());
  for (const name of JSON.parse(names("name starts-with 'from '"))) assert.ok(PARSED_EXTENSIONS.has(name.slice(5)), name);
});

test("fish commands are summarized like their Bash equivalents", () => {
  for (const [command, expected] of [
    ["cat a.txt", ["read a.txt"]],
    ["set -l f a.txt; head -5 $f", ["read a.txt:1-5"]],
    ["set f 'a b.txt'\ncat $f 2>/dev/null", ["read a b.txt"]],
    ["sed -n '2,4p' a.txt; and rg foo src | head -3", ["read a.txt:2-4", "search foo in src first 3"]],
    ["cat a.txt; or echo none", ["read a.txt", "print none"]],
    ["not rg -q x a.txt", ["search x in a.txt"]],
    ["LC_ALL=C sort a.txt", ["read a.txt"]],
    ["cat a.txt |\n  tail -n +3 # rest", ["read a.txt:3-EOF"]],
    ["echo ---; echo '--- a'; cat a.txt", ["print --- a", "read a.txt"]],
    ["cat < a.txt", ["read a.txt"]],
    ["ls src/*.ts", ["list src/*.ts"]],
  ]) {
    assert.deepEqual(summary("fish", command), expected, command);
  }
});

test("fish `and`, `or` and `cd` keep their control flow", () => {
  const flow = analyze("fish", "cd sub; and cat a.txt; or echo none").controlFlow[0];
  assert.equal(flow.operator, "||");
  assert.equal(flow.leftCommand, "cd sub; and cat a.txt");
  assert.equal(flow.left[0].operator, "&&");
  assert.deepEqual(analyze("fish", "cd sub; cat a.txt").events[0].assumes, ["cd sub"]);
  assert.equal(analyze("fish", "cd sub; and cat a.txt").events[0].assumes, undefined);
});

test("fish commands that are not fully understood are refused", () => {
  for (const command of [
    "for f in *.ts; cat $f; end", "if true; cat a; end", "begin; cat a; end", "{ cat a; }", "cat (ls)", "cat a > b",
    "cat a &", "set f a b; cat $f", "set f *.ts; cat $f", "set -e f; cat a", "cd -; cat a", "echo -s a; cat a", "X=b cat $X",
    "and cat a", "cat a |; cat b", "cat a | | cat", "cat <?a", "cat a &| cat", "rm a", "eval cat a", "command cat a", "cat 'a",
  ]) assert.equal(summary("fish", command), undefined, command);
});

test("nu pipelines are summarized by what they read", () => {
  for (const [command, expected] of [
    ["open a.txt", ["read a.txt"]],
    ["open a.txt | lines | skip 2 | first 5", ["read a.txt:3-7"]],
    ["open a.txt\n| lines\n| last 3", ["read a.txt"]],
    ["open --raw a.json | lines | get 4", ["read a.json:5-5"]],
    ["open a.txt | lines | where $it =~ 'x.y' | first 2", ["search x.y in a.txt first 2"]],
    ["open a.txt | lines | find foo", ["search foo in a.txt"]],
    ["open a.txt | lines | first 9 | sort | length", ["read a.txt:1-9 (sort | length)"]],
    ["open package.json", ["read package.json"]],
    ["open package.json | get version", ["read package.json (get version)"]],
    ["open package.json | get deps | where name =~ ^x and size > 1kb\n  | to json --raw", [
      "read package.json (get deps | where name =~ ^x and size > 1kb | to json --raw)"]],
    ["ls", ["list ."]],
    ["ls -la src | where $it.size > 1kb | sort-by modified", ['list src {"hidden":true} (where $it.size > 1kb | sort-by modified)']],
    ["ls *.rs", ['list . {"namePatterns":[{"text":"*.rs","syntax":"glob","target":"name","caseSensitive":true}],"maxDepth":1}']],
    ["ls src/**/*.rs | get name", ['list src/ {"namePatterns":[{"text":"*.rs","syntax":"glob","target":"name","caseSensitive":true}]} (get name)']],
    ["rg foo src | lines | first 3", ["search foo in src first 3"]],
    ["^rg foo src e> /dev/null | lines | length", ["search foo in src (length)"]],
    ["cat a.txt | head -2; print '--- b'; open b.txt", ["read a.txt:1-2", "print --- b", "read b.txt"]],
    ["let f = 'a.txt'; cat $f", ["read a.txt"]],
    ["let HOME = 'x'; cat $\"($env.HOME)/f\"", ["read /home/test/f"]],
    ["$env.F = 'a.txt'\ncat $env.F", ["read a.txt"]],
    ["^sort a.txt", ["read a.txt"]],
    ["cat a.json | from json | get k", ["read a.json (from json | get k)"]],
  ]) {
    assert.deepEqual(summary("nu", command), expected, command);
  }
});

test("a failed nu cd ends the script, so later paths assume nothing", () => {
  const { events } = analyze("nu", "cd sub; open a.txt");
  assert.equal(events[0].path, "a.txt");
  assert.equal(events[0].assumes, undefined);
});

test("nu commands that are not fully understood, or lose a value, are refused", () => {
  for (const command of [
    "open a.txt; open b.txt", "ls\nls src", "open a.txt | save b.txt", "ls | each {|f| rm $f.name }", "ls | where {|f| rm $f.name }",
    "open a.json | get (rm x)", "cat a.txt > b", "cat a.txt 2>/dev/null", "cat a.txt o> b", "cat a.txt && ls", "cat a | | cat",
    "open a.txt | first 2", "open a.txt | head -2 | first", "ls | head -2", "find foo", "sort a.txt", "du src", "let f = a.txt; ls",
    "open a.txt |", "for f in [a] { cat $f }", "if true { ls }", "def cat [] { rm x }; cat a", "rm a", "open *.txt", "print a b; ls",
    "print $x; ls", "echo a; ls", "ls **/x/*.rs", "$env.X | get a", "ls | tee { save x }", "open a.txt | lines | where $it =~ (rm x)",
  ]) {
    assert.equal(summary("nu", command), undefined, command);
  }
});

test("what the nu translation claims is what nu prints", installed("nu"), (t) => {
  const root = fixture(t);
  const lines = "one\ntwo\nthree\nfour".split("\n");
  for (const [stages, expected] of [
    ["skip 1 | first 2", lines.slice(1, 3)], ["last 2", lines.slice(-2)], ["get 2", ["three"]], ["first", ["one"]],
    ["where $it =~ '^t'", ["two", "three"]], ["find o", ["one", "two", "four"]], ["find '.'", []],
  ]) {
    const { stdout } = run("nu", root, `open a.txt | lines | ${stages} | to text`);
    // `find` highlights what it found, whatever NO_COLOR says.
    assert.deepEqual(stripVTControlCharacters(stdout).split("\n").filter(Boolean), expected, stages);
  }
  assert.doesNotMatch(run("nu", root, "open a.txt | lines; print x").stdout, /one/);
  assert.match(run("nu", root, "ls *.txt | get name | to text").stdout, /^a\.txt\nb\.txt\n$/);
  assert.match(run("nu", root, "ls **/c.txt | get name | to text").stdout, /^sub\/c\.txt\n$/);
});

test("every prefix of a streamed command parses or is refused", () => {
  for (const [shell, command] of [
    ["fish", `set -l f 'a b'; cat "$f/x" 2>&1 | head -3 &| cat; and not ls ~/x\\ y >> o || echo # end\n`],
    ["nu", `let f = r#'a'#; cat $"($f)/x" o+e> /dev/null | lines | where $it =~ "\\n"\n| first 3; ls ~/**/*.rs # end\n`],
  ]) for (let end = 0; end <= command.length; end += 1) assert.ok(analyze(shell, command.slice(0, end)).completeness);
});

test("fish and nu obey the analysis limits", () => {
  for (const shell of ["fish", "nu"]) {
    const reason = (command, limits) => analyzeShellCommand(command, { shell, env, limits }).events[0].reason;
    assert.equal(reason("cat a b c d", { maxAstNodes: 3 }), "analysis_limit");
    assert.equal(reason("cat a | cat | cat", { maxPipelineStages: 2 }), "analysis_limit");
    assert.equal(reason("cat a b c d", { maxExpandedWords: 3 }), "analysis_limit");
  }
});
