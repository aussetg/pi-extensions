import { describe, expect, it } from "vitest";
import {
  WORKFLOW_RUN_DATABASE_FORMAT_VERSION,
  WORKFLOW_RUN_DATABASE_SQL,
} from "../src/persistence/run-database-schema.js";
import { stableHash } from "../src/utils/hashes.js";
import {
  workflowTerminalCheckpointObjectEvidence,
  workflowTerminalWorkspaceObjectEvidence,
} from "../src/runtime/proposal-terminal-cleanup.js";
import {
  normalizeWorkspaceCheckpoint,
  WorkflowWorkspaceGraph,
} from "../src/workspaces/workspace-graph.js";
import {
  deriveWorkflowRootWorkspaceIdentity,
  openWorkflowOrdinaryRootWorkspace,
  workflowHasAgentOperations,
} from "../src/workspaces/root-workspace.js";
import type {
  WorkflowBtrfsLaunchAuthority,
  WorkflowBtrfsProjectStorage,
} from "../src/workspaces/btrfs-project-storage.js";
import type {
  WorkflowSubvolumeActionRecord,
  WorkflowSubvolumeObjectRecord,
} from "../src/persistence/run-database-types.js";
import {
  btrfsPhysicalAuthority,
  btrfsSnapshotInspection,
  type BtrfsNativeHelper,
} from "../src/workspaces/btrfs-native.js";
import type {
  WorkflowRootWorkspaceInput,
} from "../src/workspaces/workspace-graph.js";
import {
  WorkflowRunDatabase,
} from "../src/persistence/run-database.js";
import type {
  WorkflowScopeWorkspaceRecord,
} from "../src/persistence/run-database-types.js";
import {
  inspectWorkflowWorkspaceCheckpoint,
  inspectWorkflowWorkspaceRoots,
} from "../src/workspaces/checkpoint-inspector.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HASH = `sha256:${"a".repeat(64)}`;

function checkpoint() {
  const body = {
    format: "pi-workflow-workspace-checkpoint" as const,
    checkpointId: `checkpoint_${"1".repeat(32)}`,
    operationId: `operation_${"2".repeat(32)}`,
    scopeId: `scope_${"3".repeat(32)}`,
    objectId: `obj_${"4".repeat(32)}`,
    stateHash: HASH,
    inventoryHash: HASH,
    changedPaths: ["README.md", "src/index.ts"],
    roots: [{
      semanticPath: ".",
      objectParent: "/storage/trees",
      projectRelative: ".",
      path: `/storage/trees/obj_${"4".repeat(32)}`,
      inspection: { readOnly: true },
      authorityHash: HASH,
      receiptHash: HASH,
    }],
    createdAt: "2026-07-18T12:00:00.000Z",
  };
  return {
    ...body,
    checkpointHash: stableHash(body),
  };
}

