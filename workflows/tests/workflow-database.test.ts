import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync as NativeDatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import { createWorkflowInvocationSnapshot } from "../src/persistence/workflow-invocation.js";
import {
  WORKFLOW_ROOT_SCOPE_SEED,
  WorkflowRunDatabase,
  WorkflowRunDatabaseCorruptionError,
  WorkflowRunDatabaseReader,
  WorkflowRunDatabaseRevisionConflictError,
  workflowHostProjectId,
  workflowProjectBindingHash,
  workflowSubvolumeObjectBindingHash,
} from "../src/persistence/run-database.js";
import {
  publishWorkflowTestObject,
  publishWorkflowTestPreApply,
  workflowTestProjectBinding,
  workflowTestWorkspacePlan,
} from "./workflow-btrfs-fixture.js";
import { WorkflowAgentTelemetrySink } from "../src/agents/telemetry.js";
import {
  workflowDefinitionHash,
  type WorkflowDefinitionRef,
} from "../src/registry/structured-workflows.js";
import { defaultWorkflowRegistryPolicy } from "../src/registry/workflow-policy.js";
import { sha256, stableHash } from "../src/utils/hashes.js";
import type { MeasurementProfileSnapshot } from "../src/measurements/profiles.js";
import type { JsonValue } from "../src/types.js";
import {
  workflowFreshCallKey,
  workflowLaneSeed,
  workflowOperationIdentity,
  workflowStructuralJoinKey,
} from "../src/runtime/causal-identity.js";
import type {
  WorkflowOperationRecord,
  WorkflowScopeCallRecord,
  WorkflowScopeKind,
  WorkflowStructuralJoinLaneRecord,
} from "../src/persistence/run-database-types.js";
import { readWorkflowRunProjection } from "../src/projection/run-projection.js";

const roots: string[] = [];
const open = new Set<{ close(): void }>();
const API = path.resolve("workflow-api.d.ts");
const NOW = "2026-06-01T12:00:00.000Z";

const SIMPLE_SOURCE = `
import { schema as s, workflow } from "pi/workflows";

export default workflow({
  description: "Echo one value.",
  input: s.object({ value: s.string({ minLength: 1, maxLength: 100 }) }),
  output: s.object({ value: s.string() }),
  async run(_flow, args) { return { value: args.value }; },
});
`;

const SIMPLE_PARSED = parseWorkflow(SIMPLE_SOURCE, {
  fileName: "/virtual/simple.flow.ts",
  apiPath: API,
});

const OPTIMIZE_SOURCE = fs.readFileSync(
  path.resolve("tests/conformance/typecheck/corpus/optimize.flow.ts"),
  "utf8",
);
const OPTIMIZE_PARSED = parseWorkflow(OPTIMIZE_SOURCE, {
  fileName: "/virtual/optimize.flow.ts",
  apiPath: API,
});

