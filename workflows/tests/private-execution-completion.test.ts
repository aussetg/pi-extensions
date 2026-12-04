import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { publishPrivateExecutionCompletion, readPrivateExecutionCompletion } from "../src/runtime/private-execution-completion.js";
import { stableHash } from "../src/utils/hashes.js";
import { stableJson } from "../src/utils/stable-json.js";

const identity = { runId: `flow_${"a".repeat(32)}`, admissionHash: stableHash("admission") };
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-completion-"));
  roots.push(root);
  // Metadata adapter only. Publication, bounded reads, hashes and fsync are real.
  const open = fs.promises.open.bind(fs.promises), lstat = fs.promises.lstat.bind(fs.promises);
  vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
    const handle = await open(...args), stat = handle.stat.bind(handle);
    vi.spyOn(handle, "stat").mockImplementation((async (options?: { bigint: boolean }) => {
      const status = await stat(options as never);
      Object.assign(status, { uid: options?.bigint ? 0n : 0, gid: options?.bigint ? 0n : 0 });
      return status;
    }) as typeof handle.stat);
    return handle;
  });
  vi.spyOn(fs.promises, "lstat").mockImplementation((async (...args) => {
    const status = await lstat(...args);
    Object.assign(status, { uid: 0, gid: 0 });
    return status;
  }) as typeof fs.promises.lstat);
  return root;
}

it.each([false, 0, "", null, { answer: false }, "x".repeat(100_000)])(
  "persists exact authored JSON without a worker database: case %#", async result => {
    const root = await fixture(), outcome = { status: "completed" as const, result, terminalKey: "original-terminal" };
    const completion = await publishPrivateExecutionCompletion(root, identity, outcome);
    expect(await readPrivateExecutionCompletion(root, identity)).toEqual({ completion, outcome });
  },
);
it.each(["failed", "waiting", "paused", "stopped"] as const)("retains the actual %s disposition", async status => {
  const root = await fixture(), outcome = { status, failure: { code: "original", retryable: false } };
  await publishPrivateExecutionCompletion(root, identity, outcome);
  expect((await readPrivateExecutionCompletion(root, identity)).outcome).toEqual(outcome);
});
it("requires the last committed marker rather than just an outcome file", async () => {
  const root = await fixture();
  await publishPrivateExecutionCompletion(root, identity, { status: "completed", result: false, terminalKey: "terminal" });
  await fs.promises.unlink(`${root}/execution-complete.json`);
  await expect(readPrivateExecutionCompletion(root, identity)).rejects.toThrow("no committed result");
});
it.each(["run", "admission", "body", "symlink", "hardlink", "partial", "old-marker", "disposition"] as const)(
  "refuses changed %s without repairing retained bytes", async change => {
    const root = await fixture();
    const completion = await publishPrivateExecutionCompletion(root, identity, { status: "completed", result: false, terminalKey: "terminal" });
    const resultPath = `${root}/execution-outcome.json`, marker = `${root}/execution-complete.json`;
    let checking = identity;
    if (change === "run") checking = { ...identity, runId: `flow_${"b".repeat(32)}` };
    if (change === "admission") checking = { ...identity, admissionHash: stableHash("other") };
    if (change === "body") await fs.promises.writeFile(resultPath, `${stableJson({ status: "completed", result: true })}\n`);
    if (change === "symlink") { await fs.promises.rename(resultPath, `${root}/body`); await fs.promises.symlink("body", resultPath); }
    if (change === "hardlink") await fs.promises.link(resultPath, `${root}/body`);
    if (change === "partial") await fs.promises.truncate(resultPath, 1);
    if (change === "old-marker") await fs.promises.writeFile(marker, stableJson({ ...completion, format: "pi-workflow-private-execution-complete-v1" }));
    if (change === "disposition") await fs.promises.writeFile(marker, stableJson({ ...completion, disposition: "accepted-applied-retired" }));
    const before = await fs.promises.readFile(marker);
    await expect(readPrivateExecutionCompletion(root, checking)).rejects.toThrow();
    expect(await fs.promises.readFile(marker)).toEqual(before);
  },
);
it("does not publish an oversized result or a completion marker", async () => {
  const root = await fixture();
  await expect(publishPrivateExecutionCompletion(root, identity, {
    status: "completed", result: "x".repeat(1024 * 1024), terminalKey: "terminal",
  })).rejects.toThrow("byte bound");
  expect(await fs.promises.readdir(root)).toEqual([]);
});
