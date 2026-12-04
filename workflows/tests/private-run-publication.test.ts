import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WorkflowRunCatalog, workflowRunPaths } from "../src/persistence/run-catalog.js";
import { WorkflowRunDatabaseReader } from "../src/persistence/run-database.js";
import { writeWorkflowInvocationSnapshot, type WorkflowInvocationSnapshot } from "../src/persistence/workflow-invocation.js";
import type { WorkflowCoordinatorRuntime } from "../src/runtime/coordinator-service.js";
import { WorkflowNamedService } from "../src/runtime/named-workflow-service.js";
import {
  beginPrivateRunPublication, readPrivateRunPublication, presentPrivateRun, PRIVATE_RUN_PUBLICATION_BYTES, resumePrivateRunPublication,
  PrivateRunPresentation,
} from "../src/runtime/private-run-publication.js";
import { stableHash } from "../src/utils/hashes.js";
import { privateInterruptedOutcome } from "../src/runtime/private-workspace.js";
import { WorkflowPrivilegedLaunchRejectedError } from "../src/runtime/coordinator-service.js";
import { stableJson } from "../src/utils/stable-json.js";
import { terminalRunFixture } from "./fixtures/terminal-run.js";
import { WorkflowConsoleReadModel } from "../src/ui/workflow-console-read-model.js";
import { workflowRunSignal } from "../src/ui/workflow-run-presentation.js";
import { renderWorkflowReceipt } from "../src/ui/workflow-receipt.js";
import { privateAgentLines } from "../src/ui/flow-inspector.js";
import { privateLiveProjection } from "../src/runtime/private-live-presentation.js";
import type { PrivateRunReport } from "../src/runtime/private-run-report.js";
import { WorkflowScheduleDatabase } from "../src/schedules/database.js";
import { WorkflowScheduleRunner } from "../src/schedules/runner.js";
import { inspectWorkflowScheduleGlobalAdmission } from "../src/schedules/admission.js";
import { removeScheduleStorage } from "../src/schedules/remove-storage.js";
import { WorkflowScheduleInboxService } from "../src/inbox/service.js";
import { AT as SCHEDULE_AT, SCHEDULE_ID, scheduleFixture } from "./fixtures/schedule-review.js";

// Ordinary tests model root metadata and service launch. Files, atomic
// publication, original SQLite, catalog and normal caller/presentation are real.
// These are not native permissions or semantic-engine acceptance tests.
vi.mock("../src/runtime/root-directory-custody.js", () => ({
  openRootDirectory: (target: string) => fs.promises.open(target, "r"),
}));
const roots: string[] = [];
const disposers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of disposers.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});

function modelPublicationCustody() {
  const identities = new Map<number, { uid: number; gid: number }>();
  const open = fs.promises.open.bind(fs.promises);
  vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
    const handle = await open(...args), stat = handle.stat.bind(handle);
    vi.spyOn(handle, "chown").mockImplementation(async (uid, gid) => {
      identities.set((await stat()).ino, { uid, gid });
    });
    vi.spyOn(handle, "stat").mockImplementation((async () => {
      const value = await stat();
      return Object.assign(value, identities.get(value.ino) ?? {});
    }) as typeof handle.stat);
    return handle;
  });
  vi.spyOn(process, "geteuid").mockReturnValue(0);
}

it("recovers terminal delivery with a fixed completion time and no execution authority", async () => {
  const f = await fixture();
  const admission = { runId: f.run.runId, runHash: stableHash(f.run) };
  const endedAt = new Date().toISOString();
  const outcome = { status: "completed" as const, result: false, terminalKey: "private-terminal" };
  await expect(resumePrivateRunPublication(f.bindingRoot, admission, outcome, endedAt)).rejects.toThrow("already held");
  await f.publication.close();
  await resumePrivateRunPublication(f.bindingRoot, admission, outcome, endedAt);
  const before = await fs.promises.readFile(`${f.bindingRoot}/${f.run.runId}.presentation/terminal.json`);
  await resumePrivateRunPublication(f.bindingRoot, admission, outcome, endedAt);
  expect(await fs.promises.readFile(`${f.bindingRoot}/${f.run.runId}.presentation/terminal.json`)).toEqual(before);
  await expect(resumePrivateRunPublication(f.bindingRoot, admission, { ...outcome, result: true }, endedAt)).rejects.toThrow();
  expect(await fs.promises.readFile(`${f.bindingRoot}/${f.run.runId}.presentation/terminal.json`)).toEqual(before);
});

