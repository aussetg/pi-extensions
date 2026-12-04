import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WorkflowRunCatalog, workflowRunPaths } from "../src/persistence/run-catalog.js";
import { writeWorkflowInvocationSnapshot } from "../src/persistence/workflow-invocation.js";
import { WorkflowNamedService } from "../src/runtime/named-workflow-service.js";
import { terminalRunFixture } from "./fixtures/terminal-run.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

// Real on-disk Pi session tree, real SQLite/catalog. Service launch is never reached.
async function fixture() {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "completion-review-")));
  const project = path.join(root, "project");
  await fs.promises.mkdir(project);
  const manager = SessionManager.create(project, path.join(root, "sessions"));
  manager.appendMessage({ role: "user", content: "Inspect this project.", timestamp: Date.now() });
  // The pinned SDK flushes a new session only after an assistant entry.
  // This is offline session data, never a fabricated provider execution.
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Offline session fixture." }],
    api: "openai-completions", provider: "openai", model: "offline-fixture", stopReason: "stop", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const base = manager.appendCustomEntry("base", {});
  const anchor = manager.appendCustomEntry("workflow-launch", {});
  const catalog = new WorkflowRunCatalog(path.join(root, "runs"));
  const runId = `flow_${"1".repeat(32)}`, paths = workflowRunPaths(catalog.root, runId);
  const seed = path.join(root, "seed");
  await fs.promises.mkdir(seed);
  let snapshot: any;
  const db = terminalRunFixture({
    runDir: seed, projectRoot: project, runId, sourceObjectId: `obj_${"2".repeat(32)}`,
    status: "failed", branchAnchor: anchor, sessionId: manager.getSessionId(), bootstrapFormat: "pi-workflow-btrfs-project",
    onSnapshot: value => { snapshot = value; },
    liveAuthority: { format: "pi-workflow-btrfs-physical-authority",
      filesystemUuid: "11111111-1111-1111-1111-111111111111", metadataUuid: "11111111-1111-1111-1111-111111111111",
      subvolumeUuid: "11111111-1111-1111-1111-111111111111",
      parentUuid: "00000000-0000-0000-0000-000000000000", receivedUuid: "00000000-0000-0000-0000-000000000000", readOnly: false },
  });
  const run = db.readRun();
  db.close();
  await writeWorkflowInvocationSnapshot(paths.root, snapshot);
  await fs.promises.rename(path.join(seed, "run.sqlite"), paths.database);
  let idle = true, queued = false, persist = true;
  const sendMessage = vi.fn(message => {
    if (persist) (ctx.sessionManager as SessionManager).appendCustomMessageEntry(
      message.customType, message.content, message.display, message.details);
    else { idle = false; queued = true; }
  });
  const ctx = { cwd: project, sessionManager: manager, isIdle: () => idle, hasPendingMessages: () => queued } as unknown as ExtensionContext;
  const service = new WorkflowNamedService({ sendMessage, getThinkingLevel: () => "off" } as unknown as ExtensionAPI, { catalog });
  cleanup.push(async () => { service.detachContext(); await fs.promises.rm(root, { recursive: true, force: true }); });
  return { root, manager, base, anchor, run, ctx, service, sendMessage,
    set(value: { idle?: boolean; queued?: boolean; persist?: boolean }) {
      idle = value.idle ?? idle; queued = value.queued ?? queued; persist = value.persist ?? persist;
    } };
}

it("recovers a terminal awaited handoff and deduplicates only its persisted receipt", async () => {
  const f = await fixture();
  await f.service.restoreAsyncNotifications(f.ctx);
  expect(f.sendMessage).toHaveBeenCalledOnce();
  await f.service.restoreAsyncNotifications(f.ctx);
  expect(f.sendMessage).toHaveBeenCalledOnce();
});

it("defers on a sibling/ancestor branch and restores on the launch branch after compaction", async () => {
  const f = await fixture();
  f.manager.branch(f.base);
  f.manager.appendCustomEntry("sibling", {});
  await f.service.restoreAsyncNotifications(f.ctx);
  expect(f.sendMessage).not.toHaveBeenCalled();
  f.manager.branch(f.anchor);
  f.manager.appendCustomEntry("descendant", {});
  f.manager.appendCompaction("Retained branch summary", f.anchor, 100);
  await f.service.restoreAsyncNotifications(f.ctx);
  expect(f.sendMessage).toHaveBeenCalledOnce();
  f.manager.branch(f.base);
  await f.service.restoreAsyncNotifications(f.ctx);
  expect(f.sendMessage).toHaveBeenCalledOnce();
});

it("does not treat a receipt on an abandoned sibling as current-branch acknowledgment", async () => {
  const f = await fixture();
  await f.service.restoreAsyncNotifications(f.ctx);
  f.manager.branch(f.anchor);
  await f.service.restoreAsyncNotifications(f.ctx);
  expect(f.sendMessage).toHaveBeenCalledTimes(2);
});

it.each(["streaming", "queued"] as const)("never submits completion into transient %s state", async state => {
  const f = await fixture();
  f.set(state === "streaming" ? { idle: false } : { queued: true });
  await f.service.restoreAsyncNotifications(f.ctx);
  expect(f.sendMessage).not.toHaveBeenCalled();
  f.set({ idle: true, queued: false });
  await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledOnce());
});

it("retains a submitted completion until persistence and retries a cleared queue at idle", async () => {
  const f = await fixture();
  f.set({ persist: false });
  await f.service.restoreAsyncNotifications(f.ctx);
  expect(f.sendMessage).toHaveBeenCalledOnce();
  await f.service.restoreAsyncNotifications(f.ctx);
  expect(f.sendMessage).toHaveBeenCalledOnce();
  f.set({ idle: true, queued: false, persist: true });
  await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledTimes(2), { timeout: 3_000 });
  await f.service.restoreAsyncNotifications(f.ctx);
  expect(f.sendMessage).toHaveBeenCalledTimes(2);
});

it("does not redeliver an awaited result with a persisted terminal tool receipt", async () => {
  const f = await fixture();
  f.manager.appendMessage({ role: "toolResult", toolCallId: "awaited", toolName: "workflow",
    content: [{ type: "text", text: "failed" }], isError: false, timestamp: Date.now(),
    details: { runId: f.run.runId, status: "failed", handoff: false } });
  await f.service.restoreAsyncNotifications(f.ctx);
  expect(f.sendMessage).not.toHaveBeenCalled();
});

it("requires an exact run receipt and allows fresh-owner recovery before acknowledgment", async () => {
  const f = await fixture();
  f.manager.appendCustomEntry("workflow-await-received", { runId: "other" });
  f.set({ idle: false });
  await f.service.restoreAsyncNotifications(f.ctx);
  f.service.detachContext();
  f.set({ idle: true });
  (f.ctx as any).sessionManager = SessionManager.open(f.manager.getSessionFile()!);
  await f.service.restoreAsyncNotifications(f.ctx);
  expect(f.sendMessage).toHaveBeenCalledOnce();
});
