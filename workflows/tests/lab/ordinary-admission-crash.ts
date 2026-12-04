import fs from "node:fs";
import path from "node:path";
import { fixture } from "./ordinary-admission-fixture.js";
const stages = ["objects-intent", "trees-claimed", "snapshot-intent", "snapshot-created", "snapshot-recorded"];
const stage = process.argv[2]!;
if (!stages.includes(stage)) throw new Error("Invalid crash boundary");
const retry = process.argv[3] === "retry";
const f = await fixture(`kill-${stage}`, retry, true);
try {
  const result = await f.admit(retry ? undefined : current => {
    if (current !== stage) return;
    fs.writeFileSync(path.join(f.staging, "killed.json"), JSON.stringify({ stage, pid: process.pid }));
    process.kill(process.pid, "SIGKILL");
  });
  if (!retry) throw new Error("Crash stage not reached");
  f.database.validateIntegrity();
  fs.writeFileSync(path.join(f.staging, "retry.json"), JSON.stringify({ stage, result, objects: f.database.listSubvolumeObjects() }, null, 2));
} catch (error) {
  if (!retry || stage !== "snapshot-intent" || (error as NodeJS.ErrnoException).code !== "ENOENT"
    || f.database.listSubvolumeObjects().length !== 0
    || f.database.listSubvolumeActions()[0]?.state !== "pending"
    || fs.statSync(path.dirname(f.target)).uid !== 0) throw error;
  f.database.validateIntegrity();
  fs.writeFileSync(path.join(f.staging, "retry.json"), JSON.stringify({
    stage, status: "refused-missing-target", treesUid: 0, error: String(error),
    actions: f.database.listSubvolumeActions(), quotas: f.database.listRunStorageQuotas(),
  }, null, 2));
} finally { await f.close(); }
