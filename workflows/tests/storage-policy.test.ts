import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WORKFLOW_STORAGE_POLICY,
  WORKFLOW_STORAGE_POLICY_HASH,
  WorkflowStorageExhaustionError,
  isWorkflowQuotaUnavailable,
  normalizeStorageError,
  workflowRunQgroupId,
} from "../src/workspaces/storage-policy.js";
import {
  inspectWorkflowWorkspaceCheckpoint,
} from "../src/workspaces/checkpoint-inspector.js";
import type {
  WorkflowWorkspaceCheckpointRoot,
} from "../src/workspaces/workspace-graph.js";

const roots: string[] = [];
const FS_UUID = "11111111-1111-1111-1111-111111111111";

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("workflow storage policy", () => {
  it("uses deterministic level-1 qgroups only when already enabled", () => {
    expect(WORKFLOW_STORAGE_POLICY.productionAdmission).toBe(false);
    expect(WORKFLOW_STORAGE_POLICY.qgroup).toMatchObject({
      mode: "traditional-when-enabled",
      unavailable: "run-without-limit",
    });
    expect(
      WORKFLOW_STORAGE_POLICY.qgroup
        .maximumExclusiveBytesPerRunAndFilesystem,
    ).toBe(4 * 1024 * 1024 * 1024);
    expect(WORKFLOW_STORAGE_POLICY_HASH).toMatch(/^sha256:[a-f0-9]{64}$/u);
    const first = workflowRunQgroupId(
      `flow_${"a".repeat(32)}`,
      FS_UUID,
    );
    expect(first).toBe(workflowRunQgroupId(
      `flow_${"a".repeat(32)}`,
      FS_UUID,
    ));
    expect(BigInt(first) >> 48n).toBe(1n);
  });

  it("recognizes only the kernel's quota-disabled result as optional", () => {
    expect(isWorkflowQuotaUnavailable(
      Object.assign(new Error("disabled"), { errno: 107 }),
    )).toBe(true);
    expect(isWorkflowQuotaUnavailable(
      Object.assign(new Error("disabled"), { code: "ENOTCONN" }),
    )).toBe(true);
    expect(isWorkflowQuotaUnavailable(
      Object.assign(new Error("inconsistent"), { errno: 117 }),
    )).toBe(false);
  });

  it("classifies EDQUOT and ENOSPC without semantic fallback", () => {
    expect(normalizeStorageError(
      Object.assign(new Error("quota"), { errno: 122 }),
      "snapshot",
    )).toMatchObject<Partial<WorkflowStorageExhaustionError>>({
      kind: "quota",
    });
    expect(normalizeStorageError(
      Object.assign(new Error("space"), { code: "ENOSPC" }),
      "snapshot",
    )).toMatchObject<Partial<WorkflowStorageExhaustionError>>({
      kind: "filesystem-full",
    });
  });

  it("rejects oversized sparse files before reading file data", async () => {
    const before = await temporaryRoot();
    const after = await temporaryRoot();
    const sparse = path.join(after, "sparse.bin");
    const handle = await fs.promises.open(sparse, "w");
    try {
      await handle.truncate(
        WORKFLOW_STORAGE_POLICY.inventory.maximumFileLogicalBytes + 1,
      );
    } finally {
      await handle.close();
    }
    await expect(inspectWorkflowWorkspaceCheckpoint({
      sourceRoots: [checkpointRoot(before)],
      checkpointRoots: [checkpointRoot(after)],
      operationId: `operation_${"1".repeat(32)}`,
      scopeId: `scope_${"2".repeat(32)}`,
      objectId: `obj_${"3".repeat(32)}`,
      signal: new AbortController().signal,
    })).rejects.toThrow("file exceeds its bound");
  });

  it("rejects unsupported inode types", async () => {
    const before = await temporaryRoot();
    const after = await temporaryRoot();
    await fs.promises.symlink("missing", path.join(after, "valid-link"));
    // A Unix socket has no admitted project-state meaning.
    const socket = await import("node:net").then(({ createServer }) =>
      createServer().listen(path.join(after, "hostile.sock")));
    try {
      await expect(inspectWorkflowWorkspaceCheckpoint({
        sourceRoots: [checkpointRoot(before)],
        checkpointRoots: [checkpointRoot(after)],
        operationId: `operation_${"4".repeat(32)}`,
        scopeId: `scope_${"5".repeat(32)}`,
        objectId: `obj_${"6".repeat(32)}`,
        signal: new AbortController().signal,
      })).rejects.toThrow("unsupported state");
    } finally {
      await new Promise<void>(resolve => socket.close(() => resolve()));
    }
  });
});

async function temporaryRoot(): Promise<string> {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-storage-policy-"),
  );
  roots.push(root);
  return root;
}

function checkpointRoot(root: string): WorkflowWorkspaceCheckpointRoot {
  return {
    semanticPath: ".",
    objectParent: path.dirname(root),
    projectRelative: ".",
    path: root,
    inspection: {
      format: "pi-workflow-btrfs-inspection",
      filesystemUuid: FS_UUID,
      metadataUuid: "22222222-2222-2222-2222-222222222222",
      subvolumeUuid: "33333333-3333-3333-3333-333333333333",
      parentUuid: "44444444-4444-4444-4444-444444444444",
      receivedUuid: "00000000-0000-0000-0000-000000000000",
      readOnly: true,
      subvolumeId: "256",
      generation: "1",
      changeTransaction: "1",
      creationTransaction: "1",
      rootItemFlags: "0",
    },
    authorityHash: `sha256:${"a".repeat(64)}`,
    receiptHash: `sha256:${"b".repeat(64)}`,
  };
}