it("leaves an interrupted run without a terminal so reconciliation publishes its one outcome", async () => {
  const f = await fixture(), admission = { runId: f.run.runId, runHash: stableHash(f.run) };
  await f.publication.close();
  expect((await f.read())?.terminal).toBeUndefined();
  const endedAt = new Date().toISOString();
  await resumePrivateRunPublication(f.bindingRoot, admission, privateInterruptedOutcome(), endedAt);
  const before = await fs.promises.readFile(`${f.bindingRoot}/${f.run.runId}.presentation/terminal.json`);
  await resumePrivateRunPublication(f.bindingRoot, admission, privateInterruptedOutcome(), endedAt);
  await expect(resumePrivateRunPublication(f.bindingRoot, admission,
    { status: "completed", result: false, terminalKey: "private-terminal" }, endedAt)).rejects.toThrow();
  expect(await fs.promises.readFile(`${f.bindingRoot}/${f.run.runId}.presentation/terminal.json`)).toEqual(before);
  expect((await f.service.catalog.read(f.run.runId)).run).toMatchObject({
    status: "failed", reason: { code: "interrupted-private-execution", retryable: false },
  });
});

async function fixture() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-result-"));
  roots.push(root);
  const project = path.join(root, "project"), bindingRoot = path.join(root, "bindings");
  await fs.promises.mkdir(project);
  await fs.promises.mkdir(bindingRoot);
  const inspect = vi.fn(async () => ({ activeState: "inactive" }));
  const catalog = new WorkflowRunCatalog(path.join(root, "runs"), { privateRuns: new PrivateRunPresentation({
    bindingRoot, active: async () => ["active", "activating"].includes((await inspect()).activeState),
  }) });
  const runId = `flow_${"a".repeat(32)}`, paths = workflowRunPaths(catalog.root, runId);
  const seed = path.join(root, "seed");
  await fs.promises.mkdir(seed);
  let snapshot!: WorkflowInvocationSnapshot;
  const uuid = "11111111-1111-1111-1111-111111111111";
  const database = terminalRunFixture({
    runDir: seed, projectRoot: project, runId, sourceObjectId: `obj_${"b".repeat(32)}`,
    status: "queued", readAgent: true, onSnapshot: value => { snapshot = value; },
    liveAuthority: {
      format: "pi-workflow-btrfs-physical-authority", filesystemUuid: uuid, metadataUuid: uuid,
      subvolumeUuid: uuid, parentUuid: "00000000-0000-0000-0000-000000000000",
      receivedUuid: "00000000-0000-0000-0000-000000000000", readOnly: false,
    },
  });
  const run = database.readRun();
  database.checkpointForHandoff();
  database.close();
  await writeWorkflowInvocationSnapshot(paths.root, snapshot);
  await fs.promises.rename(path.join(seed, "run.sqlite"), paths.database);
  const originalBytes = await fs.promises.readFile(paths.database);
  modelPublicationCustody();
  const publication = await beginPrivateRunPublication(bindingRoot, { runId, runHash: stableHash(run) });
  disposers.push(() => publication.close());
  const launch = vi.fn(async () => { throw new Error("Unexpected private relaunch"); });
  const stop = vi.fn(async (): Promise<"stop-requested" | "not-active"> => "not-active");
  const waitForInactive = vi.fn(async () => ({ activeState: "inactive" }));
  const entries: any[] = [{ id: "launch", type: "custom", customType: "workflow-launch" }];
  const sendMessage = vi.fn(message => entries.push({ id: "completion", type: "custom_message", ...message }));
  const service = new WorkflowNamedService({ getThinkingLevel: () => "off", sendMessage } as unknown as ExtensionAPI, {
    catalog, coordinator: { inspect, launch, stop, waitForInactive } as unknown as WorkflowCoordinatorRuntime,
  });
  disposers.push(() => service.detachContext());
  const ctx = {
    cwd: project, mode: "tui", isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "terminal-accounting-fixture", getEntries: () => entries, getBranch: () => entries },
  } as unknown as ExtensionContext;
  const entry = { runId, paths, run };
  // Exercise public invoke(), await, watch, list and open. Admission/launch are
  // modeled here; the lab suite separately supplies the real private lifecycle.
  vi.spyOn(service, "refreshDefinitions").mockResolvedValue();
  vi.spyOn(service.registry, "resolve").mockReturnValue({ id: run.workflow.id } as never);
  vi.spyOn(service as any, "launch").mockResolvedValue({
    entry, run, binding: { mode: "async", sessionId: "terminal-accounting-fixture", projectRoot: project, branchAnchor: "launch" },
  });
  const invoke = (mode: "await" | "async" = "await") =>
    service.invoke({ name: run.workflow.id, args: {}, mode }, "user", ctx);
  return { root, run, paths, bindingRoot, publication, inspect, launch, stop, waitForInactive, service, sendMessage, ctx, invoke,
    async read() { return await readPrivateRunPublication(bindingRoot, run); },
    async unchanged() {
      expect(await fs.promises.readFile(paths.database)).toEqual(originalBytes);
      const reader = WorkflowRunDatabaseReader.open(paths.database);
      try {
        expect(reader.readRun()).toEqual(run);
        expect(reader.listOperations()).toEqual([]);
        expect(reader.listPhysicalWorkspaceCheckpoints()).toEqual([]);
      } finally { reader.close(); }
    },
  };
}

