import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WORKFLOW_STORAGE_POLICY,
  WORKFLOW_STORAGE_POLICY_HASH,
  WorkflowStorageExhaustionError,
  assertWorkflowStorageReserve,
  inspectWorkflowStorageReserve,
  isWorkflowQuotaUnavailable,
  normalizeStorageError,
  workflowRunQgroupId,
} from "../src/workspaces/storage-policy.js";
import {
  WorkflowRunDatabase,
} from "../src/persistence/run-database.js";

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

  it("records reserve exhaustion before admitting a mutation", async () => {
    const statfs = vi.spyOn(fs.promises, "statfs").mockResolvedValue({
      blocks: 8n * 1024n ** 3n,
      bsize: 1n,
      bavail: 1024n ** 3n - 1n,
    } as Awaited<ReturnType<typeof fs.promises.statfs>>);
    try {
      await expect(inspectWorkflowStorageReserve("/", "mutation"))
        .resolves.toMatchObject({
          requiredBytes: String(1024 ** 3),
          exhausted: true,
        });
      await expect(assertWorkflowStorageReserve("/", "mutation"))
        .rejects.toMatchObject({ kind: "filesystem-reserve" });
    } finally {
      statfs.mockRestore();
    }
  });

  it("persists quota accounting under one durable identity", () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec(`
      CREATE TABLE run_storage_quotas (
        filesystem_uuid TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        metadata_uuid TEXT NOT NULL,
        qgroup_id TEXT NOT NULL,
        policy_hash TEXT NOT NULL,
        maximum_exclusive_bytes TEXT NOT NULL,
        state TEXT NOT NULL,
        status_flags TEXT,
        referenced_bytes TEXT,
        exclusive_bytes TEXT,
        receipt_hash TEXT,
        observed_at TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE (run_id, qgroup_id)
      ) STRICT;
      CREATE TABLE run_storage_quota_members (
        filesystem_uuid TEXT NOT NULL,
        subvolume_id TEXT NOT NULL,
        subvolume_uuid TEXT NOT NULL,
        object_path TEXT NOT NULL,
        authority_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        assigned_at TEXT,
        retired_at TEXT,
        PRIMARY KEY (filesystem_uuid, subvolume_id),
        UNIQUE (filesystem_uuid, subvolume_uuid),
        UNIQUE (filesystem_uuid, object_path)
      ) STRICT;
      CREATE TABLE run_storage_observations (
        observation_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        filesystem_uuid TEXT NOT NULL,
        kind TEXT NOT NULL,
        capacity_bytes TEXT NOT NULL,
        available_bytes TEXT NOT NULL,
        required_reserve_bytes TEXT NOT NULL,
        referenced_bytes TEXT,
        exclusive_bytes TEXT,
        observation_hash TEXT NOT NULL UNIQUE,
        observed_at TEXT NOT NULL
      ) STRICT;
    `);
    const runId = `flow_${"a".repeat(32)}`;
    const database = Object.create(
      WorkflowRunDatabase.prototype,
    ) as WorkflowRunDatabase;
    Object.assign(database as unknown as Record<string, unknown>, {
      closed: false,
      database: raw,
      databasePath: "/tmp/quota-accounting.sqlite",
      readRun: () => ({
        runId,
        storagePolicyHash: WORKFLOW_STORAGE_POLICY_HASH,
      }),
    });
    const at = "2026-07-18T12:00:00.000Z";
    const later = "2026-07-18T12:00:01.000Z";
    const maximum = String(
      WORKFLOW_STORAGE_POLICY.qgroup
        .maximumExclusiveBytesPerRunAndFilesystem,
    );
    database.recordRunStorageQuota({
      filesystemUuid: FS_UUID,
      metadataUuid: "22222222-2222-2222-2222-222222222222",
      qgroupId: String((1n << 48n) | 1n),
      statusFlags: "1",
      referencedBytes: "1024",
      exclusiveBytes: "1024",
      maximumExclusiveBytes: maximum,
      receiptHash: `sha256:${"b".repeat(64)}`,
      observedAt: at,
    });
    database.recordRunStorageQuotaMember({
      filesystemUuid: FS_UUID,
      subvolumeId: "256",
      subvolumeUuid: "33333333-3333-3333-3333-333333333333",
      objectPath: "/storage/trees/object",
      authorityHash: `sha256:${"c".repeat(64)}`,
      assignedAt: at,
    });
    database.recordRunStorageObservation({
      filesystemUuid: FS_UUID,
      kind: "admission",
      capacityBytes: String(16 * 1024 ** 3),
      availableBytes: String(8 * 1024 ** 3),
      requiredReserveBytes: String(5 * 1024 ** 3),
      referencedBytes: "1024",
      exclusiveBytes: "1024",
      observedAt: at,
    });
    database.recordRunStorageQuota({
      filesystemUuid: FS_UUID,
      metadataUuid: "22222222-2222-2222-2222-222222222222",
      qgroupId: String((1n << 48n) | 1n),
      statusFlags: "1",
      referencedBytes: "512",
      exclusiveBytes: "512",
      maximumExclusiveBytes: maximum,
      receiptHash: `sha256:${"d".repeat(64)}`,
      observedAt: later,
    });
    expect(database.listRunStorageQuotas()[0]).toMatchObject({ state: "active", exclusiveBytes: "512" });
    expect(database.listRunStorageQuotaMembers()[0]?.state).toBe("assigned");
    expect(database.listRunStorageObservations().map(value => value.kind)).toEqual(["admission"]);
    expect(() =>
      database.recordRunStorageQuota({
        filesystemUuid: FS_UUID,
        metadataUuid: "22222222-2222-2222-2222-222222222222",
        qgroupId: String((1n << 48n) | 2n),
        statusFlags: "1",
        referencedBytes: "0",
        exclusiveBytes: "0",
        maximumExclusiveBytes: maximum,
        receiptHash: `sha256:${"e".repeat(64)}`,
        observedAt: later,
      })
    ).toThrow("durable identity");
    raw.close();
  });
});
