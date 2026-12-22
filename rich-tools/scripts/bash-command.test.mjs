import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { bashCommandEnv, bashRunnerCommand, INSTALLED_SHELLS, shellArg } from "../src/rich-tools/bash-command.ts";

/** Like Pi: one more `bash -c` around the spawn hook's command. */
function run(command, wrapper = bashRunnerCommand(), shell = "bash", options = {}) {
  const result = spawnSync("/bin/bash", ["-c", wrapper], {
    encoding: "utf8", env: { ...process.env, ...bashCommandEnv(command, shell), ...options.env }, timeout: 5_000,
    cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr };
}

// Made at run time: pkill must not find it in the arguments of an unrelated process.
const ABSENT = `absent_${process.pid}_${Date.now()}`;
const FAILING = "python3 - <<'EOF'\nraise SystemExit(3)\nEOF\n";
const STOPPED = /Stopped: apply_edit or an inline script failed \(exit 3\)/;

test("pgrep -f and pkill -f do not match the shell that runs them", () => {
  assert.equal(run(`pkill -f ${ABSENT}; echo reached`).stdout, "reached\n");
  assert.equal(run(`while pgrep -f ${ABSENT}; do sleep 1; done; echo done`).stdout, "done\n");
  assert.equal(run(`(pgrep -f ${ABSENT}; echo sub) | cat`).stdout, "sub\n");
});

test("the same holds inside the color PTY", () => {
  const pty = `/usr/bin/script -qefc '${bashRunnerCommand().replaceAll("'", `'"'"'`)}' /dev/null`;
  const { status, stdout } = run(`pgrep -f ${ABSENT}; echo reached; exit 4`, pty);
  assert.equal(stdout.replaceAll("\r", ""), "reached\n");
  assert.equal(status, 4);
});

test("commands behave as with bash -c: status, quoting, line numbers, environment", () => {
  assert.equal(run("exit 7").status, 7);
  assert.equal(run("kill -TERM $$").signal, "SIGTERM");
  assert.equal(run(`printf '%s|' "a 'b'" '$HOME' "\\\\"`).stdout, "a 'b'|$HOME|\\|");
  assert.equal(run("echo $LINENO\necho $LINENO").stdout, "1\n2\n");
  assert.match(run("\nnosuchcommand_zq").stderr, /line 2: nosuchcommand_zq: command not found/);
  assert.equal(run("env | grep -c PI_BASH_COMMAND").stdout, "0\n");
  assert.equal(run(`: '${"a".repeat(120_000)}'; echo ok`).stdout, "ok\n");
});

test("shell: bash unless another known one is named", () => {
  assert.equal(shellArg({ command: "ls" }), "bash");
  assert.equal(shellArg({ shell: null }), "bash");
  assert.equal(shellArg({ shell: "fish" }), "fish");
  assert.equal(shellArg({ shell: "nushell" }), undefined);
  assert.equal(INSTALLED_SHELLS[0], "bash");
});

const shellTest = (shell, name, body) => test(`${shell}: ${name}`, {
  skip: INSTALLED_SHELLS.includes(shell) ? false : `${shell} is not installed`,
}, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "bash-shell-"));
  t.after(() => rmSync(root, { recursive: true }));
  // A user's configuration that must not be read.
  for (const [dir, file, text] of [["fish", "config.fish", "echo CONFIG"], ["nushell", "config.nu", "print CONFIG"]]) {
    mkdirSync(path.join(root, "config", dir), { recursive: true });
    writeFileSync(path.join(root, "config", dir, file), text);
  }
  const options = { cwd: root, env: { XDG_CONFIG_HOME: path.join(root, "config"), NO_COLOR: "1" } };
  return body((command) => run(command, bashRunnerCommand(shell), shell, options), root);
});

