import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WorkflowRunDatabase, workflowHostProjectId } from "../src/persistence/run-database.js";
import { WorkflowRunCatalog } from "../src/persistence/run-catalog.js";
import { readWorkflowRunProjectRoot, WORKFLOW_RUN_PROJECT_FILE, workflowRunProjectSource } from "../src/persistence/run-project-root.js";
import { WorkflowScheduleInboxService } from "../src/inbox/service.js";
import { createWorkflowExtension } from "../src/extension.js";
import { WorkflowNamedService } from "../src/runtime/named-workflow-service.js";
import { WorkflowExecutableRuntime } from "../src/runtime/executable-runtime.js";
import { WorkflowProductionAskExecutor } from "../src/runtime/production-effects.js";
import { WorkflowControlAuthorityRegistry } from "../src/runtime/control-authority.js";
import { WorkflowLaunchAuthority } from "../src/runtime/launch-authority.js";
import { WorkflowArtifactStore } from "../src/artifacts/store.js";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import { createWorkflowScheduleChallenge } from "../src/schedules/contracts.js";
import { WorkflowScheduleDeploymentManager, type WorkflowScheduleUnitController } from "../src/schedules/deployment.js";
import { removeScheduleStorage } from "../src/schedules/remove-storage.js";
import { AT, HASH, SCHEDULE_ID, scheduleFixture } from "./fixtures/schedule-review.js";

const roots: string[] = [], databases: WorkflowRunDatabase[] = [];
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const db of databases.splice(0)) db.close();
  for (const root of roots.splice(0)) await removeScheduleStorage(root);
});
const ASK = `import { schema as s, workflow } from "pi/workflows";
export default workflow({ description: "Scheduled question fixture", input: s.object({}), output: s.object({}),
  async run(flow, _input) { await flow.ask({ prompt: "Continue?", response: s.object({ yes: s.boolean() }) }); return {}; } });`;

async function fixture(waiting = false) {
  const f = await scheduleFixture(false, waiting ? ASK : undefined);
  roots.push(f.root);
  vi.stubEnv("PI_CODING_AGENT_DIR", f.agentDir);
  const project = path.join(f.project, "nested"), sibling = path.join(f.project, "sibling");
  await fs.promises.mkdir(project); await fs.promises.mkdir(sibling);
  await fs.promises.mkdir(path.join(project, ".pi"));
  const runId = `flow_${"3".repeat(32)}`, runDirectory = path.join(f.agentDir, "workflow/runs", runId);
  await fs.promises.mkdir(path.join(runDirectory, "context"), { recursive: true });
  const liveAuthority = { format: "pi-workflow-btrfs-physical-authority" as const,
    filesystemUuid: "11111111-1111-1111-1111-111111111111", metadataUuid: "22222222-2222-2222-2222-222222222222",
    subvolumeUuid: "33333333-3333-3333-3333-333333333333", parentUuid: "00000000-0000-0000-0000-000000000000",
    receivedUuid: "00000000-0000-0000-0000-000000000000", readOnly: false };
  const objectId = `obj_${"4".repeat(32)}`;
  // Synthetic physical authority, real invocation/database/control. This is
  // project-scoping evidence, not a scheduled privileged launch.
  const db = WorkflowRunDatabase.create(path.join(runDirectory, "run.sqlite"), {
    runId, snapshot: f.template.invocation, projectBinding: {
      runId, projectId: workflowHostProjectId({ canonicalRoot: f.project, liveAuthority }),
      canonicalRoot: f.project, cwdRelative: "nested", liveAuthority,
      storageFilesystemUuid: liveAuthority.filesystemUuid, storageMetadataUuid: liveAuthority.metadataUuid,
      bootstrapFormat: "pi-workflow-ancestor-source", launchActionId: `subvol_action_${"5".repeat(32)}`,
      launchObjectId: objectId, admittedAt: AT,
    },
    origin: { kind: "schedule", authority: "schedule", scheduleId: SCHEDULE_ID,
      scheduleDefinitionHash: f.definition.definitionHash, occurrenceId: `occurrence_${"2".repeat(32)}`, triggeredAt: AT },
    routeSnapshotHash: f.template.routeSnapshotHash, staticResourcesHash: f.template.staticResources.hash,
    contextIdentityHash: f.template.contextIdentityHash, safety: f.definition.safety, createdAt: AT,
  });
  databases.push(db);
  const contextFile = path.join(runDirectory, WORKFLOW_RUN_PROJECT_FILE);
  await fs.promises.writeFile(contextFile, workflowRunProjectSource(project));
  const catalog = new WorkflowRunCatalog(path.dirname(runDirectory));
  const inbox = new WorkflowScheduleInboxService({ root: path.join(f.agentDir, "workflow/inbox"), catalog, schedules: f.store });
  const authority = new WorkflowControlAuthorityRegistry(runId);
  const runtime = () => new WorkflowExecutableRuntime({
    workflow: parseWorkflow(f.template.invocation.source), invocation: f.template.invocation,
    database: db, authority, artifacts: new WorkflowArtifactStore(runDirectory, db), resources: f.template.staticResources,
    launchAuthority: new WorkflowLaunchAuthority(db, authority, { objectId, authorityHash: HASH }),
    ask: new WorkflowProductionAskExecutor(db, () => new Date(AT)),
    now: () => new Date(AT),
  }).run();
  return { ...f, ancestor: f.project, project, sibling, runId, runDirectory, db, inbox, runtime, contextFile };
}

