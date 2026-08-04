import path from "node:path";
import type {
  ProposalPhysicalAuthority,
  ProposalPhysicalObjectBinding,
  ProposalPhysicalObjectReceipt,
  ProposalTransitionReservation,
} from "../proposals/handoff-types.js";
import { PROPOSAL_HANDOFF_POLICY_HASH } from "../proposals/handoff-contract.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  proposalWriterUnitName,
  validateFrozenWorkflowCgroup,
  validateFrozenWriterCgroupCredentials,
  type FrozenWorkflowCgroup,
  type FrozenWriterCgroupCredentials,
  type WorkflowUidProcessPopulationEvidence,
} from "./launcher.js";
import {
  proposalWriterUnitPropertyAssignments,
  PROPOSAL_WRITER_SYSTEMD_POLICY,
} from "./unit-properties.js";
import {
  WORKFLOW_PROPOSAL_STORAGE_GID,
  WORKFLOW_PROPOSAL_STORAGE_UID,
  WORKFLOW_PROPOSAL_WRITER_GID,
  WORKFLOW_PROPOSAL_WRITER_POLICY_HASH,
  WORKFLOW_PROPOSAL_WRITER_UID,
  normalizeWorkflowWriterHandoff,
  normalizeWorkflowWriterReady,
  type WorkflowWriterHandoffIntent,
  type WorkflowWriterReadyEvidence,
} from "./proposal-writer.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const TRANSITION_ID = /^transition_[a-f0-9]{32}$/u;
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const UUID =
  /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000)$/u;
const INVOCATION_ID = /^[a-f0-9]{32}$/u;

export interface WorkflowProposalWriterLaunchPlan {
  format: "pi-workflow-writer-launch-plan";
  formatVersion: 1;
  transitionId: string;
  writableObjectId: string;
  writableBindingHash: string;
  writableAuthority: ProposalPhysicalAuthority;
  writableAuthorityHash: string;
  objectParent: string;
  projectRelative: string;
  rawWritablePath: string;
  viewParent: string;
  writerViewPath: string;
  providerViewPath: string;
  writerIdmap: {
    sourceUid: 1_000;
    sourceGid: 1_000;
    viewUid: 2_000;
    viewGid: 2_000;
    readOnly: false;
  };
  providerIdmap: {
    sourceUid: 1_000;
    sourceGid: 1_000;
    viewUid: 1_000;
    viewGid: 1_000;
    readOnly: true;
  };
  unit: string;
  workspaceDestination: "/workspace";
  launcherPath: string;
  launcherSha256: string;
  nodePath: string;
  nodeSha256: string;
  supervisorPath: string;
  supervisorSha256: string;
  systemdProperties: string[];
  systemdPropertiesHash: string;
  handoffPolicyHash: string;
  writerPolicyHash: string;
  createdAt: string;
  planHash: string;
}

export interface WorkflowProposalWriterMountReceipt {
  format: "pi-workflow-writer-mount";
  formatVersion: 1;
  transitionId: string;
  writableObjectId: string;
  writableBindingHash: string;
  writableAuthorityHash: string;
  role: "writer" | "provider";
  sourcePath: string;
  viewPath: string;
  sourceMountId: string;
  viewMountId: string;
  device: string;
  inode: string;
  sourceUid: string;
  sourceGid: string;
  viewUid: string;
  viewGid: string;
  readOnly: boolean;
  checkedAt: string;
  mountHash: string;
}

export interface WorkflowProposalWriterLaunchReceipt {
  format: "pi-workflow-writer-launch";
  formatVersion: 1;
  transitionId: string;
  writableObjectId: string;
  planHash: string;
  unit: string;
  invocationId: string;
  mainPid: string;
  controlGroup: string;
  cgroupDevice: string;
  cgroupInode: string;
  residentPids: [string];
  writerMount: WorkflowProposalWriterMountReceipt;
  providerMount: WorkflowProposalWriterMountReceipt;
  readyHash: string;
  credentialEvidenceHash: string;
  populationEvidenceHash: string;
  systemdPropertiesHash: string;
  launcherSha256: string;
  launcherAbsent: true;
  launchedAt: string;
  launchHash: string;
}