afterEach(() => {
  for (const database of open) database.close();
  open.clear();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("workflow run database", () => {
  it("creates and reopens one immutable-identity WAL run", () => {
    const fixture = createDatabase();
    expect(fixture.database.configuration()).toEqual({
      journalMode: "wal",
      foreignKeys: true,
      synchronous: 2,
      busyTimeoutMs: 5_000,
    });
    expect(fixture.database.readRun()).toMatchObject({
      runId: "flow_test_test",
      revision: 1,
      workflow: {
        id: "user:simple",
        name: "simple",
        snapshotHash: fixture.snapshot.snapshotHash,
      },
      launch: { authority: "user", exposure: "human", projectTrusted: false },
      origin: {
        kind: "interactive",
        authority: "user",
        mode: "await",
        sessionId: "database-test",
        projectRoot: fixture.root,
      },
      status: "queued",
      rootScopeId: expect.stringMatching(/^scope_[a-f0-9]{32}$/),
    });
    const root = fixture.database.readScope(fixture.database.readRun().rootScopeId)!;
    expect(root).toMatchObject({
      path: "run",
      kind: "root",
      siblingOrdinal: 0,
      seedKey: WORKFLOW_ROOT_SCOPE_SEED,
      status: "active",
    });
    expect(fixture.database.listInvocationResources()).toEqual([]);
    expect(fixture.database.listEvents()).toEqual([expect.objectContaining({
      sequence: 1,
      revision: 1,
      type: "run-created",
      scopeId: root.scopeId,
      payload: expect.objectContaining({
        origin: {
          kind: "interactive",
          authority: "user",
          mode: "await",
          sessionId: "database-test",
          projectRoot: fixture.root,
        },
      }),
    })]);
    fixture.database.validateIntegrity();

    fixture.database.close();
    open.delete(fixture.database);
    fs.chmodSync(fixture.databasePath, 0o400);
    const reader = track(WorkflowRunDatabaseReader.open(fixture.databasePath));
    expect(reader.readRun().workflow.snapshotHash).toBe(fixture.snapshot.snapshotHash);
    reader.validateIntegrity();
  });

  it("serializes revisions across independent WAL connections", () => {
    const fixture = createDatabase();
    const contender = track(WorkflowRunDatabase.open(fixture.databasePath));
    const running = fixture.database.transitionRun(1, { status: "running", at: later(1) });
    expect(running).toMatchObject({ revision: 2, status: "running", startedAt: later(1) });
    expect(() => contender.transitionRun(1, { status: "paused", at: later(2) }))
      .toThrow(WorkflowRunDatabaseRevisionConflictError);
    expect(contender.readRun()).toMatchObject({ revision: 2, status: "running" });
  });

  it("commits Btrfs snapshot intents and exact object receipts outside semantic revisions", () => {
    const sourceAuthority = btrfsAuthority("11111111-1111-1111-1111-111111111111", false);
    const fixture = createDatabase({
      project: {
        liveAuthority: sourceAuthority,
        launchActionId:
          "subvol_action_11111111111111111111111111111111",
        launchObjectId: "obj_11111111111111111111111111111111",
      },
    });
    const intent = {
      actionId: "subvol_action_11111111111111111111111111111111",
      runId: fixture.database.readRun().runId,
      objectId: "obj_11111111111111111111111111111111",
      sourceAuthority,
      targetRole: "launch" as const,
      targetLifecycle: "retained" as const,
      targetName: "obj_11111111111111111111111111111111",
      requestedReadOnly: true,
      ownerKind: "launch" as const,
      ownerId: fixture.database.readRun().runId,
      intentAt: later(1),
    };
    const project = registerBtrfsProject(
      fixture.database,
      fixture.root,
      sourceAuthority,
      intent.actionId,
      intent.objectId,
    );
    expect(project.bindingHash).toBe(workflowProjectBindingHash({
      runId: project.runId,
      projectId: project.projectId,
      canonicalRoot: project.canonicalRoot,
      cwdRelative: project.cwdRelative,
      liveAuthorityHash: project.liveAuthorityHash,
      storageFilesystemUuid: project.storageFilesystemUuid,
      storageMetadataUuid: project.storageMetadataUuid,
      bootstrapFormat: project.bootstrapFormat,
      launchActionId: project.launchActionId,
      launchObjectId: project.launchObjectId,
    }));
    expect(registerBtrfsProject(
      fixture.database,
      fixture.root,
      sourceAuthority,
      intent.actionId,
      intent.objectId,
    )).toEqual(project);
    expect(() => fixture.database.registerProjectBinding({
      runId: project.runId,
      projectId: project.projectId,
      canonicalRoot: project.canonicalRoot,
      cwdRelative: "src",
      liveAuthority: sourceAuthority,
      storageFilesystemUuid: project.storageFilesystemUuid,
      storageMetadataUuid: project.storageMetadataUuid,
      bootstrapFormat: project.bootstrapFormat,
      launchActionId: project.launchActionId,
      launchObjectId: project.launchObjectId,
      admittedAt: later(1),
    })).toThrow(/changed identity/iu);

    expect(fixture.database.beginSubvolumeSnapshotAction(intent)).toMatchObject({
      kind: "snapshot",
      state: "pending",
      sourceAuthorityHash: stableHash(sourceAuthority),
    });
    expect(fixture.database.readRun().revision).toBe(1);
    expect(fixture.database.beginSubvolumeSnapshotAction({
      ...intent,
      intentAt: later(2),
    }).intentAt).toBe(later(1));

    const inspection = btrfsInspection({
      subvolumeUuid: "22222222-2222-2222-2222-222222222222",
      parentUuid: sourceAuthority.subvolumeUuid,
      readOnly: true,
    });
    const object = fixture.database.commitSubvolumeSnapshotAction({
      actionId: intent.actionId,
      inspection,
      snapshotIoctlErrno: 0,
      committedAt: later(3),
    });
    expect(object).toMatchObject({
      objectId: intent.objectId,
      role: "launch",
      lifecycle: "retained",
      authority: {
        subvolumeUuid: inspection.subvolumeUuid,
        parentUuid: sourceAuthority.subvolumeUuid,
        readOnly: true,
      },
      inspection,
    });
    expect(object.bindingHash).toBe(workflowSubvolumeObjectBindingHash({
      runId: intent.runId,
      objectId: intent.objectId,
      role: intent.targetRole,
      creationActionId: intent.actionId,
      authorityHash: object.authorityHash,
      storageName: intent.targetName,
    }));
    expect(fixture.database.readSubvolumeAction(intent.actionId)).toMatchObject({
      state: "committed",
      syscallErrno: 0,
      committedAt: later(3),
    });
    expect(fixture.database.listPendingSubvolumeActions()).toEqual([]);
    expect(fixture.database.readRun().revision).toBe(1);

    expect(fixture.database.commitSubvolumeSnapshotAction({
      actionId: intent.actionId,
      inspection,
      snapshotIoctlErrno: 17,
      committedAt: later(4),
    })).toEqual(object);
    expect(() => fixture.database.beginSubvolumeSnapshotAction({
      ...intent,
      actionId: "subvol_action_22222222222222222222222222222222",
    })).toThrow(/changed identity|project binding|rejected state/iu);
    fixture.database.validateIntegrity();
  });

  it("quarantines pending Btrfs actions without publishing object authority", () => {
    const fixture = createDatabase();
    const intent = {
      actionId: "subvol_action_33333333333333333333333333333333",
      runId: fixture.database.readRun().runId,
      objectId: "obj_33333333333333333333333333333333",
      sourceAuthority: btrfsAuthority("33333333-3333-3333-3333-333333333333", false),
      targetRole: "checkpoint" as const,
      targetLifecycle: "retained" as const,
      targetName: "obj_33333333333333333333333333333333",
      requestedReadOnly: true,
      ownerKind: "checkpoint" as const,
      ownerId: "checkpoint_test",
      intentAt: later(1),
    };
    fixture.database.beginSubvolumeSnapshotAction(intent);
    expect(fixture.database.quarantineSubvolumeAction({
      actionId: intent.actionId,
      failure: { category: "storage", code: "wrong-object" },
      at: later(2),
    })).toMatchObject({
      state: "quarantined",
      failure: { category: "storage", code: "wrong-object" },
      quarantinedAt: later(2),
    });
    expect(fixture.database.readSubvolumeObject(intent.objectId)).toBeUndefined();
    expect(() => fixture.database.commitSubvolumeSnapshotAction({
      actionId: intent.actionId,
      inspection: btrfsInspection({
        subvolumeUuid: "44444444-4444-4444-4444-444444444444",
        parentUuid: intent.sourceAuthority.subvolumeUuid,
        readOnly: true,
      }),
      snapshotIoctlErrno: 0,
      committedAt: later(3),
    })).toThrow(/quarantined/iu);
    fixture.database.validateIntegrity();
  });

  it("detects forged Btrfs object binding evidence", () => {
    const sourceAuthority = btrfsAuthority("55555555-5555-5555-5555-555555555555", false);
    const actionId = "subvol_action_55555555555555555555555555555555";
    const objectId = "obj_55555555555555555555555555555555";
    const fixture = createDatabase({
      project: {
        liveAuthority: sourceAuthority,
        launchActionId: actionId,
        launchObjectId: objectId,
      },
    });
    registerBtrfsProject(
      fixture.database,
      fixture.root,
      sourceAuthority,
      actionId,
      objectId,
    );
    fixture.database.beginSubvolumeSnapshotAction({
      actionId,
      runId: fixture.database.readRun().runId,
      objectId,
      sourceAuthority,
      targetRole: "launch",
      targetLifecycle: "retained",
      targetName: objectId,
      requestedReadOnly: true,
      ownerKind: "launch",
      ownerId: fixture.database.readRun().runId,
      intentAt: later(1),
    });
    fixture.database.commitSubvolumeSnapshotAction({
      actionId,
      inspection: btrfsInspection({
        subvolumeUuid: "66666666-6666-6666-6666-666666666666",
        parentUuid: sourceAuthority.subvolumeUuid,
        readOnly: true,
      }),
      snapshotIoctlErrno: 0,
      committedAt: later(2),
    });
    fixture.database.close();
    open.delete(fixture.database);

    const raw = new NativeDatabaseSync(fixture.databasePath);
    raw.prepare("UPDATE subvolume_objects SET binding_hash = ? WHERE object_id = ?")
      .run(hash("forged-object-binding"), objectId);
    raw.close();
    const corrupted = track(WorkflowRunDatabase.open(fixture.databasePath));
    expect(() => corrupted.validateIntegrity()).toThrow(
      /Btrfs object .* corrupt|invalid Btrfs object binding/iu,
    );
  });

  it("detects forged Btrfs project binding evidence", () => {
    const sourceAuthority = btrfsAuthority(
      "77777777-7777-7777-7777-777777777777",
      false,
    );
    const fixture = createDatabase({
      project: {
        liveAuthority: sourceAuthority,
        launchActionId:
          "subvol_action_77777777777777777777777777777777",
        launchObjectId: "obj_77777777777777777777777777777777",
      },
    });
    registerBtrfsProject(
      fixture.database,
      fixture.root,
      sourceAuthority,
      "subvol_action_77777777777777777777777777777777",
      "obj_77777777777777777777777777777777",
    );
    fixture.database.close();
    open.delete(fixture.database);

    const raw = new NativeDatabaseSync(fixture.databasePath);
    raw.prepare("UPDATE project_bindings SET binding_hash = ?")
      .run(hash("forged-project-binding"));
    raw.close();
    const corrupted = track(WorkflowRunDatabase.open(fixture.databasePath));
    expect(() => corrupted.validateIntegrity()).toThrow(
      /Btrfs project binding is corrupt/iu,
    );
  });

  it("persists monotonic presentation groups outside the semantic cursor", () => {
    const fixture = createRunningDatabase();
    const registration = {
      sourceSite: "site-plan",
      occurrence: 0,
      title: "Plan r1",
      items: [
        { key: "inspect", label: "Inspect the implementation" },
        { key: "implement", label: "Implement the change" },
        { key: "verify", label: "Run verification" },
      ],
      at: later(2),
    } as const;
    let state = fixture.database.registerPresentationGroup({
      expectedRevision: 2,
      ...registration,
    });
    expect(state).toMatchObject({
      status: "active",
      settledCount: 0,
      nextOrdinal: 0,
    });
    expect(fixture.database.readRun().revision).toBe(3);

    expect(fixture.database.registerPresentationGroup({
      expectedRevision: 3,
      ...registration,
      at: later(3),
    })).toEqual(state);
    expect(fixture.database.readRun().revision).toBe(3);

    state = fixture.database.startPresentationItem({
      expectedRevision: 3,
      groupId: state.groupId,
      key: "inspect",
      at: later(4),
    });
    expect(state).toMatchObject({ activeOrdinal: 0, nextOrdinal: 0 });
    expect(fixture.database.startPresentationItem({
      expectedRevision: 4,
      groupId: state.groupId,
      key: "inspect",
      at: later(5),
    })).toEqual(state);
    expect(fixture.database.readRun().revision).toBe(4);

    state = fixture.database.settlePresentationItem({
      expectedRevision: 4,
      groupId: state.groupId,
      key: "inspect",
      status: "completed",
      at: later(6),
    });
    state = fixture.database.settlePresentationGroup({
      expectedRevision: 5,
      groupId: state.groupId,
      status: "completed",
      at: later(7),
    });
    expect(state.items.map(item => item.status)).toEqual([
      "completed",
      "skipped",
      "skipped",
    ]);
    expect(fixture.database.countOperations()).toBe(0);
    expect(fixture.database.listEvents().slice(-4).map(event => event.type))
      .toEqual([
        "presentation-group-registered",
        "presentation-item-active",
        "presentation-item-completed",
        "presentation-group-completed",
      ]);

    const projection = readWorkflowRunProjection(
      fixture.database,
      fixture.snapshot,
    );
    expect(projection.presentations).toEqual([
      expect.objectContaining({
        groupId: state.groupId,
        title: "Plan r1",
        status: "completed",
        settledCount: 3,
        totalCount: 3,
        items: [
          expect.objectContaining({ key: "inspect", status: "completed" }),
          expect.objectContaining({ key: "implement", status: "skipped" }),
          expect.objectContaining({ key: "verify", status: "skipped" }),
        ],
      }),
    ]);
    fixture.database.validateIntegrity();
  });

  it("settles active presentation state when a run fails", () => {
    const fixture = createRunningDatabase();
    let state = fixture.database.registerPresentationGroup({
      expectedRevision: 2,
      sourceSite: "site-plan",
      occurrence: 0,
      items: [
        { key: "inspect", label: "Inspect" },
        { key: "verify", label: "Verify" },
      ],
      at: later(2),
    });
    state = fixture.database.startPresentationItem({
      expectedRevision: 3,
      groupId: state.groupId,
      key: "inspect",
      at: later(3),
    });
    fixture.database.transitionRun(4, {
      status: "failed",
      reason: {
        category: "test",
        code: "failed",
        summary: "failed",
        retryable: false,
      },
      at: later(4),
    });

    const settled = fixture.database.readPresentationState(state.groupId)!;
    expect(settled.status).toBe("failed");
    expect(settled.items.map(item => item.status)).toEqual([
      "failed",
      "skipped",
    ]);
    fixture.database.validateIntegrity();
  });

  it("bounds presentation admission and overview history", () => {
    const fixture = createRunningDatabase();
    let revision = 2;
    for (let occurrence = 0; occurrence < 64; occurrence++) {
      const state = fixture.database.registerPresentationGroup({
        expectedRevision: revision++,
        sourceSite: "site-plan",
        occurrence,
        title: `Plan r${occurrence + 1}`,
        items: [],
        at: later(2),
      });
      fixture.database.settlePresentationGroup({
        expectedRevision: revision++,
        groupId: state.groupId,
        status: "completed",
        at: later(2),
      });
    }
    expect(() => fixture.database.registerPresentationGroup({
      expectedRevision: revision,
      sourceSite: "site-plan",
      occurrence: 64,
      items: [],
      at: later(2),
    })).toThrow(/group limit 64/);

    const projection = readWorkflowRunProjection(
      fixture.database,
      fixture.snapshot,
    );
    expect(projection.presentations).toHaveLength(8);
    expect(projection.presentations.map(value => value.occurrence)).toEqual([
      56, 57, 58, 59, 60, 61, 62, 63,
    ]);
    fixture.database.validateIntegrity();
  });

  it("uses scope-local cursors and restores caught failures into the causal chain", () => {
    const fixture = createRunningDatabase();
    const root = fixture.database.readRun().rootScopeId;
    const first = fixture.database.claimOperation({
      expectedRevision: 2,
      scopeId: root,
      cursor: 0,
      kind: "agent",
      sourceSite: "site-agent-one",
      descriptorSourceSite: "descriptor-agent",
      title: "First display title",
      semanticInputHash: hash("first-input"),
      at: later(2),
    });
    expect(first.claimed).toBe(true);
    expect(first.operation.path).toBe("run/000000");
    expect(fixture.database.claimOperation({
      expectedRevision: 3,
      scopeId: root,
      cursor: 0,
      kind: "agent",
      sourceSite: "site-agent-one",
      descriptorSourceSite: "descriptor-agent",
      title: "Changed display only",
      semanticInputHash: hash("first-input"),
      at: later(3),
    })).toMatchObject({ claimed: false, operation: { title: "First display title" } });
    expect(() => fixture.database.claimOperation({
      expectedRevision: 3,
      scopeId: root,
      cursor: 1,
      kind: "command",
      sourceSite: "site-command",
      semanticInputHash: hash("second-input"),
      at: later(3),
    })).toThrow(/unsettled cursor/);

    const firstFailure = { category: "effect", code: "expected", summary: "caught", retryable: false };
    const firstCallKey = causalCallKey(fixture.database, first.operation, {
      previousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
      semanticKey: hash("first-semantic"),
      outcome: "failure",
      completionAuthority: "host-effect",
      replayPolicy: "never",
      result: firstFailure,
    });
    fixture.database.completeCall({
      expectedRevision: 3,
      operationId: first.operation.operationId,
      previousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
      semanticKey: hash("first-semantic"),
      callKey: firstCallKey,
      outcome: "failure",
      completionAuthority: "host-effect",
      replayPolicy: "never",
      failure: firstFailure,
      at: later(4),
    });
    const second = fixture.database.claimOperation({
      expectedRevision: 4,
      scopeId: root,
      cursor: 1,
      kind: "command",
      sourceSite: "site-command",
      semanticInputHash: hash("second-input"),
      at: later(5),
    }).operation;
    const secondCallKey = causalCallKey(fixture.database, second, {
      previousCallKey: firstCallKey,
      semanticKey: hash("second-semantic"),
      outcome: "success",
      completionAuthority: "host-effect",
      replayPolicy: "immutable",
      result: { ok: true },
    });
    fixture.database.completeCall({
      expectedRevision: 5,
      operationId: second.operationId,
      previousCallKey: firstCallKey,
      semanticKey: hash("second-semantic"),
      callKey: secondCallKey,
      outcome: "success",
      completionAuthority: "host-effect",
      replayPolicy: "immutable",
      result: { ok: true },
      at: later(6),
    });
    expect(fixture.database.listScopeCalls(root)).toEqual([
      expect.objectContaining({ cursor: 0, outcome: "failure", replayPolicy: "never" }),
      expect.objectContaining({ cursor: 1, previousCallKey: firstCallKey, outcome: "success" }),
    ]);
    fixture.database.completeScope({
      expectedRevision: 6,
      scopeId: root,
      status: "completed",
      terminalKey: secondCallKey,
      at: later(7),
    });
    fixture.database.transitionRun(7, {
      status: "completed",
      rootTerminalKey: secondCallKey,
      at: later(8),
    });
    fixture.database.validateIntegrity();
    expect(fixture.database.readRun()).toMatchObject({ status: "completed", revision: 8 });
  });

  it("preclaims keyed child scopes atomically and commits a completion-order-independent join", () => {
    const fixture = createRunningDatabase();
    const database = fixture.database;
    const root = database.readRun().rootScopeId;
    const group = database.claimOperation({
      expectedRevision: 2,
      scopeId: root,
      cursor: 0,
      kind: "parallel",
      sourceSite: "site-parallel",
      semanticInputHash: hash("parallel-input"),
      at: later(2),
    }).operation;
    const alphaSeed = causalLaneSeed(database, group, {
      childKind: "parallel-branch", laneKey: "alpha",
    });
    const betaSeed = causalLaneSeed(database, group, {
      childKind: "parallel-branch", laneKey: "beta",
    });
    const created = database.createChildScopes(3, group.operationId, [
      { kind: "parallel-branch", laneKey: "alpha", seedKey: alphaSeed },
      { kind: "parallel-branch", laneKey: "beta", seedKey: betaSeed },
    ], later(3));
    expect(created).toMatchObject({
      created: true,
      scopes: [
        { path: "run/000000/branch:alpha", siblingOrdinal: 0, laneKey: "alpha" },
        { path: "run/000000/branch:beta", siblingOrdinal: 1, laneKey: "beta" },
      ],
    });
    expect(database.createChildScopes(4, group.operationId, [
      { kind: "parallel-branch", laneKey: "alpha", seedKey: alphaSeed },
      { kind: "parallel-branch", laneKey: "beta", seedKey: betaSeed },
    ], later(4))).toMatchObject({ created: false });
    expect(database.readRun().revision).toBe(4);

    const alpha = database.claimOperation({
      expectedRevision: 4,
      scopeId: created.scopes[0]!.scopeId,
      cursor: 0,
      kind: "agent",
      sourceSite: "site-alpha-agent",
      semanticInputHash: hash("alpha-input"),
      at: later(5),
    }).operation;
    const beta = database.claimOperation({
      expectedRevision: 5,
      scopeId: created.scopes[1]!.scopeId,
      cursor: 0,
      kind: "agent",
      sourceSite: "site-beta-agent",
      semanticInputHash: hash("beta-input"),
      at: later(6),
    }).operation;

    // Beta settles first. Its local chain is still betaSeed → betaCall.
    const betaCallKey = causalCallKey(database, beta, {
      previousCallKey: betaSeed,
      semanticKey: hash("beta-semantic"),
      outcome: "success",
      completionAuthority: "finish-work",
      replayPolicy: "immutable",
      result: { lane: "beta" },
    });
    database.completeCall({
      expectedRevision: 6,
      operationId: beta.operationId,
      previousCallKey: betaSeed,
      semanticKey: hash("beta-semantic"),
      callKey: betaCallKey,
      outcome: "success",
      completionAuthority: "finish-work",
      replayPolicy: "immutable",
      result: { lane: "beta" },
      at: later(7),
    });
    database.completeScope({
      expectedRevision: 7,
      scopeId: created.scopes[1]!.scopeId,
      status: "completed",
      terminalKey: betaCallKey,
      at: later(8),
    });
    const alphaCallKey = causalCallKey(database, alpha, {
      previousCallKey: alphaSeed,
      semanticKey: hash("alpha-semantic"),
      outcome: "success",
      completionAuthority: "finish-work",
      replayPolicy: "immutable",
      result: { lane: "alpha" },
    });
    database.completeCall({
      expectedRevision: 8,
      operationId: alpha.operationId,
      previousCallKey: alphaSeed,
      semanticKey: hash("alpha-semantic"),
      callKey: alphaCallKey,
      outcome: "success",
      completionAuthority: "finish-work",
      replayPolicy: "immutable",
      result: { lane: "alpha" },
      at: later(9),
    });
    database.completeScope({
      expectedRevision: 9,
      scopeId: created.scopes[0]!.scopeId,
      status: "completed",
      terminalKey: alphaCallKey,
      at: later(10),
    });

    const revisionBeforeRejectedJoin = database.readRun().revision;
    const rejectedLanes = [{
      laneKey: "alpha",
      scopeId: created.scopes[0]!.scopeId,
      terminalKey: alphaCallKey,
      outcome: "success" as const,
    }];
    const rejectedResult = { alpha: { lane: "alpha" } };
    const rejectedJoinKey = causalJoinKey(group, {
      previousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
      semanticKey: hash("parallel-semantic"),
      policyHash: hash("parallel-policy"),
      outputOrder: ["alpha"],
      lanes: rejectedLanes,
      result: rejectedResult,
    });
    expect(() => database.completeStructuralJoin({
      expectedRevision: revisionBeforeRejectedJoin,
      operationId: group.operationId,
      previousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
      semanticKey: hash("parallel-semantic"),
      callKey: rejectedJoinKey,
      joinKey: rejectedJoinKey,
      kind: "parallel",
      policyHash: hash("parallel-policy"),
      outputOrder: ["alpha"],
      lanes: rejectedLanes,
      result: rejectedResult,
      at: later(11),
    })).toThrow(/does not settle every child scope/);
    expect(database.readRun().revision).toBe(revisionBeforeRejectedJoin);
    expect(database.readStructuralJoin(group.operationId)).toBeUndefined();

    const joinedLanes = [
      {
        laneKey: "alpha", scopeId: created.scopes[0]!.scopeId,
        terminalKey: alphaCallKey, outcome: "success" as const,
      },
      {
        laneKey: "beta", scopeId: created.scopes[1]!.scopeId,
        terminalKey: betaCallKey, outcome: "success" as const,
      },
    ];
    const joinedResult = { alpha: { lane: "alpha" }, beta: { lane: "beta" } };
    const parallelJoinKey = causalJoinKey(group, {
      previousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
      semanticKey: hash("parallel-semantic"),
      policyHash: hash("parallel-policy"),
      outputOrder: ["alpha", "beta"],
      lanes: joinedLanes,
      result: joinedResult,
    });
    database.completeStructuralJoin({
      expectedRevision: revisionBeforeRejectedJoin,
      operationId: group.operationId,
      previousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
      semanticKey: hash("parallel-semantic"),
      callKey: parallelJoinKey,
      joinKey: parallelJoinKey,
      kind: "parallel",
      policyHash: hash("parallel-policy"),
      outputOrder: ["alpha", "beta"],
      lanes: joinedLanes,
      result: joinedResult,
      at: later(12),
    });
    expect(database.readStructuralJoin(group.operationId)).toEqual(expect.objectContaining({
      kind: "parallel",
      outputOrder: ["alpha", "beta"],
      joinKey: parallelJoinKey,
      lanes: [
        expect.objectContaining({ laneKey: "alpha", terminalKey: alphaCallKey }),
        expect.objectContaining({ laneKey: "beta", terminalKey: betaCallKey }),
      ],
    }));
    expect(database.listOperations().map((operation) => operation.path)).toEqual([
      "run/000000",
      "run/000000/branch:alpha/000000",
      "run/000000/branch:beta/000000",
    ]);
    database.validateIntegrity();
  });

  it("persists exact invocation-selected resources and detects post-launch corruption", () => {
    const root = temporaryRoot();
    const profile = measurementProfile(root);
    const policy = defaultWorkflowRegistryPolicy(root, "user");
    const ref: WorkflowDefinitionRef = {
      id: "user:optimize",
      namespace: "user",
      name: "optimize",
      ...(OPTIMIZE_PARSED.metadata.title === undefined
        ? {}
        : { title: OPTIMIZE_PARSED.metadata.title }),
      description: OPTIMIZE_PARSED.metadata.description,
      ...(OPTIMIZE_PARSED.metadata.concurrency === undefined
        ? {}
        : { concurrency: OPTIMIZE_PARSED.metadata.concurrency }),
      input: OPTIMIZE_PARSED.metadata.input,
      output: OPTIMIZE_PARSED.metadata.output,
      exposure: "human",
      policy,
      path: path.join(root, "optimize.flow.ts"),
      source: OPTIMIZE_SOURCE,
      sourceHash: OPTIMIZE_PARSED.sourceHash,
      definitionHash: workflowDefinitionHash("user:optimize", OPTIMIZE_PARSED),
      parsed: OPTIMIZE_PARSED,
    };
    const snapshot = createWorkflowInvocationSnapshot(ref, {
      objective: "reduce latency",
      writePaths: ["src/parser.ts"],
      evaluator: profile.id,
      metrics: {
        primary: { output: "latency", direction: "minimize" },
        guardrails: [{
          output: "memory",
          direction: "minimize",
          reference: "baseline",
          maximumRelativeRegression: 0.05,
        }],
      },
      sampling: { warmups: 1, samples: 3 },
      maxIterations: 2,
    }, {
      authority: "user",
      projectTrusted: false,
      measurementProfiles: { resolve: () => structuredClone(profile) },
    });
    const databasePath = path.join(root, "resource-run.sqlite");
    const database = track(WorkflowRunDatabase.create(databasePath, {
      runId: "flow_test_resource",
      snapshot,
      projectBinding: workflowTestProjectBinding(
        "flow_test_resource",
        "2026-01-01T00:00:00.000Z",
      ),
      routeSnapshotHash: hash("resource-routes"),
      staticResourcesHash: hash("resource-static-resources"),
      contextIdentityHash: hash("resource-context"),
      origin: {
        kind: "interactive",
        authority: "user",
        mode: "await",
        sessionId: "database-resource-test",
        projectRoot: root,
      },
      safety: safety(),
      createdAt: NOW,
    }));
    expect(database.listInvocationResources()).toEqual([expect.objectContaining({
      kind: "measurement-profile",
      inputPath: "/evaluator",
      selector: "user:bench",
      snapshotHash: profile.hash,
      bindingHash: snapshot.resources[0]!.bindingHash,
      resource: snapshot.resources[0],
    })]);
    database.validateIntegrity();

    database.close();
    open.delete(database);
    const raw = new NativeDatabaseSync(databasePath);
    raw.prepare("UPDATE invocation_resources SET snapshot_hash = ?").run(hash("forged-profile"));
    raw.close();
    const corrupted = track(WorkflowRunDatabase.open(databasePath));
    expect(() => corrupted.validateIntegrity()).toThrow(WorkflowRunDatabaseCorruptionError);
  });

  it("detects cursor-chain and canonical-JSON corruption rather than repairing it", () => {
    const fixture = createRunningDatabase();
    const rootScope = fixture.database.readRun().rootScopeId;
    completeRootEffect(fixture.database, rootScope, 0, "command", WORKFLOW_ROOT_SCOPE_SEED, "corrupt", { ok: true });
    fixture.database.close();
    open.delete(fixture.database);

    const raw = new NativeDatabaseSync(fixture.databasePath);
    raw.prepare("UPDATE scope_calls SET previous_call_key = ?").run(hash("wrong-previous"));
    raw.prepare("UPDATE events SET payload_json = ? WHERE sequence = 1").run('{"z":1,"a":2}');
    raw.close();
    const database = track(WorkflowRunDatabase.open(fixture.databasePath));
    expect(() => database.listEvents()).toThrow(WorkflowRunDatabaseCorruptionError);
    expect(() => database.validateIntegrity()).toThrow(WorkflowRunDatabaseCorruptionError);
  });

  it("binds candidate measurement and passed verification into one acceptance and apply", () => {
    const frozen = createFrozenCandidate(["src/parser.ts"]);
    const { database, candidate, rootScopeId } = frozen;
    const measurement = completeRootEffect(
      database,
      rootScopeId,
      1,
      "measure",
      frozen.candidateCallKey,
      "candidate-measure",
      { measurementId: "measurement_candidate" },
    );
    database.registerCandidateMeasurement(database.readRun().revision, {
      measurementId: "measurement_candidate",
      candidateId: candidate.candidateId,
      operationId: measurement.operation.operationId,
      bindingHash: hash("measurement-binding"),
      createdAt: later(database.readRun().revision + 1),
    });
    const verificationArtifact = storeArtifact(database, "verification-evidence");
    const verification = completeRootEffect(
      database,
      rootScopeId,
      2,
      "verify",
      measurement.callKey,
      "candidate-verify",
      { status: "passed" },
    );
    database.registerCandidateVerification(database.readRun().revision, {
      verificationId: "verification_candidate",
      candidateId: candidate.candidateId,
      operationId: verification.operation.operationId,
      status: "passed",
      bindingHash: hash("verification-binding"),
      evidenceHash: hash("verification-evidence-hash"),
      artifactDigest: verificationArtifact.digest,
      createdAt: later(database.readRun().revision + 1),
    });
    const acceptance = completeRootEffect(
      database,
      rootScopeId,
      3,
      "accept",
      verification.callKey,
      "candidate-accept",
      { accepted: true },
    );

    const revisionBeforeMissingMeasurement = database.readRun().revision;
    expect(() => database.disposeCandidate({
      expectedRevision: revisionBeforeMissingMeasurement,
      candidateId: candidate.candidateId,
      operationId: acceptance.operation.operationId,
      disposition: "accepted",
      verificationId: "verification_candidate",
      at: later(revisionBeforeMissingMeasurement + 1),
    })).toThrow(/exact disposition evidence/);
    expect(database.readRun().revision).toBe(revisionBeforeMissingMeasurement);

    const accepted = database.disposeCandidate({
      expectedRevision: revisionBeforeMissingMeasurement,
      candidateId: candidate.candidateId,
      operationId: acceptance.operation.operationId,
      disposition: "accepted",
      verificationId: "verification_candidate",
      measurementId: "measurement_candidate",
      at: later(revisionBeforeMissingMeasurement + 1),
    });
    expect(accepted).toMatchObject({
      state: "accepted",
      disposition: {
        disposition: "accepted",
        verificationId: "verification_candidate",
        measurementId: "measurement_candidate",
        authorityHash: expect.stringMatching(/^sha256:/),
      },
    });
    expect(database.readCandidateMeasurement(candidate.candidateId)).toMatchObject({ status: "accepted" });
    expect(() => database.disposeCandidate({
      expectedRevision: database.readRun().revision,
      candidateId: candidate.candidateId,
      disposition: "abandoned",
      reason: { category: "workflow", code: "again", summary: "again", retryable: false },
      at: later(database.readRun().revision + 1),
    })).toThrow(/is accepted/);

    const appliedEffect = completeRootEffect(
      database,
      rootScopeId,
      4,
      "apply",
      acceptance.callKey,
      "candidate-apply",
      { applied: true },
    );
    const preApplyObjectId = publishWorkflowTestPreApply(
      database,
      appliedEffect.operation.operationId,
    ).objectId;
    const applied = database.recordCandidateApply(database.readRun().revision, {
      receiptId: "apply_receipt_candidate",
      candidateId: candidate.candidateId,
      operationId: appliedEffect.operation.operationId,
      approvalId: "approval_candidate",
      preApplyObjectId,
      verificationBindingHash: hash("verification-binding"),
      authorityHash: stableHash({
        candidateId: candidate.candidateId,
        approvalId: "approval_candidate",
        receiptId: "apply_receipt_candidate",
        preApplyObjectId,
        verificationBindingHash: hash("verification-binding"),
        changedPaths: candidate.changedPaths,
      }),
      appliedAt: later(database.readRun().revision + 1),
    });
    expect(applied).toMatchObject({ state: "applied", appliedReceiptId: "apply_receipt_candidate" });
    database.completeScope({
      expectedRevision: database.readRun().revision,
      scopeId: rootScopeId,
      status: "completed",
      terminalKey: appliedEffect.callKey,
      at: later(database.readRun().revision + 1),
    });
    database.transitionRun(database.readRun().revision, {
      status: "completed",
      rootTerminalKey: appliedEffect.callKey,
      at: later(database.readRun().revision + 1),
    });
    database.validateIntegrity();
  });

  it("auto-discards unchanged candidates but refuses successful completion with changed pending work", () => {
    const unchanged = createFrozenCandidate([]);
    unchanged.database.completeScope({
      expectedRevision: unchanged.database.readRun().revision,
      scopeId: unchanged.rootScopeId,
      status: "completed",
      terminalKey: unchanged.candidateCallKey,
      at: later(unchanged.database.readRun().revision + 1),
    });
    unchanged.database.transitionRun(unchanged.database.readRun().revision, {
      status: "completed",
      rootTerminalKey: unchanged.candidateCallKey,
      at: later(unchanged.database.readRun().revision + 1),
    });
    expect(unchanged.database.readCandidate(unchanged.candidate.candidateId)).toMatchObject({
      state: "discarded",
      disposition: {
        disposition: "discarded",
        reason: expect.objectContaining({ code: "unchanged-candidate" }),
      },
    });
    unchanged.database.validateIntegrity();

    const changed = createFrozenCandidate(["src/changed.ts"]);
    changed.database.completeScope({
      expectedRevision: changed.database.readRun().revision,
      scopeId: changed.rootScopeId,
      status: "completed",
      terminalKey: changed.candidateCallKey,
      at: later(changed.database.readRun().revision + 1),
    });
    const before = changed.database.readRun().revision;
    expect(() => changed.database.transitionRun(before, {
      status: "completed",
      rootTerminalKey: changed.candidateCallKey,
      at: later(before + 1),
    })).toThrow(/undisposed nonempty candidate/);
    expect(changed.database.readRun()).toMatchObject({ revision: before, status: "running" });
    expect(changed.database.readCandidate(changed.candidate.candidateId)?.state).toBe("pending");
  });

  it("records rejection with optional failed verification and permits successful completion", () => {
    const frozen = createFrozenCandidate(["src/rejected.ts"]);
    const artifact = storeArtifact(frozen.database, "failed-verification-evidence");
    const verification = completeRootEffect(
      frozen.database,
      frozen.rootScopeId,
      1,
      "verify",
      frozen.candidateCallKey,
      "rejected-verify",
      { status: "failed" },
    );
    frozen.database.registerCandidateVerification(frozen.database.readRun().revision, {
      verificationId: "verification_rejected",
      candidateId: frozen.candidate.candidateId,
      operationId: verification.operation.operationId,
      status: "failed",
      bindingHash: hash("rejected-verification-binding"),
      evidenceHash: hash("rejected-verification-evidence"),
      artifactDigest: artifact.digest,
      createdAt: later(frozen.database.readRun().revision + 1),
    });
    const rejection = completeRootEffect(
      frozen.database,
      frozen.rootScopeId,
      2,
      "reject",
      verification.callKey,
      "candidate-reject",
      { rejected: true },
    );
    expect(frozen.database.disposeCandidate({
      expectedRevision: frozen.database.readRun().revision,
      candidateId: frozen.candidate.candidateId,
      operationId: rejection.operation.operationId,
      disposition: "rejected",
      verificationId: "verification_rejected",
      reason: { category: "workflow", code: "verification-failed", summary: "Verification failed", retryable: false },
      at: later(frozen.database.readRun().revision + 1),
    })).toMatchObject({
      state: "rejected",
      disposition: { disposition: "rejected", verificationId: "verification_rejected" },
    });
    frozen.database.completeScope({
      expectedRevision: frozen.database.readRun().revision,
      scopeId: frozen.rootScopeId,
      status: "completed",
      terminalKey: rejection.callKey,
      at: later(frozen.database.readRun().revision + 1),
    });
    frozen.database.transitionRun(frozen.database.readRun().revision, {
      status: "completed",
      rootTerminalKey: rejection.callKey,
      at: later(frozen.database.readRun().revision + 1),
    });
    frozen.database.validateIntegrity();
  });

  it("preserves candidates on pause and atomically abandons work and pending measurements on termination", () => {
    const frozen = createFrozenCandidate(["src/changed.ts"]);
    frozen.database.transitionRun(frozen.database.readRun().revision, {
      status: "paused",
      at: later(frozen.database.readRun().revision + 1),
    });
    expect(frozen.database.readCandidate(frozen.candidate.candidateId)?.state).toBe("pending");
    frozen.database.transitionRun(frozen.database.readRun().revision, {
      status: "running",
      at: later(frozen.database.readRun().revision + 1),
    });
    const measured = completeRootEffect(
      frozen.database,
      frozen.rootScopeId,
      1,
      "measure",
      frozen.candidateCallKey,
      "termination-measure",
      { measurementId: "measurement_termination" },
    );
    frozen.database.registerCandidateMeasurement(frozen.database.readRun().revision, {
      measurementId: "measurement_termination",
      candidateId: frozen.candidate.candidateId,
      operationId: measured.operation.operationId,
      bindingHash: hash("termination-measurement-binding"),
      createdAt: later(frozen.database.readRun().revision + 1),
    });
    frozen.database.transitionRun(frozen.database.readRun().revision, {
      status: "failed",
      reason: { category: "workflow", code: "test-failure", summary: "failed", retryable: false },
      at: later(frozen.database.readRun().revision + 1),
    });
    expect(frozen.database.readCandidate(frozen.candidate.candidateId)).toMatchObject({
      state: "abandoned",
      disposition: { disposition: "abandoned" },
    });
    expect(frozen.database.readCandidateMeasurement(frozen.candidate.candidateId)).toMatchObject({
      status: "rejected",
    });
    expect(frozen.database.readRun()).toMatchObject({ status: "failed" });
    expect(frozen.database.readRun().currentOperationId).toBeUndefined();
    frozen.database.validateIntegrity();
  });

  it("abandons a mutable candidate callback workspace on failure", () => {
    const fixture = createRunningDatabase();
    const database = fixture.database;
    const rootScopeId = database.readRun().rootScopeId;
    const candidate = database.claimOperation({
      expectedRevision: database.readRun().revision,
      scopeId: rootScopeId,
      cursor: 0,
      kind: "candidate",
      sourceSite: "site-mutable-candidate",
      semanticInputHash: hash("mutable-candidate-input"),
      at: later(database.readRun().revision + 1),
    }).operation;
    const body = database.createChildScopes(database.readRun().revision, candidate.operationId, [{
      kind: "candidate-body",
      seedKey: causalLaneSeed(database, candidate, { childKind: "candidate-body" }),
    }], later(database.readRun().revision + 1)).scopes[0]!;
    const laneWorkspace = database.createCandidateWorkspace({
      expectedRevision: database.readRun().revision,
      workspaceId: "candidate_workspace_mutable",
      candidateOperationId: candidate.operationId,
      bodyScopeId: body.scopeId,
      ...workflowTestWorkspacePlan(database, "mutable"),
      writeScope: { allow: ["src"] },
      writeScopeHash: hash("mutable-write-scope"),
      at: later(database.readRun().revision + 1),
    });
    const laneBase = database.readSubvolumeObject(
      laneWorkspace.baseObjectId,
    )!;
    const laneObject = publishWorkflowTestObject(database, {
      actionId: laneWorkspace.initialActionId,
      objectId: laneWorkspace.initialObjectId,
      sourceObjectId: laneBase.objectId,
      sourceAuthority: laneBase.authority,
      role: "workspace",
      readOnly: false,
      ownerKind: "workspace-epoch",
      ownerId: `${laneWorkspace.workspaceId}_1`,
      at: later(database.readRun().revision + 1),
    });
    database.activateWorkspaceEpoch({
      workspaceId: laneWorkspace.workspaceId,
      epoch: 1,
      objectId: laneObject.objectId,
      at: later(database.readRun().revision + 1),
    });
    database.transitionRun(database.readRun().revision, {
      status: "failed",
      reason: { category: "workflow", code: "callback-failed", summary: "callback failed", retryable: false },
      at: later(database.readRun().revision + 1),
    });
    expect(database.readCandidateWorkspace("candidate_workspace_mutable")).toMatchObject({
      state: "abandoned",
      failure: expect.objectContaining({ code: "callback-failed" }),
    });
    expect(database.readOperation(candidate.operationId)?.status).toBe("cancelled");
    expect(database.readScope(body.scopeId)?.status).toBe("cancelled");
    database.validateIntegrity();
  });

  it("binds one mutable workspace to one lane per concurrency group", () => {
    const fixture = createRunningDatabase();
    const database = fixture.database;
    const rootScopeId = database.readRun().rootScopeId;
    const group = database.claimOperation({
      expectedRevision: database.readRun().revision,
      scopeId: rootScopeId,
      cursor: 0,
      kind: "parallel",
      sourceSite: "site-workspace-parallel",
      semanticInputHash: hash("workspace-parallel-input"),
      at: later(database.readRun().revision + 1),
    }).operation;
    const lanes = database.createChildScopes(database.readRun().revision, group.operationId, [
      {
        kind: "parallel-branch", laneKey: "left",
        seedKey: causalLaneSeed(database, group, { childKind: "parallel-branch", laneKey: "left" }),
      },
      {
        kind: "parallel-branch", laneKey: "right",
        seedKey: causalLaneSeed(database, group, { childKind: "parallel-branch", laneKey: "right" }),
      },
    ], later(database.readRun().revision + 1)).scopes;
    const candidate = database.claimOperation({
      expectedRevision: database.readRun().revision,
      scopeId: lanes[0]!.scopeId,
      cursor: 0,
      kind: "candidate",
      sourceSite: "site-lane-candidate",
      semanticInputHash: hash("lane-candidate-input"),
      at: later(database.readRun().revision + 1),
    }).operation;
    const body = database.createChildScopes(database.readRun().revision, candidate.operationId, [{
      kind: "candidate-body",
      seedKey: causalLaneSeed(database, candidate, { childKind: "candidate-body" }),
    }], later(database.readRun().revision + 1)).scopes[0]!;
    const laneWorkspace = database.createCandidateWorkspace({
      expectedRevision: database.readRun().revision,
      workspaceId: "candidate_workspace_lane",
      candidateOperationId: candidate.operationId,
      bodyScopeId: body.scopeId,
      ...workflowTestWorkspacePlan(database, "lane"),
      writeScope: { allow: ["src"] },
      writeScopeHash: hash("lane-write-scope"),
      at: later(database.readRun().revision + 1),
    });
    const laneBase = database.readSubvolumeObject(
      laneWorkspace.baseObjectId,
    )!;
    const laneObject = publishWorkflowTestObject(database, {
      actionId: laneWorkspace.initialActionId,
      objectId: laneWorkspace.initialObjectId,
      sourceObjectId: laneBase.objectId,
      sourceAuthority: laneBase.authority,
      role: "workspace",
      readOnly: false,
      ownerKind: "workspace-epoch",
      ownerId: `${laneWorkspace.workspaceId}_1`,
      at: later(database.readRun().revision + 1),
    });
    database.activateWorkspaceEpoch({
      workspaceId: laneWorkspace.workspaceId,
      epoch: 1,
      objectId: laneObject.objectId,
      at: later(database.readRun().revision + 1),
    });
    database.bindCandidateWorkspaceLane(database.readRun().revision, {
      workspaceId: "candidate_workspace_lane",
      groupOperationId: group.operationId,
      laneKey: "left",
      at: later(database.readRun().revision + 1),
    });
    const revision = database.readRun().revision;
    database.bindCandidateWorkspaceLane(revision, {
      workspaceId: "candidate_workspace_lane",
      groupOperationId: group.operationId,
      laneKey: "left",
      at: later(revision + 1),
    });
    expect(database.readRun().revision).toBe(revision);
    expect(() => database.bindCandidateWorkspaceLane(revision, {
      workspaceId: "candidate_workspace_lane",
      groupOperationId: group.operationId,
      laneKey: "right",
      at: later(revision + 1),
    })).toThrow(/shared by sibling lanes left and right/);
    expect(database.readRun().revision).toBe(revision);
  });

  it("accepts only the exact apply challenge and queues the approved run", () => {
    const fixture = createRunningDatabase();
    const database = fixture.database;
    const operation = database.claimOperation({
      expectedRevision: database.readRun().revision,
      scopeId: database.readRun().rootScopeId,
      cursor: 0,
      kind: "apply",
      sourceSite: "site-exact-apply",
      semanticInputHash: hash("exact-apply-input"),
      at: later(database.readRun().revision + 1),
    }).operation;
    const request = { kind: "apply", candidateId: "candidate_exact" } as const;
    const challengeHash = stableHash(request);
    const interaction = database.requestHumanInteraction({
      expectedRevision: database.readRun().revision,
      interactionId: "interaction_exact_apply",
      operationId: operation.operationId,
      kind: "apply",
      challengeHash,
      request,
      at: later(database.readRun().revision + 1),
    });
    expect(database.readRun().status).toBe("waiting");
    expect(readWorkflowRunProjection(database, fixture.snapshot).humanInteractions).toEqual([{
      operationId: operation.operationId,
      kind: "apply",
      status: "waiting",
      interactionId: interaction.interactionId,
      approvalId: interaction.interactionId,
      request,
      requestedAt: interaction.requestedAt,
    }]);

    database.enqueueControlRequest({
      requestId: "request_stale_apply",
      runId: database.readRun().runId,
      kind: "apply-approve",
      targetId: interaction.interactionId,
      challengeHash: hash("wrong-apply-challenge"),
      actor: "human:test",
      status: "pending",
      requestedAt: later(database.readRun().revision + 1),
    });
    expect(database.processControlRequest(
      "request_stale_apply",
      later(database.readRun().revision + 1),
    )).toMatchObject({ status: "rejected", reason: { code: "request-rejected" } });
    expect(database.readHumanInteraction(interaction.interactionId)?.status).toBe("waiting");

    database.enqueueControlRequest({
      requestId: "request_exact_apply",
      runId: database.readRun().runId,
      kind: "apply-approve",
      targetId: interaction.interactionId,
      challengeHash,
      actor: "human:test",
      status: "pending",
      requestedAt: later(database.readRun().revision + 1),
    });
    expect(database.processControlRequest(
      "request_exact_apply",
      later(database.readRun().revision + 1),
    ).status).toBe("processed");
    expect(database.readHumanInteraction(interaction.interactionId)?.status).toBe("approved");
    expect(database.readRun()).toMatchObject({
      status: "queued",
      currentOperationId: operation.operationId,
    });
    expect(database.readOperation(operation.operationId)?.status).toBe("running");
    database.validateIntegrity();
  });

  it("records auto-approved apply authority atomically without waiting", () => {
    const fixture = createRunningDatabase();
    const database = fixture.database;
    const operation = database.claimOperation({
      expectedRevision: database.readRun().revision,
      scopeId: database.readRun().rootScopeId,
      cursor: 0,
      kind: "apply",
      sourceSite: "site-auto-approved-apply",
      semanticInputHash: hash("auto-approved-apply-input"),
      at: later(database.readRun().revision + 1),
    }).operation;
    const request = {
      kind: "apply",
      candidateId: "candidate_auto_approved",
      approvalMode: "auto-approve",
    } as const;
    const revision = database.readRun().revision;
    const at = later(revision + 1);
    const interaction = database.autoApproveApplyInteraction({
      expectedRevision: revision,
      interactionId: "interaction_auto_approved_apply",
      operationId: operation.operationId,
      challengeHash: stableHash(request),
      request,
      at,
    });

    expect(interaction).toMatchObject({
      status: "approved",
      requestedAt: at,
      resolvedAt: at,
    });
    expect(database.readRun()).toMatchObject({
      status: "running",
      revision: revision + 1,
      currentOperationId: operation.operationId,
    });
    expect(database.readOperation(operation.operationId)?.status).toBe("running");
    expect(database.listWaitingHumanInteractions()).toEqual([]);
    expect(database.listEvents({ afterSequence: revision, limit: 1 })[0])
      .toMatchObject({
        type: "apply-auto-approved",
        operationId: operation.operationId,
        payload: { approvalMode: "auto-approve" },
      });
    database.validateIntegrity();
  });

  it("persists attempts and settles live attempts on stop", () => {
    const fixture = createRunningDatabase();
    const database = fixture.database;
    const rootScopeId = database.readRun().rootScopeId;
    const operation = database.claimOperation({
      expectedRevision: database.readRun().revision,
      scopeId: rootScopeId,
      cursor: 0,
      kind: "command",
      sourceSite: "site-checkpoint-command",
      semanticInputHash: hash("checkpoint-command-input"),
      at: later(database.readRun().revision + 1),
    }).operation;
    database.insertAttempt(database.readRun().revision, {
      attemptId: "attempt_checkpoint",
      runId: database.readRun().runId,
      operationId: operation.operationId,
      number: 1,
      effect: "command",
      executionId: "execution_checkpoint",
      status: "running",
      usage: {},
      createdAt: later(database.readRun().revision + 1),
      updatedAt: later(database.readRun().revision + 1),
    });
    expect(database.completeAttempt({
      expectedRevision: database.readRun().revision,
      attemptId: "attempt_checkpoint",
      status: "completed",
      usage: { elapsedMs: 12 },
      resources: { cpuUsec: 4 },
      at: later(database.readRun().revision + 1),
    })).toMatchObject({
      status: "completed",
      usage: { elapsedMs: 12 },
      resources: { cpuUsec: 4 },
    });
    const checkpointResult = { completed: true };
    const checkpointCallKey = causalCallKey(database, operation, {
      previousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
      semanticKey: hash("checkpoint-semantic"),
      outcome: "success",
      completionAuthority: "host-effect",
      replayPolicy: "immutable",
      result: checkpointResult,
    });
    database.completeCall({
      expectedRevision: database.readRun().revision,
      operationId: operation.operationId,
      previousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
      semanticKey: hash("checkpoint-semantic"),
      callKey: checkpointCallKey,
      outcome: "success",
      completionAuthority: "host-effect",
      replayPolicy: "immutable",
      result: checkpointResult,
      at: later(database.readRun().revision + 1),
    });
    database.completeScope({
      expectedRevision: database.readRun().revision,
      scopeId: rootScopeId,
      status: "completed",
      terminalKey: checkpointCallKey,
      at: later(database.readRun().revision + 1),
    });
    database.transitionRun(database.readRun().revision, {
      status: "completed",
      rootTerminalKey: checkpointCallKey,
      at: later(database.readRun().revision + 1),
    });
    database.validateIntegrity();

    const stopped = createRunningDatabase();
    const stoppedOperation = stopped.database.claimOperation({
      expectedRevision: stopped.database.readRun().revision,
      scopeId: stopped.database.readRun().rootScopeId,
      cursor: 0,
      kind: "agent",
      sourceSite: "site-stopped-agent",
      semanticInputHash: hash("stopped-agent-input"),
      at: later(stopped.database.readRun().revision + 1),
    }).operation;
    stopped.database.insertAttempt(stopped.database.readRun().revision, {
      attemptId: "attempt_stopped",
      runId: stopped.database.readRun().runId,
      operationId: stoppedOperation.operationId,
      number: 1,
      effect: "agent",
      status: "running",
      usage: {},
      createdAt: later(stopped.database.readRun().revision + 1),
      updatedAt: later(stopped.database.readRun().revision + 1),
    });
    stopped.database.transitionRun(stopped.database.readRun().revision, {
      status: "stopped",
      at: later(stopped.database.readRun().revision + 1),
    });
    expect(stopped.database.readAttempt("attempt_stopped")?.status).toBe("stopped");
    expect(stopped.database.readOperation(stoppedOperation.operationId)?.status).toBe("stopped");
    stopped.database.validateIntegrity();
  });

  it("persists bounded agent telemetry without advancing semantic revision", async () => {
    const fixture = createRunningDatabase();
    const database = fixture.database;
    const operation = database.claimOperation({
      expectedRevision: database.readRun().revision,
      scopeId: database.readRun().rootScopeId,
      cursor: 0,
      kind: "agent",
      sourceSite: "site-agent-telemetry",
      semanticInputHash: hash("agent-telemetry-input"),
      at: later(database.readRun().revision + 1),
    }).operation;
    const attempt = database.insertAttempt(database.readRun().revision, {
      attemptId: "attempt_agent_telemetry",
      runId: database.readRun().runId,
      operationId: operation.operationId,
      number: 1,
      effect: "agent",
      executionId: "execution_agent_telemetry",
      status: "running",
      usage: {},
      createdAt: later(database.readRun().revision + 1),
      updatedAt: later(database.readRun().revision + 1),
    });
    const revision = database.readRun().revision;
    const sink = new WorkflowAgentTelemetrySink(database, {
      limits: { retainedActivities: 3, activityBytes: 1_024 },
    });
    const base = {
      executionId: attempt.executionId!,
      operationId: operation.operationId,
      attemptId: attempt.attemptId,
    };
    for (let sequence = 1; sequence <= 5; sequence++) {
      await sink.emit({
        ...base,
        sequence,
        at: later(database.readRun().revision + sequence),
        type: "result-log",
        message: `Finding ${sequence}`,
      });
    }
    await sink.emit({
      ...base,
      sequence: 6,
      at: later(database.readRun().revision + 6),
      type: "model-end",
      turn: 1,
      usage: {
        inputTokens: 100,
        outputTokens: 25,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        providerRequests: 1,
        cost: 0.01,
        elapsedMs: 50,
        complete: true,
      },
    });

    expect(database.readRun().revision).toBe(revision);
    expect(database.readAgentTelemetry(attempt.attemptId)).toMatchObject({
      phase: "idle",
      activityCount: 6,
      omittedActivityCount: 3,
      progress: {
        usage: {
          inputTokens: 100,
          outputTokens: 25,
          providerRequests: 1,
          cost: 0.01,
        },
      },
    });
    expect(database.listRecentAgentActivities(attempt.attemptId, 64)
      .map(activity => activity.type)).toEqual([
        "result-log",
        "result-log",
        "model-end",
      ]);
    const projection = readWorkflowRunProjection(database, fixture.snapshot);
    const projectedAttempt = projection.observability.attempts[0]!;
    expect(projectedAttempt.attemptId).toBe(attempt.attemptId);
    expect(projectedAttempt.agent?.recentActivity.some(
      activity => activity.summary === "Result · Finding 5",
    )).toBe(true);
    database.validateIntegrity();
  });

  it("coalesces transient model and tool telemetry without losing reduced state", async () => {
    const fixture = createRunningDatabase();
    const database = fixture.database;
    const operation = database.claimOperation({
      expectedRevision: database.readRun().revision,
      scopeId: database.readRun().rootScopeId,
      cursor: 0,
      kind: "agent",
      sourceSite: "site-agent-coalescing",
      semanticInputHash: hash("agent-coalescing-input"),
      at: later(database.readRun().revision + 1),
    }).operation;
    const attempt = database.insertAttempt(database.readRun().revision, {
      attemptId: "attempt_agent_coalescing",
      runId: database.readRun().runId,
      operationId: operation.operationId,
      number: 1,
      effect: "agent",
      executionId: "execution_agent_coalescing",
      status: "running",
      usage: {},
      createdAt: later(database.readRun().revision + 1),
      updatedAt: later(database.readRun().revision + 1),
    });
    const sink = new WorkflowAgentTelemetrySink(database);
    const base = {
      executionId: attempt.executionId!,
      operationId: operation.operationId,
      attemptId: attempt.attemptId,
    };
    const start = database.readRun().revision + 2;
    await sink.emit({ ...base, sequence: 1, at: later(start), type: "execution-start" });
    await sink.emit({
      ...base,
      sequence: 2,
      at: later(start + 1),
      type: "model-start",
      model: "test/model",
      turn: 1,
    });
    await sink.emit({
      ...base,
      sequence: 3,
      at: later(start + 2),
      type: "tool-start",
      toolCallId: "call_custom|ctc_coalesced",
      toolName: "read",
    });
    await sink.emit({
      ...base,
      sequence: 4,
      at: later(start + 3),
      type: "tool-end",
      toolCallId: "call_custom|ctc_coalesced",
      toolName: "read",
      isError: false,
    });
    await sink.emit({
      ...base,
      sequence: 5,
      at: later(start + 4),
      type: "model-end",
      turn: 1,
      usage: {
        inputTokens: 50,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        providerRequests: 1,
        cost: 0,
        elapsedMs: 10,
        complete: true,
      },
    });
    await sink.emit({
      ...base,
      sequence: 6,
      at: later(start + 5),
      type: "finish-requested",
      toolCallId: "call_finish|fc_finish",
    });
    await sink.emit({
      ...base,
      sequence: 7,
      at: later(start + 6),
      type: "finish-committed",
      finish: {
        toolCallId: "call_finish|fc_finish",
        schemaHash: sha256("finish-schema"),
        value: { result: "done" },
        artifacts: [],
        committedAt: later(start + 6),
      },
    });
    await sink.emit({
      ...base,
      sequence: 8,
      at: later(start + 7),
      type: "termination",
      outcome: "finished",
    });

    expect(database.readAgentTelemetry(attempt.attemptId)).toMatchObject({
      phase: "finished",
      activityCount: 4,
      progress: {
        modelTurn: 1,
        toolCount: 1,
        usage: { inputTokens: 50, outputTokens: 10, providerRequests: 1 },
      },
    });
    const activities = database.listRecentAgentActivities(attempt.attemptId, 64);
    expect(activities.map(activity => activity.type)).toEqual([
      "execution-start",
      "model-end",
      "finish-committed",
      "termination",
    ]);
    expect(activities[2]?.payload).toMatchObject({
      toolCallId: "call_finish|fc_finish",
    });
    database.validateIntegrity();
  });
});

function createDatabase(options: {
  project?: {
    liveAuthority: ReturnType<typeof btrfsAuthority>;
    launchActionId: string;
    launchObjectId: string;
  };
} = {}) {
  const root = temporaryRoot();
  const policy = defaultWorkflowRegistryPolicy(root, "user");
  const ref: WorkflowDefinitionRef = {
    id: "user:simple",
    namespace: "user",
    name: "simple",
    description: SIMPLE_PARSED.metadata.description,
    input: SIMPLE_PARSED.metadata.input,
    output: SIMPLE_PARSED.metadata.output,
    exposure: "human",
    policy,
    path: path.join(root, "simple.flow.ts"),
    source: SIMPLE_SOURCE,
    sourceHash: SIMPLE_PARSED.sourceHash,
    definitionHash: workflowDefinitionHash("user:simple", SIMPLE_PARSED),
    parsed: SIMPLE_PARSED,
  };
  const snapshot = createWorkflowInvocationSnapshot(ref, { value: "hello" }, {
    authority: "user",
    projectTrusted: false,
  });
  const databasePath = path.join(root, "run.sqlite");
  const database = track(WorkflowRunDatabase.create(databasePath, {
    runId: "flow_test_test",
    snapshot,
    projectBinding: options.project
      ? {
          runId: "flow_test_test",
          projectId: workflowHostProjectId({
            canonicalRoot: root,
            liveAuthority: options.project.liveAuthority,
          }),
          canonicalRoot: root,
          cwdRelative: ".",
          liveAuthority: options.project.liveAuthority,
          storageFilesystemUuid:
            options.project.liveAuthority.filesystemUuid,
          storageMetadataUuid: options.project.liveAuthority.metadataUuid,
          bootstrapFormat: "pi-workflow-btrfs-project",
          launchActionId: options.project.launchActionId,
          launchObjectId: options.project.launchObjectId,
          admittedAt: "2026-01-01T00:00:00.000Z",
        }
      : workflowTestProjectBinding(
          "flow_test_test",
          "2026-01-01T00:00:00.000Z",
        ),
    routeSnapshotHash: hash("routes"),
    staticResourcesHash: hash("static-resources"),
    contextIdentityHash: hash("context"),
    origin: {
      kind: "interactive",
      authority: "user",
      mode: "await",
      sessionId: "database-test",
      projectRoot: root,
    },
    safety: safety(),
    createdAt: NOW,
  }));
  return { root, databasePath, database, snapshot };
}

function createRunningDatabase() {
  const fixture = createDatabase();
  fixture.database.transitionRun(1, { status: "running", at: later(1) });
  return fixture;
}

function causalLaneSeed(
  database: WorkflowRunDatabase,
  owner: WorkflowOperationRecord,
  spec: { childKind: Exclude<WorkflowScopeKind, "root">; laneKey?: string },
) {
  const scope = database.readScope(owner.scopeId)!;
  const previous = owner.cursor === 0
    ? scope.seedKey
    : database.listScopeCalls(scope.scopeId)[owner.cursor - 1]!.callKey;
  return workflowLaneSeed({
    parentPreviousCallKey: previous,
    ownerOperationPath: owner.path,
    ownerKind: owner.kind as "parallel" | "map" | "candidate",
    childKind: spec.childKind,
    ...(spec.laneKey !== undefined ? { laneKey: spec.laneKey } : {}),
  });
}

function causalCallKey(
  database: WorkflowRunDatabase,
  operation: WorkflowOperationRecord,
  input: {
    previousCallKey: string;
    semanticKey: string;
    outcome: WorkflowScopeCallRecord["outcome"];
    completionAuthority: Exclude<WorkflowScopeCallRecord["completionAuthority"], "structural-join">;
    replayPolicy: WorkflowScopeCallRecord["replayPolicy"];
    result: JsonValue;
  },
) {
  return workflowFreshCallKey({
    runId: database.readRun().runId,
    previousCallKey: input.previousCallKey,
    operation: workflowOperationIdentity(operation),
    semanticKey: input.semanticKey,
    outcome: input.outcome,
    completionAuthority: input.completionAuthority,
    replayPolicy: input.replayPolicy,
    result: input.result,
  });
}

function causalJoinKey(
  operation: WorkflowOperationRecord,
  input: {
    previousCallKey: string;
    semanticKey: string;
    policyHash: string;
    outputOrder: string[];
    lanes: Array<Pick<WorkflowStructuralJoinLaneRecord, "laneKey" | "terminalKey" | "outcome">>;
    result: JsonValue;
  },
) {
  return workflowStructuralJoinKey({
    ...input,
    operation: workflowOperationIdentity(operation),
  });
}

function completeRootEffect(
  database: WorkflowRunDatabase,
  scopeId: string,
  cursor: number,
  kind: "agent" | "command" | "measure" | "verify" | "accept" | "reject" | "apply",
  previousCallKey: string,
  label: string,
  result: JsonValue,
) {
  const claimed = database.claimOperation({
    expectedRevision: database.readRun().revision,
    scopeId,
    cursor,
    kind,
    sourceSite: `site-${label}`,
    semanticInputHash: hash(`${label}-input`),
    at: later(database.readRun().revision + 1),
  }).operation;
  const semanticKey = hash(`${label}-semantic`);
  const completionAuthority = kind === "agent" ? "finish-work" as const : "host-effect" as const;
  const replayPolicy = kind === "apply" ? "never" as const : "immutable" as const;
  const callKey = causalCallKey(database, claimed, {
    previousCallKey,
    semanticKey,
    outcome: "success",
    completionAuthority,
    replayPolicy,
    result,
  });
  database.completeCall({
    expectedRevision: database.readRun().revision,
    operationId: claimed.operationId,
    previousCallKey,
    semanticKey,
    callKey,
    outcome: "success",
    completionAuthority,
    replayPolicy,
    result,
    at: later(database.readRun().revision + 1),
  });
  return { operation: database.readOperation(claimed.operationId)!, callKey };
}

function createFrozenCandidate(changedPaths: string[]) {
  const fixture = createRunningDatabase();
  const database = fixture.database;
  const rootScopeId = database.readRun().rootScopeId;
  const operation = database.claimOperation({
    expectedRevision: database.readRun().revision,
    scopeId: rootScopeId,
    cursor: 0,
    kind: "candidate",
    sourceSite: "site-candidate",
    semanticInputHash: hash("candidate-input"),
    at: later(database.readRun().revision + 1),
  }).operation;
  const bodySeed = causalLaneSeed(database, operation, { childKind: "candidate-body" });
  const body = database.createChildScopes(database.readRun().revision, operation.operationId, [{
    kind: "candidate-body",
    seedKey: bodySeed,
  }], later(database.readRun().revision + 1)).scopes[0]!;
  const workspacePlan = workflowTestWorkspacePlan(database, "frozen");
  const workspace = database.createCandidateWorkspace({
    expectedRevision: database.readRun().revision,
    workspaceId: "candidate_workspace_test",
    candidateOperationId: operation.operationId,
    bodyScopeId: body.scopeId,
    ...workspacePlan,
    writeScope: { allow: ["src"] },
    writeScopeHash: hash("candidate-write-scope"),
    at: later(database.readRun().revision + 1),
  });
  const baseObject = database.readSubvolumeObject(workspace.baseObjectId)!;
  const workspaceObject = publishWorkflowTestObject(database, {
    actionId: workspace.initialActionId,
    objectId: workspace.initialObjectId,
    sourceObjectId: baseObject.objectId,
    sourceAuthority: baseObject.authority,
    role: "workspace",
    readOnly: false,
    ownerKind: "workspace-epoch",
    ownerId: `${workspace.workspaceId}_1`,
    at: later(database.readRun().revision + 1),
  });
  database.activateWorkspaceEpoch({
    workspaceId: workspace.workspaceId,
    epoch: 1,
    objectId: workspaceObject.objectId,
    at: later(database.readRun().revision + 1),
  });
  database.completeScope({
    expectedRevision: database.readRun().revision,
    scopeId: body.scopeId,
    status: "completed",
    terminalKey: bodySeed,
    at: later(database.readRun().revision + 1),
  });
  const authority = storeArtifact(database, "candidate-authority");
  const changes = storeArtifact(database, "candidate-changes");
  const finalSuffix = stableHash({
    workspaceId: workspace.workspaceId,
    kind: "candidate-object",
  }).slice(7, 39);
  const finalObject = publishWorkflowTestObject(database, {
    actionId: `subvol_action_${finalSuffix}`,
    objectId: `obj_${finalSuffix}`,
    sourceObjectId: workspaceObject.objectId,
    sourceAuthority: workspaceObject.authority,
    role: "candidate",
    readOnly: true,
    ownerKind: "candidate",
    ownerId: operation.operationId,
    at: later(database.readRun().revision + 1),
  });
  const pathStates = [...changedPaths].sort().map((entryPath, ordinal) => {
    const launchFingerprint = {
      format: "pi-workflow-path-v1",
      kind: "absent",
    };
    const finalFingerprint = {
      format: "pi-workflow-path-v1",
      kind: "file",
      mode: 0o644,
      uid: 1000,
      gid: 1000,
      xattrs: [],
      bytes: 1,
      digest: hash(`candidate-path:${entryPath}`),
    };
    return {
      ordinal,
      path: entryPath,
      launchFingerprint,
      launchFingerprintHash: stableHash(launchFingerprint),
      finalFingerprint,
      finalFingerprintHash: stableHash(finalFingerprint),
      lastMutationId: `mutation_${stableHash(entryPath).slice(7, 39)}`,
    };
  });
  const candidate = database.freezeCandidate({
    expectedRevision: database.readRun().revision,
    workspaceId: "candidate_workspace_test",
    bodyTerminalKey: bodySeed,
    finalObjectId: finalObject.objectId,
    mutationHead: workspace.inheritedMutationHead,
    lineageHash: hash("candidate-lineage"),
    output: { summary: "candidate output" },
    pathStates,
    authorityArtifactDigest: authority.digest,
    changesArtifactDigest: changes.digest,
    at: later(database.readRun().revision + 1),
  });
  const candidateLanes = [{
    laneKey: "candidate",
    scopeId: body.scopeId,
    terminalKey: bodySeed,
    outcome: "success" as const,
  }];
  const candidateResult = { candidateId: candidate.candidateId, changedPaths };
  const candidateCallKey = causalJoinKey(operation, {
    previousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
    semanticKey: hash("candidate-semantic"),
    policyHash: hash("candidate-policy"),
    outputOrder: ["candidate"],
    lanes: candidateLanes,
    result: candidateResult,
  });
  database.completeStructuralJoin({
    expectedRevision: database.readRun().revision,
    operationId: operation.operationId,
    previousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
    semanticKey: hash("candidate-semantic"),
    callKey: candidateCallKey,
    joinKey: candidateCallKey,
    kind: "candidate",
    policyHash: hash("candidate-policy"),
    outputOrder: ["candidate"],
    lanes: candidateLanes,
    result: candidateResult,
    at: later(database.readRun().revision + 1),
  });
  database.validateIntegrity();
  return { ...fixture, rootScopeId, candidate, candidateCallKey };
}

function storeArtifact(database: WorkflowRunDatabase, label: string) {
  const digest = hash(`artifact-${label}`);
  return database.insertArtifact(database.readRun().revision, {
    digest,
    runId: database.readRun().runId,
    kind: label,
    mediaType: "application/json",
    bytes: 2,
    bodyPath: `artifacts/${digest.slice(7)}`,
    metadata: {},
    createdAt: later(database.readRun().revision + 1),
  });
}

function measurementProfile(root: string): MeasurementProfileSnapshot {
  const definition = {
    name: "bench",
    description: "Measure parser latency and peak memory.",
    argv: ["/usr/bin/true"],
    timeoutMs: 30_000,
    outputs: {
      latency: { extract: { kind: "json-path" as const, path: "$.latency" } },
      memory: { extract: { kind: "json-path" as const, path: "$.memory" } },
    },
  };
  return {
    ...definition,
    id: "user:bench",
    namespace: "user",
    path: path.join(root, "bench.json"),
    hash: stableHash({ namespace: "user", definition }),
  };
}

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-database-"));
  roots.push(root);
  return root;
}

function track<T extends { close(): void }>(database: T): T {
  open.add(database);
  return database;
}

function hash(value: string): string { return sha256(value); }

function btrfsAuthority(subvolumeUuid: string, readOnly: boolean) {
  return {
    format: "pi-workflow-btrfs-physical-authority" as const,
    filesystemUuid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    metadataUuid: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    subvolumeUuid,
    parentUuid: "00000000-0000-0000-0000-000000000000",
    receivedUuid: "00000000-0000-0000-0000-000000000000",
    readOnly,
  };
}

function btrfsInspection(input: {
  subvolumeUuid: string;
  parentUuid: string;
  readOnly: boolean;
}) {
  return {
    ...btrfsAuthority(input.subvolumeUuid, input.readOnly),
    format: "pi-workflow-btrfs-inspection" as const,
    parentUuid: input.parentUuid,
    subvolumeId: "256",
    generation: "10",
    changeTransaction: "10",
    creationTransaction: "9",
    rootItemFlags: input.readOnly ? "1" : "0",
  };
}

function registerBtrfsProject(
  database: WorkflowRunDatabase,
  canonicalRoot: string,
  liveAuthority: ReturnType<typeof btrfsAuthority>,
  launchActionId: string,
  launchObjectId: string,
) {
  return database.registerProjectBinding({
    runId: database.readRun().runId,
    projectId: workflowHostProjectId({ canonicalRoot, liveAuthority }),
    canonicalRoot,
    cwdRelative: ".",
    liveAuthority,
    storageFilesystemUuid: liveAuthority.filesystemUuid,
    storageMetadataUuid: liveAuthority.metadataUuid,
    bootstrapFormat: "pi-workflow-btrfs-project",
    launchActionId,
    launchObjectId,
    admittedAt: later(0),
  });
}

function later(seconds: number): string {
  return new Date(Date.parse(NOW) + seconds * 1_000).toISOString();
}

function safety() {
  return {
    concurrency: 4,
    maximumAgentLaunches: 100,
    memoryBytes: 1024 * 1024 * 1024,
    tasks: 128,
    cpuQuotaPercent: 400,
    cpuWeight: 100,
    outputBytes: 64 * 1024 * 1024,
    commandTimeoutMs: 60_000,
  };
}
