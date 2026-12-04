import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PrivateMailbox, privateAwait, privateMailboxClient } from "../src/runtime/private-mailbox.js";
import { Semaphore } from "../src/utils/semaphore.js";
import { sha256 } from "../src/utils/hashes.js";

const roots: string[] = [];
const handles: fs.promises.FileHandle[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const handle of handles.splice(0)) await handle.close();
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true });
});
async function mailbox() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-mailbox-")); roots.push(root);
  const handle = await fs.promises.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY); handles.push(handle);
  return new PrivateMailbox(handle, process.getuid!());
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

it("sleeps on inotify while a mailbox frame is outstanding and wakes when it lands", async () => {
  const box = await mailbox();
  const probes = vi.spyOn(box, "read");
  const waiting = box.wait(1, "response");
  await sleep(300);
  // The old 10 ms poll would have probed about 30 times by now.
  expect(probes.mock.calls.length).toBe(1);
  await box.put(2, "response", Buffer.from("other ordinal"));
  await sleep(50);
  expect(probes.mock.calls.length).toBe(1);
  const started = performance.now();
  await box.put(1, "response", Buffer.from("answer"));
  expect((await waiting).toString()).toBe("answer");
  expect(performance.now() - started).toBeLessThan(250);
  expect(probes.mock.calls.length).toBe(2);
});

it("answers a client call through the waiting path and refuses a changed request", async () => {
  const box = await mailbox();
  const call = privateMailboxClient(box);
  const answered = call({ kind: "ping" });
  await sleep(20);
  const request = (await box.read(1, "request"))!;
  await box.put(1, "response", Buffer.from(JSON.stringify({ requestHash: sha256(request), result: "pong" })));
  expect(await answered).toBe("pong");
  const changed = call({ kind: "again" });
  await sleep(20);
  await box.put(2, "response", Buffer.from(JSON.stringify({ requestHash: sha256(Buffer.from("x")), result: 1 })));
  await expect(changed).rejects.toThrow("changed request");
});

it("abandons a wait promptly on abort", async () => {
  const box = await mailbox();
  const controller = new AbortController();
  const waiting = box.wait(1, "request", controller.signal);
  await sleep(20);
  const started = performance.now();
  controller.abort(new Error("lane closed"));
  await expect(waiting).rejects.toThrow("lane closed");
  expect(performance.now() - started).toBeLessThan(100);
});

it("falls back to polling where inotify cannot watch", async () => {
  let probes = 0;
  const value = await privateAwait("/nonexistent-private-mailbox", "frame",
    async () => ++probes >= 5 ? "ready" : undefined);
  expect(value).toBe("ready");
  expect(probes).toBe(5);
});

it("grants semaphore slots in FIFO order and drops aborted waiters", async () => {
  const gate = new Semaphore(1), order: string[] = [];
  expect(await gate.acquire()).toBe(true);
  const controller = new AbortController();
  const first = gate.acquire().then(granted => { order.push(`first ${granted}`); });
  const dropped = gate.acquire(controller.signal).then(granted => { order.push(`dropped ${granted}`); });
  const last = gate.acquire().then(granted => { order.push(`last ${granted}`); });
  controller.abort();
  await dropped;
  gate.release(); await first;
  gate.release(); await last;
  expect(order).toEqual(["dropped false", "first true", "last true"]);
  gate.release();
  expect(() => gate.release()).toThrow("released more often");
  expect(await gate.acquire(controller.signal)).toBe(false);
});
