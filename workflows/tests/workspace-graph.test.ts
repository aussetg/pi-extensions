import { describe, expect, it } from "vitest";
import {
  WORKFLOW_RUN_DATABASE_FORMAT_VERSION,
  WORKFLOW_RUN_DATABASE_SQL,
} from "../src/persistence/run-database-schema.js";
import { stableHash } from "../src/utils/hashes.js";
import {
  workflowTerminalCheckpointObjectEvidence,
  normalizeWorkflowProposalFailedCleanupIntent,
  normalizeWorkflowProposalFailedCleanupReceipt,
  failedRunReasonHash,
  workflowTerminalObjectRetiresAtSettlement,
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
import {
  workflowCausalResultHash,
} from "../src/runtime/causal-identity.js";
import {
  workflowAgentReplayPolicy,
} from "../src/runtime/effect-adapters.js";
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

  it("retains immutable checkpoints through terminal settlement", () => {
    expect(workflowTerminalObjectRetiresAtSettlement("S")).toBe(false);
    for (const role of ["Q", "W", "R", "P", "C", "F"] as const) {
      expect(workflowTerminalObjectRetiresAtSettlement(role)).toBe(true);
    }
  });

  it("hashes failed-run cleanup intent and exact physical closure", () => {
    const objects = workflowTerminalCheckpointObjectEvidence(
      {
        listPhysicalWorkspaceCheckpoints: () => [{
          checkpointId: `checkpoint_${"1".repeat(32)}`,
          runId: RUN_ID,
          checkpointHash: HASH,
          objectId: `obj_${"2".repeat(32)}`,
          roots: [{
            semanticPath: ".",
            objectParent: `/storage/runs/${RUN_ID}/trees`,
            objectPath:
              `/storage/runs/${RUN_ID}/trees/obj_${"2".repeat(32)}`,
            inspection: inspection({
              subvolumeUuid: uuid("6"),
              parentUuid: uuid("5"),
              readOnly: true,
            }),
            authorityHash: stableHash(btrfsPhysicalAuthority(inspection({
              subvolumeUuid: uuid("6"),
              parentUuid: uuid("5"),
              readOnly: true,
            }))),
            receiptHash: HASH,
          }],
        }],
      } as never,
      {
        runId: RUN_ID,
        storeRoot: "/storage",
        auxiliaryRoots: [],
      } as never,
    );
    const intentBody = {
      format: "pi-workflow-proposal-failed-cleanup-intent" as const,
      formatVersion: 1 as const,
      runId: RUN_ID,
      status: "failed" as const,
      proposalContextHash: HASH,
      sourceReceiptHash: HASH,
      reasonHash: failedRunReasonHash({
        status: "failed",
        reason: { summary: "worker failed" },
      }),
      objects,
      createdAt: "2026-07-18T12:00:00.000Z",
    };
    const intent = normalizeWorkflowProposalFailedCleanupIntent({
      ...intentBody,
      intentHash: stableHash(intentBody),
    });
    const cleanupBody = {
      format: "pi-workflow-proposal-failed-cleanup" as const,
      formatVersion: 1 as const,
      runId: RUN_ID,
      intentHash: intent.intentHash,
      retiredObjectKeys: [
        `.\u0000obj_${"2".repeat(32)}`,
      ],
      removedStorageRoots: [`/storage/runs/${RUN_ID}`],
      removedQgroupIds: ["281474976710657"],
      completedAt: "2026-07-18T12:00:01.000Z",
    };
    expect(normalizeWorkflowProposalFailedCleanupReceipt({
      ...cleanupBody,
      cleanupHash: stableHash(cleanupBody),
    })).toMatchObject(cleanupBody);
    expect(() =>
      normalizeWorkflowProposalFailedCleanupIntent({
        ...intent,
        reasonHash: `sha256:${"b".repeat(64)}`,
      })
    ).toThrow("changed hash");
    expect(failedRunReasonHash({
      status: "failed",
      reason: { summary: "worker failed" },
    })).not.toBe(failedRunReasonHash({
      status: "stopped",
      reason: { summary: "worker failed" },
    }));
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
    expect(WORKFLOW_RUN_DATABASE_FORMAT_VERSION).toBe(12);
    const table = WORKFLOW_RUN_DATABASE_SQL.match(
      /CREATE TABLE physical_workspace_checkpoints \(([\s\S]*?)\n\) STRICT;/u,
    )?.[1];
    expect(table).toBeDefined();
    expect(table).not.toContain("transition_id");
  });

  it("stores cross-run source authority outside target checkpoint identity", () => {
    const imports = WORKFLOW_RUN_DATABASE_SQL.match(
      /CREATE TABLE workspace_checkpoint_imports \(([\s\S]*?)\n\) STRICT;/u,
    )?.[1];
    expect(imports).toContain(
      "checkpoint_id TEXT PRIMARY KEY",
    );
    expect(imports).toContain("source_run_id TEXT NOT NULL");
    expect(imports).toContain("source_checkpoint_hash TEXT NOT NULL");
    expect(imports).toContain("source_roots_json TEXT NOT NULL");
    expect(imports).toContain("CHECK (run_id <> source_run_id)");
  });

  it("binds terminal lane outcomes into join-evidence edges", () => {
    const edges = WORKFLOW_RUN_DATABASE_SQL.match(
      /CREATE TABLE workspace_edges \(([\s\S]*?)\n\) STRICT;/u,
    )?.[1];
    expect(edges).toContain("lane_terminal_key TEXT");
    expect(edges).toContain(
      "lane_outcome IN ('success', 'failure', 'cancelled')",
    );
    expect(edges).toContain("kind = 'join-evidence'");
  });

  it("remints primary and auxiliary replay roots into target storage", async () => {
    const temporary = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-replay-import-"),
    );
    try {
      const targetRunId = `flow_${"a".repeat(32)}`;
      const sourceRunId = `flow_${"b".repeat(32)}`;
      const targetScopeId = `scope_${"c".repeat(32)}`;
      const targetOperationId = `operation_${"d".repeat(32)}`;
      const targetObjectId = `obj_${"e".repeat(32)}`;
      const targetParents = [
        path.join(temporary, "primary"),
        path.join(temporary, "auxiliary"),
      ];
      await Promise.all(targetParents.map(parent =>
        fs.promises.mkdir(parent)));
      const mutable = targetParents.map((parent, ordinal) => ({
        semanticPath: ordinal === 0 ? "." : "vendor",
        objectParent: parent,
        projectRelative: ".",
        path: path.join(parent, targetObjectId),
        inspection: inspection({
          subvolumeUuid: uuid(String(ordinal + 1)),
          parentUuid: uuid("0"),
          readOnly: false,
        }),
      }));
      const generationId = `generation_${"f".repeat(32)}`;
      const workspaceBody = {
        scopeId: targetScopeId,
        runId: targetRunId,
        generationId,
        objectId: targetObjectId,
        state: "mutable" as const,
        authorityHash: stableHash({
          format: "pi-workflow-workspace-authority",
          roots: mutable.map(root => ({
            semanticPath: root.semanticPath,
            authority: btrfsPhysicalAuthority(root.inspection),
          })),
        }),
        createdAt: "2026-08-02T12:00:00.000Z",
        updatedAt: "2026-08-02T12:00:00.000Z",
      };
      const workspace = {
        ...workspaceBody,
        recordHash: stableHash({
          format: "pi-workflow-scope-workspace",
          ...workspaceBody,
        }),
      };
      const generation = {
        generationId,
        runId: targetRunId,
        scopeId: targetScopeId,
        objectId: targetObjectId,
        storageName: targetObjectId,
        state: "active" as const,
        authorityHash: workspace.authorityHash,
        lineageHash: HASH,
        generationAnchorHash: HASH,
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
        recordHash: HASH,
        roots: mutable.map((root, ordinal) => ({
          generationId,
          ordinal,
          semanticPath: root.semanticPath,
          objectParent: root.objectParent,
          projectRelative: root.projectRelative,
          inspection: root.inspection,
          authorityHash: stableHash(
            btrfsPhysicalAuthority(root.inspection),
          ),
          rootHash: HASH,
        })),
      };
      const checkpoints = new Map<string, Record<string, unknown>>();
      const imports = new Map<string, Record<string, unknown>>();
      let persisted: Record<string, unknown> | undefined;
      const database = {
        readRun: () => ({
          runId: targetRunId,
          rootScopeId: targetScopeId,
        }),
        readScope: (scopeId: string) =>
          scopeId === targetScopeId
            ? { scopeId, runId: targetRunId }
            : undefined,
        readOperation: (operationId: string) =>
          operationId === targetOperationId
            ? {
                operationId,
                runId: targetRunId,
                scopeId: targetScopeId,
              }
            : undefined,
        readScopeWorkspace: () => workspace,
        listWorkspaceReplacements: () => [],
        readWorkspaceGeneration: () => generation,
        recordScopeWorkspace: () => workspace,
        listPhysicalWorkspaceCheckpoints: () =>
          [...checkpoints.values()],
        readPhysicalWorkspaceCheckpoint: (checkpointId: string) =>
          checkpoints.get(checkpointId),
        readPhysicalWorkspaceCheckpointImport: (checkpointId: string) =>
          imports.get(checkpointId),
        listRunStorageQuotas: () => [],
        recordPhysicalWorkspaceCheckpoint: (
          value: Record<string, unknown>,
        ) => {
          const existing = checkpoints.get(value.checkpointId as string);
          if (existing) return existing;
          persisted = value;
          const roots = (value.roots as Array<Record<string, unknown>>)
            .map((root, ordinal) => ({
              ...root,
              checkpointId: value.checkpointId,
              ordinal,
              rootHash: HASH,
            }));
          const checkpointRecord = {
            ...value,
            runId: targetRunId,
            roots,
          };
          checkpoints.set(value.checkpointId as string, checkpointRecord);
          const replay = value.replaySource as Record<string, unknown>;
          imports.set(value.checkpointId as string, {
            checkpointId: value.checkpointId,
            runId: targetRunId,
            ...replay,
          });
          return checkpointRecord;
        },
      } as unknown as WorkflowRunDatabase;
      const importedInspections = new Map<string, ReturnType<
        typeof inspection
      >>();
      const helper = {
        inspect: async (target: string) =>
          mutable.find(root => root.path === target)?.inspection
          ?? importedInspections.get(target)!,
        snapshot: async (value: {
          parentPath: string;
          name: string;
          expectedSource: ReturnType<typeof inspection>;
          readOnly: boolean;
        }) => {
          const captured = inspection({
            subvolumeUuid: value.parentPath === targetParents[0]
              ? uuid("7")
              : uuid("8"),
            parentUuid: value.expectedSource.subvolumeUuid,
            readOnly: value.readOnly,
          });
          importedInspections.set(
            path.join(value.parentPath, value.name),
            captured,
          );
          return { ...captured, snapshotIoctlErrno: 0 };
        },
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
      });
      await graph.openRootWorkspace({
        objectId: targetObjectId,
        roots: mutable,
        lineageHash: HASH,
        generationAnchorHash: HASH,
        signal: new AbortController().signal,
      });
      const sourceRoots = [".", "vendor"].map((semanticPath, ordinal) => {
        const sourceInspection = inspection({
          subvolumeUuid: uuid(String(ordinal + 4)),
          parentUuid: uuid("3"),
          readOnly: true,
        });
        return {
          checkpointId: `checkpoint_${"1".repeat(32)}`,
          ordinal,
          semanticPath,
          objectParent: path.join(temporary, `source-${ordinal}`),
          projectRelative: ".",
          objectPath: path.join(
            temporary,
            `source-${ordinal}`,
            `obj_${"2".repeat(32)}`,
          ),
          inspection: sourceInspection,
          authorityHash: stableHash(
            btrfsPhysicalAuthority(sourceInspection),
          ),
          receiptHash: HASH,
          rootHash: HASH,
        };
      });
      const imported = await graph.importReplayCheckpoint({
        sourceRunId,
        sourceScopePath: "run",
        sourceCheckpoint: {
          checkpointId: `checkpoint_${"1".repeat(32)}`,
          runId: sourceRunId,
          ownerOperationId: `operation_${"3".repeat(32)}`,
          operationId: `operation_${"3".repeat(32)}`,
          scopeId: `scope_${"4".repeat(32)}`,
          generationId: `generation_${"5".repeat(32)}`,
          objectId: `obj_${"2".repeat(32)}`,
          stateHash: `sha256:${"6".repeat(64)}`,
          inventoryHash: `sha256:${"7".repeat(64)}`,
          changedPaths: ["vendor/file.txt"],
          createdAt: "2026-08-01T12:00:00.000Z",
          checkpointHash: `sha256:${"8".repeat(64)}`,
          roots: sourceRoots,
        },
        targetOperationId,
        targetScopeId,
        signal: new AbortController().signal,
      });

      expect(imported.objectId).not.toBe(`obj_${"2".repeat(32)}`);
      expect(imported.roots.map(root => root.objectParent))
        .toEqual(targetParents);
      expect(imported.roots.map(root => root.semanticPath))
        .toEqual([".", "vendor"]);
      expect(persisted).toMatchObject({
        ownerOperationId: targetOperationId,
        scopeId: targetScopeId,
        advanceWorkspace: false,
        replaySource: {
          sourceRunId,
          sourceCheckpointId: `checkpoint_${"1".repeat(32)}`,
          sourceScopePath: "run",
        },
      });
    } finally {
      await fs.promises.rm(temporary, { recursive: true, force: true });
    }
  });

  it("remints physical checkpoint receipts without changing call identity", () => {
    const logical = {
      authorityId: "agent-operation",
      output: { ok: true },
      handoff: "done",
      checkpoint: checkpoint(),
    };
    const reminted = {
      ...logical,
      checkpoint: {
        ...checkpoint(),
        checkpointId: `checkpoint_${"9".repeat(32)}`,
      },
    };
    expect(workflowCausalResultHash(reminted))
      .toBe(workflowCausalResultHash(logical));
    expect(workflowCausalResultHash({
      ...logical,
      output: { ok: false },
    })).not.toBe(workflowCausalResultHash(logical));
  });

  it("admits exact write-agent calls for checkpoint replay", () => {
    expect(workflowAgentReplayPolicy(
      { access: "write" } as never,
      {} as never,
    )).toBe("immutable");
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
    expect(handoffs).toContain("evidence_boundary_hash TEXT NOT NULL");
    expect(handoffs).not.toContain("evidence_index_hash");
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
      generationAnchorHash: workspace.bindingHash,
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
      generationAnchorHash: string;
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
          generationAnchorHash: string;
          roots: unknown[];
        },
      ) => {
        records++;
        const {
          lineageHash,
          generationAnchorHash,
          roots,
          ...workspace
        } = value;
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
          generationAnchorHash,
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
      generationAnchorHash: `sha256:${"b".repeat(64)}`,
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

  it.each([
    { errno: 122, kind: "quota", exceeded: 1 },
    { errno: 28, kind: "filesystem-full", exceeded: 0 },
  ])(
    "records $kind without persisting a checkpoint",
    async failure => {
    const objectParent = os.tmpdir();
    const workspaceInspection = inspection({
      subvolumeUuid: uuid("2"),
      parentUuid: uuid("1"),
      readOnly: false,
    });
    const kinds: string[] = [];
    let exceeded = 0;
    let persisted = 0;
    const quota = {
      runId: RUN_ID,
      filesystemUuid: workspaceInspection.filesystemUuid,
      metadataUuid: workspaceInspection.metadataUuid,
      qgroupId: String((1n << 48n) | 1n),
      policyHash: HASH,
      maximumExclusiveBytes: String(4 * 1024 ** 3),
      state: "active" as const,
      statusFlags: "1",
      referencedBytes: "0",
      exclusiveBytes: "0",
      receiptHash: HASH,
      observedAt: "2026-07-18T12:00:00.000Z",
      updatedAt: "2026-07-18T12:00:00.000Z",
    };
    const database = {
      readRun: () => ({
        runId: RUN_ID,
        rootScopeId: ROOT_SCOPE_ID,
      }),
      listPhysicalWorkspaceCheckpoints: () => [],
      listRunStorageQuotas: () => [quota],
      markRunStorageQuotaExceeded: () => {
        exceeded++;
        return { ...quota, state: "exceeded" };
      },
      recordRunStorageObservation: (input: { kind: string }) => {
        kinds.push(input.kind);
      },
      recordPhysicalWorkspaceCheckpoint: () => {
        persisted++;
      },
    } as unknown as WorkflowRunDatabase;
    const helper = {
      inspect: async () => workspaceInspection,
      snapshot: async () => {
        throw Object.assign(new Error(failure.kind), {
          errno: failure.errno,
        });
      },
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
      inspectStorageReserve: async () => ({
        capacityBytes: String(16 * 1024 ** 3),
        availableBytes: String(8 * 1024 ** 3),
        requiredBytes: String(1024 ** 3),
        exhausted: false,
      }),
    });
    Object.assign(graph as unknown as Record<string, unknown>, {
      root: {
        scopeId: ROOT_SCOPE_ID,
        generationId: `generation_${"7".repeat(32)}`,
        objectId: `obj_${"8".repeat(32)}`,
        roots: [{
          semanticPath: ".",
          objectParent,
          projectRelative: ".",
          path: path.join(objectParent, `obj_${"8".repeat(32)}`),
          inspection: workspaceInspection,
        }],
        lineageHash: HASH,
        generationAnchorHash: HASH,
        agentViews: {},
      },
    });

    await expect(graph.checkpoint({
      operationId: `operation_${"9".repeat(32)}`,
      scopeId: ROOT_SCOPE_ID,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ kind: failure.kind });

    expect(persisted).toBe(0);
    expect(exceeded).toBe(failure.exceeded);
    expect(kinds).toEqual(["exceeded"]);
    },
  );

  it("mounts current W read-only for a read agent without calling it Q", async () => {
    const workspaceInspection = inspection({
      subvolumeUuid: uuid("2"),
      parentUuid: uuid("1"),
      readOnly: false,
    });
    let durable: WorkflowScopeWorkspaceRecord | undefined;
    const accesses: Array<"read-only" | "read-write" | undefined> = [];
    const storageKinds: string[] = [];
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
      recordRunStorageObservation: (input: { kind: string }) => {
        storageKinds.push(input.kind);
      },
      recordScopeWorkspace: (
        value: Omit<WorkflowScopeWorkspaceRecord, "runId" | "recordHash"> & {
          lineageHash: string;
          generationAnchorHash: string;
          roots: unknown[];
        },
      ) => {
        const {
          lineageHash: _lineageHash,
          generationAnchorHash: _generationAnchorHash,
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
      generationAnchorHash: `sha256:${"b".repeat(64)}`,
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
    expect(storageKinds).toEqual(["mutation", "mutation"]);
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