export interface WorkflowProposalWriterCaptureReceipt {
  format: "pi-workflow-writer-capture";
  formatVersion: 1;
  transitionId: string;
  writableObjectId: string;
  proposalObjectId: string;
  launchHash: string;
  handoffHash: string;
  frozenCgroup: FrozenWorkflowCgroup;
  frozenCredentials: FrozenWriterCgroupCredentials;
  finalWriterMount: WorkflowProposalWriterMountReceipt;
  proposalReceipt: ProposalPhysicalObjectReceipt;
  snapshotIoctlErrno: number;
  unitCollected: true;
  writerUidPopulationAbsent: true;
  writableMountDetached: true;
  providerMountDetached: true;
  processAbsenceEvidenceHash: string;
  capturedAt: string;
  captureHash: string;
}

export function createProposalWriterLaunchPlan(input: {
  reservation: ProposalTransitionReservation;
  writableReceipt: ProposalPhysicalObjectReceipt;
  objectParent: string;
  projectRelative?: string;
  viewParent: string;
  launcher: { path: string; sha256: string };
  node: { path: string; sha256: string };
  supervisor: { path: string; sha256: string };
  createdAt: string;
}): WorkflowProposalWriterLaunchPlan {
  const binding = input.reservation.writableObject;
  assertWritableBinding(input.reservation, binding, input.writableReceipt);
  const objectParent = safeAbsolute(input.objectParent, "writer object parent");
  const rawWritablePath = path.join(objectParent, binding.storageName);
  const viewParent = safeAbsolute(input.viewParent, "writer view parent");
  const writerViewPath = path.join(viewParent, "writer");
  const providerViewPath = path.join(viewParent, "provider");
  const systemdProperties = [...proposalWriterUnitPropertyAssignments()];
  const body = {
    format: "pi-workflow-writer-launch-plan" as const,
    formatVersion: 1 as const,
    transitionId: input.reservation.transitionId,
    writableObjectId: binding.objectId,
    writableBindingHash: binding.bindingHash,
    writableAuthority: structuredClone(input.writableReceipt.authority),
    writableAuthorityHash: input.writableReceipt.authorityHash,
    objectParent,
    projectRelative: safeRelative(
      input.projectRelative ?? ".",
      "writer project prefix",
    ),
    rawWritablePath,
    viewParent,
    writerViewPath,
    providerViewPath,
    writerIdmap: {
      sourceUid: WORKFLOW_PROPOSAL_STORAGE_UID as 1_000,
      sourceGid: WORKFLOW_PROPOSAL_STORAGE_GID as 1_000,
      viewUid: WORKFLOW_PROPOSAL_WRITER_UID as 2_000,
      viewGid: WORKFLOW_PROPOSAL_WRITER_GID as 2_000,
      readOnly: false as const,
    },
    providerIdmap: {
      sourceUid: WORKFLOW_PROPOSAL_STORAGE_UID as 1_000,
      sourceGid: WORKFLOW_PROPOSAL_STORAGE_GID as 1_000,
      viewUid: WORKFLOW_PROPOSAL_STORAGE_UID as 1_000,
      viewGid: WORKFLOW_PROPOSAL_STORAGE_GID as 1_000,
      readOnly: true as const,
    },
    unit: proposalWriterUnitName(input.reservation.transitionId),
    workspaceDestination:
      PROPOSAL_WRITER_SYSTEMD_POLICY.workspaceDestination,
    launcherPath: safeAbsolute(input.launcher.path, "writer launcher"),
    launcherSha256: exactHash(input.launcher.sha256, "writer launcher hash"),
    nodePath: safeAbsolute(input.node.path, "writer Node executable"),
    nodeSha256: exactHash(input.node.sha256, "writer Node hash"),
    supervisorPath: safeAbsolute(
      input.supervisor.path,
      "writer supervisor",
    ),
    supervisorSha256: exactHash(
      input.supervisor.sha256,
      "writer supervisor hash",
    ),
    systemdProperties,
    systemdPropertiesHash: stableHash(systemdProperties),
    handoffPolicyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    writerPolicyHash: WORKFLOW_PROPOSAL_WRITER_POLICY_HASH,
    createdAt: exactTime(input.createdAt, "writer plan time"),
  };
  return normalizeProposalWriterLaunchPlan({
    ...body,
    planHash: stableHash(body),
  });
}

