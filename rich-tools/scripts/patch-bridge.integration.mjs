import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const fixture = fileURLToPath(new URL("./fixtures/patch-bridge/extension.mjs", import.meta.url));
const peerSource = fileURLToPath(new URL("./fixtures/patch-bridge-spike/peer.c", import.meta.url));

for (const scenario of process.env.ONLY ? [process.env.ONLY] : ["normal", "deadline", "abort", "parent-exit", "off", "disabled-tool", "untrusted",
  "queued", "applying", "reload", "lost-client", "late-client", "overlap", "overwhelmed", "isolation", "edit"]) {
  test(`installed Pi: production patch bridge (${scenario})`, { timeout: 35_000 }, async (t) => {
    const root = await fs.mkdtemp("/tmp/pi-patch-bridge-integration-");
    t.after(() => process.env.BRIDGE_KEEP === "1" ? t.diagnostic(`Retained ${root}`) : fs.rm(root, { recursive: true, force: true }));
    const agent = path.join(root, "agent"), bin = path.join(root, "bin");
    await fs.mkdir(agent);
    await fs.mkdir(bin);
    await fs.mkdir(path.join(root, "nested"));
    await fs.writeFile(path.join(agent, "settings.json"), JSON.stringify({
      compaction: { enabled: false }, retry: { enabled: false }, toolExecution: "parallel",
    }));
    const log = path.join(root, "format.log");
    const cancelling = ["deadline", "abort", "parent-exit", "reload"].includes(scenario);
    await fs.writeFile(path.join(bin, "gofmt"), `#!/usr/bin/node
const fs = require("node:fs");
const file = process.argv.at(-1);
fs.appendFileSync(${JSON.stringify(log)}, file + "\\n");
${cancelling ? `
process.on("SIGTERM", () => {});
fs.writeFileSync(file, "changed-before-cancellation\\n");
fs.writeFileSync(${JSON.stringify(path.join(root, "ready"))}, String(process.pid));
setInterval(() => fs.appendFileSync(${JSON.stringify(path.join(root, "heartbeat"))}, "x"), 15);
` : `setTimeout(() => fs.writeFileSync(file, fs.readFileSync(file, "utf8").toUpperCase()), ${scenario === "lost-client" ? 500 : 40});`}
`, { mode: 0o700 });
    await fs.writeFile(path.join(root, "generate.py"), `import subprocess
for i in range(3):
    section = "*** Add File: alpha.go\\n+alpha0" if i == 0 else f"*** Update File: alpha.go\\n@@\\n-ALPHA{i-1}\\n+alpha{i}"
    p = "*** Begin Patch\\n" + section + "\\n*** End Patch\\n"
    subprocess.run(["apply_patch"], input=p, text=True, check=True)
    assert open("alpha.go").read() == f"ALPHA{i}\\n"
`);
    await fs.writeFile(path.join(root, "background.py"), `import subprocess, time, pathlib
p = "*** Begin Patch\\n*** Add File: cancel.go\\n+before\\n*** End Patch\\n"
subprocess.Popen(["apply_patch", p], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
while not pathlib.Path("ready").exists(): time.sleep(0.01)
`);
    await fs.copyFile(path.join(path.dirname(fixture), "scenario.py"), path.join(root, "scenario.py"));
    await fs.writeFile(path.join(root, "shared.go"), "LEFT 0\nRIGHT 0\n");
    if (scenario === "normal") {
      await exec("/usr/bin/cc", ["-Wall", "-Wextra", "-Werror", "-DSPIKE_LAUNCHER", "-o", path.join(root, "restricted-client"), peerSource]);
    }
    const execution = exec("/usr/bin/pi", [
      "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates",
      "--no-themes", "--no-context-files", scenario === "untrusted" ? "--no-approve" : "--approve",
      "-e", fixture, ...(scenario === "off" ? ["--no-patch-bridge"] : []),
      "--code-feedback-no-lsp", "--provider", "patch-bridge-test", "--model", "deterministic",
      "--thinking", "off", "--session", path.join(root, "session.jsonl"),
      "--mode", "json", "-p", "Run the offline test.",
      ...(scenario === "reload" ? ["/bridge-test-reload", "Check after reload."] : []),
    ], {
      cwd: root, timeout: 25_000, maxBuffer: 4_000_000,
      env: {
        HOME: root, PATH: `${bin}:/usr/bin:/bin`, LANG: "C.UTF-8", TERM: "dumb",
        PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_TELEMETRY: "0",
        PATCH_BRIDGE_TEST_ROOT: root, PATCH_BRIDGE_TEST_SCENARIO: scenario,
        // Simulate a nested Pi process: no inherited capability may survive.
        ...(scenario === "isolation" ? {} : {
          PI_PATCH_BRIDGE_CAPABILITY: "e".repeat(64), PI_PATCH_BRIDGE_SOCKET: "/not-a-socket",
          PI_PATCH_BRIDGE_BIN: "/not-a-bin",
        }),
      },
    });
    execution.child.stdin.end();
    let output;
    try { output = await execution; }
    catch (error) { throw new Error(`${scenario}\n${error.stderr}\n${error.stdout}`, { cause: error }); }
    assert.doesNotMatch(output.stderr, /Failed to load extension|Extension error/, output.stderr);
    let report;
    try { report = JSON.parse(await fs.readFile(path.join(root, "report.json"), "utf8")); }
    catch (error) { throw new Error(`${output.stderr}\n${output.stdout}`, { cause: error }); }
    const results = report.entries.filter((entry) => entry.type === "message" && entry.message.role === "toolResult")
      .map((entry) => entry.message);
    const byId = Object.fromEntries(results.map((result) => [result.toolCallId, result]));
    if (["off", "disabled-tool", "untrusted", "isolation"].includes(scenario)) {
      assert.equal(results.length, 1);
      const result = byId[scenario === "isolation" ? "isolation" : "off"];
      assert.equal(result.isError, false);
      assert.equal(result.details?.piPatchBridge, undefined);
      assert.match(JSON.stringify(result.content), scenario === "isolation" ? /managed bridge available/ : /bridge absent/);
      if (scenario === "isolation") {
        assert.match(await fs.readFile(path.join(root, "isolation-verified"), "utf8"), /no bridge/);
        assert.match(await fs.readFile(path.join(root, "isolation-verified"), "utf8"), /worker has no usable bridge/);
        await assert.rejects(fs.access(path.join(root, "forbidden-unmanaged")));
        await assert.rejects(fs.access(path.join(root, "forbidden-worker")));
      }
      return;
    }
    if (scenario === "edit") {
      assert.equal(results.length, 3);
      // Returned after the (uppercasing) formatter settled; nested cwd resolved.
      assert.equal(byId.edit.isError, false, JSON.stringify(byId.edit.content));
      assert.match(JSON.stringify(byId.edit.content), /LEFT 1\\nRIGHT 1/);
      assert.equal(await fs.readFile(path.join(root, "shared.go"), "utf8"), "LEFT 1\nRIGHT 1\n");
      const [applied] = byId.edit.details.piPatchBridge.receipts;
      assert.equal(applied.tool, "apply_edit");
      assert.equal(applied.mutation.outcome, "applied");
      assert.equal(applied.formatting.status, "completed");
      assert.equal(byId["edit-rejected"].isError, true);
      assert.match(JSON.stringify(byId["edit-rejected"].content), /Stopped: apply_edit or an inline script failed \(exit 1\)/);
      assert.doesNotMatch(JSON.stringify(byId["edit-rejected"].content), /exit=1/, "later commands do not run");
      assert.match(JSON.stringify(byId["edit-rejected"].content), /Edit was not applied/);
      assert.equal(byId["edit-rejected"].details.piPatchBridge.receipts[0].mutation.outcome, "rejected");
      assert.match(JSON.stringify(byId["edit-no-patch"].content), /apply_patch needs the apply_patch tool[^]*exit=2/);
      await assert.rejects(fs.access(path.join(root, "forbidden-patch")));
      assert.match(report.rendered.find((item) => item.id === "edit").lines, /apply_edit via bash/);
      const records = report.entries.filter((entry) => entry.customType === "rich-tools:patch-operation-v1");
      assert.deepEqual(records.map((entry) => entry.data.phase).sort(), ["settled", "settled", "started", "started"]);
      assert(records.every((entry) => (entry.data.identity ?? entry.data.receipt).tool === "apply_edit"));
      assert.deepEqual(report.fallback, []);
      return;
    }
    if (["queued", "applying"].includes(scenario)) {
      assert.equal(results.length, 1);
      const receipt = results[0].details.piPatchBridge.receipts[0];
      assert.equal(receipt.interruptedBy, "abort");
      assert.equal(receipt.mutation.outcome, scenario === "queued" ? "rejected" : "rolled-back");
      assert.equal(results[0].isError, true);
      for (const file of ["queued.go", "first", "second"]) await assert.rejects(fs.access(path.join(root, file)));
      if (scenario === "applying") assert.match(await fs.readFile(path.join(root, "commit-observed"), "utf8"), /committed/);
      assert.equal(report.entries.filter((entry) => entry.customType === "rich-tools:patch-operation-v1").length, 2);
      assert.deepEqual(report.fallback, []);
      return;
    }
    if (scenario === "reload") {
      assert.equal(report.reloaded, true);
      assert.equal(results.length, 3);
      const before = byId.completed.details.piPatchBridge.receipts[0];
      const interrupted = byId.interrupted.details.piPatchBridge.receipts[0];
      const after = byId["after-reload"].details.piPatchBridge.receipts[0];
      assert.equal(before.mutation.outcome, "applied");
      assert.equal(interrupted.interruptedBy, "parent-exit");
      assert.equal(interrupted.formatting.status, "failed");
      assert.equal(after.mutation.outcome, "applied");
      assert.notEqual(before.sessionGeneration, after.sessionGeneration);
      assert.equal(before.sessionGeneration, interrupted.sessionGeneration);
      assert.deepEqual(report.fallback, []);
      assert.match(report.rendered.find((item) => item.id === "interrupted").lines, /changed-before-cancellation/);
      assert.match(await fs.readFile(path.join(root, "lifecycle.log"), "utf8"), /shutdown:reload\nstart:reload/);
      await assert.rejects(fs.access(await fs.readFile(path.join(root, "old-endpoint"), "utf8")));
      const pid = Number(await fs.readFile(path.join(root, "ready"), "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      return;
    }
    if (["lost-client", "late-client", "overlap", "overwhelmed"].includes(scenario)) {
      assert(results.every((result) => !result.isError), JSON.stringify(results));
      if (scenario === "late-client") {
        const late = JSON.parse(await fs.readFile(path.join(root, "late-result.json"), "utf8"));
        assert.equal(late.code, 2);
        assert.match(late.text, /capability/);
        await assert.rejects(fs.access(path.join(root, "forbidden-late")));
        assert(!results[0].details.piPatchBridge);
        return;
      }
      const receipts = results.flatMap((result) => result.details.piPatchBridge.receipts);
      assert.equal(receipts.length, scenario === "overlap" ? 10 : 1);
      assert(receipts.every((receipt) => receipt.mutation.outcome === "applied" && receipt.formatting.status === "completed"));
      assert.deepEqual(report.fallback, []);
      if (scenario === "overlap") {
        assert.equal(await fs.readFile(path.join(root, "shared.go"), "utf8"), "LEFT 5\nRIGHT 5\n");
        for (const result of results) assert(result.details.piPatchBridge.receipts.every((r) => r.origin.toolCallId === result.toolCallId));
      } else if (scenario === "lost-client") {
        assert.equal(await fs.readFile(path.join(root, "lost.go"), "utf8"), "SURVIVES\n");
      } else {
        assert.equal(results[0].details.truncation.truncated, true);
        assert.match(JSON.stringify(results[0].content), /AFTER_TRUNCATION/);
        assert.match(JSON.stringify(results[0].content), /Patch operations/);
        assert.match(report.rendered[0].lines, /SAVED/);
      }
      return;
    }
    if (cancelling) {
      assert.equal(results.length, 1);
      const result = results[0];
      const receipt = result.details?.piPatchBridge?.receipts[0];
      assert(receipt, JSON.stringify({ result, stderr: output.stderr }));
      assert.equal(result.details.composed, true);
      assert.equal(receipt.mutation.outcome, "applied");
      assert.equal(receipt.formatting.status, "failed");
      assert.equal(receipt.interruptedBy, scenario);
      assert.equal(await fs.readFile(path.join(root, "cancel.go"), "utf8"), "changed-before-cancellation\n");
      const pid = Number(await fs.readFile(path.join(root, "ready"), "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.equal(result.isError, scenario !== "parent-exit");
      const records = report.entries.filter((entry) => entry.type === "custom" && entry.customType === "rich-tools:patch-operation-v1");
      assert.deepEqual(records.map((entry) => entry.data.phase), ["started", "settled"]);
      assert.match(report.rendered[0].lines, /changed-before-cancellation/);
      assert.match(report.rendered[0].lines, /format failed cancel\.go/);
      assert.deepEqual(report.fallback, [], "No duplicate record cards when the parent result contains its receipt.");
      if (scenario === "deadline") assert.match(JSON.stringify(result.content), /timed out/);
      t.diagnostic(`Formatter drained on ${scenario} before Bash result settlement.`);
      return;
    }
    assert.equal(results.length, 5);
    for (const id of ["alpha", "beta", "partial"]) {
      const result = byId[id];
      assert(result.details?.piPatchBridge?.receipts.length === (id === "alpha" ? 3 : 1), JSON.stringify({ result, stderr: output.stderr }));
      assert.equal(result.details.composed, true);
      const receipt = result.details.piPatchBridge.receipts[0];
      assert.equal(receipt.origin.toolCallId, id);
      assert.equal(receipt.cwd, id === "alpha" ? path.join(root, "nested") : root);
      assert.equal(receipt.mutation.outcome, id === "partial" ? "partial" : "applied");
      assert.equal(receipt.formatting.status, "completed");
    }
    assert.equal(byId.alpha.isError, false);
    assert.match(JSON.stringify(byId.alpha.content), /ALPHA/);
    assert.equal(byId.beta.isError, true);
    assert.match(JSON.stringify(byId.beta.content), /code 17/);
    assert.match(JSON.stringify(byId.beta.content), /Patch operations/);
    assert.equal(byId.partial.isError, true);
    assert.equal(byId.restricted.isError, true);
    assert.match(JSON.stringify(byId.restricted.content), /context mismatch/);
    assert.equal(byId.invalid.isError, true);
    assert.match(JSON.stringify(byId.invalid.content), /capability/);
    assert.equal(await fs.readFile(path.join(root, "beta.go"), "utf8"), "BETA\n");
    for (const name of ["forbidden", "invalid", "should-not-exist"]) await assert.rejects(fs.access(path.join(root, name)));
    assert.equal((await fs.readFile(log, "utf8")).trim().split("\n").length, 5, "No duplicate feedback hook formatting");
    assert.match(output.stdout, /piPatchBridge/);
    assert.equal(report.fallback.length, 0);
    assert.match(report.rendered.find((item) => item.id === "beta").lines, /BETA/);
    assert.match(report.renderEvents.join("\n"), /apply_patch/);
    assert.match(report.renderEvents.join("\n"), /Settling patch formatting/);
    const records = report.entries.filter((entry) => entry.type === "custom" && entry.customType === "rich-tools:patch-operation-v1");
    assert.equal(records.filter((entry) => entry.data.phase === "started").length, 5);
    assert.equal(records.filter((entry) => entry.data.phase === "settled").length, 5);
    assert.equal(report.hiddenLiveEntries, 10, "Every live start/settled entry must return no component, not empty content");

    // Fresh processes: full session, terminal record without final Bash result,
    // and interrupted start. Copies preserve valid prefix tree structure.
    const sourceLines = (await fs.readFile(path.join(root, "session.jsonl"), "utf8")).trim().split("\n");
    const sourceEntries = sourceLines.map((line) => JSON.parse(line));
    const firstStart = sourceEntries.findIndex((entry) => entry.type === "custom" && entry.data?.phase === "started");
    const lastSettled = sourceEntries.findLastIndex((entry) => entry.type === "custom" && entry.data?.phase === "settled");
    await fs.writeFile(path.join(root, "beta.go"), "CHANGED_AFTER_OPERATION\n");
    await fs.writeFile(path.join(root, "nested", "alpha.go"), "CHANGED_AFTER_OPERATION\n");
    for (const [name, end] of [["restored", sourceLines.length - 1], ["record-only", lastSettled], ["started-only", firstStart]]) {
      const session = path.join(root, `${name}.jsonl`);
      await fs.writeFile(session, `${sourceLines.slice(0, end + 1).join("\n")}\n`);
      const restored = exec("/usr/bin/pi", [
        "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates",
        "--no-themes", "--no-context-files", "--approve", "-e", fixture, "--no-patch-bridge",
        "--code-feedback-no-lsp", "--provider", "patch-bridge-test", "--model", "deterministic",
        "--thinking", "off", "--session", session, "--mode", "json", "-p", "Restore only.",
      ], {
        cwd: root, timeout: 15_000, maxBuffer: 4_000_000,
        env: {
          HOME: root, PATH: `${bin}:/usr/bin:/bin`, LANG: "C.UTF-8", TERM: "dumb",
          PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_TELEMETRY: "0",
          PATCH_BRIDGE_TEST_ROOT: root, PATCH_BRIDGE_TEST_SCENARIO: "restore",
        },
      });
      restored.child.stdin.end();
      const restoredOutput = await restored;
      assert.doesNotMatch(restoredOutput.stderr, /Failed to load extension|Extension error/);
      const replay = JSON.parse(await fs.readFile(path.join(root, "report.json"), "utf8"));
      if (name === "restored") {
        assert.equal(replay.fallback.length, 0);
        const beta = replay.rendered.find((item) => item.id === "beta").lines;
        assert.match(beta, /BETA/);
        assert.doesNotMatch(beta, /CHANGED_AFTER_OPERATION/);
      } else if (name === "record-only") {
        assert.equal(replay.fallback.length, 3, "One native-style surface per Bash parent, not per receipt");
        assert.match(replay.fallback.join("\n"), /BETA/);
        assert.doesNotMatch(replay.fallback.join("\n"), /CHANGED_AFTER_OPERATION/);
      } else {
        assert.equal(replay.fallback.length, 1);
        assert.match(replay.fallback[0], /outcome unknown/);
        assert.match(replay.fallback[0], /Files may have changed/);
      }
    }
  });
}
