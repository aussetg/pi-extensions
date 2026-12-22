// Installed Pi, offline: Bash `files` with ast-grep, comby, sed, Python,
// cargo fmt, format: false, failure, timeout, abort, an apply_edit child,
// the match limit, a native edit during the call, and restore from a session.
// The workspace lives under ~/.cache so snapshots are btrfs reflinks.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const fixture = fileURLToPath(new URL("./fixtures/bash-files/extension.mjs", import.meta.url));
const base = path.join(os.homedir(), ".cache", "pi-bash-files-integration");

async function workspace(t) {
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, "w-"));
  t.after(() => process.env.BASH_FILES_KEEP === "1" ? t.diagnostic(`Retained ${root}`) : fs.rm(root, { recursive: true, force: true }));
  const write = async (file, content) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  };
  await write("agent/settings.json", JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false }, toolExecution: "parallel" }));
  // A deterministic gofmt: appends one marker line, once.
  await write("bin/gofmt", `#!/usr/bin/node
const fs = require("node:fs");
const file = process.argv.at(-1);
fs.appendFileSync(${JSON.stringify(path.join(root, "format.log"))}, file + "\\n");
const text = fs.readFileSync(file, "utf8");
if (!text.endsWith("// formatted\\n")) fs.writeFileSync(file, text + "// formatted\\n");
`);
  await fs.chmod(path.join(root, "bin/gofmt"), 0o700);
  return { root, write, read: (file) => fs.readFile(path.join(root, file), "utf8") };
}

// builtins: keep Pi's built-in extensions (codemode). HOME and the agent
// directory are isolated, so no user extension is discovered either way.
async function runPi(root, scenario, session, extra = [], { builtins = false } = {}) {
  const run = exec("/usr/bin/pi", [
    "--offline", ...(builtins ? [] : ["--no-extensions"]), "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
    "--approve", "-e", fixture, ...extra, "--code-feedback-no-lsp", "--provider", "bash-files-test", "--model", "deterministic",
    "--thinking", "off", "--session", session, "--mode", "json", "-p", "Run the offline test.",
  ], {
    cwd: root, timeout: 60_000, maxBuffer: 8_000_000,
    env: {
      HOME: root, PATH: `${path.join(root, "bin")}:/usr/bin:/bin`, LANG: "C.UTF-8", TERM: "dumb",
      PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_OFFLINE: "1", PI_TELEMETRY: "0",
      // cargo and rustfmt are rustup proxies: point them at the real toolchains.
      RUSTUP_HOME: path.join(os.homedir(), ".rustup"), CARGO_HOME: path.join(os.homedir(), ".cargo"),
      BASH_FILES_TEST_ROOT: root, BASH_FILES_TEST_SCENARIO: scenario,
    },
  });
  run.child.stdin.end();
  let output;
  try { output = await run; }
  catch (error) { throw new Error(`${scenario}\n${error.stderr}\n${error.stdout}`, { cause: error }); }
  assert.doesNotMatch(output.stderr, /Failed to load extension|Extension error/, output.stderr);
  const report = JSON.parse(await fs.readFile(path.join(root, "report.json"), "utf8"));
  const results = Object.fromEntries(report.entries
    .filter((entry) => entry.type === "message" && entry.message.role === "toolResult")
    .map((entry) => [entry.message.toolCallId, entry.message]));
  const rendered = Object.fromEntries(report.rendered.map(({ id, lines }) => [id, lines]));
  const records = report.entries.filter((entry) => entry.customType === "rich-tools:patch-operation-v1").map((entry) => entry.data);
  return { report, results, rendered, records };
}

const text = (result) => result.content.map((block) => block.text).join("\n");
const filesReceipt = (result) => result.details?.piPatchBridge?.receipts.find((receipt) => receipt.tool === "bash");