export function normalizeProposalWriterLaunchPlan(
  input: unknown,
): WorkflowProposalWriterLaunchPlan {
  const value = object(input, "writer launch plan");
  exactKeys(value, [
    "createdAt", "format", "formatVersion", "handoffPolicyHash",
    "launcherPath", "launcherSha256", "nodePath", "nodeSha256",
    "objectParent", "planHash", "projectRelative", "providerIdmap",
    "providerViewPath",
    "rawWritablePath", "supervisorPath", "supervisorSha256",
    "systemdProperties", "systemdPropertiesHash", "transitionId", "unit",
    "viewParent", "workspaceDestination", "writableAuthority",
    "writableAuthorityHash", "writableBindingHash", "writableObjectId",
    "writerIdmap", "writerPolicyHash", "writerViewPath",
  ], "writer launch plan");
  if (
    value.format !== "pi-workflow-writer-launch-plan"
    || value.formatVersion !== 1
    || value.handoffPolicyHash !== PROPOSAL_HANDOFF_POLICY_HASH
    || value.writerPolicyHash !== WORKFLOW_PROPOSAL_WRITER_POLICY_HASH
    || value.workspaceDestination !== "/workspace"
  ) {
    throw new TypeError("Writer launch plan uses another policy");
  }
  stringPattern(value.transitionId, TRANSITION_ID, "writer transition id");
  stringPattern(value.writableObjectId, OBJECT_ID, "writer object id");
  exactHash(value.writableBindingHash, "writer binding hash");
  validatePhysicalAuthority(value.writableAuthority);
  exactHash(value.writableAuthorityHash, "writer authority hash");
  if (value.writableAuthorityHash !== physicalAuthorityHash(
    value.writableAuthority as unknown as ProposalPhysicalAuthority,
  )) {
    throw new TypeError("Writer authority hash changed");
  }
  const objectParent = safeAbsolute(value.objectParent, "writer object parent");
  safeRelative(value.projectRelative, "writer project prefix");
  const rawWritablePath = safeAbsolute(
    value.rawWritablePath,
    "raw writer object",
  );
  const viewParent = safeAbsolute(value.viewParent, "writer view parent");
  if (
    rawWritablePath !== path.join(objectParent, value.writableObjectId)
    || value.writerViewPath !== path.join(viewParent, "writer")
    || value.providerViewPath !== path.join(viewParent, "provider")
  ) {
    throw new TypeError("Writer launch paths changed bounded identity");
  }
  validateIdmap(value.writerIdmap, {
    sourceUid: 1_000,
    sourceGid: 1_000,
    viewUid: 2_000,
    viewGid: 2_000,
    readOnly: false,
  });
  validateIdmap(value.providerIdmap, {
    sourceUid: 1_000,
    sourceGid: 1_000,
    viewUid: 1_000,
    viewGid: 1_000,
    readOnly: true,
  });
  if (
    value.unit !== proposalWriterUnitName(value.transitionId)
    || safeAbsolute(value.launcherPath, "writer launcher")
      !== value.launcherPath
    || safeAbsolute(value.nodePath, "writer Node executable")
      !== value.nodePath
    || safeAbsolute(value.supervisorPath, "writer supervisor")
      !== value.supervisorPath
  ) {
    throw new TypeError("Writer executable or unit path is invalid");
  }
  for (const field of [
    "launcherSha256",
    "nodeSha256",
    "supervisorSha256",
    "systemdPropertiesHash",
    "planHash",
  ]) exactHash(value[field], `writer ${field}`);
  const properties = proposalWriterUnitPropertyAssignments();
  if (
    !Array.isArray(value.systemdProperties)
    || stableJson(value.systemdProperties) !== stableJson(properties)
    || value.systemdPropertiesHash !== stableHash(properties)
  ) {
    throw new TypeError("Writer systemd properties changed");
  }
  exactTime(value.createdAt, "writer plan time");
  const { planHash: _planHash, ...body } = value;
  if (value.planHash !== stableHash(body)) {
    throw new TypeError("Writer launch plan hash changed");
  }
  return structuredClone(value) as unknown as WorkflowProposalWriterLaunchPlan;
}

