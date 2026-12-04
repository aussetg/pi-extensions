import type fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { checkedPrivateQuota, type PrivateQuotaObservation } from "../src/runtime/private-storage-quota.js";
import { privateScratchStorage, PRIVATE_SCRATCH_MAXIMUM_REFERENCED_BYTES } from "../src/runtime/private-scratch-storage.js";
import { WORKFLOW_STORAGE_POLICY, workflowRunQgroupId } from "../src/workspaces/storage-policy.js";
import { runPrivateQuotaProgram } from "../src/runtime/private-quota-program.js";

vi.mock("../src/runtime/private-quota-program.js", () => ({ runPrivateQuotaProgram: vi.fn() }));
afterEach(() => vi.restoreAllMocks());
const runId = `flow_${"a".repeat(32)}`;
const uuid = "22222222-2222-2222-2222-222222222222";
const unlimited = { mode: "unlimited", synced: true } as const;
const metered = { mode: "qgroup", synced: true, statusFlags: "1", relation: true,
  qgroupId: workflowRunQgroupId(runId, uuid), referencedBytes: "0", exclusiveBytes: "0",
  maximumExclusiveBytes: String(WORKFLOW_STORAGE_POLICY.qgroup.maximumExclusiveBytesPerRunAndFilesystem) } as const;

it.each([unlimited, metered])("accepts the admitted $mode accounting mode", observation => {
  expect(checkedPrivateQuota(observation, runId, uuid, observation.mode, true)).toBe(observation);
});
it.each([
  { ...metered, mode: "unexpected" }, { ...metered, synced: false }, { ...metered, statusFlags: "3" },
  { ...metered, qgroupId: "wrong" }, { ...metered, maximumExclusiveBytes: "1" }, { ...metered, relation: false },
])("refuses invalid or changed quota authority: %j", observation => {
  expect(() => checkedPrivateQuota(observation as PrivateQuotaObservation, runId, uuid, "qgroup", true)).toThrow();
});
it("never silently downgrades or upgrades an admitted run", () => {
  expect(() => checkedPrivateQuota(unlimited, runId, uuid, "qgroup")).toThrow("mode changed");
  expect(() => checkedPrivateQuota(metered, runId, uuid, "unlimited")).toThrow("mode changed");
});

const authority = { root: { fd: 17 } as fs.promises.FileHandle, runId, filesystemUuid: uuid, metadataUuid: uuid };
const leaf = { format: "pi-workflow-private-scratch", subvolumeId: "300", subvolumeUuid: uuid, readOnly: false };
const leaves = [
  { ...leaf, mode: "unlimited", qgroupId: null, maximumReferencedBytes: null, referencedBytes: null },
  { ...leaf, mode: "qgroup", qgroupId: metered.qgroupId,
    maximumReferencedBytes: String(PRIVATE_SCRATCH_MAXIMUM_REFERENCED_BYTES), referencedBytes: "0" },
];
it.each(leaves)("creates and inspects $mode scratch without inventing limits", async observation => {
  vi.spyOn(process, "geteuid").mockReturnValue(0);
  vi.mocked(runPrivateQuotaProgram).mockResolvedValue(JSON.stringify(observation));
  const storage = privateScratchStorage("/verified/native/workflow-private-quota");
  expect(await storage.create(authority)).toEqual(observation);
  expect(await storage.inspect(authority)).toEqual(observation);
});
it.each([
  { ...leaves[0], maximumReferencedBytes: "1" }, { ...leaves[0], qgroupId: metered.qgroupId },
  { ...leaves[1], maximumReferencedBytes: "1" }, { ...leaves[1], referencedBytes: String(PRIVATE_SCRATCH_MAXIMUM_REFERENCED_BYTES + 1) },
  { ...leaves[1], mode: "unknown" },
])("refuses malformed scratch accounting: %j", async observation => {
  vi.spyOn(process, "geteuid").mockReturnValue(0);
  vi.mocked(runPrivateQuotaProgram).mockResolvedValue(JSON.stringify(observation));
  await expect(privateScratchStorage("/verified/quota").inspect(authority)).rejects.toThrow("changed authority");
});
it.each(["ENOTCONN", "EPERM", "EIO"])("does not turn a native %s failure into unmetered scratch", async code => {
  vi.spyOn(process, "geteuid").mockReturnValue(0);
  const error = Object.assign(new Error(code), { code });
  vi.mocked(runPrivateQuotaProgram).mockRejectedValue(error);
  await expect(privateScratchStorage("/verified/quota").create(authority)).rejects.toBe(error);
});
