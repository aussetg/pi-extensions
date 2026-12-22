import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { bashCommandEnv, bashRunnerCommand } from "../src/rich-tools/bash-command.ts";

/** Like Pi: one more `bash -c` around the spawn hook's command. */
function run(command, wrapper = bashRunnerCommand()) {
  const result = spawnSync("/bin/bash", ["-c", wrapper], {
    encoding: "utf8", env: { ...process.env, ...bashCommandEnv(command) }, timeout: 5_000,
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