export function createProposalWriterMountReceipt(input: {
  plan: WorkflowProposalWriterLaunchPlan;
  role: "writer" | "provider";
  sourceMountId: string;
  viewMountId: string;
  device: string;
  inode: string;
  viewUid: string;
  viewGid: string;
  readOnly: boolean;
  checkedAt: string;
}): WorkflowProposalWriterMountReceipt {
  const plan = normalizeProposalWriterLaunchPlan(input.plan);
  const viewPath = input.role === "writer"
    ? plan.writerViewPath
    : plan.providerViewPath;
  const body = {
    format: "pi-workflow-writer-mount" as const,
    formatVersion: 1 as const,
    transitionId: plan.transitionId,
    writableObjectId: plan.writableObjectId,
    writableBindingHash: plan.writableBindingHash,
    writableAuthorityHash: plan.writableAuthorityHash,
    role: input.role,
    sourcePath: semanticPath(
      plan.rawWritablePath,
      plan.projectRelative,
    ),
    viewPath,
    sourceMountId: unsigned(input.sourceMountId, "source mount id", false),
    viewMountId: unsigned(input.viewMountId, "view mount id", false),
    device: unsigned(input.device, "writer mount device"),
    inode: unsigned(input.inode, "writer mount inode", false),
    sourceUid: String(WORKFLOW_PROPOSAL_STORAGE_UID),
    sourceGid: String(WORKFLOW_PROPOSAL_STORAGE_GID),
    viewUid: input.viewUid,
    viewGid: input.viewGid,
    readOnly: input.readOnly,
    checkedAt: exactTime(input.checkedAt, "writer mount check time"),
  };
  return normalizeProposalWriterMountReceipt({
    ...body,
    mountHash: stableHash(body),
  }, plan);
}

export function normalizeProposalWriterMountReceipt(
  input: unknown,
  expectedPlan?: WorkflowProposalWriterLaunchPlan,
): WorkflowProposalWriterMountReceipt {
  const value = object(input, "writer mount receipt");
  exactKeys(value, [
    "checkedAt", "device", "format", "formatVersion", "inode", "mountHash",
    "readOnly", "role", "sourceGid", "sourceMountId", "sourcePath",
    "sourceUid", "transitionId", "viewGid", "viewMountId", "viewPath",
    "viewUid", "writableAuthorityHash", "writableBindingHash",
    "writableObjectId",
  ], "writer mount receipt");
  if (
    value.format !== "pi-workflow-writer-mount"
    || value.formatVersion !== 1
    || (value.role !== "writer" && value.role !== "provider")
    || value.sourceUid !== String(WORKFLOW_PROPOSAL_STORAGE_UID)
    || value.sourceGid !== String(WORKFLOW_PROPOSAL_STORAGE_GID)
  ) {
    throw new TypeError("Writer mount receipt has another format");
  }
  stringPattern(value.transitionId, TRANSITION_ID, "writer transition id");
  stringPattern(value.writableObjectId, OBJECT_ID, "writer object id");
  for (const field of [
    "writableBindingHash",
    "writableAuthorityHash",
    "mountHash",
  ]) exactHash(value[field], `writer mount ${field}`);
  safeAbsolute(value.sourcePath, "writer mount source");
  safeAbsolute(value.viewPath, "writer mount view");
  for (const field of [
    "sourceMountId",
    "viewMountId",
    "device",
    "inode",
    "sourceUid",
    "sourceGid",
    "viewUid",
    "viewGid",
  ]) unsigned(value[field], `writer mount ${field}`, field === "device");
  if (
    value.sourceMountId === value.viewMountId
    || typeof value.readOnly !== "boolean"
    || (value.role === "writer" && (
      value.viewUid !== "2000"
      || value.viewGid !== "2000"
      || value.readOnly
    ))
    || (value.role === "provider" && (
      value.viewUid !== "1000"
      || value.viewGid !== "1000"
      || !value.readOnly
    ))
  ) {
    throw new TypeError("Writer mount idmap or access changed");
  }
  exactTime(value.checkedAt, "writer mount check time");
  const { mountHash: _mountHash, ...body } = value;
  if (value.mountHash !== stableHash(body)) {
    throw new TypeError("Writer mount receipt hash changed");
  }
  if (expectedPlan) {
    const plan = normalizeProposalWriterLaunchPlan(expectedPlan);
    if (
      value.transitionId !== plan.transitionId
      || value.writableObjectId !== plan.writableObjectId
      || value.writableBindingHash !== plan.writableBindingHash
      || value.writableAuthorityHash !== plan.writableAuthorityHash
      || value.sourcePath !== semanticPath(
        plan.rawWritablePath,
        plan.projectRelative,
      )
      || value.viewPath !== (
        value.role === "writer"
          ? plan.writerViewPath
          : plan.providerViewPath
      )
    ) {
      throw new TypeError("Writer mount does not match its launch plan");
    }
  }
  return structuredClone(value) as unknown as WorkflowProposalWriterMountReceipt;
}

