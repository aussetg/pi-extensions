import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { beginPrivateRunPublication } from "../../src/runtime/private-run-publication.js";
import { privateInterruptedOutcome } from "../../src/runtime/private-workspace.js";
import { stableHash } from "../../src/utils/hashes.js";
import { terminalPresentationStagingPath } from "../../src/runtime/terminal-evidence-files.js";

// Guest DAC and normal result-reader test only. Admission and semantic outcomes
// are modeled; no workflow executes, no disk is formatted, no quota is changed.
process.umask(0o022); // Public fixture ancestors must be traversable by the reader.
test.each(["completed", "reconciled", "unreturned", "wrong-mode", "linked"])(
  "ordinary private result reader under real custody: %s", async mode => {
    if (process.geteuid?.() !== 0) throw new Error("Guest root required");
    const root = path.join(process.env.PI_RESULT_LAB_ROOT!, mode);
    const runtime = process.env.PI_RESULT_RUNTIME!;
    await fs.promises.mkdir(root, { mode: 0o755 });
    const home = path.join(root, "home"), bindings = path.join(root, "bindings");
    await fs.promises.mkdir(home, { mode: 0o700 });
    await fs.promises.chown(home, 1000, 1000);
    await fs.promises.mkdir(bindings, { mode: 0o711 });
    const runId = `flow_${crypto.randomBytes(16).toString("hex")}`;
    const run = (uid: number, args: string[]) => spawnSync("/usr/bin/setpriv", [
      `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--no-new-privs",
      "--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all", "/usr/bin/node", ...args,
    ], { encoding: "utf8", timeout: 30_000, env: { PATH: "/usr/bin", HOME: home, PI_OFFLINE: "1" } });
    const seed = run(1000, [path.join(runtime, "test-native/tests/lab/private-result-seed.js"), home, runId]);
    expect(seed.status, seed.stderr).toBe(0);
    const original = JSON.parse(seed.stdout);
    const runDirectory = path.join(home, "runs", runId);
    const before = await fs.promises.readFile(path.join(runDirectory, "run.sqlite"));
    // A private execution-shaped sentinel must remain inaccessible. This is
    // not an execution database or checkpoint seeded into the semantic engine.
    const privateRoot = path.join(bindings, `${runId}.workspace-intake`);
    await fs.promises.mkdir(privateRoot, { mode: 0o700 });
    await fs.promises.mkdir(path.join(privateRoot, "workspace/execution", runId), { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(path.join(privateRoot, "workspace/execution", runId, "run.sqlite"), "private sentinel", { mode: 0o600 });
    const publication = await beginPrivateRunPublication(bindings, { runId, runHash: stableHash(original) });
    try {
      if (mode === "completed" || mode === "wrong-mode" || mode === "linked") {
        await publication.finish({ status: "completed", result: { summary: "modeled semantic result" }, terminalKey: "not-exported" });
      } else if (mode === "reconciled") await publication.finish(privateInterruptedOutcome());
      const presentation = path.join(bindings, `${runId}.presentation`);
      const start = path.join(presentation, "start.json");
      expect(await fs.promises.stat(start)).toMatchObject({ uid: 0, gid: 1000, nlink: 1 });
      expect((await fs.promises.stat(start)).mode & 0o7777).toBe(0o440);
      for (const uid of [1000, 2000]) {
        const attack = run(uid, ["--input-type=module", "-e", `
          import fs from "node:fs"; import assert from "node:assert/strict";
          for (const p of ${JSON.stringify([start, path.join(presentation, "terminal.json")])}) {
            assert.throws(()=>fs.writeFileSync(p,"forged"),e=>["EACCES","EPERM"].includes(e.code));
          }
          assert.throws(()=>fs.readFileSync(${JSON.stringify(path.join(privateRoot, "workspace/execution", runId, "run.sqlite"))}),e=>e.code==="EACCES");
          ${uid === 2000 ? `assert.throws(()=>fs.readFileSync(${JSON.stringify(start)}),e=>e.code==="EACCES");` : ""}
        `]);
        expect(attack.status, attack.stderr).toBe(0);
      }
      if (mode === "wrong-mode") await fs.promises.chmod(path.join(presentation, "terminal.json"), 0o640);
      if (mode === "linked") {
        // Actual root-controlled two-link state from the no-replace publication
        // window. A normal reader must wait without accepting or repairing it.
        await fs.promises.link(path.join(presentation, "terminal.json"),
          terminalPresentationStagingPath(path.join(presentation, "terminal.json")));
      }
      const result = run(1000, [
        path.join(runtime, "test-native/tests/lab/private-result-reader.js"),
        runDirectory, bindings, mode === "completed" ? "completed" : mode === "reconciled" ? "failed" : "waiting",
        JSON.stringify({ summary: "modeled semantic result" }),
      ]);
      expect(result.status, result.stderr).toBe(mode === "wrong-mode" ? 1 : 0);
      if (mode === "linked") {
        await fs.promises.unlink(terminalPresentationStagingPath(path.join(presentation, "terminal.json")));
        const complete = run(1000, [
          path.join(runtime, "test-native/tests/lab/private-result-reader.js"), runDirectory, bindings, "completed",
          JSON.stringify({ summary: "modeled semantic result" }),
        ]);
        expect(complete.status, complete.stderr).toBe(0);
      }
      expect(await fs.promises.readFile(path.join(runDirectory, "run.sqlite"))).toEqual(before);
      await fs.promises.writeFile(path.join(root, "observations.json"), JSON.stringify({
        productionAdmission: false, modeledSemantics: true, mode, stdout: result.stdout, stderr: result.stderr,
      }), { flag: "wx", mode: 0o600 });
    } finally { await publication.close(); }
  },
);
