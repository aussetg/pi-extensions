import fs from "node:fs";
import path from "node:path";
import { fixture } from "./ordinary-admission-fixture.js";
const stage = process.argv[2]!;
if (!["workspace-intent", "workspace-created", "workspace-recorded"].includes(stage)) throw new Error("Invalid workspace crash stage");
const retry = process.argv[3] === "retry";
const f = await fixture(`kill-${stage}`, retry, true, true);
try {
  await f.admit(retry ? undefined : current => {
    if (current !== stage) return;
    fs.writeFileSync(path.join(f.staging, "killed.json"), JSON.stringify({ stage, pid: process.pid }));
    process.kill(process.pid, "SIGKILL");
  });
  if (!retry) throw new Error("Workspace crash boundary not reached");
  f.database.validateIntegrity();
  if (f.database.listSubvolumeObjects().length !== 2) throw new Error("Workspace retry lost Q or W");
  fs.writeFileSync(path.join(f.staging, "retry.json"), JSON.stringify({
    status: "completed", objects: f.database.listSubvolumeObjects(),
    actions: f.database.listSubvolumeActions(), members: f.database.listRunStorageQuotaMembers(),
  }, null, 2));
} catch (error) {
  if (!retry || stage !== "workspace-intent" || (error as NodeJS.ErrnoException).code !== "ENOENT"
    || f.database.listSubvolumeObjects().length !== 1
    || f.database.listRunStorageQuotaMembers().length !== 1
    || fs.statSync(path.dirname(f.target)).uid !== 0) throw error;
  f.database.validateIntegrity();
  fs.writeFileSync(path.join(f.staging, "retry.json"), JSON.stringify({
    status: "refused-missing-workspace", error: String(error), actions: f.database.listSubvolumeActions(),
    members: f.database.listRunStorageQuotaMembers(),
  }, null, 2));
} finally { await f.close(); }