describe("runtime workspace checkpoints", () => {
  it("normalizes the settlement-independent checkpoint contract", () => {
    expect(normalizeWorkspaceCheckpoint(checkpoint())).toEqual(checkpoint());
  });

  it("keeps snapshot syscall evidence out of stable inspection", () => {
    const captured = inspection({
      subvolumeUuid: uuid("6"),
      parentUuid: uuid("5"),
      readOnly: true,
    });
    expect(btrfsSnapshotInspection({
      ...captured,
      snapshotIoctlErrno: 0,
    })).toEqual(captured);
  });

  it("binds graph checkpoints into terminal cleanup evidence", () => {
    const captured = inspection({
      subvolumeUuid: uuid("6"),
      parentUuid: uuid("5"),
      readOnly: true,
    });
    const objectId = `obj_${"4".repeat(32)}`;
    const checkpointId = `checkpoint_${"1".repeat(32)}`;
    const objectParent = `/storage/runs/${RUN_ID}/trees`;
    const database = {
      listPhysicalWorkspaceCheckpoints: () => [{
        checkpointId,
        runId: RUN_ID,
        checkpointHash: HASH,
        objectId,
        roots: [{
          semanticPath: ".",
          objectParent,
          objectPath: `${objectParent}/${objectId}`,
          inspection: captured,
          authorityHash: stableHash(btrfsPhysicalAuthority(captured)),
          receiptHash: HASH,
        }],
      }],
    } as unknown as Pick<
      WorkflowRunDatabase,
      "listPhysicalWorkspaceCheckpoints"
    >;
    const evidence = workflowTerminalCheckpointObjectEvidence(
      database,
      {
        runId: RUN_ID,
        storeRoot: "/storage",
        auxiliaryRoots: [],
      } as never,
    );
    expect(evidence).toMatchObject([{
      semanticRoot: ".",
      objectId,
      role: "S",
      bindingHash: HASH,
      receiptHash: HASH,
      readOnly: true,
    }]);
    expect(evidence[0]?.inspectionHash)
      .toMatch(/^sha256:[a-f0-9]{64}$/u);
  });

  it("binds branch workspaces into terminal cleanup evidence", () => {
    const captured = inspection({
      subvolumeUuid: uuid("7"),
      parentUuid: uuid("6"),
      readOnly: false,
    });
    const objectId = `obj_${"8".repeat(32)}`;
    const objectParent = `/storage/runs/${RUN_ID}/trees`;
    const database = {
      listWorkspaceGenerations: () => [{
        generationId: `generation_${"9".repeat(32)}`,
        runId: RUN_ID,
        objectId,
        storageName: objectId,
        recordHash: HASH,
        roots: [{
          semanticPath: ".",
          objectParent,
          inspection: captured,
          authorityHash: stableHash(btrfsPhysicalAuthority(captured)),
          rootHash: HASH,
        }],
      }],
    } as unknown as Pick<
      WorkflowRunDatabase,
      "listWorkspaceGenerations"
    >;
    const evidence = workflowTerminalWorkspaceObjectEvidence(
      database,
      {
        runId: RUN_ID,
        storeRoot: "/storage",
        auxiliaryRoots: [],
      } as never,
    );
    expect(evidence).toMatchObject([{
      semanticRoot: ".",
      objectId,
      role: "R",
      bindingHash: HASH,
      receiptHash: HASH,
      readOnly: false,
    }]);
  });

  it("rejects the superseded proposal transition field", () => {
    expect(() =>
      normalizeWorkspaceCheckpoint({
        ...checkpoint(),
        transitionId: `transition_${"5".repeat(32)}`,
      })
    ).toThrow("Workspace checkpoint is invalid");
  });

  it("stores no proposal transition in the physical checkpoint table", () => {
    expect(WORKFLOW_RUN_DATABASE_FORMAT_VERSION).toBe(6);
    const table = WORKFLOW_RUN_DATABASE_SQL.match(
      /CREATE TABLE physical_workspace_checkpoints \(([\s\S]*?)\n\) STRICT;/u,
    )?.[1];
    expect(table).toBeDefined();
    expect(table).not.toContain("transition_id");
  });

  it("replays a durable join after the parent advances its checkpoint", () => {
    const runId = `flow_${"1".repeat(32)}`;
    const scopeId = `scope_${"2".repeat(32)}`;
    const operationId = `operation_${"3".repeat(32)}`;
    const forkCheckpointId = `checkpoint_${"4".repeat(32)}`;
    const currentCheckpointId = `checkpoint_${"5".repeat(32)}`;
    const edgeId = `edge_${stableHash({
      format: "pi-workflow-join-resume-edge",
      operationId,
      parentScopeId: scopeId,
      checkpointId: forkCheckpointId,
    }).slice(7, 39)}`;
    const workspace = {
      scopeId,
      runId,
      generationId: `generation_${"6".repeat(32)}`,
      objectId: `obj_${"7".repeat(32)}`,
      currentCheckpointId,
      state: "mutable" as const,
      authorityHash: HASH,
      createdAt: "2026-07-18T12:00:00.000Z",
      updatedAt: "2026-07-18T12:01:00.000Z",
      recordHash: HASH,
    };
    const database = Object.create(
      WorkflowRunDatabase.prototype,
    ) as WorkflowRunDatabase;
    Object.defineProperties(database, {
      database: {
        value: {
          prepare: () => ({
            get: () => ({
              edge_id: edgeId,
              run_id: runId,
              kind: "join",
              operation_id: operationId,
              parent_scope_id: scopeId,
              child_scope_id: null,
              source_checkpoint_id: forkCheckpointId,
              target_checkpoint_id: null,
              created_at: "2026-07-18T12:00:30.000Z",
              edge_hash: HASH,
            }),
          }),
        },
      },
      readScopeWorkspace: { value: () => workspace },
      readOperation: {
        value: () => ({ operationId, scopeId }),
      },
      readPhysicalWorkspaceCheckpoint: {
        value: () => ({
          checkpointId: forkCheckpointId,
          runId,
          scopeId,
        }),
      },
    });

    expect(database.resumeScopeWorkspaceAtJoin({
      scopeId,
      operationId,
      forkCheckpointId,
      at: "2026-07-18T12:02:00.000Z",
    })).toBe(workspace);
  });

  it("journals mutable checkpoint replacement without archive state", () => {
    const workspace = WORKFLOW_RUN_DATABASE_SQL.match(
      /CREATE TABLE scope_workspaces \(([\s\S]*?)\n\) STRICT;/u,
    )?.[1];
    const generations = WORKFLOW_RUN_DATABASE_SQL.match(
      /CREATE TABLE workspace_generations \(([\s\S]*?)\n\) STRICT;/u,
    )?.[1];
    const replacements = WORKFLOW_RUN_DATABASE_SQL.match(
      /CREATE TABLE workspace_replacements \(([\s\S]*?)\n\) STRICT;/u,
    )?.[1];
    expect(workspace).toContain("generation_id TEXT NOT NULL UNIQUE");
    expect(generations).toContain(
      "source_checkpoint_id TEXT REFERENCES physical_workspace_checkpoints",
    );
    expect(replacements).toContain(
      "state TEXT NOT NULL CHECK (state IN ('pending', 'prepared', 'active', 'retired'))",
    );
    expect(replacements).not.toContain("archive");
    expect(replacements).not.toContain("write_paths");
    expect(WORKFLOW_RUN_DATABASE_SQL).toContain(
      "CREATE UNIQUE INDEX workspace_generations_one_active",
    );
    expect(WORKFLOW_RUN_DATABASE_SQL).toContain(
      "UNIQUE (run_id, operation_id)",
    );
  });

  it("contains no archive-based optimization rollback", async () => {
    const source = await fs.promises.readFile(path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "src",
      "proposals",
      "coding-physical.ts",
    ), "utf8");
    expect(source).not.toContain("/usr/bin/tar");
    expect(source).not.toContain("prepareExperimentArchiveDirectory");
    expect(source).not.toContain("createExperimentArchive");
    expect(source).not.toContain("experimentRestorePaths");
    expect(source).toContain("replaceScopeWorkspaceFromCheckpoint");
  });

  it("derives deterministic replacement identities", () => {
    const source = fs.readFileSync(path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "src",
      "persistence",
      "run-database.ts",
    ), "utf8");
    expect(source).toContain(
      'format: "pi-workflow-workspace-replacement"',
    );
    expect(source).toContain('kind: "generation"');
    expect(source).toContain('kind: "object"');
  });

  it("requires every completed agent and handoff to name a checkpoint", () => {
    const operations = WORKFLOW_RUN_DATABASE_SQL.match(
      /CREATE TABLE operations \(([\s\S]*?)\n\) STRICT;/u,
    )?.[1];
    const handoffs = WORKFLOW_RUN_DATABASE_SQL.match(
      /CREATE TABLE agent_handoffs \(([\s\S]*?)\n\) STRICT;/u,
    )?.[1];
    expect(operations).toContain(
      "kind != 'agent' OR status != 'completed' OR checkpoint_id IS NOT NULL",
    );
    expect(handoffs).toContain("checkpoint_id TEXT NOT NULL");
  });

  it("inspects immutable Q and S without proposal transition authority", async () => {
    const temporary = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-checkpoint-"),
    );
    try {
      const source = path.join(temporary, "source");
      const checkpointRoot = path.join(temporary, "checkpoint");
      await Promise.all([
        fs.promises.mkdir(source),
        fs.promises.mkdir(checkpointRoot),
      ]);
      await Promise.all([
        fs.promises.writeFile(path.join(source, "same.txt"), "same\n"),
        fs.promises.writeFile(path.join(checkpointRoot, "same.txt"), "same\n"),
        fs.promises.writeFile(path.join(source, "changed.txt"), "before\n"),
        fs.promises.writeFile(path.join(checkpointRoot, "changed.txt"), "after\n"),
        fs.promises.writeFile(path.join(checkpointRoot, "created.txt"), "new\n"),
      ]);
      const sourceRoot = checkpointRootRecord(source, "5");
      const capturedRoot = checkpointRootRecord(checkpointRoot, "6");
      const metadata = await inspectWorkflowWorkspaceCheckpoint({
        sourceRoots: [sourceRoot],
        checkpointRoots: [capturedRoot],
        operationId: `operation_${"2".repeat(32)}`,
        scopeId: `scope_${"3".repeat(32)}`,
        objectId: `obj_${"4".repeat(32)}`,
        signal: new AbortController().signal,
      });
      expect(metadata.changedPaths).toEqual(["changed.txt", "created.txt"]);
      expect(metadata.stateHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(metadata.inventoryHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
    } finally {
      await fs.promises.rm(temporary, { recursive: true, force: true });
    }
  });

  it("verifies a staged mutable replacement against immutable Q", async () => {
    const temporary = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-replacement-"),
    );
    try {
      const source = path.join(temporary, "source");
      const replacement = path.join(temporary, "replacement");
      await Promise.all([
        fs.promises.mkdir(source),
        fs.promises.mkdir(replacement),
      ]);
      await Promise.all([
        fs.promises.writeFile(path.join(source, "state.txt"), "old\n"),
        fs.promises.writeFile(path.join(replacement, "state.txt"), "best\n"),
      ]);
      const sourceRoot = checkpointRootRecord(source, "5");
      const mutableRoot = {
        ...checkpointRootRecord(replacement, "6"),
        inspection: inspection({
          subvolumeUuid: uuid("6"),
          parentUuid: uuid("4"),
          readOnly: false,
        }),
      };
      const metadata = await inspectWorkflowWorkspaceRoots({
        sourceRoots: [sourceRoot],
        roots: [mutableRoot],
        operationId: `operation_${"2".repeat(32)}`,
        scopeId: `scope_${"3".repeat(32)}`,
        objectId: `obj_${"4".repeat(32)}`,
        signal: new AbortController().signal,
      });
      expect(metadata.changedPaths).toEqual(["state.txt"]);
      expect(metadata.inventoryHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
    } finally {
      await fs.promises.rm(temporary, { recursive: true, force: true });
    }
  });
});

