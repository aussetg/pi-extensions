import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const fixture = fileURLToPath(new URL("./fixtures/patch-feedback/extension.mjs", import.meta.url));

for (const order of ["feedback-first", "patch-first", "cancel"]) {
  test(`installed Pi: managed patch feedback settles once (${order})`, { timeout: 30_000 }, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-patch-feedback-integration-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const agent = path.join(root, "agent"), bin = path.join(root, "bin");
    await fs.mkdir(agent);
    await fs.mkdir(bin);
    await fs.writeFile(path.join(agent, "settings.json"), JSON.stringify({
      compaction: { enabled: false }, retry: { enabled: false }, toolExecution: "parallel",
    }));
    const log = path.join(root, "format.log");
    await fs.writeFile(path.join(root, "edit.go"), "value one\n");
    await fs.writeFile(path.join(root, "untouched.go"), "untouched\n");
    const cancelled = order === "cancel";
    await fs.writeFile(path.join(bin, "gofmt"), `#!/usr/bin/node
const fs = require("node:fs");
const file = process.argv.at(-1);
fs.appendFileSync(${JSON.stringify(log)}, file + "\\n");
${cancelled ? `
process.on("SIGTERM", () => {});
fs.writeFileSync(file, "changed-before-cancellation\\n");
fs.writeFileSync(${JSON.stringify(path.join(root, "ready"))}, String(process.pid));
setInterval(() => fs.appendFileSync(${JSON.stringify(path.join(root, "heartbeat"))}, "x"), 15);
` : `setTimeout(() => fs.writeFileSync(file, fs.readFileSync(file, "utf8").toUpperCase()), 50);`}
`, { mode: 0o700 });
    const execution = exec("/usr/bin/pi", [
      "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates",
      "--no-themes", "--no-context-files", "--approve", "-e", fixture,
      "--code-feedback-no-lsp", "--provider", "patch-feedback-test", "--model", "deterministic",
      "--thinking", "off", "--session", path.join(root, "session.jsonl"),
      "--mode", "json", "-p", "Run the offline test.",
    ], {
      cwd: root, timeout: 20_000, maxBuffer: 2_000_000,
      env: {
        HOME: root, PATH: `${bin}:/usr/bin:/bin`, LANG: "C.UTF-8", TERM: "dumb",
        PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_TELEMETRY: "0",
        PATCH_FEEDBACK_TEST_ROOT: root, PATCH_FEEDBACK_ORDER: order,
      },
    });
    execution.child.stdin.end();
    const output = await execution;
    assert.doesNotMatch(output.stderr, /Failed to load extension|Extension error/);
    const report = JSON.parse(await fs.readFile(path.join(root, "report.json"), "utf8"));
    const results = report.entries
      .filter((entry) => entry.type === "message" && entry.message.role === "toolResult")
      .map((entry) => entry.message);
    if (cancelled) {
      assert.equal(results.length, 1);
      const result = results[0];
      assert.equal(result.details.mutation.outcome, "applied");
      assert.equal(result.details.feedback.formatting.status, "failed");
      assert.equal(result.details.interruptedBy, "abort");
      assert.equal(result.details.composed, true);
      assert.equal(await fs.readFile(path.join(root, "cancel.go"), "utf8"), "changed-before-cancellation\n");
      const pid = Number(await fs.readFile(path.join(root, "ready"), "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      t.diagnostic("Pi cancellation drained the formatter; applied mutation and failure feedback survived.");
      return;
    }
    assert.equal(results.length, 5);
    // The native edit tool shares the managed window: formatted once, inside the call.
    const edited = results.find((item) => item.toolCallId === "edit");
    assert.equal(edited.isError, false, JSON.stringify(edited));
    assert.equal(edited.details.mutation.outcome, "applied");
    assert.equal(edited.details.feedback.formatting.status, "completed");
    assert.equal(edited.details.composed, true);
    assert.match(edited.details.diff, /\+1 value two/);
    assert.equal(edited.details.piCodeFeedback.edits.length, 1);
    assert.equal(edited.details.piCodeFeedback.edits[0].toolName, "edit");
    assert.equal(edited.details.piCodeFeedback.edits[0].formatter.changed, true);
    assert.equal(await fs.readFile(path.join(root, "edit.go"), "utf8"), "VALUE TWO\n");
    const refused = results.find((item) => item.toolCallId === "edit-rejected");
    assert.equal(refused.isError, true);
    assert.equal(refused.details.mutation.outcome, "rejected");
    assert.match(refused.content[0].text, /^edit 1: oldText not found/);
    assert.equal(await fs.readFile(path.join(root, "untouched.go"), "utf8"), "untouched\n");
    for (const id of ["applied", "partial", "rejected"]) {
      const result = results.find((item) => item.toolCallId === id);
      assert.equal(result.details.mutation.outcome, id);
      assert.equal(result.details.composed, true);
      assert.equal(result.isError, id === "rejected");
      assert.equal(result.details.feedback.formatting.status, id === "rejected" ? "skipped" : "completed",
        JSON.stringify({ result, stderr: output.stderr }));
      if (id !== "rejected") {
        assert.equal(result.details.piCodeFeedback.edits.length, 1);
        assert.equal(result.details.piCodeFeedback.edits[0].formatter.changed, true);
      }
    }
    const formatted = (await fs.readFile(log, "utf8")).trim().split("\n").sort();
    assert.deepEqual(formatted, [path.join(root, "edit.go"), path.join(root, "final.go"), path.join(root, "partial.go")].sort(),
      "No second formatter pass from tool-result hooks");
    assert.equal(await fs.readFile(path.join(root, "final.go"), "utf8"), "THREE\n");
    assert.equal(await fs.readFile(path.join(root, "partial.go"), "utf8"), "PARTIAL\n");
    assert.match(output.stdout, /Settling patch formatting/);
    t.diagnostic(`Production feedback discovery and formatter supervision verified under Bun ${report.bun}`);
  });
}