shellTest("fish", "status, quoting, line numbers, hidden command, relative source", (fish, root) => {
  assert.equal(fish("exit 7").status, 7);
  assert.equal(fish("set x a b\nprintf '%s|' $x[2] \"it's\" '$HOME'").stdout, "b|it's|$HOME|");
  assert.match(fish("\nnosuchcommand_zq").stderr, /line 2/);
  assert.equal(fish(`pkill -f ${ABSENT}; echo reached`).stdout, "reached\n");
  assert.equal(fish("env | grep -c PI_BASH_COMMAND").stdout, "0\n");
  assert.equal(fish(`# ${"a".repeat(120_000)}\necho ok`).stdout, "ok\n");
  writeFileSync(path.join(root, "lib.fish"), "echo sourced");
  assert.equal(fish("source lib.fish").stdout, "sourced\n");
});

shellTest("nu", "status, structured data, line numbers, hidden command, relative use", (nu, root) => {
  assert.equal(nu("exit 7").status, 7);
  assert.equal(nu("[[a]; [1] [2]] | where a > 1 | to json -r").stdout.trim(), '[{"a":2}]');
  assert.match(nu("\nnosuchcommand_zq").stderr, /:2:1\]/);
  assert.notEqual(nu("^false; print after").status, 0);
  assert.equal(nu("^false; print after").stdout, "");
  assert.equal(nu(`^pkill -f ${ABSENT} | complete | get exit_code`).stdout, "1\n");
  assert.equal(nu("'PI_BASH_COMMAND' in $env").stdout, "false\n");
  assert.equal(nu(`# ${"a".repeat(120_000)}\nprint ok`).stdout, "ok\n");
  writeFileSync(path.join(root, "lib.nu"), "export def hi [] { 'from module' }");
  assert.equal(nu("use lib.nu; lib hi").stdout, "from module\n");
  assert.equal(nu("use ./lib.nu; lib hi").stdout, "from module\n");
});

test("a failed inline Python script stops the command", () => {
  for (const script of [
    FAILING, `cd /tmp && ${FAILING}`, `X=1 Y= ${FAILING}`, `timeout 5 ${FAILING}`,
    FAILING.replace("- <<", "- a b 2>&1 <<"), FAILING.replace("python3", "/usr/bin/python3"),
  ]) {
    const result = run(`${script}echo BUILD`);
    assert.equal(result.status, 3, script);
    assert.equal(result.stdout, "", script);
    assert.match(result.stderr, STOPPED, script);
  }
});

test("a failed apply_edit stops the command, a word in another command does not", (t) => {
  const bin = mkdtempSync(path.join(tmpdir(), "bash-command-"));
  t.after(() => rmSync(bin, { recursive: true }));
  writeFileSync(path.join(bin, "apply_edit"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const define = `PATH=${bin}:$PATH\n`;
  assert.match(run(`${define}apply_edit < /dev/null\necho BUILD`).stderr, STOPPED);
  assert.match(run(`${define}echo '[]' | apply_edit\necho BUILD`).stderr, STOPPED);
  assert.equal(run("grep apply_edit /dev/null; echo after").stdout, "after\n");
});

test("handled failures and other failing commands continue", () => {
  for (const command of [
    "python3 - <<'EOF' || echo handled >&2\nraise SystemExit(3)\nEOF\necho after",
    "if python3 - <<'EOF'\nraise SystemExit(3)\nEOF\nthen :; fi; echo after",
    "! python3 - <<'EOF'\nraise SystemExit(3)\nEOF\necho after",
    "python3 - <<'EOF' | cat\nraise SystemExit(3)\nEOF\necho after",
    "python3 -c 'raise SystemExit(3)'; echo after",
    "python3 - <<< 'raise SystemExit(3)'; echo after",
    "grep python3 <<'EOF'\nnothing\nEOF\necho after",
    "grep x /dev/null; false; echo after",
    "python3 - <<'EOF'\nEOF\necho after",
  ]) {
    const result = run(command);
    assert.equal(result.stdout, "after\n", command);
    assert.equal(result.status, 0, command);
    assert.doesNotMatch(result.stderr, /Stopped/, command);
  }
});
