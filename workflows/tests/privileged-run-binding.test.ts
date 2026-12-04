import { describe, expect, it } from "vitest";
import {
  workflowOrdinaryStorageAuthorityIsAdmitted,
  workflowPrivilegedBindingReleaseIsAdmitted,
} from "../src/runtime/privileged-run-binding.js";
import {
  WORKFLOW_STORAGE_POLICY_HASH,
} from "../src/workspaces/storage-policy.js";
import {
  encodeWorkflowPrivilegedLaunchResponse,
  encodeWorkflowPrivilegedReconcileRequest,
  encodeWorkflowPrivilegedStopRequest,
  parseWorkflowPrivilegedLaunchRequest,
  parseWorkflowPrivilegedLaunchResponse,
} from "../src/runtime/privileged-launch-contract.js";

const OLD_RELEASE = `sha256:${"a".repeat(64)}`;
const ACTIVE_RELEASE = `sha256:${"b".repeat(64)}`;

describe("privileged run binding release roles", () => {
  it("encodes private reconciliation as one exact 51-byte request", () => {
    const runId = `flow_${"1".repeat(32)}`;
    const request = encodeWorkflowPrivilegedReconcileRequest(runId);
    expect(request.byteLength).toBe(51);
    expect(parseWorkflowPrivilegedLaunchRequest(request)).toEqual({ operation: "reconcile", runId });
    for (const status of ["reconcile-started", "already-active", "already-terminal"] as const) {
      expect(parseWorkflowPrivilegedLaunchResponse(encodeWorkflowPrivilegedLaunchResponse({ status })))
        .toEqual({ status });
    }
    expect(() => parseWorkflowPrivilegedLaunchRequest(Buffer.from(`delete-v1 ${runId}\n`))).toThrow();
  });

  it("encodes a graceful private stop as one exact 46-byte request", () => {
    const runId = `flow_${"2".repeat(32)}`;
    const request = encodeWorkflowPrivilegedStopRequest(runId);
    expect(request.byteLength).toBe(46);
    expect(parseWorkflowPrivilegedLaunchRequest(request)).toEqual({ operation: "stop", runId });
    for (const status of ["stop-requested", "not-active"] as const) {
      expect(parseWorkflowPrivilegedLaunchResponse(encodeWorkflowPrivilegedLaunchResponse({ status })))
        .toEqual({ status });
    }
    expect(() => parseWorkflowPrivilegedLaunchRequest(Buffer.from(`stop-v1 ${runId}x\n`))).toThrow();
    expect(() => parseWorkflowPrivilegedLaunchRequest(Buffer.from(`stop-v2 ${runId}\n`))).toThrow();
  });

  it("requires the active release for semantic execution", () => {
    expect(workflowPrivilegedBindingReleaseIsAdmitted(
      "semantic",
      ACTIVE_RELEASE,
      ACTIVE_RELEASE,
    )).toBe(true);
    expect(workflowPrivilegedBindingReleaseIsAdmitted(
      "semantic",
      OLD_RELEASE,
      ACTIVE_RELEASE,
    )).toBe(false);
  });

  it("allows a root-bound historical release during terminal cleanup", () => {
    expect(workflowPrivilegedBindingReleaseIsAdmitted(
      "cleanup",
      OLD_RELEASE,
      ACTIVE_RELEASE,
    )).toBe(true);
  });

  it("admits only queued ordinary runs for initial or retry storage", () => {
    const runId = `flow_${"1".repeat(32)}`;
    const filesystemUuid =
      "11111111-1111-1111-1111-111111111111";
    const metadataUuid =
      "22222222-2222-2222-2222-222222222222";
    const projectBinding = {
      runId,
      bootstrapFormat: "pi-workflow-btrfs-project",
      bindingHash: ACTIVE_RELEASE,
      storageFilesystemUuid: filesystemUuid,
      storageMetadataUuid: metadataUuid,
    } as Parameters<
      typeof workflowOrdinaryStorageAuthorityIsAdmitted
    >[0]["projectBinding"];
    const run = {
      runId,
      status: "queued",
      projectBindingHash: ACTIVE_RELEASE,
      storagePolicyHash: WORKFLOW_STORAGE_POLICY_HASH,
      workflow: { id: "user:ordinary" },
      capabilities: [],
    } as Parameters<
      typeof workflowOrdinaryStorageAuthorityIsAdmitted
    >[0]["run"];
    const initial = {
      run,
      projectBinding,
      quotaCount: 0,
      quotas: [],
      memberCount: 0,
      members: [],
    };
    expect(workflowOrdinaryStorageAuthorityIsAdmitted(initial))
      .toBe(true);
    expect(workflowOrdinaryStorageAuthorityIsAdmitted({
      ...initial,
      quotaCount: 1,
      quotas: [{ runId, filesystemUuid, metadataUuid }],
    })).toBe(true);
    expect(workflowOrdinaryStorageAuthorityIsAdmitted({
      ...initial,
      run: {
        ...run,
        workflow: { id: "user:reviewed-writer" },
        capabilities: ["read-project", "proposal-write"],
      },
    })).toBe(false);
    expect(workflowOrdinaryStorageAuthorityIsAdmitted({
      ...initial,
      run: { ...run, status: "running" },
    })).toBe(false);
    expect(workflowOrdinaryStorageAuthorityIsAdmitted({
      ...initial,
      memberCount: 1,
      members: [{ filesystemUuid }],
    })).toBe(false);
  });
});