function checkpointRootRecord(root: string, digit: string) {
  return {
    semanticPath: ".",
    objectParent: path.dirname(root),
    projectRelative: ".",
    path: root,
    inspection: inspection({
      subvolumeUuid: uuid(digit),
      parentUuid: uuid("1"),
      readOnly: true,
    }),
    authorityHash: HASH,
    receiptHash: HASH,
  };
}

const RUN_ID = `flow_${"1".repeat(32)}`;
const ROOT_SCOPE_ID = `scope_${"2".repeat(32)}`;
const Q_OBJECT_ID = `obj_${"3".repeat(32)}`;

describe("universal root workspace authority", () => {
  it("requires a root workspace exactly when the workflow has agents", () => {
    expect(workflowHasAgentOperations({
      operations: [{ method: "command" }, { method: "ask" }],
    })).toBe(false);
    expect(workflowHasAgentOperations({
      operations: [{ method: "command" }, { method: "agent" }],
    })).toBe(true);
  });

  it("derives stable, domain-separated Q-to-W identities", () => {
    const input = {
      runId: RUN_ID,
      rootScopeId: ROOT_SCOPE_ID,
      sourceObjectId: Q_OBJECT_ID,
      sourceBindingHash: HASH,
    };
    const identity = deriveWorkflowRootWorkspaceIdentity(input);
    expect(deriveWorkflowRootWorkspaceIdentity(input)).toEqual(identity);
    expect(identity.actionId).toMatch(/^subvol_action_[a-f0-9]{32}$/u);
    expect(identity.objectId).toMatch(/^obj_[a-f0-9]{32}$/u);
    expect(identity.objectId).not.toBe(Q_OBJECT_ID);
    expect(identity.lineageHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
  });

  it("opens one mutable ordinary W as an exact child of immutable Q", async () => {
    const sourceInspection = inspection({
      subvolumeUuid: uuid("1"),
      parentUuid: uuid("0"),
      readOnly: true,
    });
    const workspaceInspection = inspection({
      subvolumeUuid: uuid("2"),
      parentUuid: sourceInspection.subvolumeUuid,
      readOnly: false,
    });
    const source = object({
      objectId: Q_OBJECT_ID,
      role: "launch",
      lifecycle: "retained",
      sourceObjectId: undefined,
      inspection: sourceInspection,
      authority: authority(sourceInspection),
      bindingHash: HASH,
    });
    const identity = deriveWorkflowRootWorkspaceIdentity({
      runId: RUN_ID,
      rootScopeId: ROOT_SCOPE_ID,
      sourceObjectId: Q_OBJECT_ID,
      sourceBindingHash: HASH,
    });
    const workspace = object({
      objectId: identity.objectId,
      role: "workspace",
      lifecycle: "active",
      sourceObjectId: Q_OBJECT_ID,
      creationActionId: identity.actionId,
      inspection: workspaceInspection,
      authority: authority(workspaceInspection),
      bindingHash: `sha256:${"b".repeat(64)}`,
    });
    const actions: WorkflowSubvolumeActionRecord[] = [];
    let snapshotInput: Record<string, unknown> | undefined;
    let opened: (WorkflowRootWorkspaceInput & {
      signal: AbortSignal;
    }) | undefined;
    const storage = {
      runId: RUN_ID,
      catalog: {
        listSubvolumeActions: () => actions,
      },
      objects: {
        treesDir: "/storage/trees",
        validateObject: async (value: WorkflowSubvolumeObjectRecord) =>
          value.inspection,
        createSnapshot: async (value: Record<string, unknown>) => {
          snapshotInput = value;
          actions.push(action(identity, source));
          return workspace;
        },
        objectPath: (value: WorkflowSubvolumeObjectRecord) =>
          `/storage/trees/${value.objectId}`,
      },
    } as unknown as Pick<
      WorkflowBtrfsProjectStorage,
      "runId" | "catalog" | "objects"
    >;
    const graph = {
      openRootWorkspace: async (value: WorkflowRootWorkspaceInput & {
        signal: AbortSignal;
      }) => {
        opened = value;
      },
    } as Pick<WorkflowWorkspaceGraph, "openRootWorkspace">;
    const launch = {
      binding: {
        runId: RUN_ID,
        launchObjectId: Q_OBJECT_ID,
      },
      launch: source,
    } as WorkflowBtrfsLaunchAuthority;

    await expect(openWorkflowOrdinaryRootWorkspace({
      storage,
      launch,
      rootScopeId: ROOT_SCOPE_ID,
      graph,
      signal: new AbortController().signal,
    })).resolves.toEqual(workspace);
    expect(snapshotInput).toMatchObject({
      actionId: identity.actionId,
      objectId: identity.objectId,
      source: { kind: "object", objectId: Q_OBJECT_ID },
      role: "workspace",
      lifecycle: "active",
      readOnly: false,
      ownerKind: "workspace",
      ownerId: ROOT_SCOPE_ID,
    });
    expect(opened).toMatchObject({
      objectId: identity.objectId,
      lineageHash: identity.lineageHash,
      mutationHead: workspace.bindingHash,
      roots: [{
        semanticPath: ".",
        objectParent: "/storage/trees",
        projectRelative: ".",
        path: `/storage/trees/${identity.objectId}`,
        inspection: workspaceInspection,
      }],
    });
  });

  it("opens a root W without quotas when the filesystem has none", async () => {
    const workspaceInspection = inspection({
      subvolumeUuid: uuid("2"),
      parentUuid: uuid("1"),
      readOnly: false,
    });
    let durable: WorkflowScopeWorkspaceRecord | undefined;
    const generations = new Map<string, {
      generationId: string;
      state: "active";
      objectId: string;
      storageName: string;
      authorityHash: string;
      lineageHash: string;
      mutationHead: string;
      roots: unknown[];
    }>();
    let records = 0;
    const database = {
      readRun: () => ({
        runId: RUN_ID,
        rootScopeId: ROOT_SCOPE_ID,
      }),
      readScopeWorkspace: () => durable,
      listWorkspaceReplacements: () => [],
      readWorkspaceGeneration: (generationId: string) =>
        generations.get(generationId),
      listRunStorageQuotas: () => [],
      recordScopeWorkspace: (
        value: Omit<WorkflowScopeWorkspaceRecord, "runId" | "recordHash"> & {
          lineageHash: string;
          mutationHead: string;
          roots: unknown[];
        },
      ) => {
        records++;
        const { lineageHash, mutationHead, roots, ...workspace } = value;
        const body = { ...workspace, runId: RUN_ID };
        const next = {
          ...body,
          recordHash: stableHash({
            format: "pi-workflow-scope-workspace",
            ...body,
          }),
        };
        if (durable
          && (durable.objectId !== next.objectId
            || durable.authorityHash !== next.authorityHash)) {
          throw new Error("Scope workspace changed durable identity");
        }
        durable ??= next;
        generations.set(value.generationId, {
          generationId: value.generationId,
          state: "active",
          objectId: value.objectId,
          storageName: value.objectId,
          authorityHash: value.authorityHash,
          lineageHash,
          mutationHead,
          roots,
        });
        return durable;
      },
    } as unknown as WorkflowRunDatabase;
    const helper = {
      inspect: async () => workspaceInspection,
    } as unknown as BtrfsNativeHelper;
    const root = {
      objectId: `obj_${"8".repeat(32)}`,
      roots: [{
        semanticPath: ".",
        objectParent: "/storage/trees",
        projectRelative: ".",
        path: `/storage/trees/obj_${"8".repeat(32)}`,
        inspection: workspaceInspection,
      }],
      lineageHash: HASH,
      mutationHead: `sha256:${"b".repeat(64)}`,
      signal: new AbortController().signal,
    };
    const options = {
      database,
      helper,
      nativeRoot: "/runtime",
      cwdRelative: ".",
      assertStorageReserve: async () => ({
        capacityBytes: String(16 * 1024 ** 3),
        availableBytes: String(8 * 1024 ** 3),
        requiredBytes: String(1024 ** 3),
      }),
      inspect: async () => ({
        stateHash: HASH,
        inventoryHash: HASH,
        changedPaths: [],
      }),
    };

    await expect(
      new WorkflowWorkspaceGraph(options).openRootWorkspace(root),
    ).resolves.toBeUndefined();
    expect(records).toBe(1);
  });

  it("mounts current W read-only for a read agent without calling it Q", async () => {
    const workspaceInspection = inspection({
      subvolumeUuid: uuid("2"),
      parentUuid: uuid("1"),
      readOnly: false,
    });
    let durable: WorkflowScopeWorkspaceRecord | undefined;
    const accesses: Array<"read-only" | "read-write" | undefined> = [];
    const database = {
      readRun: () => ({
        runId: RUN_ID,
        rootScopeId: ROOT_SCOPE_ID,
      }),
      readScopeWorkspace: () => durable,
      listWorkspaceReplacements: () => [],
      readWorkspaceGeneration: () => undefined,
      listRunStorageQuotas: () => [{
        runId: RUN_ID,
        filesystemUuid: workspaceInspection.filesystemUuid,
        metadataUuid: workspaceInspection.metadataUuid,
        qgroupId: String((1n << 48n) | 1n),
        policyHash: HASH,
        maximumExclusiveBytes: String(4 * 1024 ** 3),
        state: "active",
        statusFlags: "1",
        referencedBytes: "0",
        exclusiveBytes: "0",
        receiptHash: HASH,
        observedAt: "2026-07-18T12:00:00.000Z",
        updatedAt: "2026-07-18T12:00:00.000Z",
      }],
      recordRunStorageQuota: () => undefined,
      recordRunStorageQuotaMember: () => undefined,
      recordScopeWorkspace: (
        value: Omit<WorkflowScopeWorkspaceRecord, "runId" | "recordHash"> & {
          lineageHash: string;
          mutationHead: string;
          roots: unknown[];
        },
      ) => {
        const {
          lineageHash: _lineageHash,
          mutationHead: _mutationHead,
          roots: _roots,
          ...workspace
        } = value;
        const body = { ...workspace, runId: RUN_ID };
        durable = {
          ...body,
          recordHash: stableHash({
            format: "pi-workflow-scope-workspace",
            ...body,
          }),
        };
        return durable;
      },
    } as unknown as WorkflowRunDatabase;
    const helper = {
      inspect: async () => workspaceInspection,
    } as unknown as BtrfsNativeHelper;
    const graph = new WorkflowWorkspaceGraph({
      database,
      helper,
      nativeRoot: "/runtime",
      cwdRelative: ".",
      inspect: async () => ({
        stateHash: HASH,
        inventoryHash: HASH,
        changedPaths: [],
      }),
      physicalClient: {
        inspectRunQuotaMember: async () => ({
          qgroupId: String((1n << 48n) | 1n),
          statusFlags: "1",
          referencedBytes: "0",
          exclusiveBytes: "0",
          maximumExclusiveBytes: String(4 * 1024 ** 3),
          relation: true,
          synced: true as const,
        }),
        retireSubvolume: async () => undefined,
      },
      assertStorageReserve: async () => ({
        capacityBytes: String(16 * 1024 ** 3),
        availableBytes: String(8 * 1024 ** 3),
        requiredBytes: String(1024 ** 3),
      }),
      createView: async input => {
        accesses.push(input.access);
        return {
          root: "/view/inventory",
          cwd: "/view/inventory",
          close: async () => undefined,
        };
      },
    });
    await graph.openRootWorkspace({
      objectId: `obj_${"8".repeat(32)}`,
      roots: [{
        semanticPath: ".",
        objectParent: "/storage/trees",
        projectRelative: ".",
        path: `/storage/trees/obj_${"8".repeat(32)}`,
        inspection: workspaceInspection,
      }],
      lineageHash: HASH,
      mutationHead: `sha256:${"b".repeat(64)}`,
      signal: new AbortController().signal,
    });

    const workspace = await graph.workspaceForScope({
      scopeId: ROOT_SCOPE_ID,
      access: "read",
      signal: new AbortController().signal,
    });

    expect(workspace).toMatchObject({
      mode: "read-only",
      root: "/workspace",
      hostRoot: "/view/inventory",
      workspace: {
        kind: "workspace",
        objectId: `obj_${"8".repeat(32)}`,
      },
    });
    expect(accesses).toEqual(["read-only"]);
  });

  it("rejects a W whose physical parent is not Q", async () => {
    const sourceInspection = inspection({
      subvolumeUuid: uuid("1"),
      parentUuid: uuid("0"),
      readOnly: true,
    });
    const badWorkspaceInspection = inspection({
      subvolumeUuid: uuid("2"),
      parentUuid: uuid("9"),
      readOnly: false,
    });
    const source = object({
      objectId: Q_OBJECT_ID,
      role: "launch",
      lifecycle: "retained",
      sourceObjectId: undefined,
      inspection: sourceInspection,
      authority: authority(sourceInspection),
      bindingHash: HASH,
    });
    const identity = deriveWorkflowRootWorkspaceIdentity({
      runId: RUN_ID,
      rootScopeId: ROOT_SCOPE_ID,
      sourceObjectId: Q_OBJECT_ID,
      sourceBindingHash: HASH,
    });
    const workspace = object({
      objectId: identity.objectId,
      role: "workspace",
      lifecycle: "active",
      sourceObjectId: Q_OBJECT_ID,
      creationActionId: identity.actionId,
      inspection: badWorkspaceInspection,
      authority: authority(badWorkspaceInspection),
      bindingHash: `sha256:${"b".repeat(64)}`,
    });
    const actions: WorkflowSubvolumeActionRecord[] = [];
    const storage = {
      runId: RUN_ID,
      catalog: { listSubvolumeActions: () => actions },
      objects: {
        treesDir: "/storage/trees",
        validateObject: async (value: WorkflowSubvolumeObjectRecord) =>
          value.inspection,
        createSnapshot: async () => {
          actions.push(action(identity, source));
          return workspace;
        },
        objectPath: (value: WorkflowSubvolumeObjectRecord) =>
          `/storage/trees/${value.objectId}`,
      },
    } as unknown as Pick<
      WorkflowBtrfsProjectStorage,
      "runId" | "catalog" | "objects"
    >;
    const launch = {
      binding: { runId: RUN_ID, launchObjectId: Q_OBJECT_ID },
      launch: source,
    } as WorkflowBtrfsLaunchAuthority;

    await expect(openWorkflowOrdinaryRootWorkspace({
      storage,
      launch,
      rootScopeId: ROOT_SCOPE_ID,
      graph: {
        openRootWorkspace: async () => undefined,
      },
      signal: new AbortController().signal,
    })).rejects.toThrow("W is not an exact derivative of Q");
  });

  it("admits a dedicated durable workspace action owner", () => {
    const table = WORKFLOW_RUN_DATABASE_SQL.match(
      /CREATE TABLE subvolume_actions \(([\s\S]*?)\n\) STRICT;/u,
    )?.[1];
    expect(table).toContain(
      "'launch', 'workspace', 'operation', 'checkpoint', 'run-deletion'",
    );
    expect(WORKFLOW_RUN_DATABASE_SQL).toContain(
      "CREATE UNIQUE INDEX subvolume_actions_one_root_workspace",
    );
  });
});

function uuid(digit: string): string {
  return `${digit.repeat(8)}-${digit.repeat(4)}-${digit.repeat(4)}-${
    digit.repeat(4)
  }-${digit.repeat(12)}`;
}

function inspection(input: {
  subvolumeUuid: string;
  parentUuid: string;
  readOnly: boolean;
}) {
  return {
    format: "pi-workflow-btrfs-inspection" as const,
    filesystemUuid: uuid("a"),
    metadataUuid: uuid("b"),
    subvolumeUuid: input.subvolumeUuid,
    parentUuid: input.parentUuid,
    receivedUuid: uuid("0"),
    readOnly: input.readOnly,
    subvolumeId: "256",
    generation: "1",
    changeTransaction: "1",
    creationTransaction: "1",
    rootItemFlags: input.readOnly ? "1" : "0",
  };
}

function authority(value: ReturnType<typeof inspection>) {
  return {
    format: "pi-workflow-btrfs-physical-authority" as const,
    filesystemUuid: value.filesystemUuid,
    metadataUuid: value.metadataUuid,
    subvolumeUuid: value.subvolumeUuid,
    parentUuid: value.parentUuid,
    receivedUuid: value.receivedUuid,
    readOnly: value.readOnly,
  };
}

function object(
  input: Partial<WorkflowSubvolumeObjectRecord> & Pick<
    WorkflowSubvolumeObjectRecord,
    | "objectId"
    | "role"
    | "lifecycle"
    | "inspection"
    | "authority"
    | "bindingHash"
  >,
): WorkflowSubvolumeObjectRecord {
  return {
    runId: RUN_ID,
    creationActionId: `subvol_action_${"4".repeat(32)}`,
    authorityHash: stableHash(input.authority),
    storageName: input.objectId,
    createdAt: "2026-07-18T12:00:00.000Z",
    ...input,
  };
}

function action(
  identity: ReturnType<typeof deriveWorkflowRootWorkspaceIdentity>,
  source: WorkflowSubvolumeObjectRecord,
): WorkflowSubvolumeActionRecord {
  return {
    actionId: identity.actionId,
    runId: RUN_ID,
    objectId: identity.objectId,
    kind: "snapshot",
    state: "committed",
    sourceObjectId: source.objectId,
    sourceAuthority: source.authority,
    sourceAuthorityHash: source.authorityHash,
    targetRole: "workspace",
    targetLifecycle: "active",
    targetName: identity.objectId,
    requestedReadOnly: false,
    ownerKind: "workspace",
    ownerId: ROOT_SCOPE_ID,
    syscallErrno: 0,
    intentAt: "2026-07-18T12:00:00.000Z",
    committedAt: "2026-07-18T12:00:00.000Z",
  };
}