export function createProposalWriterLaunchReceipt(input: {
  plan: WorkflowProposalWriterLaunchPlan;
  writerMount: WorkflowProposalWriterMountReceipt;
  providerMount: WorkflowProposalWriterMountReceipt;
  ready: WorkflowWriterReadyEvidence;
  invocationId: string;
  mainPid: string;
  controlGroup: string;
  cgroupDevice: string;
  cgroupInode: string;
  credentialEvidence: FrozenWriterCgroupCredentials;
  populationEvidence: WorkflowUidProcessPopulationEvidence;
  launchedAt: string;
}): WorkflowProposalWriterLaunchReceipt {
  const plan = normalizeProposalWriterLaunchPlan(input.plan);
  const ready = normalizeWorkflowWriterReady(input.ready);
  const credentials = validateFrozenWriterCgroupCredentials(
    input.credentialEvidence,
  );
  validatePopulationEvidence(input.populationEvidence);
  const writerMount = normalizeProposalWriterMountReceipt(
    input.writerMount,
    plan,
  );
  const providerMount = normalizeProposalWriterMountReceipt(
    input.providerMount,
    plan,
  );
  const body = {
    format: "pi-workflow-writer-launch" as const,
    formatVersion: 1 as const,
    transitionId: plan.transitionId,
    writableObjectId: plan.writableObjectId,
    planHash: plan.planHash,
    unit: plan.unit,
    invocationId: input.invocationId,
    mainPid: input.mainPid,
    controlGroup: input.controlGroup,
    cgroupDevice: input.cgroupDevice,
    cgroupInode: input.cgroupInode,
    residentPids: [input.mainPid] as [string],
    writerMount,
    providerMount,
    readyHash: ready.readyHash,
    credentialEvidenceHash: credentials.evidenceHash,
    populationEvidenceHash: input.populationEvidence.evidenceHash,
    systemdPropertiesHash: plan.systemdPropertiesHash,
    launcherSha256: plan.launcherSha256,
    launcherAbsent: true as const,
    launchedAt: input.launchedAt,
  };
  return normalizeProposalWriterLaunchReceipt({
    ...body,
    launchHash: stableHash(body),
  }, plan);
}