it.each([null, false, 0, "", { summary: "Audited: actual returned data" }])(
  "returns the exact published result %j without database writes or relaunch", async result => {
    const f = await fixture();
    await f.publication.finish({ status: "completed", result, terminalKey: "not-exported" });
    expect(await f.invoke()).toMatchObject({ status: "completed", result, handoff: false });
    expect(f.inspect).not.toHaveBeenCalled();
    expect(f.launch).not.toHaveBeenCalled();
    expect(await f.service.list(f.ctx)).toMatchObject([{ status: "completed" }]);
    expect(await f.service.open(f.run.runId, f.ctx)).toMatchObject({
      status: "completed", operations: [], privateExecution: { resultPreview: stableJson(result), details: "retained-privately" },
    });
    await expect(f.service.inspectPage(f.run.runId, "operations", {}, f.ctx)).rejects.toThrow("retained privately");
    await f.unchanged();
  },
);

it("waits for publication while active, then returns without restarting", async () => {
  const f = await fixture();
  f.inspect.mockResolvedValue({ activeState: "active" });
  const waiting = f.invoke();
  await vi.waitFor(() => expect(f.inspect).toHaveBeenCalled());
  await f.publication.finish({ status: "completed", result: { done: true }, terminalKey: "terminal" });
  expect(await waiting).toMatchObject({ status: "completed", result: { done: true } });
  expect(f.launch).not.toHaveBeenCalled();
  await f.unchanged();
});

it("defers a terminal poll between final linking and staging removal", async () => {
  const f = await fixture(), link = fs.promises.link.bind(fs.promises);
  let observed = false;
  vi.spyOn(fs.promises, "link").mockImplementation(async (source, target) => {
    await link(source, target);
    if (String(target).endsWith("/terminal.json")) {
      observed = true;
      expect((await f.read())?.terminal).toBeUndefined();
    }
  });
  await f.publication.finish({ status: "completed", result: false, terminalKey: "terminal" });
  expect(observed).toBe(true);
  expect((await f.read())?.terminal?.outcome).toEqual({ status: "completed", result: false });
  await f.unchanged();
});

it("rechecks link custody when staging disappears during a terminal poll", async () => {
  const f = await fixture(), link = fs.promises.link.bind(fs.promises), lstat = fs.promises.lstat.bind(fs.promises);
  let pending: fs.PathLike | undefined;
  vi.spyOn(fs.promises, "link").mockImplementation(async (source, target) => {
    await link(source, target);
    if (String(target).endsWith("/terminal.json")) {
      pending = source;
      expect((await f.read())?.terminal?.outcome).toEqual({ status: "completed", result: 0 });
    }
  });
  vi.spyOn(fs.promises, "lstat").mockImplementation((async target => {
    // Reader and writer hold different descriptions of the same directory.
    if (pending !== undefined && String(target).endsWith(`/${path.basename(String(pending))}`)) {
      await fs.promises.unlink(pending);
      pending = undefined;
    }
    return lstat(target);
  }) as typeof fs.promises.lstat);
  await f.publication.finish({ status: "completed", result: 0, terminalKey: "terminal" });
  expect((await f.read())?.terminal?.outcome).toEqual({ status: "completed", result: 0 });
  await f.unchanged();
});

it("rechecks publication across the service-exit race", async () => {
  const f = await fixture();
  f.inspect.mockImplementation(async () => {
    await f.publication.finish({ status: "completed", result: "raced", terminalKey: "terminal" });
    return { activeState: "inactive" };
  });
  expect(await f.invoke()).toMatchObject({ status: "completed", result: "raced" });
  expect(f.launch).not.toHaveBeenCalled();
});

it.each(["started-only", "missing"] as const)(
  "reports reconciliation rather than relaunch for %s", async mode => {
    const f = await fixture();
    if (mode === "missing") {
      // Admitted (root intake exists), but its presentation is gone.
      await fs.promises.mkdir(path.join(f.bindingRoot, `${f.run.runId}.workspace-intake`));
      await fs.promises.rename(
        path.join(f.bindingRoot, `${f.run.runId}.presentation`),
        path.join(f.bindingRoot, "withheld"),
      );
    }
    expect(await f.invoke()).toMatchObject({
      status: "waiting", handoff: true,
      summary: { reason: { code: "private-run-reconciliation-required", retryable: false } },
    });
    expect(f.launch).not.toHaveBeenCalled();
    await f.unchanged();
  },
);

