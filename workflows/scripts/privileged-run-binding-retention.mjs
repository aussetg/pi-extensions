import crypto from "node:crypto";
import path from "node:path";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const RUN_ID = /^flow_[a-f0-9]{32}$/u;
const WORKFLOW_ID = /^(?:builtin|user|project):[a-z][a-z0-9_-]{0,63}$/u;

export function retainedPrivilegedRunBindingReleaseHash(
  binding,
  expectedRunId,
) {
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
    return undefined;
  }
  if (
    binding.format !== "pi-workflow-privileged-run-binding"
    || binding.formatVersion !== 2
    || binding.productionAdmission !== false
    || (binding.testAdmission !== "guest"
      && binding.testAdmission !== "disposable-host")
    || typeof binding.runId !== "string"
    || !RUN_ID.test(binding.runId)
    || binding.runId !== expectedRunId
    || typeof binding.workflowId !== "string"
    || !WORKFLOW_ID.test(binding.workflowId)
    || (
      binding.proposalAuthority !== "workspace"
      && binding.proposalAuthority !== "settlement"
    )
    || typeof binding.runDirectory !== "string"
    || !path.isAbsolute(binding.runDirectory)
    || path.resolve(binding.runDirectory) !== binding.runDirectory
    || path.basename(binding.runDirectory) !== binding.runId
    || typeof binding.databaseDevice !== "string"
    || !/^(?:0|[1-9][0-9]*)$/u.test(binding.databaseDevice)
    || typeof binding.databaseInode !== "string"
    || !/^[1-9][0-9]*$/u.test(binding.databaseInode)
    || ![
      binding.invocationSnapshotHash,
      binding.projectBindingHash,
      binding.proposalContextHash,
      binding.releaseHash,
      binding.bindingHash,
    ].every(value => typeof value === "string" && HASH.test(value))
    || !canonicalTimestamp(binding.boundAt)
  ) {
    return undefined;
  }
  const semantic = {
    format: binding.format,
    formatVersion: binding.formatVersion,
    productionAdmission: binding.productionAdmission,
    testAdmission: binding.testAdmission,
    runId: binding.runId,
    workflowId: binding.workflowId,
    proposalAuthority: binding.proposalAuthority,
    runDirectory: binding.runDirectory,
    databaseDevice: binding.databaseDevice,
    databaseInode: binding.databaseInode,
    invocationSnapshotHash: binding.invocationSnapshotHash,
    projectBindingHash: binding.projectBindingHash,
    proposalContextHash: binding.proposalContextHash,
    releaseHash: binding.releaseHash,
    boundAt: binding.boundAt,
  };
  const expectedHash = `sha256:${crypto.createHash("sha256")
    .update(stableJson(semantic))
    .digest("hex")}`;
  return binding.bindingHash === expectedHash
    ? binding.releaseHash
    : undefined;
}

function canonicalTimestamp(value) {
  if (typeof value !== "string") return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString() === value;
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