export function normalizeProposalWriterLaunchReceipt(
  input: unknown,
  expectedPlan?: WorkflowProposalWriterLaunchPlan,
): WorkflowProposalWriterLaunchReceipt {
  const value = object(input, "writer launch receipt");
  exactKeys(value, [
    "cgroupDevice", "cgroupInode", "controlGroup",
    "credentialEvidenceHash", "format", "formatVersion", "invocationId",
    "launchHash", "launchedAt", "launcherAbsent", "launcherSha256",
    "mainPid", "planHash", "populationEvidenceHash", "providerMount",
    "readyHash", "residentPids", "systemdPropertiesHash", "transitionId",
    "unit", "writableObjectId", "writerMount",
  ], "writer launch receipt");
  if (
    value.format !== "pi-workflow-writer-launch"
    || value.formatVersion !== 1
    || value.launcherAbsent !== true
  ) {
    throw new TypeError("Writer launch receipt has another format");
  }
  stringPattern(value.transitionId, TRANSITION_ID, "writer transition id");
  stringPattern(value.writableObjectId, OBJECT_ID, "writer object id");
  stringPattern(value.invocationId, INVOCATION_ID, "writer invocation id");
  if (
    value.unit !== proposalWriterUnitName(value.transitionId)
    || !Array.isArray(value.residentPids)
    || value.residentPids.length !== 1
    || value.residentPids[0] !== value.mainPid
  ) {
    throw new TypeError("Writer launch sole-resident evidence is invalid");
  }
  for (const field of [
    "mainPid", "cgroupDevice", "cgroupInode",
  ]) unsigned(value[field], `writer launch ${field}`, false);
  if (
    typeof value.controlGroup !== "string"
    || value.controlGroup
      !== `/system.slice/${value.unit}`
  ) {
    throw new TypeError("Writer launch cgroup changed");
  }
  for (const field of [
    "planHash", "readyHash", "credentialEvidenceHash",
    "populationEvidenceHash", "systemdPropertiesHash", "launcherSha256",
    "launchHash",
  ]) exactHash(value[field], `writer launch ${field}`);
  normalizeProposalWriterMountReceipt(value.writerMount, expectedPlan);
  normalizeProposalWriterMountReceipt(value.providerMount, expectedPlan);
  exactTime(value.launchedAt, "writer launch time");
  const { launchHash: _launchHash, ...body } = value;
  if (value.launchHash !== stableHash(body)) {
    throw new TypeError("Writer launch receipt hash changed");
  }
  if (expectedPlan) {
    const plan = normalizeProposalWriterLaunchPlan(expectedPlan);
    if (
      value.transitionId !== plan.transitionId
      || value.writableObjectId !== plan.writableObjectId
      || value.planHash !== plan.planHash
      || value.systemdPropertiesHash !== plan.systemdPropertiesHash
      || value.launcherSha256 !== plan.launcherSha256
    ) {
      throw new TypeError("Writer launch receipt changed its plan");
    }
  }
  return structuredClone(value) as unknown as WorkflowProposalWriterLaunchReceipt;
}

export function createProposalWriterCaptureReceipt(input: {
  plan: WorkflowProposalWriterLaunchPlan;
  launch: WorkflowProposalWriterLaunchReceipt;
  handoff: WorkflowWriterHandoffIntent;
  frozenCgroup: FrozenWorkflowCgroup;
  frozenCredentials: FrozenWriterCgroupCredentials;
  finalWriterMount: WorkflowProposalWriterMountReceipt;
  proposalReceipt: ProposalPhysicalObjectReceipt;
  snapshotIoctlErrno: number;
  processAbsenceEvidence: WorkflowUidProcessPopulationEvidence;
  capturedAt: string;
}): WorkflowProposalWriterCaptureReceipt {
  const plan = normalizeProposalWriterLaunchPlan(input.plan);
  const launch = normalizeProposalWriterLaunchReceipt(input.launch, plan);
  const handoff = normalizeWorkflowWriterHandoff(input.handoff);
  const frozen = validateFrozenWorkflowCgroup(input.frozenCgroup);
  const credentials = validateFrozenWriterCgroupCredentials(
    input.frozenCredentials,
  );
  const finalWriterMount = normalizeProposalWriterMountReceipt(
    input.finalWriterMount,
    plan,
  );
  validatePopulationEvidence(input.processAbsenceEvidence);
  const proposalReceipt = structuredClone(input.proposalReceipt);
  if (
    proposalReceipt.transitionId !== plan.transitionId
    || proposalReceipt.role !== "P"
    || proposalReceipt.readOnly !== true
    || !Number.isSafeInteger(input.snapshotIoctlErrno)
    || input.snapshotIoctlErrno < 0
    || input.snapshotIoctlErrno > 4_096
    || frozen.unit !== launch.unit
    || frozen.invocationId !== launch.invocationId
    || frozen.controlGroup !== launch.controlGroup
    || credentials.frozenCgroupEvidenceHash !== frozen.evidenceHash
    || finalWriterMount.role !== "writer"
    || finalWriterMount.device !== launch.writerMount.device
    || finalWriterMount.inode !== launch.writerMount.inode
    || handoff.transitionId !== plan.transitionId
    || handoff.writableObjectId !== plan.writableObjectId
    || input.processAbsenceEvidence.uid !== "2000"
    || input.processAbsenceEvidence.processes.length !== 0
    || input.processAbsenceEvidence.outsidePids.length !== 0
    || !input.processAbsenceEvidence.complete
  ) {
    throw new TypeError("Writer capture evidence is inconsistent");
  }
  const body = {
    format: "pi-workflow-writer-capture" as const,
    formatVersion: 1 as const,
    transitionId: plan.transitionId,
    writableObjectId: plan.writableObjectId,
    proposalObjectId: proposalReceipt.objectId,
    launchHash: launch.launchHash,
    handoffHash: handoff.handoffHash,
    frozenCgroup: frozen,
    frozenCredentials: credentials,
    finalWriterMount,
    proposalReceipt,
    snapshotIoctlErrno: input.snapshotIoctlErrno,
    unitCollected: true as const,
    writerUidPopulationAbsent: true as const,
    writableMountDetached: true as const,
    providerMountDetached: true as const,
    processAbsenceEvidenceHash: input.processAbsenceEvidence.evidenceHash,
    capturedAt: exactTime(input.capturedAt, "writer capture time"),
  };
  return normalizeProposalWriterCaptureReceipt({
    ...body,
    captureHash: stableHash(body),
  }, plan);
}

