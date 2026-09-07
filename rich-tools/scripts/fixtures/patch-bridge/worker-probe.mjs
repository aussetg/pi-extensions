// Run only with a clean environment. Never delegate a live bridge to a worker.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

assert(!Object.keys(process.env).some((key) => key.startsWith("PI_PATCH_BRIDGE_")));
if (isMainThread) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { cli: process.argv[2] } });
  worker.on("message", (message) => console.log(message));
  worker.on("error", (error) => { console.error(error); process.exitCode = 1; });
  worker.on("exit", (code) => { if (code !== 0) process.exitCode = code; });
} else {
  const reply = spawnSync("/usr/bin/node", [workerData.cli,
    "*** Begin Patch\n*** Add File: forbidden-worker\n+never\n*** End Patch\n",
  ], { encoding: "utf8", timeout: 5000 });
  assert.equal(reply.status, 2, reply.stderr);
  parentPort.postMessage("worker has no usable bridge");
}