describe("human-project attention scope", () => {
  it.each(["completed", "failed", "waiting"] as const)("keeps %s attention in the nested project after schedule deletion", async status => {
    const f = await fixture(status === "waiting");
    if (status === "failed") f.db.transitionRun(f.db.readRun().revision, { status: "failed", reason: { summary: "fixture failure" }, at: AT });
    else expect(await f.runtime()).toMatchObject({ status });
    expect(await readWorkflowRunProjectRoot(f.runDirectory)).toBe(f.project);
    const stored = await f.store.inspect(SCHEDULE_ID);
    const challenge = createWorkflowScheduleChallenge({ action: "delete", scheduleId: SCHEDULE_ID,
      definitionHash: stored.definition.definitionHash, stateRevision: stored.state.revision,
      stateStatus: stored.state.status, launchedRuns: stored.state.launchedRuns });
    const units = { scheduleRoot: f.store.root, remove: async () => {} } as unknown as WorkflowScheduleUnitController;
    await new WorkflowScheduleDeploymentManager({ store: f.store, units }).deleteSchedule(challenge);
    expect(await f.inbox.reconcile(f.project)).toMatchObject({ created: 1, failures: [] });
    expect(await f.inbox.reconcile()).toMatchObject({ created: 0, failures: [] });
    expect(await f.inbox.counts(f.project)).toMatchObject({ unread: 1 });
    expect(await f.inbox.counts(f.ancestor)).toMatchObject({ unread: 0 });
    expect(await f.inbox.counts(f.sibling)).toMatchObject({ unread: 0 });
    const items = await f.inbox.list(f.project);
    expect(items[0]).toMatchObject({ runId: f.runId, projectRoot: f.project,
      kind: status === "waiting" ? "run-waiting-ask" : `run-${status}` });
    await f.inbox.clear(f.project, "all");
    await f.inbox.reconcile();
    expect(await f.inbox.counts(f.project)).toMatchObject({ unread: 0 });
  });

  it.each(["missing", "sibling", "outside-root", "relative", "noncanonical", "extra-field"] as const)(
    "refuses %s ancestor context rather than misrouting attention", async change => {
      const f = await fixture();
      f.db.transitionRun(f.db.readRun().revision, { status: "failed", at: AT });
      if (change === "missing") await fs.promises.unlink(f.contextFile);
      else {
        await fs.promises.writeFile(f.contextFile, {
          sibling: workflowRunProjectSource(f.sibling),
          "outside-root": workflowRunProjectSource(f.root),
          relative: workflowRunProjectSource("nested"),
          noncanonical: `{ "projectRoot": ${JSON.stringify(f.project)} }\n`,
          "extra-field": `${JSON.stringify({ projectRoot: f.project, createdAt: AT })}\n`,
        }[change]);
      }
      expect(await f.inbox.reconcile()).toMatchObject({ created: 0, failures: [{ source: f.runId }] });
      expect(await f.inbox.counts(f.ancestor)).toMatchObject({ unread: 0 });
      expect(await f.inbox.counts(f.project)).toMatchObject({ unread: 0 });
    },
  );
});

it("the open-session poll reconciles durable transitions without a coordinator inbox producer", async () => {
  const f = await fixture();
  vi.spyOn(WorkflowNamedService.prototype, "restoreAsyncNotifications").mockResolvedValue();
  const hooks = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const pi = {
    on: (name: string, hook: any) => hooks.set(name, [...(hooks.get(name) ?? []), hook]),
    registerTool: vi.fn(), registerCommand: vi.fn(), registerShortcut: vi.fn(),
    registerMessageRenderer: vi.fn(), registerEntryRenderer: vi.fn(),
    getThinkingLevel: () => "off", getActiveTools: () => ["workflow", "workflow_draft"],
  } as unknown as ExtensionAPI;
  const notify = vi.fn(), setStatus = vi.fn();
  const ctx = { cwd: f.project, mode: "tui", hasUI: true, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => "session" }, ui: { notify, setStatus } } as unknown as ExtensionContext;
  // Real I/O continues; only the poll clock is controlled.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  await createWorkflowExtension(pi, ctx);
  f.db.transitionRun(f.db.readRun().revision, { status: "failed", reason: { summary: "late scheduled failure" }, at: AT });
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(async () => expect(await f.inbox.counts(f.project)).toMatchObject({ unread: 1 }), { timeout: 3000 });
  await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("1 unread"), "warning"));
  await f.inbox.clear(f.project, "all");
  await vi.advanceTimersByTimeAsync(4000);
  await vi.waitFor(() => expect(setStatus).toHaveBeenLastCalledWith("workflow-schedule-inbox", undefined));
  expect(await f.inbox.counts(f.project)).toMatchObject({ unread: 0 });
  for (const hook of hooks.get("session_shutdown") ?? []) await hook({}, ctx);
});
