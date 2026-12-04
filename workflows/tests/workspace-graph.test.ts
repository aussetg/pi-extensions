import { describe, expect, it } from "vitest";
import {
  WORKFLOW_RUN_DATABASE_FORMAT_VERSION,
  WORKFLOW_RUN_DATABASE_SQL,
} from "../src/persistence/run-database-schema.js";
import { stableHash } from "../src/utils/hashes.js";
import { normalizeWorkspaceCheckpoint } from "../src/workspaces/workspace-graph.js";
import { deriveWorkflowRootWorkspaceIdentity } from "../src/workspaces/root-workspace.js";
import { workflowCausalResultHash } from "../src/runtime/causal-identity.js";
import { workflowAgentReplayPolicy } from "../src/runtime/effect-adapters.js";
import { btrfsSnapshotInspection } from "../src/workspaces/btrfs-native.js";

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

  it("rejects the superseded proposal transition field", () => {
    expect(() =>
      normalizeWorkspaceCheckpoint({
        ...checkpoint(),
        transitionId: `transition_${"5".repeat(32)}`,
      })
    ).toThrow("Workspace checkpoint is invalid");
  });

  it("stores no proposal transition in the physical checkpoint table", () => {
    expect(WORKFLOW_RUN_DATABASE_FORMAT_VERSION).toBe(19);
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

  it("keeps the private agent checkpoint on its handoff, never in the physical column", () => {
    const operations = WORKFLOW_RUN_DATABASE_SQL.match(
      /CREATE TABLE operations \(([\s\S]*?)\n\) STRICT;/u,
    )?.[1];
    const handoffs = WORKFLOW_RUN_DATABASE_SQL.match(
      /CREATE TABLE agent_handoffs \(([\s\S]*?)\n\) STRICT;/u,
    )?.[1];
    expect(operations).toContain(
      "kind != 'agent' OR checkpoint_id IS NULL",
    );
    expect(handoffs).toContain("checkpoint_id TEXT NOT NULL");
    expect(handoffs).toContain("evidence_boundary_hash TEXT NOT NULL");
    expect(handoffs).not.toContain("evidence_index_hash");
  });
});

const RUN_ID = `flow_${"1".repeat(32)}`;
const ROOT_SCOPE_ID = `scope_${"2".repeat(32)}`;
const Q_OBJECT_ID = `obj_${"3".repeat(32)}`;

describe("root workspace identity", () => {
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
