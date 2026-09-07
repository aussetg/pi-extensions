import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { runFormatterProcess } from "../src/format/process.ts";

async function fixture(t, source) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-format-settlement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = path.join(root, "format.cjs");
  await writeFile(script, source);
  return { root, formatter: { id: "test", label: "test", command: "/usr/bin/node", args: [script] } };
}

async function waitForFile(file) {
  for (let n = 0; n < 300; n++) {
    try { return await readFile(file, "utf8"); }
    catch { await delay(10); }
  }
  throw new Error(`Timed out waiting for ${file}`);
}

test("formatter cancellation drains a TERM-ignoring process group", { timeout: 5000 }, async (t) => {
  const { root, formatter } = await fixture(t, `
    const fs = require("node:fs");
    process.on("SIGTERM", () => {});
    fs.writeFileSync("ready", String(process.pid));
    setInterval(() => fs.appendFileSync("writes", "x"), 15);
  `);
  const controller = new AbortController();
  const running = runFormatterProcess(formatter, root, 4000, controller.signal);
  const pid = Number(await waitForFile(path.join(root, "ready")));
  controller.abort();
  const result = await running;
  assert.equal(result.aborted, true);
  assert.equal(result.signal, "SIGKILL");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  const before = await readFile(path.join(root, "writes"), "utf8").catch(() => "");
  await delay(80);
  assert.equal(await readFile(path.join(root, "writes"), "utf8").catch(() => ""), before);
});

test("successful wrapper exit does not leave a background formatter writing later", { timeout: 5000 }, async (t) => {
  const { root, formatter } = await fixture(t, `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const child = spawn("/usr/bin/node", ["-e",
      'require("node:fs").writeFileSync("ready","yes"); setInterval(()=>require("node:fs").appendFileSync("writes","x"),15)'
    ], { stdio: "ignore" });
    const interval = setInterval(() => {
      if (!fs.existsSync("ready")) return;
      clearInterval(interval);
      child.unref();
      process.exit(0);
    }, 10);
  `);
  const result = await runFormatterProcess(formatter, root, 3000);
  assert.equal(result.status, 0);
  const before = await readFile(path.join(root, "writes"), "utf8").catch(() => "");
  await delay(100);
  assert.equal(await readFile(path.join(root, "writes"), "utf8").catch(() => ""), before);
});

test("formatter timeout, pre-abort and spawn failure settle without hanging", { timeout: 5000 }, async (t) => {
  const { root, formatter } = await fixture(t, `setInterval(() => {}, 20);`);
  assert.equal((await runFormatterProcess(formatter, root, 100)).timedOut, true);
  assert.equal((await runFormatterProcess(formatter, root, 100, AbortSignal.abort())).aborted, true);
  const result = await runFormatterProcess({ ...formatter, command: path.join(root, "missing") }, root, 100);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ENOENT/);
});
