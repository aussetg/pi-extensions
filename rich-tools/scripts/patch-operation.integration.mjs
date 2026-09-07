import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const fixture = fileURLToPath(new URL("./fixtures/patch-operation/extension.mjs", import.meta.url));

test("installed Pi: shared queues and native structured error results", { timeout: 30_000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-patch-operation-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  await fs.mkdir(agentDir);
  await fs.writeFile(path.join(agentDir, "settings.json"), JSON.stringify({
    compaction: { enabled: false }, retry: { enabled: false }, toolExecution: "parallel",
  }));
  const execution = exec("/usr/bin/pi", [
    "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates",
    "--no-themes", "--no-context-files", "--no-approve", "-e", fixture,
    "--provider", "patch-operation-test", "--model", "deterministic",
    "--thinking", "off",
    "--session", path.join(root, "session.jsonl"), "--mode", "json", "-p", "Run the offline test.",
  ], {
    cwd: root, timeout: 20_000, maxBuffer: 2_000_000,
    env: {
      HOME: root, PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TERM: "dumb",
      PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0",
      PATCH_OPERATION_TEST_ROOT: root,
    },
  });
  execution.child.stdin.end();
  const output = await execution;
  assert.doesNotMatch(output.stderr, /Failed to load extension|Extension error/);
  const report = JSON.parse(await fs.readFile(path.join(root, "report.json"), "utf8"));
  assert.equal(report.queuesVerified, true);
  const results = report.entries
    .filter((entry) => entry.type === "message" && entry.message.role === "toolResult")
    .map((entry) => entry.message);
  assert.equal(results.length, 3);
  const rejected = results.find((result) => result.toolCallId === "rejected");
  assert.equal(rejected.isError, true);
  assert.equal(rejected.details?.previousHandler, "preserved", JSON.stringify({ rejected, stderr: output.stderr }));
  assert.equal(rejected.details.mutation.outcome, "rejected");
  assert.equal(rejected.details.results[0].status, "failed");
  assert.match(JSON.stringify(rejected.content), /Patch was not applied/);
  for (const id of ["applied", "partial"]) {
    const result = results.find((result) => result.toolCallId === id);
    assert.equal(result.isError, false);
    assert.equal(result.details.mutation.outcome, id);
    assert.equal(result.details.previousHandler, "preserved");
  }
  assert.equal(await fs.readFile(path.join(root, "created"), "utf8"), "hello\n");
  assert.equal(await fs.readFile(path.join(root, "partial-created"), "utf8"), "hello\n");
  assert.match(output.stdout, /tool_execution_update/);
  t.diagnostic(`Actual Pi queues and tool-result hooks verified under Bun ${report.bun}`);
});