it("delivers an async completion once and includes the result in model evidence", async () => {
  const f = await fixture();
  f.inspect.mockResolvedValue({ activeState: "active" });
  await f.invoke("async");
  await f.publication.finish({ status: "completed", result: { summary: "async result" }, terminalKey: "terminal" });
  await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledOnce(), { timeout: 2000 });
  expect(f.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
    details: expect.objectContaining({ status: "completed", result: { summary: "async result" } }),
  }), { deliverAs: "followUp", triggerTurn: true });
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(f.sendMessage).toHaveBeenCalledOnce();
  expect(f.launch).not.toHaveBeenCalled();
  await f.unchanged();
});

it("restores an interrupted await watcher and later delivers private completion", async () => {
  const f = await fixture();
  f.inspect.mockResolvedValue({ activeState: "active" });
  await f.service.restoreAsyncNotifications(f.ctx);
  await f.publication.finish({ status: "completed", result: "restored", terminalKey: "terminal" });
  await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledOnce(), { timeout: 2000 });
  expect(f.sendMessage.mock.calls[0]![0].details.result).toBe("restored");
  expect(f.launch).not.toHaveBeenCalled();
});

it("publishes semantic failure as data without fabricating completion", async () => {
  const f = await fixture();
  await f.publication.finish({ status: "failed", failure: { code: "agent-failed", summary: "Agent failed" } });
  expect(await f.invoke()).toMatchObject({ status: "failed", handoff: false });
  expect((await f.invoke()).result).toBeUndefined();
  await f.unchanged();
});

it("refuses replay, changed publication and repeated admission", async () => {
  const f = await fixture();
  await f.publication.finish({ status: "completed", result: {}, terminalKey: "terminal" });
  await expect(f.publication.finish({ status: "completed", result: "changed", terminalKey: "terminal" }))
    .rejects.toThrow("consumed");
  await expect(beginPrivateRunPublication(f.bindingRoot, { runId: f.run.runId, runHash: stableHash(f.run) }))
    .rejects.toThrow("already exists");
  await f.publication.wedged(WEDGE);
  expect(await f.read()).toMatchObject({ terminal: { outcome: { status: "completed" } } });
  expect((await f.read())?.wedged).toBeUndefined();
});

it("retains oversized unpublished output without returning success", async () => {
  const f = await fixture();
  await expect(f.publication.finish({
    status: "completed", result: "x".repeat(PRIVATE_RUN_PUBLICATION_BYTES), terminalKey: "terminal",
  })).rejects.toThrow("bound");
  expect((await f.read())?.terminal).toBeUndefined();
  expect((await f.invoke()).status).toBe("waiting");
});

it("does not expose partially written terminal staging", async () => {
  const f = await fixture();
  await fs.promises.writeFile(path.join(f.bindingRoot, `${f.run.runId}.presentation/.terminal.pending`), '{"outcome":');
  expect((await f.read())?.terminal).toBeUndefined();
  await expect(f.publication.finish({ status: "completed", result: {}, terminalKey: "terminal" }))
    .rejects.toMatchObject({ code: "EEXIST" });
  expect((await f.invoke()).status).toBe("waiting");
});

it.each(["foreign-run", "changed-admission", "wrong-start", "missing-start", "extra-field", "truncated", "symlink", "hardlink", "mode", "oversize"])(
  "refuses %s instead of falling back to queued state or relaunch", async kind => {
    const f = await fixture();
    await f.publication.finish({ status: "completed", result: "valid", terminalKey: "terminal" });
    const directory = path.join(f.bindingRoot, `${f.run.runId}.presentation`);
    const target = path.join(directory, kind === "foreign-run" || kind === "changed-admission" ? "start.json" : "terminal.json");
    await fs.promises.chmod(target, 0o640);
    const value = JSON.parse(await fs.promises.readFile(target, "utf8"));
    if (kind === "foreign-run") value.runId = `flow_${"b".repeat(32)}`;
    if (kind === "changed-admission") value.runHash = stableHash("foreign");
    if (kind === "wrong-start") value.startHash = stableHash("foreign");
    if (kind === "extra-field") value.accepted = true;
    await fs.promises.writeFile(target, kind === "truncated" ? "{"
      : kind === "oversize" ? "x".repeat(PRIVATE_RUN_PUBLICATION_BYTES + 1) : `${stableJson(value)}\n`);
    await fs.promises.chmod(target, kind === "mode" ? 0o640 : 0o440);
    if (kind === "symlink") {
      await fs.promises.rename(target, `${target}.original`);
      await fs.promises.symlink(`${target}.original`, target);
    }
    if (kind === "hardlink") await fs.promises.link(target, `${target}.alias`);
    if (kind === "missing-start") await fs.promises.rename(path.join(directory, "start.json"), path.join(directory, "withheld-start.json"));
    await expect(f.invoke()).rejects.toThrow();
    expect(f.launch).not.toHaveBeenCalled();
    expect(await f.service.list(f.ctx)).toMatchObject([{ status: "corrupt" }]);
    await f.unchanged();
  },
);

