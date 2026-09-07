import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  retainedPrivilegedRunBindingReleaseHash,
} from "../scripts/privileged-run-binding-retention.mjs";

const RUN_ID = `flow_${"1".repeat(32)}`;
const RELEASE_HASH = `sha256:${"a".repeat(64)}`;
const HASH = `sha256:${"b".repeat(64)}`;

describe("privileged run binding release retention", () => {
  it("rejects legacy bindings", () => {
    const binding = seal({
      ...semanticBinding(),
      formatVersion: 1,
      workflowId: "builtin:coding",
    });
    expect(retainedPrivilegedRunBindingReleaseHash(binding, RUN_ID))
      .toBeUndefined();
  });

  it("retains the release named by an authentic current binding", () => {
    const binding = seal({
      ...semanticBinding(),
      formatVersion: 2,
      workflowId: "user:reviewed-workflow",
      proposalAuthority: "settlement",
    });
    expect(retainedPrivilegedRunBindingReleaseHash(binding, RUN_ID))
      .toBe(RELEASE_HASH);
  });

  it("requires current bindings to carry proposal authority", () => {
    const binding = seal({
      ...semanticBinding(),
      formatVersion: 2,
      workflowId: "user:reviewed-workflow",
    });
    expect(retainedPrivilegedRunBindingReleaseHash(binding, RUN_ID))
      .toBeUndefined();
  });

  it("rejects malformed timestamps without throwing", () => {
    const binding = seal({
      ...semanticBinding(),
      formatVersion: 2,
      workflowId: "user:reviewed-workflow",
      proposalAuthority: "workspace",
      boundAt: "not-a-date",
    });
    expect(retainedPrivilegedRunBindingReleaseHash(binding, RUN_ID))
      .toBeUndefined();
  });
});

function semanticBinding() {
  return {
    format: "pi-workflow-privileged-run-binding",
    productionAdmission: false,
    testAdmission: "disposable-host",
    runId: RUN_ID,
    runDirectory: `/tmp/workflow/runs/${RUN_ID}`,
    databaseDevice: "59",
    databaseInode: "31335071",
    invocationSnapshotHash: HASH,
    projectBindingHash: HASH,
    proposalContextHash: HASH,
    releaseHash: RELEASE_HASH,
    boundAt: "2026-08-11T16:43:51.273Z",
  };
}

function seal(semantic) {
  return {
    ...semantic,
    bindingHash: `sha256:${crypto.createHash("sha256")
      .update(stableJson(semantic))
      .digest("hex")}`,
  };
}

function stableJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  return `{${Object.keys(value)
    .sort()
    .map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`)
    .join(",")}}`;
}