export function normalizeProposalWriterCaptureReceipt(
  input: unknown,
  expectedPlan?: WorkflowProposalWriterLaunchPlan,
): WorkflowProposalWriterCaptureReceipt {
  const value = object(input, "writer capture receipt");
  exactKeys(value, [
    "captureHash", "capturedAt", "finalWriterMount", "format",
    "formatVersion", "frozenCgroup", "frozenCredentials", "handoffHash",
    "launchHash", "processAbsenceEvidenceHash", "proposalObjectId",
    "proposalReceipt", "providerMountDetached", "snapshotIoctlErrno",
    "transitionId", "unitCollected", "writableMountDetached",
    "writableObjectId", "writerUidPopulationAbsent",
  ], "writer capture receipt");
  if (
    value.format !== "pi-workflow-writer-capture"
    || value.formatVersion !== 1
    || value.unitCollected !== true
    || value.writerUidPopulationAbsent !== true
    || value.writableMountDetached !== true
    || value.providerMountDetached !== true
  ) {
    throw new TypeError("Writer capture is incomplete");
  }
  stringPattern(value.transitionId, TRANSITION_ID, "writer transition id");
  stringPattern(value.writableObjectId, OBJECT_ID, "writer object id");
  stringPattern(value.proposalObjectId, OBJECT_ID, "proposal object id");
  for (const field of [
    "launchHash", "handoffHash", "processAbsenceEvidenceHash", "captureHash",
  ]) exactHash(value[field], `writer capture ${field}`);
  const frozen = validateFrozenWorkflowCgroup(value.frozenCgroup);
  const credentials = validateFrozenWriterCgroupCredentials(
    value.frozenCredentials,
  );
  if (credentials.frozenCgroupEvidenceHash !== frozen.evidenceHash) {
    throw new TypeError("Writer capture credential evidence is stale");
  }
  normalizeProposalWriterMountReceipt(value.finalWriterMount, expectedPlan);
  const proposal = object(value.proposalReceipt, "proposal receipt");
  if (
    proposal.objectId !== value.proposalObjectId
    || proposal.transitionId !== value.transitionId
    || proposal.role !== "P"
    || proposal.readOnly !== true
  ) {
    throw new TypeError("Writer capture proposal receipt is invalid");
  }
  if (
    !Number.isSafeInteger(value.snapshotIoctlErrno)
    || (value.snapshotIoctlErrno as number) < 0
    || (value.snapshotIoctlErrno as number) > 4_096
  ) {
    throw new TypeError("Writer capture snapshot errno is invalid");
  }
  exactTime(value.capturedAt, "writer capture time");
  const { captureHash: _captureHash, ...body } = value;
  if (value.captureHash !== stableHash(body)) {
    throw new TypeError("Writer capture hash changed");
  }
  if (expectedPlan) {
    const plan = normalizeProposalWriterLaunchPlan(expectedPlan);
    if (
      value.transitionId !== plan.transitionId
      || value.writableObjectId !== plan.writableObjectId
    ) {
      throw new TypeError("Writer capture changed its launch plan");
    }
  }
  return structuredClone(value) as unknown as WorkflowProposalWriterCaptureReceipt;
}