it("rejects a changed original record and keeps presented state detached", async () => {
  const f = await fixture();
  await f.publication.finish({ status: "completed", result: { summary: "original" }, terminalKey: "terminal" });
  await expect(readPrivateRunPublication(f.bindingRoot, { ...f.run, revision: f.run.revision + 1 }))
    .rejects.toThrow("admission");
  const publication = await f.read();
  const first = presentPrivateRun(f.run, publication, false);
  (first.result as any).summary = "changed";
  expect(presentPrivateRun(f.run, publication, false).result).toEqual({ summary: "original" });
  await f.unchanged();
});

it("updates console summaries and detail from publication despite an unchanged catalog database", async () => {
  const f = await fixture();
  f.inspect.mockResolvedValue({ activeState: "active" });
  const reader = new WorkflowConsoleReadModel({
    registry: { list: () => [], listInvalid: () => [] },
    catalog: f.service.catalog,
    presentation: { open: runId => f.service.open(runId, f.ctx) },
  });
  disposers.push(() => reader.close());
  const request = { projectRoot: f.ctx.cwd, projectTrusted: true };
  const before = await reader.read(request);
  expect(before.runs).toMatchObject([{ status: "running" }]);
  await f.publication.finish({ status: "completed", result: "console result", terminalKey: "terminal" });
  const after = await reader.read(request);
  expect(after.runs).toMatchObject([{ status: "completed" }]);
  expect(after.runs[0]!.databaseVersion).toBeGreaterThan(before.runs[0]!.databaseVersion);
  const detail = await reader.readRunDetail(request, f.run.runId);
  expect(detail.privateExecution?.resultPreview).toBe('"console result"');
  expect(renderWorkflowReceipt(detail, { width: 80, expanded: false, now: Date.now() }).join("\n")).toContain("console result");
  await f.unchanged();
});

it("bounds the UI preview while returning the complete authored result", async () => {
  const f = await fixture();
  const result = "x".repeat(100_000);
  await f.publication.finish({ status: "completed", result, terminalKey: "terminal" });
  expect((await f.invoke()).result).toBe(result);
  const detail = await f.service.open(f.run.runId, f.ctx);
  expect(detail.privateExecution!.resultPreview!.length).toBeLessThan(17_000);
  expect(Buffer.byteLength(JSON.stringify(detail))).toBeLessThan(256 * 1024);
});

it("requires root before creating public result storage", async () => {
  vi.spyOn(process, "geteuid").mockReturnValue(1000);
  await expect(beginPrivateRunPublication("/nonexistent", { runId: `flow_${"a".repeat(32)}`, runHash: stableHash({}) }))
    .rejects.toThrow("requires root");
});

const REPORT: PrivateRunReport = {
  agents: [{
    operationId: `operation_${"c".repeat(32)}`, path: "root/0000:agent", status: "completed", attempts: 1,
    model: "openai/offline-fixture",
    usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0,
      providerRequests: 2, cost: 0.0123, elapsedMs: 4000, complete: true },
  }],
  agentOmittedCount: 0,
  usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0,
    providerRequests: 2, cost: 0.0123, elapsedMs: 4000, complete: true },
  operationCounts: { completed: 1 },
};

it("publishes a validated per-agent report beside the terminal record", async () => {
  const f = await fixture();
  await expect(f.publication.report({ ...REPORT, agents: [{ ...REPORT.agents[0]!, operationId: "forged" }] }))
    .rejects.toThrow("report refused");
  await f.publication.report(REPORT);
  // Readers ignore the report until the run is terminal.
  expect((await f.read())?.report).toBeUndefined();
  await f.publication.finish({ status: "completed", result: "done", terminalKey: "terminal" });
  expect((await f.read())?.report).toEqual(REPORT);
  const detail = await f.service.open(f.run.runId, f.ctx);
  expect(detail.privateExecution?.report).toEqual(REPORT);
  expect(detail.operationCounts).toEqual({ completed: 1 });
  expect(privateAgentLines(REPORT)).toEqual([
    "root/0000:agent · completed · openai/offline-fixture · 1200 in · 300 out · $0.0123",
    "Total · 1200 in · 300 out · $0.0123",
  ]);
  expect(workflowRunSignal(detail).detail).toContain("1 agent · $0.012");
  expect(renderWorkflowReceipt(detail, { width: 80, expanded: false, now: Date.now() }).join("\n")).toContain("done");
  await f.unchanged();
});