test("installed Pi: Bash files with real editing tools, outcomes, children, limits and restore", { timeout: 180_000 }, async (t) => {
  const { root, write, read } = await workspace(t);
  await exec("git", ["init", "-q"], { cwd: root });
  await write(".gitignore", "target/\n");
  await write("go/a.go", 'package a\n\nfunc A() { fmt.Println("alpha") }\n');
  await write("go/b.go", "package a\n\nfunc B() { old(1) }\n");
  await write("go/gone.go", "package a\n");
  await write("go/old.go", "package a\n\n// old name\n");
  await write("go/fail.go", "package a // one\n");
  await write("go/slow.go", "package a // slow\n");
  await write("go/child.go", "package a // child\n");
  await write("exact.go", "package a\n\nfunc f() { x := 1 }\n");
  await write("notes.txt", "undeclared\n");
  await write("script.py", [
    "import os",
    "open('go/new.go', 'w').write('package a\\n\\n// created\\n')",
    "os.remove('go/gone.go')",
    "os.rename('go/old.go', 'go/renamed.go')",
    "open('notes.txt', 'w').write('changed but undeclared\\n')",
  ].join("\n") + "\n");
  await write("crate/Cargo.toml", '[package]\nname = "c"\nversion = "0.1.0"\nedition = "2021"\n');
  await write("crate/src/lib.rs", "pub mod map;\npub fn  f( )->u32{1}\n");
  await write("crate/src/map.rs", "use std::collections::HashMap;\npub fn m() -> HashMap<u8, u8> { HashMap::new() }\n");
  await fs.mkdir(path.join(root, "many"));
  await Promise.all(Array.from({ length: 2001 }, (_, i) => fs.writeFile(path.join(root, "many", `${i}.txt`), "")));

  const session = path.join(root, "session.jsonl");
  const { results, rendered, records, report } = await runPi(root, "tools", session);
  if (process.env.BASH_FILES_KEEP === "1") await fs.copyFile(path.join(root, "report.json"), path.join(root, "report-tools.json"));

  // ast-grep -U and comby -i: diffs, formatting, the model sees the summary.
  for (const id of ["ast-grep", "comby", "sed", "python", "cargo"]) {
    const receipt = filesReceipt(results[id]);
    assert(receipt, `${id}: ${text(results[id])}`);
    assert.equal(receipt.mutation.outcome, "applied", id);
    assert.equal(results[id].isError, false, `${id}: ${text(results[id])}`);
    assert.match(text(results[id]), /Declared files: \d+ changed of \d+ compared(; formatting (completed|pending|failed))?(; diagnostics (completed|pending|failed))?\./, id);
    assert.match(rendered[id], /files via bash/, id);
  }
  assert.equal(filesReceipt(results["ast-grep"]).formatting.status, "completed");
  assert.match(rendered["ast-grep"], /HashMap::default\(\)/);
  assert.equal(await read("crate/src/map.rs"), "use std::collections::HashMap;\npub fn m() -> HashMap<u8, u8> {\n    HashMap::default()\n}\n", "rustfmt ran on the changed file");
  assert.match(rendered.comby, /new\(1\)/);
  assert.equal(await read("go/b.go"), "package a\n\nfunc B() { new(1) }\n// formatted\n");
  assert.match(rendered.sed, /beta/);
  // Python: created, deleted, renamed (delete + create); undeclared untouched by the feature.
  const python = Object.fromEntries(filesReceipt(results.python).mutation.results.map((entry) => [path.relative(root, entry.path), entry.type]));
  assert.deepEqual(python, { "go/gone.go": "delete_file", "go/new.go": "create_file", "go/old.go": "delete_file", "go/renamed.go": "create_file" });
  assert.doesNotMatch(text(results.python), /notes\.txt/);
  assert.equal(await read("notes.txt"), "changed but undeclared\n");
  // cargo fmt: rustfmt's own rewrite is shown before → final.
  assert.equal(await read("crate/src/lib.rs"), "pub mod map;\npub fn f() -> u32 {\n    1\n}\n");
  assert.match(rendered.cargo, /pub fn f\(\) -> u32 \{/);
  // format: false keeps the bytes exactly as the command wrote them.
  assert.equal(await read("exact.go"), "package a\n\nfunc f() { x := 2 }\n");
  assert.equal(filesReceipt(results.exact).formatting.status, "skipped");
  // A failed command still reports its changes.
  assert.equal(results.failed.isError, true);
  assert.equal(filesReceipt(results.failed).command.exitCode, 3);
  assert.equal(filesReceipt(results.failed).mutation.results.length, 1);
  assert.match(rendered.failed, /files via bash · exit 3/);
  // A timed-out command too.
  assert.equal(results.timeout.isError, true);
  assert.match(text(results.timeout), /timed out/);
  assert.equal(filesReceipt(results.timeout).interruptedBy, "deadline");
  assert.match(rendered.timeout, /files via bash · timed out/);
  assert.match(rendered.timeout, /fast/);
  // apply_edit inside a files call borrows its held queue instead of deadlocking.
  const child = results.child.details.piPatchBridge.receipts;
  assert.deepEqual(child.map((receipt) => [receipt.tool, receipt.mutation.outcome]), [["apply_edit", "applied"], ["bash", "applied"]]);
  assert.match(rendered.child, /apply_edit \+ files via bash go\/child\.go/);
  assert.equal(rendered.child.match(/package a \/\/ CHILD/g).length, 1, "the net diff replaces the child's diff of the same file");
  assert.match(await read("go/child.go"), /CHILD/);
  // Over the match limit, nothing runs and nothing is recorded.
  assert.equal(results.limit.isError, true);
  assert.match(text(results.limit), /more than 2000 files\. Narrow the globs or split the command\. The command did not run\./);
  await assert.rejects(fs.access(path.join(root, "should-not-exist")));
  // Records: one started/settled pair per observed call, never for the refused one.
  const observed = records.filter((record) => (record.identity ?? record.receipt).tool === "bash");
  assert.equal(observed.filter((record) => record.phase === "started").length, 9);
  assert.equal(observed.filter((record) => record.phase === "settled").length, 9);
  assert.deepEqual(report.fallback, [], "parent results present their receipts; no duplicate cards");
  // The call header lists the declaration.
  assert.match(report.calls.find((call) => call.id === "exact").lines, /files: exact\.go · no formatting/);
  // Snapshots are gone.
  assert.deepEqual(await fs.readdir(path.join(root, ".cache", "pi", "bash-files")), []);

  // Restore renders saved evidence, never current files.
  await write("go/a.go", "CHANGED_AFTER_SESSION\n");
  const lines = (await fs.readFile(session, "utf8")).trim().split("\n");
  const restored = path.join(root, "restored.jsonl");
  await fs.writeFile(restored, `${lines.join("\n")}\n`);
  const replay = await runPi(root, "restore", restored, ["--no-patch-bridge"]);
  assert.match(replay.rendered.sed, /beta/);
  assert.doesNotMatch(replay.rendered.sed, /CHANGED_AFTER_SESSION/);
  assert.deepEqual(replay.report.fallback, []);
  // Without the final Bash results, the saved records render once per call.
  const entries = lines.map((line) => JSON.parse(line));
  const lastSettled = entries.findLastIndex((entry) => entry.customType === "rich-tools:patch-operation-v1" && entry.data.phase === "settled");
  const recordOnly = path.join(root, "record-only.jsonl");
  await fs.writeFile(recordOnly, `${lines.slice(0, lastSettled + 1).join("\n")}\n`);
  const partial = await runPi(root, "restore", recordOnly, ["--no-patch-bridge"]);
  assert(partial.report.fallback.some((card) => /files via bash/.test(card)), partial.report.fallback.join("\n---\n"));
  assert(partial.report.fallback.every((card) => !/CHANGED_AFTER_SESSION/.test(card)));
});

test("installed Pi: a native edit to a declared file waits for the Bash call; no lost write", { timeout: 60_000 }, async (t) => {
  const { root, write, read } = await workspace(t);
  await write("shared.go", "LEFT 0\nRIGHT 0\n");
  const { results } = await runPi(root, "concurrency", path.join(root, "session.jsonl"));
  assert.equal(results.native.isError, false, text(results.native));
  assert.equal(await read("shared.go"), "LEFT 1\nRIGHT 1\n// formatted\n");
  const holder = filesReceipt(results.holder);
  assert.match(holder.preview.results[0].change.unifiedDiff, /-LEFT 0\n\+LEFT 1\n RIGHT 0/, "the edit did not interleave");
  const holderFinished = Number(await read("holder-finished"));
  const nativeFinished = Number(await read("native-finished"));
  assert(nativeFinished >= holder.settledAt, "the native edit committed after the Bash call settled");
  assert(holderFinished > 0);
});

test("installed Pi: fish and nu share Bash's bridge, declared files and timeout", {
  timeout: 60_000, skip: ["fish", "nu"].some((shell) => !existsSync(`/usr/bin/${shell}`)) && "needs fish and nu",
}, async (t) => {
  const { root, write, read } = await workspace(t);
  await write("go/a.go", "package a // one\n");
  await write("go/b.go", "package a // one\n");
  const { results, report } = await runPi(root, "shells", path.join(root, "session.jsonl"), ["--tools", "+codemode"], { builtins: true });

  assert.equal(results.fish.isError, false, text(results.fish));
  assert.equal(await read("go/a.go"), "package a // two\n// formatted\n");
  assert.equal(await read("go/b.go"), "package a // TWO\n// formatted\n");
  assert.match(text(results.fish), /Declared files: 2 changed of 2 compared/);
  assert.match(report.calls.find(({ id }) => id === "fish").lines, /Ran in fish set files/);

  assert.match(text(results.nu), /^\["go\/a\.go"\]/);
  // Read by the analysis worker; fish then ran on the color PTY.
  const call = (id) => report.calls.find((entry) => entry.id === id).lines;
  assert.match(call("fish-read"), /Explored[\s\S]*Read go\/a\.go:1[\s\S]*List go/);
  assert.match(text(results["fish-read"]), /^package a \/\/ two\n.*a\.go/);
  assert.match(call("nu-read"), /Read go\/a\.go:1/);
  assert.match(text(results["nu-read"]), /package a \/\/ two/);
  assert.equal(results.empty.isError, true, "the model still sees the exit status");
  assert.match(report.live, /"absent_zq" in go \(no matches\)/);
  assert.match(report.live, /"absent_zq" in go \(length; no matches\)/);
  assert.match(report.live, /"absent_zq" in missing-dir *\n/);
  assert.equal(results["nu-timeout"].isError, true);
  assert.match(text(results["nu-timeout"]), /early[\s\S]*timed out after 1 seconds/);
  assert.doesNotMatch(text(results["nu-timeout"]), /late/);
  assert.equal(results.unknown.isError, true);
  assert.equal(existsSync(path.join(root, "should-not-exist")), false);
  assert.match(text(results.script), /"output": ?"3\\n"/);
});

test("installed Pi: codemode scripts get structured Bash results; their edits are saved in the codemode result", { timeout: 60_000 }, async (t) => {
  const { root, write } = await workspace(t);
  await write("go/n.go", "package a // one\n");
  await write("go/e.go", "package a\n\nfunc f() { x := 1 }\n");
  const session = path.join(root, "session.jsonl");
  const { report, results } = await runPi(root, "nested", session, ["--tools", "+codemode"], { builtins: true });
  const script = results.script;
  assert(script, JSON.stringify(Object.keys(results)));
  const output = JSON.parse(text(script).slice(text(script).indexOf("{")));
  // Pi's structured Bash result, also for exit 3, plus the declared files.
  assert.equal(output.files.exit_code, 3);
  assert.deepEqual(output.files.declared_files.changed, [{ path: "go/n.go", change: "update" }]);
  assert.equal(output.files.declared_files.formatting, "completed");
  assert.deepEqual(output.colour, { output: "go/n.go\n", truncated: false, exit_code: 0, wall_time_seconds: 0 });
  assert.match(output.failed, /oldText not found/);
  // Every nested view is saved, in call order, in the codemode result.
  assert.deepEqual(report.nested.map((view) => view.toolName), ["bash", "edit", "write", "edit"]);
  const [files, edit, written, failed] = report.nested.map((view) => view.lines);
  assert.match(files, /apply_edit \+ files via bash · exit 3 go\/n\.go/);
  assert.equal(files.match(/package a \/\/ TWO/g).length, 1, "one net diff for the declared file");
  assert.match(edit, /edit go\/e\.go/);
  assert.match(edit, /x := 2/);
  assert.match(written, /write go\/w\.go/);
  assert.match(written, /┃ 1 +package a \/\/ written/, "live, the write view has its diff (from its tool_call snapshot)");
  assert.match(failed, /oldText not found/);
  // Nested Bash records are presented by the codemode result: no separate cards.
  assert.deepEqual(report.fallback, []);
  await write("go/n.go", "CHANGED_AFTER_SESSION\n");
  const restored = path.join(root, "restored.jsonl");
  await fs.copyFile(session, restored);
  const replay = await runPi(root, "restore", restored, ["--no-patch-bridge", "--tools", "+codemode"], { builtins: true });
  assert.deepEqual(replay.report.fallback, []);
  assert.match(replay.report.nested[0].lines, /files via bash · exit 3/);
  assert.doesNotMatch(replay.report.nested[0].lines, /CHANGED_AFTER_SESSION/);
});

test("installed Pi: an aborted command still reports its changes", { timeout: 60_000 }, async (t) => {
  const { root, write } = await workspace(t);
  await write("go/abort.go", "package a // before\n");
  const { results, rendered } = await runPi(root, "abort", path.join(root, "session.jsonl"));
  const receipt = filesReceipt(results.abort);
  assert.equal(results.abort.isError, true);
  assert.equal(receipt.interruptedBy, "abort");
  assert.equal(receipt.mutation.results.length, 1);
  assert.match(rendered.abort, /files via bash · aborted/);
  assert.match(rendered.abort, /after/);
});