function assertWritableBinding(
  reservation: ProposalTransitionReservation,
  binding: ProposalPhysicalObjectBinding,
  receipt: ProposalPhysicalObjectReceipt,
): void {
  if (
    !TRANSITION_ID.test(reservation.transitionId)
    || reservation.policyHash !== PROPOSAL_HANDOFF_POLICY_HASH
    || binding.role !== "W"
    || binding.transitionId !== reservation.transitionId
    || binding.objectId !== binding.storageName
    || binding.expectedReadOnly
    || receipt.transitionId !== reservation.transitionId
    || receipt.objectId !== binding.objectId
    || receipt.bindingHash !== binding.bindingHash
    || receipt.role !== "W"
    || receipt.readOnly
    || receipt.authorityHash !== physicalAuthorityHash(receipt.authority)
  ) {
    throw new TypeError("Writer launch requires an exact W receipt");
  }
}

function validatePhysicalAuthority(input: unknown): void {
  const value = object(input, "writer physical authority");
  exactKeys(value, [
    "filesystemUuid", "generation", "metadataUuid", "parentUuid",
    "receivedUuid", "subvolumeId", "subvolumeUuid",
  ], "writer physical authority");
  for (const field of [
    "filesystemUuid", "metadataUuid", "parentUuid", "receivedUuid",
    "subvolumeUuid",
  ]) stringPattern(value[field], UUID, `writer authority ${field}`);
  unsigned(value.subvolumeId, "writer subvolume id");
  unsigned(value.generation, "writer generation");
}

function physicalAuthorityHash(authority: ProposalPhysicalAuthority): string {
  return stableHash({
    format: "pi-workflow-proposal-record-hash",
    domain: "physical-authority",
    value: authority,
  });
}

function validateIdmap(
  input: unknown,
  expected: Record<string, number | boolean>,
): void {
  const value = object(input, "writer idmap");
  exactKeys(value, [
    "readOnly", "sourceGid", "sourceUid", "viewGid", "viewUid",
  ], "writer idmap");
  if (stableJson(value) !== stableJson(expected)) {
    throw new TypeError("Writer idmap changed selected direction");
  }
}

function validatePopulationEvidence(
  input: WorkflowUidProcessPopulationEvidence,
): void {
  const value = object(input, "writer population evidence");
  exactKeys(value, [
    "checkedAt", "complete", "evidenceHash", "expectedControlGroup",
    "format", "outsidePids", "processes", "uid",
  ], "writer population evidence");
  if (
    value.format !== "pi-workflow-uid-process-population"
    || value.uid !== "2000"
    || value.complete !== true
    || !Array.isArray(value.processes)
    || !Array.isArray(value.outsidePids)
    || value.outsidePids.length !== 0
  ) {
    throw new TypeError("Writer population evidence is incomplete");
  }
  exactHash(value.evidenceHash, "writer population hash");
  const { evidenceHash: _evidenceHash, ...body } = value;
  if (value.evidenceHash !== stableHash(body)) {
    throw new TypeError("Writer population evidence hash changed");
  }
}

function safeAbsolute(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || value.length < 2
    || value.length > 4_096
    || value.includes("\0")
    || value.includes("\\")
    || value.includes("//")
    || path.resolve(value) !== value
    || value.split("/").some(component =>
      component === "." || component === "..")
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function safeRelative(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || (
      value !== "."
      && (
        !value
        || value.length > 4_096
        || value.includes("\0")
        || value.includes("\\")
        || value.includes("//")
        || path.posix.isAbsolute(value)
        || value.split("/").some(component =>
          component === "." || component === "..")
      )
    )
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function semanticPath(root: string, relative: string): string {
  return relative === "."
    ? root
    : path.join(root, ...relative.split("/"));
}

function exactHash(value: unknown, label: string): string {
  stringPattern(value, HASH, label);
  return value;
}

function exactTime(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function unsigned(
  value: unknown,
  label: string,
  allowZero = true,
): string {
  const pattern = allowZero ? /^(?:0|[1-9][0-9]*)$/u : /^[1-9][0-9]*$/u;
  if (
    typeof value !== "string"
    || !pattern.test(value)
    || BigInt(value) > 0xffff_ffff_ffff_ffffn
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function stringPattern(
  value: unknown,
  pattern: RegExp,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function object(value: unknown, label: string): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} is not an object`);
  }
  return value as Record<string, any>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length
    || actual.some((key, index) => key !== wanted[index])
  ) {
    throw new TypeError(`${label} contains unexpected fields`);
  }
}