it("omits a corrupt report without hiding the terminal outcome", async () => {
  const f = await fixture();
  await f.publication.finish({ status: "completed", result: "done", terminalKey: "terminal" });
  const target = path.join(f.bindingRoot, `${f.run.runId}.presentation/report.json`);
  await fs.promises.writeFile(target, `${stableJson({ agents: "forged" })}\n`, { mode: 0o440 });
  const publication = await f.read();
  expect(publication?.terminal?.outcome.status).toBe("completed");
  expect(publication?.report).toBeUndefined();
});

it("stops a private run through its owner and refuses controls it cannot honour", async () => {
  const f = await fixture();
  f.inspect.mockResolvedValue({ activeState: "active" });
  f.stop.mockImplementation(async () => {
    await f.publication.finish({ status: "stopped", failure: { code: "stop", summary: "Stopped by the primary session" } });
    f.inspect.mockResolvedValue({ activeState: "inactive" });
    return "stop-requested";
  });
  const summary = await f.service.stop(f.run.runId, f.ctx);
  expect(f.stop).toHaveBeenCalledWith(f.paths.root);
  expect(f.waitForInactive).toHaveBeenCalledOnce();
  expect(summary).toMatchObject({ status: "stopped", reason: { code: "stop" } });
  f.stop.mockResolvedValue("not-active");
  await expect(f.service.stop(f.run.runId, f.ctx)).rejects.toThrow("already stopped");
  for (const control of [
    () => f.service.pause(f.run.runId, f.ctx), () => f.service.resume(f.run.runId, f.ctx),
    () => f.service.stopEffect(f.run.runId, "operation", f.ctx),
    () => f.service.respond(f.run.runId, undefined, "challenge", null, f.ctx),
  ]) await expect(control()).rejects.toThrow("support only stop");
  await f.unchanged();
});

it("refuses to stop an interrupted private run instead of rewriting its admission", async () => {
  const f = await fixture();
  await expect(f.service.stop(f.run.runId, f.ctx)).rejects.toThrow("needs reconciliation: /flow reconcile");
  await f.unchanged();
});

const WEDGE = {
  format: "pi-workflow-private-wedge" as const, observedAt: "2026-01-01T00:00:00.000Z",
  group: "/sys/fs/cgroup/system.slice/unit/workers/lane", tasks: [{ pid: 4242, state: "D", wchan: "nfs_wait_bit_killable" }],
};

it("refuses a malformed wedge record", async () => {
  const f = await fixture();
  await expect(f.publication.wedged({ ...WEDGE, tasks: [{ pid: 1, state: "D", wchan: "a b" }] })).rejects.toThrow("wedge");
  expect((await f.read())?.wedged).toBeUndefined();
});

it("explains a wedged worker group while live and after the owner is gone, until a terminal", async () => {
  // The first wedge wins; the record is a no-replace diagnosis.
  const f2 = await fixture();
  await f2.publication.wedged(WEDGE);
  await f2.publication.wedged({ ...WEDGE, tasks: [] });
  f2.inspect.mockResolvedValue({ activeState: "active" });
  expect((await f2.service.catalog.read(f2.run.runId)).run).toMatchObject({
    status: "running", reason: { code: "private-run-wedged", tasks: WEDGE.tasks },
  });
  expect((await f2.service.open(f2.run.runId, f2.ctx)).attention).toMatchObject([{ code: "private-run-wedged" }]);
  expect((await f2.service.open(f2.run.runId, f2.ctx)).attention[0]!.summary).toContain("4242 D nfs_wait_bit_killable");
  f2.inspect.mockResolvedValue({ activeState: "inactive" });
  const dead = (await f2.service.catalog.read(f2.run.runId)).run!;
  expect(dead).toMatchObject({ status: "waiting", reason: { code: "private-run-wedged" } });
  expect(String(dead.reason!.summary)).toContain(`/flow reconcile ${f2.run.runId}`);
  expect(String(dead.reason!.summary)).not.toContain("/flow stop");
  await f2.publication.finish(privateInterruptedOutcome());
  expect((await f2.service.catalog.read(f2.run.runId)).run).toMatchObject({
    status: "failed", reason: { code: "interrupted-private-execution" },
  });
  await f2.unchanged();
});

