import { describe, expect, it } from "vitest";
import {
  workflowOrdinaryStorageAuthorityIsAdmitted,
  workflowPrivilegedBindingReleaseIsAdmitted,
} from "../src/runtime/privileged-run-binding.js";
import {
  WORKFLOW_STORAGE_POLICY_HASH,
} from "../src/workspaces/storage-policy.js";
import {
  encodeWorkflowPrivilegedDeleteRequest,
  encodeWorkflowPrivilegedLaunchResponse,
  parseWorkflowPrivilegedLaunchRequest,
  parseWorkflowPrivilegedLaunchResponse,
} from "../src/runtime/privileged-launch-contract.js";

const OLD_RELEASE = `sha256:${"a".repeat(64)}`;
const ACTIVE_RELEASE = `sha256:${"b".repeat(64)}`;

describe("privileged run binding release roles", () => {
  it("binds explicit evidence deletion to one exact run id", () => {
    const runId = `flow_${"1".repeat(32)}`;
    expect(parseWorkflowPrivilegedLaunchRequest(
      encodeWorkflowPrivilegedDeleteRequest(runId),
    )).toEqual({ operation: "delete", runId });
    expect(parseWorkflowPrivilegedLaunchResponse(
      encodeWorkflowPrivilegedLaunchResponse({
        status: "evidence-deleted",
      }),
    )).toEqual({ status: "evidence-deleted" });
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
