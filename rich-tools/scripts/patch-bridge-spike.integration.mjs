import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { patchMutationExitCode } from "../src/patch-operation-contract.ts";

const exec = promisify(execFile);
const fixtures = fileURLToPath(new URL("./fixtures/patch-bridge-spike/", import.meta.url));

test("mutation exit status does not confuse partial results with success", () => {
  assert.equal(patchMutationExitCode("applied"), 0);
  for (const outcome of ["rejected", "partial", "rolled-back", "unknown"]) {
    assert.equal(patchMutationExitCode(outcome), 1);
  }
});

test("installed Pi: socket dispatch, result hooks, cancellation, and receipt restoration", { timeout: 90_000 }, async (t) => {
  assert.equal(process.platform, "linux");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-patch-spike-"));
  t.after(() => process.env.SPIKE_KEEP === "1"
    ? t.diagnostic(`retained probe files: ${root}`)
    : fs.rm(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  await fs.mkdir(agentDir);
  await fs.mkdir(path.join(root, "nested"));
  await fs.writeFile(path.join(agentDir, "settings.json"), JSON.stringify({
    compaction: { enabled: false }, retry: { enabled: false }, toolExecution: "parallel",
  }));
  const library = path.join(root, "peer.so");
  const launcher = path.join(root, "restricted-client");
  await exec("cc", ["-Wall", "-Wextra", "-Werror", "-shared", "-fPIC", "-o", library, path.join(fixtures, "peer.c")]);
  await exec("cc", ["-Wall", "-Wextra", "-Werror", "-DSPIKE_LAUNCHER", "-o", launcher, path.join(fixtures, "peer.c")]);
  const version = (await exec("/usr/bin/pi", ["--version"])).stdout.trim();
  t.diagnostic(`installed Pi ${version}; Node ${process.versions.node}`);

  async function run(scenario, sessionFile = path.join(root, `${scenario}.jsonl`)) {
    // Deliberate environment allowlist: no credentials, parent session, or
    // inherited bridge/worker authority. No real provider or network request.
    const env = {
      HOME: root, PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TERM: "dumb",
      PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0",
      SPIKE_ROOT: root, SPIKE_SCENARIO: scenario,
      SPIKE_PEER_LIBRARY: library, SPIKE_RESTRICT_LAUNCHER: launcher,
      SPIKE_NODE: "/usr/bin/node", SPIKE_CLIENT: path.join(fixtures, "client.mjs"),
    };
    const args = [
      "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates",
      "--no-themes", "--no-context-files", "--no-approve",
      "-e", path.join(fixtures, "extension.mjs"),
      "--provider", "patch-bridge-spike", "--model", "deterministic",
      "--tools", "bash", "--thinking", "off",
      "--session", sessionFile, "--mode", "json", "-p", "Run the deterministic probe.",
    ];
    let output;
    try {
      const execution = exec("/usr/bin/pi", args, { cwd: root, env, timeout: 18_000, maxBuffer: 2_000_000 });
      // Print mode consumes piped stdin before the prompt; signal EOF.
      execution.child.stdin.end();
      output = await execution;
    } catch (error) {
      throw new Error(`${scenario} Pi process failed\n${error.stderr}\n${error.stdout}`, { cause: error });
    }
    assert.doesNotMatch(output.stderr, /Failed to load extension|Extension error/);
    let report;
    try { report = JSON.parse(await fs.readFile(path.join(root, `${scenario}.json`), "utf8")); }
    catch (error) { throw new Error(`Missing ${scenario} report\n${output.stderr}\n${output.stdout}`, { cause: error }); }
    await assert.rejects(fs.access(path.join(root, "never-created")));
    await assert.rejects(fs.access(path.join(root, "nested", "never-created")));
    return { report, output, sessionFile };
  }

  const parallel = await run("parallel");
  const requests = parallel.report.observations.filter((item) => item.kind === "request");
  assert.equal(requests.length, 2, JSON.stringify(parallel.report.observations));
  assert.deepEqual(new Set(requests.map((item) => item.parent)), new Set(["alpha", "beta"]));
  assert.equal(requests.find((item) => item.parent === "alpha").cwd, path.join(root, "nested"));
  assert.equal(requests.find((item) => item.parent === "beta").cwd, root);
  for (const request of requests) {
    assert(request.activeParents.includes("alpha") && request.activeParents.includes("beta"));
    assert.notEqual(request.peer.pid, request.claimedPid);
    assert.notEqual(request.cwd, request.claimedCwd);
  }
  assert.equal(parallel.report.observations.filter((item) => item.kind === "context-rejected").length, 1);
  assert.match(JSON.stringify(parallel.report.observations), /unknown or revoked capability/);
  const results = parallel.report.entries.filter((entry) => entry.type === "message" && entry.message.role === "toolResult")
    .map((entry) => entry.message);
  const beta = results.find((result) => result.toolCallId === "beta");
  assert.equal(beta.isError, true);
  assert.match(JSON.stringify(beta.content), /code 17/);
  assert.equal(beta.details.previousHandler, "preserved");
  assert.equal(beta.details.patchBridgeSpike.receipts[0].origin.toolCallId, "beta");
  assert.equal(results.find((result) => result.toolCallId === "alpha").isError, false);
  assert.equal(results.find((result) => result.toolCallId === "restricted").isError, false);
  assert.equal(results.find((result) => result.toolCallId === "bad-token").isError, false);
  assert.deepEqual(new Set(parallel.report.starts), new Set(parallel.report.ends));
  assert.deepEqual(new Set(parallel.report.starts), new Set(["alpha", "beta", "restricted", "bad-token"]));
  assert.match(parallel.output.stdout, /spikeProgress/);
  const records = parallel.report.entries
    .filter((entry) => entry.type === "custom" && entry.customType === "patch-bridge-spike");
  assert.equal(records.filter((entry) => entry.data.phase === "started").length, 2);
  assert.equal(records.filter((entry) => entry.data.phase === "settled").length, 2);
  assert.equal(new Set(parallel.report.receipts.map((receipt) => receipt.operationId)).size, 2);
  for (const receipt of parallel.report.receipts) {
    assert.match(receipt.patchHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(receipt.mutation.outcome, "rejected");
    assert.equal(receipt.formatting.status, "skipped");
    assert(receipt.settledAt >= receipt.startedAt);
  }

  const restored = await run("restore", parallel.sessionFile);
  assert.equal(restored.report.restored.length, 2);
  const byOrigin = (a, b) => a.origin.toolCallId.localeCompare(b.origin.toolCallId);
  assert.deepEqual(
    restored.report.restored.map((record) => record.receipt).sort(byOrigin),
    [...parallel.report.receipts].sort(byOrigin),
  );
  assert.match(restored.report.rendered.join("\n"), /alpha: rejected/);
  assert.match(restored.report.rendered.join("\n"), /beta: rejected/);

  for (const scenario of ["timeout", "deadline", "abort"]) {
    const { report } = await run(scenario);
    const final = report.observations.find((item) => item.kind === "bash-finally");
    assert.equal(final.enteredHold, true, JSON.stringify(report));
    assert.equal(final.incomingAborted, scenario === "abort");
    assert.equal(final.operationAborted, scenario !== "timeout");
    assert.equal(report.receipts.length, 1);
    assert.equal(report.receipts[0].interruptedBy, scenario === "timeout" ? "parent-exit" : scenario);
    assert(report.observations.some((item) => item.kind === "tool-result" && item.isError));
    const result = report.entries.find((entry) => entry.type === "message" && entry.message.role === "toolResult")?.message;
    assert.equal(result?.details?.patchBridgeSpike?.receipts.length, 1, JSON.stringify(report));
    t.diagnostic(`${scenario}: child settled before tool_result; error receipt preserved`);
  }
});