it("reconciles only a private run without a live owner and reports what it concluded", async () => {
  const f = await fixture();
  const reconcile = vi.fn(async (): Promise<"reconcile-started" | "already-active" | "already-terminal"> => {
    await f.publication.finish(privateInterruptedOutcome());
    return "reconcile-started";
  });
  (f.service as any).controls.coordinator.reconcile = reconcile;
  expect(await f.service.reconcile(f.run.runId, f.ctx)).toMatchObject({
    status: "failed", reason: { code: "interrupted-private-execution" },
  });
  expect(reconcile).toHaveBeenCalledWith(f.paths.root);
  expect(f.waitForInactive).toHaveBeenCalledOnce();
  reconcile.mockResolvedValue("already-terminal");
  expect(await f.service.reconcile(f.run.runId, f.ctx)).toMatchObject({ status: "failed" });
  expect(f.waitForInactive).toHaveBeenCalledOnce();
  reconcile.mockResolvedValue("already-active");
  await expect(f.service.reconcile(f.run.runId, f.ctx)).rejects.toThrow("stop it with /flow stop");
  expect(f.launch).not.toHaveBeenCalled();
  await f.unchanged();
});

it("says when reconciliation could not conclude a run, or when there was nothing to conclude", async () => {
  const g = await fixture();
  (g.service as any).controls.coordinator.reconcile = vi.fn(async () => "reconcile-started");
  await expect(g.service.reconcile(g.run.runId, g.ctx)).rejects.toThrow("did not conclude");
  (g.service as any).controls.coordinator.reconcile = vi.fn(async () => {
    throw new WorkflowPrivilegedLaunchRejectedError(g.run.runId, "run-not-admitted");
  });
  await expect(g.service.reconcile(g.run.runId, g.ctx)).rejects.toThrow("never admitted");
});

it("gives schedules, global admission and the inbox the published status of a queued private run", async () => {
  const s = await scheduleFixture(true);
  disposers.push(() => removeScheduleStorage(s.root));
  const stored = await s.store.inspect(SCHEDULE_ID);
  const occurrenceId = `occurrence_${"2".repeat(32)}` as const, runId = `flow_${"3".repeat(32)}`;
  const schedule = WorkflowScheduleDatabase.open(stored.paths.database);
  try {
    const reserved = schedule.createOccurrence({ expectedRevision: 1, occurrenceId, runId, definition: s.definition,
      trigger: { kind: "manual", triggeredAt: SCHEDULE_AT }, at: SCHEDULE_AT });
    schedule.finishOccurrence({ expectedStateRevision: reserved.state.revision, expectedOccurrenceRevision: 1,
      occurrenceId, status: "launched", runId, at: SCHEDULE_AT });
  } finally { schedule.close(); }
  const bindingRoot = path.join(s.root, "bindings");
  await fs.promises.mkdir(bindingRoot);
  const catalog = new WorkflowRunCatalog(path.join(s.agentDir, "workflow/runs"), {
    privateRuns: new PrivateRunPresentation({ bindingRoot, active: async () => false }),
  });
  const paths = workflowRunPaths(catalog.root, runId);
  await fs.promises.mkdir(paths.root, { recursive: true });
  const uuid = "11111111-1111-1111-1111-111111111111";
  const database = terminalRunFixture({
    runDir: paths.root, projectRoot: s.project, runId, sourceObjectId: `obj_${"b".repeat(32)}`,
    status: "queued", readAgent: true, bootstrapFormat: "pi-workflow-btrfs-project",
    origin: { kind: "schedule", authority: "schedule", scheduleId: SCHEDULE_ID,
      scheduleDefinitionHash: s.definition.definitionHash, occurrenceId, triggeredAt: SCHEDULE_AT },
    liveAuthority: {
      format: "pi-workflow-btrfs-physical-authority", filesystemUuid: uuid, metadataUuid: uuid,
      subvolumeUuid: uuid, parentUuid: "00000000-0000-0000-0000-000000000000",
      receivedUuid: "00000000-0000-0000-0000-000000000000", readOnly: false,
    },
  });
  const run = database.readRun();
  database.checkpointForHandoff();
  database.close();
  const originalBytes = await fs.promises.readFile(paths.database);
  modelPublicationCustody();
  const publication = await beginPrivateRunPublication(bindingRoot, { runId, runHash: stableHash(run) });
  disposers.push(() => publication.close());
  // Root identity models the publisher only; schedule storage runs as the user.
  vi.mocked(process.geteuid!).mockRestore();
  const launch = vi.fn(async () => { throw new Error("Unexpected private relaunch"); });
  const runner = new WorkflowScheduleRunner({ store: s.store, catalog, inbox: false,
    coordinator: { launch, inspect: vi.fn() }, now: () => new Date(SCHEDULE_AT) });
  const inbox = new WorkflowScheduleInboxService({ root: path.join(s.root, "inbox"), catalog, schedules: s.store });
  const admission = () => inspectWorkflowScheduleGlobalAdmission({ store: s.store, catalog, limit: 4 });
  const completions = async () => (await inbox.list(s.project, { includeSeen: true }))
    .filter(item => item.kind === "run-completed" && item.runId === runId);

  // Started, then interrupted: nonterminal and dormant, never relaunched.
  expect(await runner.recover(SCHEDULE_ID, { validate: vi.fn() })).toMatchObject({
    recovery: "nonterminal-dormant", run: { status: "waiting" },
  });
  expect(await admission()).toMatchObject({ nonterminalRuns: 1 });
  expect(await completions()).toEqual([]);

  await publication.finish({ status: "completed", result: { summary: "done" }, terminalKey: "terminal" });
  expect(await runner.recover(SCHEDULE_ID, { validate: vi.fn() })).toMatchObject({ recovery: "idle" });
  expect(await admission()).toMatchObject({ nonterminalRuns: 0 });
  expect(await completions()).toHaveLength(1);
  expect((await catalog.read(runId)).run).toMatchObject({ status: "completed", result: { summary: "done" } });
  expect(launch).not.toHaveBeenCalled();
  expect(await fs.promises.readFile(paths.database)).toEqual(originalBytes);
}, 20_000);

it("keeps a never-admitted private run queued so it can still be launched", async () => {
  const f = await fixture();
  await f.publication.close();
  await fs.promises.rm(path.join(f.bindingRoot, `${f.run.runId}.presentation`), { recursive: true });
  expect((await f.service.catalog.read(f.run.runId)).run).toEqual(f.run);
  await fs.promises.mkdir(path.join(f.bindingRoot, `${f.run.runId}.workspace-intake`));
  expect((await f.service.catalog.read(f.run.runId)).run).toMatchObject({
    status: "waiting", reason: { code: "private-run-reconciliation-required" },
  });
});

it("shows a sanitized live projection while running and keeps the final one after the terminal", async () => {
  const f = await fixture();
  const at = new Date().toISOString();
  const { privateExecution: _hidden, ...queued } = await f.service.open(f.run.runId, f.ctx);
  const live = privateLiveProjection({
    ...queued,
    operations: [{
      operationId: "operation_live", scopeId: "scope_root", scopePath: "root", scopeKind: "root", depth: 0, cursor: 0,
      ordinal: 0, path: "run/000000", kind: "agent", status: "running", sourceSite: "site", title: "Survey",
      outputArtifacts: [{ digest: `sha256:${"c".repeat(64)}`, kind: "output", mediaType: "application/json", bytes: 2, createdAt: at }],
      checkpoint: { checkpointId: "c", objectId: `obj_${"d".repeat(32)}`, stateHash: "s", checkpointHash: "h", changedPathCount: 1 },
      replay: { sourceRunId: "r", sourceOperationId: "o", sourceScopePath: "root", sourceCursor: 0 },
      createdAt: at, updatedAt: at,
    }],
    observability: { ...queued.observability, attempts: [{
      attemptId: "attempt_live", operationId: "operation_live", number: 1, effect: "agent", executionId: "execution",
      status: "running", usage: {}, resources: { slot: 1 }, createdAt: at, updatedAt: at,
      agent: { phase: "tool", agentSessionId: "session", lastEventType: "tool_start", progress: {} as never,
        recentActivity: [], activityOmittedCount: 0, updatedAt: at },
    }] },
  });
  expect(live.operations[0]).not.toHaveProperty("checkpoint");
  expect(live.operations[0]).not.toHaveProperty("replay");
  expect(live.operations[0]!.outputArtifacts).toEqual([]);
  expect(live.observability.attempts[0]).not.toHaveProperty("executionId");
  expect(live.observability.attempts[0]).not.toHaveProperty("resources");
  expect(live.observability.attempts[0]!.agent).not.toHaveProperty("agentSessionId");

  f.inspect.mockResolvedValue({ activeState: "active" });
  await f.publication.live(live);
  await f.publication.live({ ...live, revision: live.revision + 1 });
  await expect(f.publication.live({ ...live, runId: `flow_${"f".repeat(32)}` })).rejects.toThrow("malformed");
  expect(await f.service.open(f.run.runId, f.ctx)).toMatchObject({
    status: "running", operations: [{ title: "Survey" }], privateExecution: { details: "published" },
  });

  await f.publication.finish({ status: "completed", result: "done", terminalKey: "terminal" });
  await f.publication.live({ ...live, revision: 99 });
  expect((await f.read())?.live?.revision).toBe(live.revision + 1);
  expect(await f.service.open(f.run.runId, f.ctx)).toMatchObject({
    status: "completed", operations: [{ title: "Survey" }], privateExecution: { details: "published", resultPreview: "\"done\"" },
  });
  await f.unchanged();
});
