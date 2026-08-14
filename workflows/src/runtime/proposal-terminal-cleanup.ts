import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WorkflowRunDatabase,
  WorkflowRunDatabaseReader,
  WorkflowProposalDatabase,
} from "../persistence/run-database.js";
import type { WorkflowRunRecord } from "../persistence/run-database-types.js";
import {
  normalizeWorkflowProposalRunContext,
  type WorkflowProposalRunContext,
} from "../proposals/run-context.js";
import type {
  ProposalPathState,
  ProposalPhysicalAuthority,
  ProposalPhysicalObjectBinding,
  ProposalPhysicalObjectReceipt,
  ProposalSettlementState,
} from "../proposals/settlement-types.js";
import {
  proposalPhysicalAuthority,
  proposalPhysicalAuthorityHash,
} from "../workspaces/btrfs-object-store.js";
import {
  readWorkflowAuxiliaryObjectRecord,
} from "../workspaces/auxiliary-root-runtime.js";
import {
  btrfsPhysicalAuthority,
  BtrfsNativeHelper,
  type BtrfsSubvolumeInspection,
} from "../workspaces/btrfs-native.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  readWorkflowPrivilegedSourceSnapshot,
  type WorkflowPrivilegedSourceSnapshot,
} from "./privileged-physical-broker.js";
import {
  assertExactWorkflowRunId,
} from "./privileged-launch-contract.js";
import {
  assertWorkflowPrivilegedRunBindingForCleanup,
} from "./privileged-run-binding.js";
import {
  WorkflowPrivilegedPhysicalClient,
} from "./privileged-physical-client.js";
import {
  inspectWorkflowStorageReserve,
  WorkflowStorageExhaustionError,
} from "../workspaces/storage-policy.js";

const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const HASH = /^sha256:[a-f0-9]{64}$/u;
const TERMINAL_EVIDENCE_SUFFIX = ".terminal-evidence.json";
const TERMINAL_CLEANUP_SUFFIX = ".terminal-cleanup.json";
const FAILED_CLEANUP_INTENT_SUFFIX = ".failed-cleanup-intent.json";
const FAILED_CLEANUP_SUFFIX = ".failed-cleanup.json";
const MAXIMUM_TERMINAL_EVIDENCE_BYTES = 64 * 1024 * 1024;
const ROLE_ORDER = new Map([
  ["Q", 0],
  ["W", 1],
  ["R", 2],
  ["P", 3],
  ["C", 4],
  ["F", 5],
  ["S", 6],
]);

export interface WorkflowProposalTerminalObjectEvidence {
  semanticRoot: "." | string;
  objectId: string;
  role: "Q" | "W" | "R" | "P" | "C" | "F" | "S";
  bindingHash: string | null;
  receiptHash: string;
  authority: ProposalPhysicalAuthority;
  authorityHash: string;
  inspectionHash: string;
  readOnly: boolean;
  objectHash: string;
}

export interface WorkflowProposalTerminalSelectedPathEvidence {
  path: string;
  changeId: string;
  operation: "create" | "delete" | "replace";
  beforeStateHash: string;
  proposalStateHash: string;
  resultStateHash: string;
  finalState: ProposalPathState;
  bytesCopied: number;
  mode: number | null;
  manifestEntryHash: string;
  publicationEntryReceiptHash: string;
  retainedBody: {
    bodyName: string;
    bytes: number;
    contentHash: string;
  } | null;
  pathEvidenceHash: string;
}

export interface WorkflowProposalTerminalEvidence {
  format: "pi-workflow-proposal-terminal-evidence";
  formatVersion: 4;
  runId: string;
  proposalContextHash: string;
  sourceReceiptHash: string;
  projectId: string;
  transitionId: string;
  outcome: "applied" | "conflicted" | "rejected";
  runTerminalKey: string;
  runResultHash: string;
  runEndedAt: string;
  proposalStateHash: string;
  inventoryHash: string | null;
  protectedSetHash: string | null;
  settlementHash: string | null;
  workflowSettlementHash: string | null;
  liveApplicationHash: string | null;
  failureHashes: string[];
  selectedPaths: WorkflowProposalTerminalSelectedPathEvidence[];
  objects: WorkflowProposalTerminalObjectEvidence[];
  recordedAt: string;
  evidenceHash: string;
}

export interface WorkflowProposalTerminalCleanupReceipt {
  format: "pi-workflow-proposal-terminal-cleanup";
  formatVersion: 3;
  runId: string;
  evidenceHash: string;
  retiredObjectKeys: string[];
  removedStorageRoots: string[];
  removedQgroupIds: string[];
  completedAt: string;
  cleanupHash: string;
}

export interface WorkflowProposalFailedCleanupIntent {
  format: "pi-workflow-proposal-failed-cleanup-intent";
  formatVersion: 1;
  runId: string;
  status: "failed" | "stopped";
  proposalContextHash: string;
  sourceReceiptHash: string;
  reasonHash: string;
  objects: WorkflowProposalTerminalObjectEvidence[];
  createdAt: string;
  intentHash: string;
}

export interface WorkflowProposalFailedCleanupReceipt {
  format: "pi-workflow-proposal-failed-cleanup";
  formatVersion: 1;
  runId: string;
  intentHash: string;
  retiredObjectKeys: string[];
  removedStorageRoots: string[];
  removedQgroupIds: string[];
  completedAt: string;
  cleanupHash: string;
}

export function workflowTerminalObjectRetiresAtSettlement(
  role: WorkflowProposalTerminalObjectEvidence["role"],
): boolean {
  return role !== "S";
}

/**
 * Recoverable post-run cleanup. The workflow result is durable before this
 * effect starts. A root-owned terminal intent is durable before any snapshot
 * disappears, so a coordinator restart can finish a partially applied cleanup
 * without reopening Q.
 */
export async function reconcileWorkflowProposalTerminalCleanup(input: {
  runDir: string;
  database: WorkflowRunDatabase | WorkflowRunDatabaseReader;
  accountingDatabase?: WorkflowRunDatabase;
  databaseAuthorityPath?: string;
  bindingRoot?: string;
  releaseRoot?: string;
  signal?: AbortSignal;
  now?: () => Date;
}): Promise<WorkflowProposalTerminalCleanupReceipt | undefined> {
  input.signal?.throwIfAborted();
  if ((process.geteuid?.() ?? -1) !== 0) {
    throw new Error("Proposal terminal cleanup requires effective UID 0");
  }
  const runDir = path.resolve(input.runDir);
  const run = input.database.readRun();
  const databaseAuthorityPath = path.resolve(
    input.databaseAuthorityPath ?? input.database.databasePath,
  );
  if (
    run.status !== "completed"
    || path.basename(runDir) !== run.runId
    || databaseAuthorityPath !== path.join(runDir, "run.sqlite")
  ) {
    return undefined;
  }
  await assertWorkflowPrivilegedRunBindingForCleanup(runDir, run);
  const context = normalizeWorkflowProposalRunContext(
    await readCanonical(path.join(
      runDir,
      "context",
      "proposal-project.json",
    )),
  );
  const bindingRoot = exactBindingRoot(input.bindingRoot);
  const source = await readWorkflowPrivilegedSourceSnapshot(
    bindingRoot,
    run.runId,
  );
  if (
    source.proposalContextHash !== context.contextHash
    || source.runId !== run.runId
  ) {
    throw new Error("Terminal cleanup source changed run authority");
  }
  const proposalSnapshot = await snapshotDatabaseForCleanup(
    context.databasePath,
    run.runId,
    "proposal",
  );
  const proposal = WorkflowProposalDatabase.openReadOnly(
    proposalSnapshot.databasePath,
    { artifactRoot: `${context.databasePath}.artifacts` },
  );
  try {
    const states = proposal.listProposalSettlements({
      projectId: context.projectId,
      limit: 1_024,
    });
    if (states.length !== 1) {
      throw new Error("Terminal cleanup requires one exact proposal epoch");
    }
    const state = states[0]!;
    const checkpointObjects = workflowTerminalCheckpointObjectEvidence(
      input.database,
      source,
    );
    const workspaceObjects = workflowTerminalWorkspaceObjectEvidence(
      input.database,
      source,
      new Set(state.objectReceipts.map(receipt => receipt.objectId)),
    );
    const semantic = terminalSemanticEvidence(
      run,
      context,
      source,
      proposal,
      state,
    );
    const evidencePath = path.join(
      bindingRoot,
      `${run.runId}${TERMINAL_EVIDENCE_SUFFIX}`,
    );
    let evidence = await readOptionalTerminalEvidence(evidencePath);
    const helper = new BtrfsNativeHelper({
      helperPath: path.join(
        exactReleaseRoot(input.releaseRoot),
        "native",
        "workflow-btrfs-helper",
      ),
    });
    if (evidence) {
      assertTerminalEvidenceSemantic(
        evidence,
        semantic,
        state,
        source,
        checkpointObjects,
        workspaceObjects,
      );
    } else {
      evidence = await createTerminalEvidence({
        semantic,
        state,
        source,
        checkpointObjects,
        workspaceObjects,
        helper,
        bodyRoot: terminalBodyRoot(bindingRoot, run.runId),
        signal: input.signal,
      });
      await writeCanonicalNew(evidencePath, evidence);
    }

    const completionPath = path.join(
      bindingRoot,
      `${run.runId}${TERMINAL_CLEANUP_SUFFIX}`,
    );
    await assertRetainedBodies(
      evidence,
      terminalBodyRoot(bindingRoot, run.runId),
    );
    const completed = await readOptionalCleanupReceipt(completionPath);
    if (completed) {
      assertCleanupReceipt(completed, evidence, source);
      return completed;
    }

    const physical = await WorkflowPrivilegedPhysicalClient.open(
      exactReleaseRoot(input.releaseRoot),
    );
    await retireTerminalAuxiliaryReceipts(evidence, source);
    await retireTerminalObjects({
      evidence,
      source,
      helper,
      physical,
      retainCheckpoints: true,
      signal: input.signal,
    });
    // Immutable S is replay authority until explicit /flow delete. Its
    // qgroup and tree parents therefore remain charged to the source run.
    const retained = evidence.objects.filter(object =>
      !workflowTerminalObjectRetiresAtSettlement(object.role));
    const accounting = input.accountingDatabase
      ?? (
        input.database instanceof WorkflowRunDatabase
          ? input.database
          : undefined
      );
    if (accounting) {
      await recordTerminalStorageCleanup({
        database: accounting,
        objects: evidence.objects,
        source,
        physical,
        retained: retained.length > 0,
        signal: input.signal,
        now: input.now,
      });
    }
    if (!retained.length) {
      for (const quota of source.quotas) {
        accounting?.beginRunStorageQuotaCleanup({
          filesystemUuid: quota.filesystemUuid,
          at: (input.now?.() ?? new Date()).toISOString(),
        });
        await physical.removeRunQuota({
          root: quota.storeRoot,
          runId: source.runId,
          filesystemUuid: quota.filesystemUuid,
          metadataUuid: quota.metadataUuid,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        accounting?.completeRunStorageQuotaCleanup({
          filesystemUuid: quota.filesystemUuid,
          at: (input.now?.() ?? new Date()).toISOString(),
        });
      }
      await removeTerminalStorage(source);
    }
    const body = {
      format: "pi-workflow-proposal-terminal-cleanup" as const,
      formatVersion: 3 as const,
      runId: run.runId,
      evidenceHash: evidence.evidenceHash,
      retiredObjectKeys: evidence.objects
        .filter(object =>
          workflowTerminalObjectRetiresAtSettlement(object.role))
        .map(objectKey),
      removedStorageRoots: retained.length
        ? []
        : terminalStorageRoots(source),
      removedQgroupIds: retained.length
        ? []
        : source.quotas.map(quota => quota.qgroupId).sort(),
      completedAt: (input.now?.() ?? new Date()).toISOString(),
    };
    const receipt = {
      ...body,
      cleanupHash: stableHash(body),
    };
    await writeCanonicalNew(completionPath, receipt);
    return receipt;
  } finally {
    proposal.close();
    await proposalSnapshot.close();
  }
}

export async function reconcileWorkflowProposalFailedCleanup(input: {
  runDir: string;
  database: WorkflowRunDatabase | WorkflowRunDatabaseReader;
  accountingDatabase?: WorkflowRunDatabase;
  databaseAuthorityPath?: string;
  bindingRoot?: string;
  releaseRoot?: string;
  signal?: AbortSignal;
  now?: () => Date;
}): Promise<WorkflowProposalFailedCleanupReceipt | undefined> {
  input.signal?.throwIfAborted();
  if ((process.geteuid?.() ?? -1) !== 0) {
    throw new Error("Failed proposal cleanup requires effective UID 0");
  }
  const runDir = path.resolve(input.runDir);
  const run = input.database.readRun();
  const databaseAuthorityPath = path.resolve(
    input.databaseAuthorityPath ?? input.database.databasePath,
  );
  if (
    !["failed", "stopped"].includes(run.status)
    || !run.endedAt
    || path.basename(runDir) !== run.runId
    || databaseAuthorityPath !== path.join(runDir, "run.sqlite")
  ) {
    return undefined;
  }
  await assertWorkflowPrivilegedRunBindingForCleanup(runDir, run);
  const context = normalizeWorkflowProposalRunContext(
    await readCanonical(path.join(
      runDir,
      "context",
      "proposal-project.json",
    )),
  );
  const bindingRoot = exactBindingRoot(input.bindingRoot);
  const source = await readWorkflowPrivilegedSourceSnapshot(
    bindingRoot,
    run.runId,
  );
  if (
    source.proposalContextHash !== context.contextHash
    || source.runId !== run.runId
  ) {
    throw new Error("Failed cleanup source changed run authority");
  }
  const reasonHash = failedRunReasonHash(run);
  const intentPath = path.join(
    bindingRoot,
    `${run.runId}${FAILED_CLEANUP_INTENT_SUFFIX}`,
  );
  let intent = await readOptionalFailedCleanupIntent(intentPath);
  if (!intent) {
    const proposalSnapshot = await snapshotDatabaseForCleanup(
      context.databasePath,
      run.runId,
      "proposal",
    );
    const proposal = WorkflowProposalDatabase.openReadOnly(
      proposalSnapshot.databasePath,
      { artifactRoot: `${context.databasePath}.artifacts` },
    );
    try {
      const states = proposal.listProposalSettlements({
        projectId: context.projectId,
        limit: 2,
      });
      if (states.length > 1) {
        throw new Error("Failed cleanup found multiple proposal epochs");
      }
      const state = states[0];
      const proposalObjects = state
        ? await terminalObjectEvidence(state, source)
        : terminalSourceObjectEvidence(source);
      const checkpointObjects =
        workflowTerminalCheckpointObjectEvidence(input.database, source);
      const workspaceObjects = workflowTerminalWorkspaceObjectEvidence(
        input.database,
        source,
        new Set(state?.objectReceipts.map(receipt => receipt.objectId) ?? []),
      );
      const objects = [
        ...proposalObjects,
        ...checkpointObjects,
        ...workspaceObjects,
      ].sort(compareObjects);
      if (new Set(objects.map(objectKey)).size !== objects.length) {
        throw new Error("Failed cleanup object authority is duplicated");
      }
      const helper = new BtrfsNativeHelper({
        helperPath: path.join(
          exactReleaseRoot(input.releaseRoot),
          "native",
          "workflow-btrfs-helper",
        ),
      });
      await assertTerminalObjectsBeforeIntent({
        objects,
        source,
        helper,
        signal: input.signal,
      });
      const body = {
        format: "pi-workflow-proposal-failed-cleanup-intent" as const,
        formatVersion: 1 as const,
        runId: run.runId,
        status: run.status as "failed" | "stopped",
        proposalContextHash: context.contextHash,
        sourceReceiptHash: source.receiptHash,
        reasonHash,
        objects,
        createdAt: run.endedAt,
      };
      intent = normalizeWorkflowProposalFailedCleanupIntent({
        ...body,
        intentHash: stableHash(body),
      });
      await writeCanonicalNew(intentPath, intent);
    } finally {
      proposal.close();
      await proposalSnapshot.close();
    }
  }
  if (
    intent.runId !== run.runId
    || intent.status !== run.status
    || intent.proposalContextHash !== context.contextHash
    || intent.sourceReceiptHash !== source.receiptHash
    || intent.reasonHash !== reasonHash
    || intent.createdAt !== run.endedAt
  ) {
    throw new Error("Failed cleanup intent changed semantic authority");
  }
  const completionPath = path.join(
    bindingRoot,
    `${run.runId}${FAILED_CLEANUP_SUFFIX}`,
  );
  const completed = await readOptionalFailedCleanupReceipt(completionPath);
  if (completed) {
    assertFailedCleanupReceipt(completed, intent, source);
    return completed;
  }
  const accounting = input.accountingDatabase
    ?? (
      input.database instanceof WorkflowRunDatabase
        ? input.database
        : undefined
    );
  if (!accounting) {
    throw new Error("Failed cleanup lacks writable storage accounting");
  }
  if (
    accounting.readRun().runId !== run.runId
    || accounting.readRun().status !== run.status
  ) {
    throw new Error("Failed cleanup accounting changed run authority");
  }
  const helper = new BtrfsNativeHelper({
    helperPath: path.join(
      exactReleaseRoot(input.releaseRoot),
      "native",
      "workflow-btrfs-helper",
    ),
  });
  const physical = await WorkflowPrivilegedPhysicalClient.open(
    exactReleaseRoot(input.releaseRoot),
  );
  seedTerminalStorageAccounting({
    database: accounting,
    objects: intent.objects,
    source,
  });
  await retireTerminalAuxiliaryReceipts(intent, source);
  await retireTerminalObjects({
    evidence: intent,
    source,
    helper,
    physical,
    retainCheckpoints: false,
    signal: input.signal,
  });
  await recordTerminalStorageCleanup({
    database: accounting,
    objects: intent.objects,
    source,
    physical,
    retained: false,
    signal: input.signal,
    now: input.now,
  });
  for (const quota of source.quotas) {
    accounting.beginRunStorageQuotaCleanup({
      filesystemUuid: quota.filesystemUuid,
      at: (input.now?.() ?? new Date()).toISOString(),
    });
    await physical.removeRunQuota({
      root: quota.storeRoot,
      runId: source.runId,
      filesystemUuid: quota.filesystemUuid,
      metadataUuid: quota.metadataUuid,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    accounting.completeRunStorageQuotaCleanup({
      filesystemUuid: quota.filesystemUuid,
      at: (input.now?.() ?? new Date()).toISOString(),
    });
  }
  await removeTerminalStorage(source);
  const body = {
    format: "pi-workflow-proposal-failed-cleanup" as const,
    formatVersion: 1 as const,
    runId: run.runId,
    intentHash: intent.intentHash,
    retiredObjectKeys: intent.objects.map(objectKey),
    removedStorageRoots: terminalStorageRoots(source),
    removedQgroupIds: source.quotas.map(quota => quota.qgroupId).sort(),
    completedAt: (input.now?.() ?? new Date()).toISOString(),
  };
  const receipt = normalizeWorkflowProposalFailedCleanupReceipt({
    ...body,
    cleanupHash: stableHash(body),
  });
  await writeCanonicalNew(completionPath, receipt);
  return receipt;
}

export function failedRunReasonHash(
  run: Pick<WorkflowRunRecord, "status" | "reason">,
): string {
  if (!["failed", "stopped"].includes(run.status)) {
    throw new TypeError("Failed cleanup reason requires a failed run");
  }
  return stableHash({
    format: "pi-workflow-failed-run-reason",
    status: run.status,
    reason: run.reason ?? null,
  });
}

function seedTerminalStorageAccounting(input: {
  database: WorkflowRunDatabase;
  objects: WorkflowProposalTerminalObjectEvidence[];
  source: WorkflowPrivilegedSourceSnapshot;
}): void {
  const existingQuotas = new Map(
    input.database.listRunStorageQuotas().map(quota =>
      [quota.filesystemUuid, quota]),
  );
  for (const receipt of input.source.quotas) {
    const existing = existingQuotas.get(receipt.filesystemUuid);
    if (existing) {
      if (
        existing.metadataUuid !== receipt.metadataUuid
        || existing.qgroupId !== receipt.qgroupId
        || existing.maximumExclusiveBytes !== receipt.maximumExclusiveBytes
      ) {
        throw new Error("Failed cleanup changed durable quota identity");
      }
      continue;
    }
    input.database.recordRunStorageQuota({
      filesystemUuid: receipt.filesystemUuid,
      metadataUuid: receipt.metadataUuid,
      qgroupId: receipt.qgroupId,
      statusFlags: receipt.statusFlags,
      referencedBytes: receipt.referencedBytes,
      exclusiveBytes: receipt.exclusiveBytes,
      maximumExclusiveBytes: receipt.maximumExclusiveBytes,
      receiptHash: receipt.receiptHash,
      observedAt: input.source.createdAt,
    });
    input.database.recordRunStorageObservation({
      filesystemUuid: receipt.filesystemUuid,
      kind: "admission",
      capacityBytes: receipt.reserve.capacityBytes,
      availableBytes: receipt.reserve.availableBytes,
      requiredReserveBytes: receipt.reserve.requiredBytes,
      referencedBytes: receipt.referencedBytes,
      exclusiveBytes: receipt.exclusiveBytes,
      observedAt: input.source.createdAt,
    });
  }
  const existingMembers = new Map(
    input.database.listRunStorageQuotaMembers().map(member =>
      [`${member.filesystemUuid}\u0000${member.subvolumeUuid}`, member]),
  );
  for (const location of terminalObjectLocations(
    input.objects,
    input.source,
  )) {
    const quota = input.source.quotas.find(candidate =>
      candidate.filesystemUuid
        === location.evidence.authority.filesystemUuid);
    if (!quota) continue;
    const key = `${quota.filesystemUuid}\u0000${
      location.evidence.authority.subvolumeUuid
    }`;
    const existing = existingMembers.get(key);
    if (existing) {
      if (existing.objectPath !== location.target) {
        throw new Error("Failed cleanup changed quota member path");
      }
      continue;
    }
    input.database.recordRunStorageQuotaMember({
      filesystemUuid: quota.filesystemUuid,
      subvolumeId: location.evidence.authority.subvolumeId,
      subvolumeUuid: location.evidence.authority.subvolumeUuid,
      objectPath: location.target,
      authorityHash: location.evidence.authorityHash,
      assignedAt: input.source.createdAt,
    });
  }
}

export async function readWorkflowProposalTerminalCleanup(
  bindingRoot: string,
  runId: string,
): Promise<{
  evidence: WorkflowProposalTerminalEvidence;
  cleanup: WorkflowProposalTerminalCleanupReceipt;
}> {
  assertExactWorkflowRunId(runId);
  if (!path.isAbsolute(bindingRoot) || path.resolve(bindingRoot) !== bindingRoot) {
    throw new TypeError("Proposal terminal binding root is not canonical");
  }
  const evidence = await readOptionalTerminalEvidence(path.join(
    bindingRoot,
    `${runId}${TERMINAL_EVIDENCE_SUFFIX}`,
  ));
  const cleanup = await readOptionalCleanupReceipt(path.join(
    bindingRoot,
    `${runId}${TERMINAL_CLEANUP_SUFFIX}`,
  ));
  if (!evidence || !cleanup) {
    throw new Error(`Proposal terminal cleanup ${runId} is incomplete`);
  }
  if (
    cleanup.runId !== evidence.runId
    || cleanup.evidenceHash !== evidence.evidenceHash
  ) {
    throw new Error("Proposal terminal cleanup changed evidence");
  }
  await assertRetainedBodies(
    evidence,
    terminalBodyRoot(bindingRoot, runId),
  );
  return { evidence, cleanup };
}

export async function readWorkflowProposalFailedCleanup(
  bindingRoot: string,
  runId: string,
): Promise<{
  intent: WorkflowProposalFailedCleanupIntent;
  cleanup: WorkflowProposalFailedCleanupReceipt;
}> {
  assertExactWorkflowRunId(runId);
  if (!path.isAbsolute(bindingRoot) || path.resolve(bindingRoot) !== bindingRoot) {
    throw new TypeError("Proposal failed-cleanup root is not canonical");
  }
  const intent = await readOptionalFailedCleanupIntent(path.join(
    bindingRoot,
    `${runId}${FAILED_CLEANUP_INTENT_SUFFIX}`,
  ));
  const cleanup = await readOptionalFailedCleanupReceipt(path.join(
    bindingRoot,
    `${runId}${FAILED_CLEANUP_SUFFIX}`,
  ));
  if (!intent || !cleanup) {
    throw new Error(`Proposal failed cleanup ${runId} is incomplete`);
  }
  assertFailedCleanupReceipt(cleanup, intent);
  return { intent, cleanup };
}

export async function reconcileWorkflowProposalTerminalCleanupCatalog(input: {
  runRoot: string;
  bindingRoot: string;
  releaseRoot: string;
  signal?: AbortSignal;
}): Promise<Array<{
  runId: string;
  status: "cleaned" | "failed";
  error?: string;
}>> {
  const names = await fs.promises.readdir(input.bindingRoot);
  if (names.length > 4_096) {
    throw new Error("Proposal binding catalog exceeds cleanup scan limit");
  }
  const runIds = names.flatMap(name => {
    const match = /^(flow_[a-f0-9]{32})\.json$/u.exec(name);
    return match?.[1] ? [match[1]] : [];
  }).sort(compareUtf8);
  const results: Array<{
    runId: string;
    status: "cleaned" | "failed";
    error?: string;
  }> = [];
  for (const runId of runIds) {
    input.signal?.throwIfAborted();
    const runDir = path.join(input.runRoot, runId);
    const databasePath = path.join(runDir, "run.sqlite");
    if (!await pathExists(path.join(
      input.bindingRoot,
      `${runId}.source-snapshot.json`,
    )) || !await pathExists(databasePath)) {
      continue;
    }
    try {
      const run = WorkflowRunDatabaseReader.open(databasePath);
      try {
        if (run.readRun().status === "completed") {
          await readWorkflowProposalTerminalCleanup(
            input.bindingRoot,
            runId,
          );
        } else if (
          ["failed", "stopped"].includes(run.readRun().status)
        ) {
          await readWorkflowProposalFailedCleanup(
            input.bindingRoot,
            runId,
          );
        } else {
          continue;
        }
      } finally {
        run.close();
      }
      continue;
    } catch {
      // Missing, partial, or invalid evidence must enter exact reconciliation.
    }
    let database: WorkflowRunDatabaseReader | undefined;
    let accounting: WorkflowRunDatabase | undefined;
    let snapshot: Awaited<
      ReturnType<typeof snapshotDatabaseForCleanup>
    > | undefined;
    try {
      snapshot = await snapshotDatabaseForCleanup(
        databasePath,
        runId,
        "run",
      );
      database = WorkflowRunDatabaseReader.open(snapshot.databasePath);
      const run = database.readRun();
      if (!["completed", "failed", "stopped"].includes(run.status)) {
        continue;
      }
      accounting = WorkflowRunDatabase.open(databasePath);
      if (
        accounting.readRun().runId !== run.runId
        || accounting.readRun().status !== run.status
      ) {
        throw new Error("Terminal cleanup accounting authority changed");
      }
      const cleanupInput = {
        runDir,
        database,
        accountingDatabase: accounting,
        databaseAuthorityPath: databasePath,
        bindingRoot: input.bindingRoot,
        releaseRoot: input.releaseRoot,
        ...(input.signal ? { signal: input.signal } : {}),
      };
      const receipt = run.status === "completed"
        ? await reconcileWorkflowProposalTerminalCleanup(cleanupInput)
        : await reconcileWorkflowProposalFailedCleanup(cleanupInput);
      if (receipt) results.push({ runId, status: "cleaned" });
    } catch (error) {
      results.push({
        runId,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      accounting?.close();
      database?.close();
      await snapshot?.close();
    }
  }
  return results;
}

async function recordTerminalStorageCleanup(input: {
  database: WorkflowRunDatabase;
  objects: WorkflowProposalTerminalObjectEvidence[];
  source: WorkflowPrivilegedSourceSnapshot;
  physical: WorkflowPrivilegedPhysicalClient;
  retained: boolean;
  signal?: AbortSignal;
  now?: () => Date;
}): Promise<void> {
  const run = input.database.readRun();
  if (
    run.runId !== input.source.runId
    || !["completed", "failed", "stopped"].includes(run.status)
  ) {
    throw new Error("Terminal storage accounting changed run authority");
  }
  for (const object of input.objects) {
    if (input.retained && object.role === "S") continue;
    input.database.retireRunStorageQuotaMember({
      filesystemUuid: object.authority.filesystemUuid,
      subvolumeUuid: object.authority.subvolumeUuid,
      at: (input.now?.() ?? new Date()).toISOString(),
    });
  }
  const durableQuotas = new Map(
    input.database.listRunStorageQuotas().map(quota =>
      [quota.filesystemUuid, quota]),
  );
  for (const receipt of input.source.quotas) {
    let quota = durableQuotas.get(receipt.filesystemUuid);
    if (
      !quota
      || quota.metadataUuid !== receipt.metadataUuid
      || quota.qgroupId !== receipt.qgroupId
      || quota.maximumExclusiveBytes !== receipt.maximumExclusiveBytes
      || quota.state === "removed"
      || (input.retained && quota.state === "cleanup-pending")
    ) {
      throw new Error("Terminal cleanup changed durable quota authority");
    }
    if (quota.state !== "cleanup-pending") {
      try {
        const current = await input.physical.inspectRunQuota({
          root: receipt.storeRoot,
          runId: run.runId,
          filesystemUuid: quota.filesystemUuid,
          metadataUuid: quota.metadataUuid,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        const observedAt = (input.now?.() ?? new Date()).toISOString();
        quota = input.database.recordRunStorageQuota({
          filesystemUuid: quota.filesystemUuid,
          metadataUuid: quota.metadataUuid,
          qgroupId: current.qgroupId,
          statusFlags: current.statusFlags,
          referencedBytes: current.referencedBytes,
          exclusiveBytes: current.exclusiveBytes,
          maximumExclusiveBytes: current.maximumExclusiveBytes,
          receiptHash: stableHash({
            format: "pi-workflow-terminal-quota-observation",
            runId: run.runId,
            ...current,
            observedAt,
          }),
          observedAt,
        });
      } catch (error) {
        if (
          !(error instanceof WorkflowStorageExhaustionError)
          || error.kind !== "quota"
        ) {
          throw error;
        }
        quota = input.database.markRunStorageQuotaExceeded({
          filesystemUuid: quota.filesystemUuid,
          at: (input.now?.() ?? new Date()).toISOString(),
        });
      }
      const reserve = await inspectWorkflowStorageReserve(
        receipt.storeRoot,
        "mutation",
      );
      input.database.recordRunStorageObservation({
        filesystemUuid: quota.filesystemUuid,
        kind: "cleanup",
        capacityBytes: reserve.capacityBytes,
        availableBytes: reserve.availableBytes,
        requiredReserveBytes: reserve.requiredBytes,
        ...(quota.referencedBytes
          ? { referencedBytes: quota.referencedBytes }
          : {}),
        ...(quota.exclusiveBytes
          ? { exclusiveBytes: quota.exclusiveBytes }
          : {}),
        observedAt: (input.now?.() ?? new Date()).toISOString(),
      });
    }
  }
}

function terminalSemanticEvidence(
  run: WorkflowRunRecord,
  context: WorkflowProposalRunContext,
  source: WorkflowPrivilegedSourceSnapshot,
  proposal: WorkflowProposalDatabase,
  state: ProposalSettlementState,
): Omit<
  WorkflowProposalTerminalEvidence,
  "objects" | "recordedAt" | "evidenceHash"
> {
  if (
    !run.rootTerminalKey
    || !run.endedAt
    || run.result === undefined
    || state.reservation.projectId !== context.projectId
    || !["accepted", "rejected"].includes(state.status)
  ) {
    throw new Error("Proposal cleanup requires exact terminal semantics");
  }
  const workflowSettlement = proposal.readProposalWorkflowSettlement(
    state.reservation.transitionId,
  );
  const liveApplication = proposal.readProposalLiveApplication(
    state.reservation.transitionId,
  );
  let outcome: WorkflowProposalTerminalEvidence["outcome"];
  if (state.status === "accepted") {
    if (
      !state.settlement
      || !workflowSettlement
      || !liveApplication
      || !["applied", "conflicted"].includes(liveApplication.status)
      || !liveApplication.receiptHash
    ) {
      throw new Error(
        "Accepted proposal cleanup lacks terminal application evidence",
      );
    }
    outcome = liveApplication.status as "applied" | "conflicted";
  } else {
    if (
      state.settlement
      || workflowSettlement
      || liveApplication
      || state.failures.length === 0
    ) {
      throw new Error("Rejected proposal cleanup changed terminal evidence");
    }
    outcome = "rejected";
  }
  return {
    format: "pi-workflow-proposal-terminal-evidence",
    formatVersion: 4,
    runId: run.runId,
    proposalContextHash: context.contextHash,
    sourceReceiptHash: source.receiptHash,
    projectId: context.projectId,
    transitionId: state.reservation.transitionId,
    outcome,
    runTerminalKey: run.rootTerminalKey,
    runResultHash: stableHash({
      format: "pi-workflow-terminal-result",
      result: run.result,
    }),
    runEndedAt: run.endedAt,
    proposalStateHash: state.stateHash,
    inventoryHash: state.inventory?.inventoryHash ?? null,
    protectedSetHash: state.protectedSet?.protectedSetHash ?? null,
    settlementHash: state.settlement?.settlementHash ?? null,
    workflowSettlementHash: workflowSettlement?.settlementHash ?? null,
    liveApplicationHash: liveApplication?.recordHash ?? null,
    failureHashes: state.failures.map(failure => failure.failureHash).sort(),
    selectedPaths: selectedPathEvidence(
      state,
      new Set(liveApplication?.conflicts.map(conflict => conflict.path) ?? []),
    ),
  };
}

async function createTerminalEvidence(input: {
  semantic: Omit<
    WorkflowProposalTerminalEvidence,
    "objects" | "recordedAt" | "evidenceHash"
  >;
  state: ProposalSettlementState;
  source: WorkflowPrivilegedSourceSnapshot;
  checkpointObjects: WorkflowProposalTerminalObjectEvidence[];
  workspaceObjects: WorkflowProposalTerminalObjectEvidence[];
  helper: BtrfsNativeHelper;
  bodyRoot: string;
  signal?: AbortSignal;
}): Promise<WorkflowProposalTerminalEvidence> {
  const objects = [
    ...await terminalObjectEvidence(input.state, input.source),
    ...input.workspaceObjects,
    ...input.checkpointObjects,
  ].sort(compareObjects);
  await assertTerminalObjectsBeforeIntent({
    objects,
    source: input.source,
    helper: input.helper,
    signal: input.signal,
  });
  const body = {
    ...input.semantic,
    objects,
    recordedAt: input.semantic.runEndedAt,
  };
  const evidence = {
    ...body,
    evidenceHash: stableHash(body),
  };
  const evidenceBytes = Buffer.byteLength(`${stableJson(evidence)}\n`);
  const retainedBytes = evidence.selectedPaths.reduce(
    (total, entry) => total + (entry.retainedBody?.bytes ?? 0),
    0,
  );
  if (evidenceBytes + retainedBytes > MAXIMUM_TERMINAL_EVIDENCE_BYTES) {
    throw new Error("Proposal terminal evidence exceeds its bounded limit");
  }
  await retainRequiredSelectedBodies(
    input.semantic.selectedPaths,
    input.state,
    input.source,
    input.bodyRoot,
  );
  return evidence;
}

async function terminalObjectEvidence(
  state: ProposalSettlementState,
  source: WorkflowPrivilegedSourceSnapshot,
): Promise<WorkflowProposalTerminalObjectEvidence[]> {
  const bindings = transitionBindings(state);
  const receipts = state.objectReceipts.map(receipt => {
    const binding = bindings.get(receipt.objectId);
    if (
      !binding
      || binding.role !== receipt.role
      || binding.bindingHash !== receipt.bindingHash
    ) {
      throw new Error(
        `Terminal object ${receipt.objectId} lost its exact binding`,
      );
    }
    return { binding, receipt };
  });
  const roots = [{
    semanticPath: "." as const,
    source: {
      objectId: source.objectId,
      receiptHash: source.receiptHash,
      snapshot: source.snapshot,
      rootHash: source.receiptHash,
    },
    storageRoot: path.join(source.storeRoot, "runs", source.runId),
  }, ...source.auxiliaryRoots.map(root => ({
    semanticPath: root.semanticPath,
    source: {
      objectId: root.objectId,
      receiptHash: root.rootHash,
      snapshot: root.snapshot,
      rootHash: root.rootHash,
    },
    storageRoot: root.storageRoot,
  }))];
  const result = terminalSourceObjectEvidence(source);
  for (const root of roots) {
    for (const { binding, receipt } of receipts) {
      if (root.semanticPath === ".") {
        result.push(objectEvidenceFromReceipt(
          root.semanticPath,
          binding,
          receipt,
        ));
        continue;
      }
      const record = await readWorkflowAuxiliaryObjectRecord(path.join(
        root.storageRoot,
        "receipts",
        `${binding.objectId}.json`,
      ));
      if (
        !record
        || record.semanticPath !== root.semanticPath
        || stableJson(record.binding) !== stableJson(binding)
      ) {
        throw new Error(
          `Auxiliary terminal object ${root.semanticPath}:${binding.objectId} lost its receipt`,
        );
      }
      result.push(objectEvidenceFromReceipt(
        root.semanticPath,
        record.binding,
        record.receipt,
      ));
    }
  }
  return result.sort(compareObjects);
}

function terminalSourceObjectEvidence(
  source: WorkflowPrivilegedSourceSnapshot,
): WorkflowProposalTerminalObjectEvidence[] {
  return [{
    semanticRoot: "." as const,
    objectId: source.objectId,
    receiptHash: source.receiptHash,
    snapshot: source.snapshot,
  }, ...source.auxiliaryRoots.map(root => ({
    semanticRoot: root.semanticPath,
    objectId: root.objectId,
    receiptHash: root.rootHash,
    snapshot: root.snapshot,
  }))].map(root => {
    const authority = proposalPhysicalAuthority(root.snapshot);
    return createObjectEvidence({
      semanticRoot: root.semanticRoot,
      objectId: root.objectId,
      role: "Q",
      bindingHash: null,
      receiptHash: root.receiptHash,
      authority,
      authorityHash: proposalPhysicalAuthorityHash(authority),
      inspectionHash: stableHash({
        format: "pi-workflow-terminal-source-inspection",
        inspection: root.snapshot,
      }),
      readOnly: true,
    });
  }).sort(compareObjects);
}

export function workflowTerminalCheckpointObjectEvidence(
  database: Pick<
    WorkflowRunDatabase | WorkflowRunDatabaseReader,
    "listPhysicalWorkspaceCheckpoints"
  >,
  source: WorkflowPrivilegedSourceSnapshot,
): WorkflowProposalTerminalObjectEvidence[] {
  const parents = new Map<string, string>([
    [
      ".",
      path.join(source.storeRoot, "runs", source.runId, "trees"),
    ],
    ...source.auxiliaryRoots.map(root => [
      root.semanticPath,
      path.join(root.storageRoot, "trees"),
    ] as [string, string]),
  ]);
  const result: WorkflowProposalTerminalObjectEvidence[] = [];
  for (const checkpoint of database.listPhysicalWorkspaceCheckpoints()) {
    for (const root of checkpoint.roots) {
      const expectedParent = parents.get(root.semanticPath);
      const inspection =
        root.inspection as unknown as BtrfsSubvolumeInspection;
      if (
        checkpoint.runId !== source.runId
        || !expectedParent
        || root.objectParent !== expectedParent
        || root.objectPath !== path.join(expectedParent, checkpoint.objectId)
        || !inspection.readOnly
        || stableHash(btrfsPhysicalAuthority(inspection))
          !== root.authorityHash
      ) {
        throw new Error(
          `Terminal checkpoint ${checkpoint.checkpointId} changed authority`,
        );
      }
      const authority = proposalPhysicalAuthority(inspection);
      result.push(createObjectEvidence({
        semanticRoot: root.semanticPath,
        objectId: checkpoint.objectId,
        role: "S",
        bindingHash: checkpoint.checkpointHash,
        receiptHash: root.receiptHash,
        authority,
        authorityHash: proposalPhysicalAuthorityHash(authority),
        inspectionHash: terminalCheckpointInspectionHash(inspection),
        readOnly: true,
      }));
    }
  }
  return result.sort(compareObjects);
}

export function workflowTerminalWorkspaceObjectEvidence(
  database: Pick<
    WorkflowRunDatabase | WorkflowRunDatabaseReader,
    "listWorkspaceGenerations"
  >,
  source: WorkflowPrivilegedSourceSnapshot,
  proposalObjectIds: ReadonlySet<string> = new Set(),
): WorkflowProposalTerminalObjectEvidence[] {
  const parents = new Map<string, string>([
    [
      ".",
      path.join(source.storeRoot, "runs", source.runId, "trees"),
    ],
    ...source.auxiliaryRoots.map(root => [
      root.semanticPath,
      path.join(root.storageRoot, "trees"),
    ] as [string, string]),
  ]);
  const result: WorkflowProposalTerminalObjectEvidence[] = [];
  for (const generation of database.listWorkspaceGenerations()) {
    if (
      generation.runId !== source.runId
      || generation.storageName !== generation.objectId
    ) {
      throw new Error(
        `Terminal workspace generation ${generation.generationId} changed authority`,
      );
    }
    for (const root of generation.roots) {
      const expectedParent = parents.get(root.semanticPath);
      const inspection =
        root.inspection as unknown as BtrfsSubvolumeInspection;
      if (
        !expectedParent
        || root.objectParent !== expectedParent
        || inspection.readOnly
        || stableHash(btrfsPhysicalAuthority(inspection))
          !== root.authorityHash
      ) {
        throw new Error(
          `Terminal workspace generation ${generation.generationId} changed authority`,
        );
      }
      if (proposalObjectIds.has(generation.objectId)) continue;
      const authority = proposalPhysicalAuthority(inspection);
      result.push(createObjectEvidence({
        semanticRoot: root.semanticPath,
        objectId: generation.objectId,
        role: "R",
        bindingHash: generation.recordHash,
        receiptHash: root.rootHash,
        authority,
        authorityHash: proposalPhysicalAuthorityHash(authority),
        inspectionHash: stableHash({
          format: "pi-workflow-terminal-workspace-inspection",
          generationId: generation.generationId,
          inspection,
        }),
        readOnly: false,
      }));
    }
  }
  const keys = new Set<string>();
  for (const object of result) {
    const key = objectKey(object);
    if (keys.has(key)) {
      throw new Error(`Terminal workspace object ${key} is duplicated`);
    }
    keys.add(key);
  }
  return result.sort(compareObjects);
}

function terminalCheckpointInspectionHash(
  inspection: BtrfsSubvolumeInspection,
): string {
  return stableHash({
    format: "pi-workflow-terminal-checkpoint-inspection",
    inspection,
  });
}

function transitionBindings(
  state: ProposalSettlementState,
): Map<string, ProposalPhysicalObjectBinding> {
  const values = [
    state.reservation.writableObject,
    state.reservation.proposalObject,
    ...(state.selectionObjects
      ? [
          state.selectionObjects.curatedObject,
          state.selectionObjects.finalObject,
        ]
      : []),
  ];
  return new Map(values.map(binding => [binding.objectId, binding]));
}

function objectEvidenceFromReceipt(
  semanticRoot: string,
  binding: ProposalPhysicalObjectBinding,
  receipt: ProposalPhysicalObjectReceipt,
): WorkflowProposalTerminalObjectEvidence {
  return createObjectEvidence({
    semanticRoot,
    objectId: binding.objectId,
    role: binding.role,
    bindingHash: binding.bindingHash,
    receiptHash: receipt.receiptHash,
    authority: receipt.authority,
    authorityHash: receipt.authorityHash,
    inspectionHash: receipt.inspectionHash,
    readOnly: receipt.readOnly,
  });
}

function createObjectEvidence(
  input: Omit<WorkflowProposalTerminalObjectEvidence, "objectHash">,
): WorkflowProposalTerminalObjectEvidence {
  return {
    ...input,
    objectHash: stableHash({
      format: "pi-workflow-proposal-terminal-object",
      value: input,
    }),
  };
}

function selectedPathEvidence(
  state: ProposalSettlementState,
  conflictPaths: ReadonlySet<string>,
): WorkflowProposalTerminalSelectedPathEvidence[] {
  if (state.status !== "accepted") return [];
  const selection = state.selection;
  const manifest = selection
    ? state.publicationManifests.find(entry =>
        entry.selectionId === selection.selectionId)
    : undefined;
  const publication = selection
    ? state.publicationReceipts.find(entry =>
        entry.selectionId === selection.selectionId)
    : undefined;
  if (!selection || !manifest || !publication || !state.inventory) {
    throw new Error("Terminal selected-path evidence is incomplete");
  }
  const changes = new Map(
    state.inventory.entries.map(change => [change.changeId, change]),
  );
  const receipts = new Map(
    publication.entries.map(entry => [entry.changeId, entry]),
  );
  return manifest.entries.map(entry => {
    const change = changes.get(entry.changeId);
    const receipt = receipts.get(entry.changeId);
    if (
      !change
      || !receipt
      || change.path !== entry.path
      || change.operation !== entry.operation
      || change.before.stateHash !== entry.beforeStateHash
      || change.after.stateHash !== entry.proposalStateHash
      || receipt.resultStateHash !== entry.proposalStateHash
    ) {
      throw new Error(
        `Terminal selected path ${entry.path} changed exact evidence`,
      );
    }
    const body = {
      path: entry.path,
      changeId: entry.changeId,
      operation: entry.operation,
      beforeStateHash: entry.beforeStateHash,
      proposalStateHash: entry.proposalStateHash,
      resultStateHash: receipt.resultStateHash,
      finalState: change.after,
      bytesCopied: receipt.bytesCopied,
      mode: receipt.mode,
      manifestEntryHash: entry.entryHash,
      publicationEntryReceiptHash: receipt.entryReceiptHash,
      retainedBody: conflictPaths.has(entry.path)
          && (
            change.after.kind === "file"
            || change.after.kind === "symlink"
          )
        ? retainedBody(change.after)
        : null,
    };
    return {
      ...body,
      pathEvidenceHash: stableHash({
        format: "pi-workflow-proposal-terminal-selected-path",
        value: body,
      }),
    };
  }).sort((left, right) => compareUtf8(left.path, right.path));
}

function retainedBody(
  state: Extract<ProposalPathState, { kind: "file" | "symlink" }>,
): {
  bodyName: string;
  bytes: number;
  contentHash: string;
} {
  const contentHash = state.kind === "file"
    ? state.contentHash
    : state.targetHash;
  return {
    bodyName: `${contentHash.slice("sha256:".length)}.body`,
    bytes: state.kind === "file" ? state.bytes : state.targetBytes,
    contentHash,
  };
}

async function retainRequiredSelectedBodies(
  selectedPaths: WorkflowProposalTerminalSelectedPathEvidence[],
  state: ProposalSettlementState,
  source: WorkflowPrivilegedSourceSnapshot,
  bodyRoot: string,
): Promise<void> {
  const retained = selectedPaths.filter(
    entry => entry.retainedBody !== null,
  );
  if (!retained.length) return;
  await ensureRootEvidenceDirectory(bodyRoot);
  let total = 0;
  for (const entry of retained) {
    const body = entry.retainedBody!;
    total += body.bytes;
    if (total > MAXIMUM_TERMINAL_EVIDENCE_BYTES) {
      throw new Error("Proposal retained file evidence exceeds its limit");
    }
    const target = terminalSelectedPath(state, source, entry.path);
    const status = await fs.promises.lstat(target);
    let bytes: Buffer;
    if (entry.finalState.kind === "file") {
      if (!status.isFile() || status.isSymbolicLink()) {
        throw new Error(`Terminal selected file ${entry.path} changed type`);
      }
      bytes = await fs.promises.readFile(target);
    } else if (entry.finalState.kind === "symlink") {
      if (!status.isSymbolicLink()) {
        throw new Error(`Terminal selected link ${entry.path} changed type`);
      }
      bytes = await fs.promises.readlink(target, { encoding: "buffer" });
    } else {
      throw new Error(`Terminal selected path ${entry.path} has no body`);
    }
    if (
      bytes.byteLength !== body.bytes
      || sha256(bytes) !== body.contentHash
    ) {
      throw new Error(`Terminal selected body ${entry.path} changed state`);
    }
    await writeOrVerifyBody(path.join(bodyRoot, body.bodyName), bytes);
  }
  await assertRetainedBodies({ selectedPaths }, bodyRoot);
}

function terminalSelectedPath(
  state: ProposalSettlementState,
  source: WorkflowPrivilegedSourceSnapshot,
  semanticPath: string,
): string {
  const finalObjectId = state.settlement?.acceptedObjectId;
  if (!finalObjectId) {
    throw new Error("Terminal selected body lacks accepted F");
  }
  const auxiliary = [...source.auxiliaryRoots]
    .sort((left, right) => right.semanticPath.length - left.semanticPath.length)
    .find(root =>
      semanticPath === root.semanticPath
      || semanticPath.startsWith(`${root.semanticPath}/`));
  if (auxiliary) {
    const relative = semanticPath === auxiliary.semanticPath
      ? "."
      : semanticPath.slice(auxiliary.semanticPath.length + 1);
    return semanticRoot(
      semanticRoot(
        path.join(auxiliary.storageRoot, "trees", finalObjectId),
        auxiliary.projectRelative,
      ),
      relative,
    );
  }
  return semanticRoot(
    semanticRoot(
      path.join(source.storeRoot, "runs", source.runId, "trees", finalObjectId),
      source.projectRelative,
    ),
    semanticPath,
  );
}

async function assertRetainedBodies(
  evidence: Pick<WorkflowProposalTerminalEvidence, "selectedPaths">,
  bodyRoot: string,
): Promise<void> {
  const retained = evidence.selectedPaths.flatMap(entry =>
    entry.retainedBody ? [entry.retainedBody] : []);
  const expected = new Map(retained.map(body => [body.bodyName, body]));
  if (!expected.size) {
    if (!await pathExists(bodyRoot)) return;
  }
  const names = await fs.promises.readdir(bodyRoot);
  if (
    names.length !== expected.size
    || names.some(name => !expected.has(name))
  ) {
    throw new Error("Proposal retained body directory changed coverage");
  }
  let total = 0;
  for (const [name, body] of expected) {
    if (!/^[a-f0-9]{64}\.body$/u.test(name)) {
      throw new Error("Proposal retained body name is invalid");
    }
    const target = path.join(bodyRoot, name);
    const status = await fs.promises.lstat(target);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.nlink !== 1
      || status.uid !== 0
      || status.gid !== 0
      || (status.mode & 0o7777) !== 0o600
      || status.size !== body.bytes
    ) {
      throw new Error(`Proposal retained body ${name} is unsafe`);
    }
    total += status.size;
    if (total > MAXIMUM_TERMINAL_EVIDENCE_BYTES) {
      throw new Error("Proposal retained bodies exceed their limit");
    }
    if (sha256(await fs.promises.readFile(target)) !== body.contentHash) {
      throw new Error(`Proposal retained body ${name} changed content`);
    }
  }
}

async function ensureRootEvidenceDirectory(target: string): Promise<void> {
  await fs.promises.mkdir(target, { mode: 0o700 }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  const [status, real] = await Promise.all([
    fs.promises.lstat(target),
    fs.promises.realpath(target),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || status.uid !== 0
    || status.gid !== 0
    || (status.mode & 0o7777) !== 0o700
    || real !== target
  ) {
    throw new Error("Proposal retained body directory is unsafe");
  }
}

async function writeOrVerifyBody(target: string, bytes: Buffer): Promise<void> {
  try {
    const handle = await fs.promises.open(target, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const parent = await fs.promises.open(path.dirname(target), "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const status = await fs.promises.lstat(target);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.nlink !== 1
      || status.uid !== 0
      || status.gid !== 0
      || (status.mode & 0o7777) !== 0o600
      || !Buffer.from(await fs.promises.readFile(target)).equals(bytes)
    ) {
      throw new Error("Proposal retained body changed identity");
    }
  }
}

function terminalBodyRoot(bindingRoot: string, runId: string): string {
  return path.join(bindingRoot, `${runId}.terminal-files`);
}

function semanticRoot(root: string, relative: string): string {
  return relative === "."
    ? root
    : path.join(root, ...relative.split("/"));
}

function assertTerminalEvidenceSemantic(
  evidence: WorkflowProposalTerminalEvidence,
  semantic: Omit<
    WorkflowProposalTerminalEvidence,
    "objects" | "recordedAt" | "evidenceHash"
  >,
  state: ProposalSettlementState,
  source: WorkflowPrivilegedSourceSnapshot,
  checkpointObjects: WorkflowProposalTerminalObjectEvidence[],
  workspaceObjects: WorkflowProposalTerminalObjectEvidence[],
): void {
  const { objects: _objects, recordedAt: _recordedAt, evidenceHash: _hash, ...body }
    = evidence;
  if (
    stableJson(body) !== stableJson(semantic)
    || evidence.recordedAt !== semantic.runEndedAt
  ) {
    throw new Error("Proposal terminal evidence changed semantic authority");
  }
  const expectedBindings = transitionBindings(state);
  const roots = [".", ...source.auxiliaryRoots.map(root => root.semanticPath)];
  const actualCheckpoints = evidence.objects.filter(
    object => object.role === "S",
  );
  const actualWorkspaces = evidence.objects.filter(
    object => object.role === "R",
  );
  if (
    evidence.objects.length
      !== roots.length * (state.objectReceipts.length + 1)
        + checkpointObjects.length + workspaceObjects.length
    || stableJson(actualCheckpoints) !== stableJson(checkpointObjects)
    || stableJson(actualWorkspaces) !== stableJson(workspaceObjects)
  ) {
    throw new Error("Proposal terminal evidence changed workspace coverage");
  }
  for (const root of roots) {
    const rootObjects = evidence.objects.filter(
      object => object.semanticRoot === root,
    );
    const proposalObjects = rootObjects.filter(
      object => object.role !== "R" && object.role !== "S",
    );
    const q = proposalObjects.find(object => object.role === "Q");
    const auxiliarySource = root === "."
      ? undefined
      : source.auxiliaryRoots.find(entry => entry.semanticPath === root);
    const sourceRoot = root === "." ? source : auxiliarySource;
    const sourceSnapshot = sourceRoot?.snapshot;
    const sourceReceiptHash = root === "."
      ? source.receiptHash
      : auxiliarySource?.rootHash;
    const sourceAuthority = sourceSnapshot
      ? proposalPhysicalAuthority(sourceSnapshot)
      : undefined;
    if (
      proposalObjects.length !== state.objectReceipts.length + 1
      || !q
      || !sourceRoot
      || !sourceAuthority
      || q.objectId !== sourceRoot.objectId
      || q.receiptHash !== sourceReceiptHash
      || stableJson(q.authority) !== stableJson(sourceAuthority)
      || q.authorityHash
        !== proposalPhysicalAuthorityHash(sourceAuthority)
      || q.readOnly !== true
    ) {
      throw new Error(`Terminal root ${root} changed Q authority`);
    }
    for (const object of proposalObjects.filter(
      entry => entry.role !== "Q",
    )) {
      const binding = expectedBindings.get(object.objectId);
      const primaryReceipt = state.objectReceipts.find(
        receipt => receipt.objectId === object.objectId,
      );
      if (
        !binding
        || !primaryReceipt
        || object.role !== binding.role
        || object.bindingHash !== binding.bindingHash
        || (root === "."
          && (
            object.receiptHash !== primaryReceipt.receiptHash
            || stableJson(object.authority)
              !== stableJson(primaryReceipt.authority)
          ))
      ) {
        throw new Error(
          `Terminal root ${root} changed ${object.objectId} authority`,
        );
      }
    }
  }
}

async function assertTerminalObjectsBeforeIntent(input: {
  objects: WorkflowProposalTerminalObjectEvidence[];
  source: WorkflowPrivilegedSourceSnapshot;
  helper: BtrfsNativeHelper;
  signal?: AbortSignal;
}): Promise<void> {
  const locations = terminalObjectLocations(input.objects, input.source);
  for (const root of terminalTreeRoots(input.source)) {
    const expected = new Set(
      locations.filter(entry => entry.parent === root)
        .map(entry => entry.evidence.objectId),
    );
    await assertNoUnknownObjects(root, expected);
  }
  for (const location of locations) {
    input.signal?.throwIfAborted();
    const present = await pathExists(location.target);
    if (!present) {
      if (!["W", "R", "C"].includes(location.evidence.role)) {
        throw new Error(
          `Immutable terminal object ${objectKey(location.evidence)} is absent before cleanup intent`,
        );
      }
      continue;
    }
    await inspectExactTerminalObject(
      input.helper,
      location.target,
      location.evidence,
      input.signal,
    );
  }
}

async function retireTerminalObjects(input: {
  evidence: Pick<WorkflowProposalTerminalEvidence, "objects">;
  source: WorkflowPrivilegedSourceSnapshot;
  helper: BtrfsNativeHelper;
  physical: WorkflowPrivilegedPhysicalClient;
  retainCheckpoints: boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const locations = terminalObjectLocations(
    input.evidence.objects,
    input.source,
  );
  for (const root of terminalTreeRoots(input.source)) {
    const expected = new Set(
      locations.filter(entry => entry.parent === root)
        .map(entry => entry.evidence.objectId),
    );
    await assertNoUnknownObjects(root, expected);
  }
  for (const location of locations) {
    if (input.retainCheckpoints && location.evidence.role === "S") continue;
    input.signal?.throwIfAborted();
    if (!await pathExists(location.target)) continue;
    const inspection = await inspectExactTerminalObject(
      input.helper,
      location.target,
      location.evidence,
      input.signal,
    );
    await input.physical.retireSubvolume({
      parent: location.parent,
      objectId: location.evidence.objectId,
      inspection,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }
  for (const location of locations) {
    if (input.retainCheckpoints && location.evidence.role === "S") continue;
    if (await pathExists(location.target)) {
      throw new Error(
        `Proposal terminal object ${objectKey(location.evidence)} survived cleanup`,
      );
    }
  }
}

function terminalObjectLocations(
  objects: WorkflowProposalTerminalObjectEvidence[],
  source: WorkflowPrivilegedSourceSnapshot,
): Array<{
  evidence: WorkflowProposalTerminalObjectEvidence;
  parent: string;
  target: string;
}> {
  return objects.map(evidence => {
    const parent = evidence.semanticRoot === "."
      ? path.join(source.storeRoot, "runs", source.runId, "trees")
      : path.join(requiredAuxiliary(source, evidence.semanticRoot).storageRoot, "trees");
    return {
      evidence,
      parent,
      target: path.join(parent, evidence.objectId),
    };
  });
}

function terminalTreeRoots(source: WorkflowPrivilegedSourceSnapshot): string[] {
  return [
    path.join(source.storeRoot, "runs", source.runId, "trees"),
    ...source.auxiliaryRoots.map(root =>
      path.join(root.storageRoot, "trees")),
  ].filter((value, index, values) => values.indexOf(value) === index);
}

async function inspectExactTerminalObject(
  helper: BtrfsNativeHelper,
  target: string,
  evidence: WorkflowProposalTerminalObjectEvidence,
  signal?: AbortSignal,
): Promise<BtrfsSubvolumeInspection> {
  const inspection = await helper.inspect(target, signal);
  const authority = proposalPhysicalAuthority(inspection);
  if (
    inspection.readOnly !== evidence.readOnly
    || !samePhysicalIdentity(authority, evidence.authority)
    || BigInt(authority.generation)
      < BigInt(evidence.authority.generation)
    || (
      evidence.role === "S"
      && (
        authority.generation !== evidence.authority.generation
        || terminalCheckpointInspectionHash(inspection)
          !== evidence.inspectionHash
      )
    )
  ) {
    throw new Error(
      `Proposal terminal object ${objectKey(evidence)} changed physical authority`,
    );
  }
  const children = await helper.children(target, signal);
  if (children.hasChildren) {
    throw new Error(
      `Proposal terminal object ${objectKey(evidence)} gained children`,
    );
  }
  return inspection;
}

async function assertNoUnknownObjects(
  treesRoot: string,
  expected: Set<string>,
): Promise<void> {
  let names: string[];
  try {
    names = await fs.promises.readdir(treesRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (!OBJECT_ID.test(name) || !expected.has(name)) {
      throw new Error(`Terminal object parent contains unknown ${name}`);
    }
  }
}

/**
 * Auxiliary receipts are written by the storage identity while a proposal is
 * active. Once root-owned terminal evidence is durable, transfer the receipt
 * directory to root before removing its exact entries. The ownership transfer
 * is the durable boundary between active semantic state and terminal physical
 * retirement.
 *
 * Both accepted ownership states are intentional: storage ownership is the
 * initial state, while root ownership means an earlier cleanup stopped after
 * claiming some or all receipt directories. No DAC override is required in
 * either case.
 */
async function retireTerminalAuxiliaryReceipts(
  evidence: Pick<WorkflowProposalTerminalEvidence, "objects">,
  source: WorkflowPrivilegedSourceSnapshot,
): Promise<void> {
  for (const auxiliary of source.auxiliaryRoots) {
    const receipts = path.join(auxiliary.storageRoot, "receipts");
    let directory: fs.promises.FileHandle;
    try {
      directory = await fs.promises.open(
        receipts,
        fs.constants.O_RDONLY
          | fs.constants.O_DIRECTORY
          | fs.constants.O_NOFOLLOW,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    try {
      let status = await directory.stat();
      const storageOwned = exactDirectoryStatus(
        status,
        1_000,
        1_000,
        0o700,
      );
      if (
        !storageOwned
        && !exactDirectoryStatus(status, 0, 0, 0o700)
      ) {
        throw new Error(
          "Auxiliary terminal receipt directory has unsafe custody",
        );
      }
      if (storageOwned) {
        await directory.chown(0, 0);
        await directory.chmod(0o700);
        await directory.sync();
        status = await directory.stat();
        if (!exactDirectoryStatus(status, 0, 0, 0o700)) {
          throw new Error(
            "Auxiliary terminal receipt directory custody did not transfer",
          );
        }
      }

      const expected = new Map(
        evidence.objects.filter(object =>
          object.semanticRoot === auxiliary.semanticPath
          && ["W", "P", "C", "F"].includes(object.role))
          .map(object => [`${object.objectId}.json`, object]),
      );
      const names = await fs.promises.readdir(receipts);
      for (const name of names) {
        const object = expected.get(name);
        if (!object || !/^obj_[a-f0-9]{32}\.json$/u.test(name)) {
          throw new Error(
            `Auxiliary terminal receipt directory contains unknown ${name}`,
          );
        }
        const target = path.join(receipts, name);
        const record = await readWorkflowAuxiliaryObjectRecord(target);
        if (
          !record
          || record.semanticPath !== auxiliary.semanticPath
          || record.binding.objectId !== object.objectId
          || record.binding.role !== object.role
          || record.binding.bindingHash !== object.bindingHash
          || record.receipt.receiptHash !== object.receiptHash
          || record.receipt.authorityHash !== object.authorityHash
          || record.receipt.inspectionHash !== object.inspectionHash
          || record.receipt.readOnly !== object.readOnly
          || stableJson(record.receipt.authority)
            !== stableJson(object.authority)
        ) {
          throw new Error(
            `Auxiliary terminal receipt ${name} changed authority`,
          );
        }
        await fs.promises.unlink(target);
      }
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}

function exactDirectoryStatus(
  status: fs.Stats,
  uid: number,
  gid: number,
  mode: number,
): boolean {
  return status.isDirectory()
    && !status.isSymbolicLink()
    && status.uid === uid
    && status.gid === gid
    && (status.mode & 0o7777) === mode;
}

function terminalStorageRoots(
  source: WorkflowPrivilegedSourceSnapshot,
): string[] {
  return [
    path.join(source.storeRoot, "runs", source.runId),
    ...source.auxiliaryRoots.map(root => root.storageRoot),
  ].filter((value, index, values) => values.indexOf(value) === index)
    .sort(compareUtf8);
}

async function removeTerminalStorage(
  source: WorkflowPrivilegedSourceSnapshot,
): Promise<void> {
  const directories = new Set<string>();
  for (const storageRoot of terminalStorageRoots(source)) {
    directories.add(path.join(storageRoot, "receipts"));
    directories.add(path.join(storageRoot, "trees"));
    let current = storageRoot;
    const stop = path.join(
      storageStoreRoot(source, storageRoot),
      "runs",
    );
    while (current !== stop && current.startsWith(`${stop}${path.sep}`)) {
      directories.add(current);
      current = path.dirname(current);
    }
  }
  for (const directory of [...directories].sort(
    (left, right) => right.length - left.length,
  )) {
    await removeEmptyDirectory(directory);
  }
}

function storageStoreRoot(
  source: WorkflowPrivilegedSourceSnapshot,
  storageRoot: string,
): string {
  const candidates = [
    source.storeRoot,
    ...source.auxiliaryRoots.map(root => root.storeRoot),
  ].filter((value, index, values) => values.indexOf(value) === index)
    .filter(root => storageRoot.startsWith(`${root}${path.sep}`))
    .sort((left, right) => right.length - left.length);
  if (!candidates[0]) {
    throw new Error("Terminal storage root lost its store");
  }
  return candidates[0];
}

async function removeEmptyDirectory(directory: string): Promise<void> {
  let status: fs.Stats;
  try {
    status = await fs.promises.lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!status.isDirectory() || status.isSymbolicLink()) {
    throw new Error(`Terminal storage path is unsafe: ${directory}`);
  }
  await fs.promises.rmdir(directory);
  const parent = await fs.promises.open(path.dirname(directory), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

function assertCleanupReceipt(
  receipt: WorkflowProposalTerminalCleanupReceipt,
  evidence: WorkflowProposalTerminalEvidence,
  source: WorkflowPrivilegedSourceSnapshot,
): void {
  if (
    receipt.runId !== evidence.runId
    || receipt.evidenceHash !== evidence.evidenceHash
    || stableJson(receipt.retiredObjectKeys)
      !== stableJson(evidence.objects
        .filter(object =>
          workflowTerminalObjectRetiresAtSettlement(object.role))
        .map(objectKey))
    || stableJson(receipt.removedStorageRoots)
      !== stableJson(evidence.objects.some(object =>
        !workflowTerminalObjectRetiresAtSettlement(object.role))
        ? []
        : terminalStorageRoots(source))
    || stableJson(receipt.removedQgroupIds)
      !== stableJson(evidence.objects.some(object =>
        !workflowTerminalObjectRetiresAtSettlement(object.role))
        ? []
        : source.quotas.map(quota => quota.qgroupId).sort())
  ) {
    throw new Error("Proposal terminal cleanup receipt changed authority");
  }
}

function requiredAuxiliary(
  source: WorkflowPrivilegedSourceSnapshot,
  semanticRoot: string,
) {
  const root = source.auxiliaryRoots.find(
    entry => entry.semanticPath === semanticRoot,
  );
  if (!root) {
    throw new Error(`Unknown terminal auxiliary root ${semanticRoot}`);
  }
  return root;
}

function samePhysicalIdentity(
  left: ProposalPhysicalAuthority,
  right: ProposalPhysicalAuthority,
): boolean {
  return left.filesystemUuid === right.filesystemUuid
    && left.metadataUuid === right.metadataUuid
    && left.subvolumeUuid === right.subvolumeUuid
    && left.parentUuid === right.parentUuid
    && left.receivedUuid === right.receivedUuid
    && left.subvolumeId === right.subvolumeId;
}

function objectKey(object: WorkflowProposalTerminalObjectEvidence): string {
  return `${object.semanticRoot}\u0000${object.objectId}`;
}

function compareObjects(
  left: WorkflowProposalTerminalObjectEvidence,
  right: WorkflowProposalTerminalObjectEvidence,
): number {
  return compareUtf8(left.semanticRoot, right.semanticRoot)
    || (ROLE_ORDER.get(left.role)! - ROLE_ORDER.get(right.role)!)
    || compareUtf8(left.objectId, right.objectId);
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function assertTerminalObjectEvidence(
  object: WorkflowProposalTerminalObjectEvidence,
): void {
  if (!object || typeof object !== "object") {
    throw new Error("Proposal terminal object evidence changed shape");
  }
  const { objectHash: _hash, ...body } = object;
  if (
    !OBJECT_ID.test(object.objectId)
    || !ROLE_ORDER.has(object.role)
    || typeof object.semanticRoot !== "string"
    || (
      object.semanticRoot !== "."
      && (
        path.posix.normalize(object.semanticRoot) !== object.semanticRoot
        || path.posix.isAbsolute(object.semanticRoot)
        || object.semanticRoot.startsWith("../")
      )
    )
    || (object.bindingHash !== null && !HASH.test(object.bindingHash))
    || (
      object.role === "S"
      && (object.bindingHash === null || !object.readOnly)
    )
    || (
      object.role === "R"
      && (object.bindingHash === null || object.readOnly)
    )
    || !HASH.test(object.receiptHash)
    || !HASH.test(object.authorityHash)
    || !HASH.test(object.inspectionHash)
    || typeof object.readOnly !== "boolean"
    || proposalPhysicalAuthorityHash(object.authority)
      !== object.authorityHash
    || !HASH.test(object.objectHash)
    || object.objectHash !== stableHash({
      format: "pi-workflow-proposal-terminal-object",
      value: body,
    })
  ) {
    throw new Error("Proposal terminal object evidence changed hash");
  }
}

async function readOptionalTerminalEvidence(
  target: string,
): Promise<WorkflowProposalTerminalEvidence | undefined> {
  const value = await readOptionalRootRecord(target);
  if (!value) return undefined;
  return normalizeWorkflowProposalTerminalEvidence(value);
}

export function normalizeWorkflowProposalTerminalEvidence(
  input: unknown,
): WorkflowProposalTerminalEvidence {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Proposal terminal evidence is invalid");
  }
  const evidence = input as WorkflowProposalTerminalEvidence;
  if (
    evidence.format !== "pi-workflow-proposal-terminal-evidence"
    || evidence.formatVersion !== 4
    || !/^flow_[a-f0-9]{32}$/u.test(evidence.runId)
    || !HASH.test(evidence.proposalContextHash)
    || !HASH.test(evidence.sourceReceiptHash)
    || !/^project_[a-f0-9]{32}$/u.test(evidence.projectId)
    || !/^transition_[a-f0-9]{32}$/u.test(evidence.transitionId)
    || !["applied", "conflicted", "rejected"].includes(evidence.outcome)
    || typeof evidence.runTerminalKey !== "string"
    || !evidence.runTerminalKey
    || !HASH.test(evidence.runResultHash)
    || !exactTime(evidence.runEndedAt)
    || !HASH.test(evidence.proposalStateHash)
    || !nullableHash(evidence.inventoryHash)
    || !nullableHash(evidence.protectedSetHash)
    || !nullableHash(evidence.settlementHash)
    || !nullableHash(evidence.workflowSettlementHash)
    || !nullableHash(evidence.liveApplicationHash)
    || !exactTime(evidence.recordedAt)
    || !HASH.test(evidence.evidenceHash)
    || !Array.isArray(evidence.objects)
    || !Array.isArray(evidence.selectedPaths)
    || !Array.isArray(evidence.failureHashes)
    || !evidence.failureHashes.every(value =>
      typeof value === "string" && HASH.test(value))
  ) {
    throw new Error("Proposal terminal evidence changed shape");
  }
  for (const object of evidence.objects) {
    assertTerminalObjectEvidence(object);
  }
  for (const selected of evidence.selectedPaths) {
    const { pathEvidenceHash: _hash, ...body } = selected;
    if (
      !selected
      || typeof selected !== "object"
      || typeof selected.path !== "string"
      || path.posix.normalize(selected.path) !== selected.path
      || path.posix.isAbsolute(selected.path)
      || selected.path === "."
      || selected.path.startsWith("../")
      || !/^change_[a-f0-9]{32}$/u.test(selected.changeId)
      || !["create", "delete", "replace"].includes(selected.operation)
      || !HASH.test(selected.beforeStateHash)
      || !HASH.test(selected.proposalStateHash)
      || !HASH.test(selected.resultStateHash)
      || !Number.isSafeInteger(selected.bytesCopied)
      || selected.bytesCopied < 0
      || (
        selected.mode !== null
        && (
          !Number.isSafeInteger(selected.mode)
          || selected.mode < 0
          || selected.mode > 0o7777
        )
      )
      || !HASH.test(selected.manifestEntryHash)
      || !HASH.test(selected.publicationEntryReceiptHash)
      || (
        selected.retainedBody !== null
        && (
          !selected.retainedBody
          || !/^[a-f0-9]{64}\.body$/u.test(
            selected.retainedBody.bodyName,
          )
          || !Number.isSafeInteger(selected.retainedBody.bytes)
          || selected.retainedBody.bytes < 0
          || !HASH.test(selected.retainedBody.contentHash)
          || selected.retainedBody.bodyName
            !== `${
              selected.retainedBody.contentHash.slice("sha256:".length)
            }.body`
        )
      )
      || !HASH.test(selected.pathEvidenceHash)
      || selected.pathEvidenceHash !== stableHash({
        format: "pi-workflow-proposal-terminal-selected-path",
        value: body,
      })
    ) {
      throw new Error("Proposal terminal selected-path evidence changed hash");
    }
  }
  const { evidenceHash: _hash, ...body } = evidence;
  const retainedBytes = evidence.selectedPaths.reduce(
    (total, entry) => total + (entry.retainedBody?.bytes ?? 0),
    0,
  );
  if (
    evidence.evidenceHash !== stableHash(body)
    || stableJson(evidence.objects) !== stableJson(
      [...evidence.objects].sort(compareObjects),
    )
    || stableJson(evidence.selectedPaths) !== stableJson(
      [...evidence.selectedPaths].sort((left, right) =>
        compareUtf8(left.path, right.path)),
    )
    || new Set(evidence.objects.map(objectKey)).size
      !== evidence.objects.length
    || new Set(evidence.selectedPaths.map(entry => entry.path)).size
      !== evidence.selectedPaths.length
    || Buffer.byteLength(`${stableJson(evidence)}\n`) + retainedBytes
      > MAXIMUM_TERMINAL_EVIDENCE_BYTES
  ) {
    throw new Error("Proposal terminal evidence changed hash");
  }
  return structuredClone(evidence);
}

async function readOptionalFailedCleanupIntent(
  target: string,
): Promise<WorkflowProposalFailedCleanupIntent | undefined> {
  const value = await readOptionalRootRecord(target);
  return value
    ? normalizeWorkflowProposalFailedCleanupIntent(value)
    : undefined;
}

export function normalizeWorkflowProposalFailedCleanupIntent(
  input: unknown,
): WorkflowProposalFailedCleanupIntent {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Proposal failed-cleanup intent is invalid");
  }
  const intent = input as WorkflowProposalFailedCleanupIntent;
  if (
    Object.keys(intent).sort().join(",")
      !== "createdAt,format,formatVersion,intentHash,objects,proposalContextHash,reasonHash,runId,sourceReceiptHash,status"
    || intent.format !== "pi-workflow-proposal-failed-cleanup-intent"
    || intent.formatVersion !== 1
    || !/^flow_[a-f0-9]{32}$/u.test(intent.runId)
    || !["failed", "stopped"].includes(intent.status)
    || !HASH.test(intent.proposalContextHash)
    || !HASH.test(intent.sourceReceiptHash)
    || !HASH.test(intent.reasonHash)
    || !Array.isArray(intent.objects)
    || intent.objects.length < 1
    || intent.objects.length > 4_096
    || !exactTime(intent.createdAt)
    || !HASH.test(intent.intentHash)
  ) {
    throw new Error("Proposal failed-cleanup intent changed shape");
  }
  for (const object of intent.objects) {
    assertTerminalObjectEvidence(object);
  }
  const { intentHash: _hash, ...body } = intent;
  if (
    intent.intentHash !== stableHash(body)
    || stableJson(intent.objects)
      !== stableJson([...intent.objects].sort(compareObjects))
    || new Set(intent.objects.map(objectKey)).size !== intent.objects.length
    || Buffer.byteLength(`${stableJson(intent)}\n`)
      > MAXIMUM_TERMINAL_EVIDENCE_BYTES
  ) {
    throw new Error("Proposal failed-cleanup intent changed hash");
  }
  return structuredClone(intent);
}

async function readOptionalFailedCleanupReceipt(
  target: string,
): Promise<WorkflowProposalFailedCleanupReceipt | undefined> {
  const value = await readOptionalRootRecord(target);
  return value
    ? normalizeWorkflowProposalFailedCleanupReceipt(value)
    : undefined;
}

export function normalizeWorkflowProposalFailedCleanupReceipt(
  input: unknown,
): WorkflowProposalFailedCleanupReceipt {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Proposal failed-cleanup receipt is invalid");
  }
  const receipt = input as WorkflowProposalFailedCleanupReceipt;
  const { cleanupHash: _hash, ...body } = receipt;
  if (
    Object.keys(receipt).sort().join(",")
      !== "cleanupHash,completedAt,format,formatVersion,intentHash,removedQgroupIds,removedStorageRoots,retiredObjectKeys,runId"
    || receipt.format !== "pi-workflow-proposal-failed-cleanup"
    || receipt.formatVersion !== 1
    || !/^flow_[a-f0-9]{32}$/u.test(receipt.runId)
    || !HASH.test(receipt.intentHash)
    || !HASH.test(receipt.cleanupHash)
    || receipt.cleanupHash !== stableHash(body)
    || !Array.isArray(receipt.retiredObjectKeys)
    || !Array.isArray(receipt.removedStorageRoots)
    || !Array.isArray(receipt.removedQgroupIds)
    || !receipt.retiredObjectKeys.every(value =>
      typeof value === "string"
      && value.length <= 4_096
      && value.includes("\u0000"))
    || !receipt.removedStorageRoots.every(value =>
      typeof value === "string"
      && path.isAbsolute(value)
      && path.resolve(value) === value)
    || !receipt.removedQgroupIds.every(value =>
      typeof value === "string"
      && /^(?:0|[1-9][0-9]*)$/u.test(value))
    || !exactTime(receipt.completedAt)
  ) {
    throw new Error("Proposal failed-cleanup receipt changed shape");
  }
  return structuredClone(receipt);
}

function assertFailedCleanupReceipt(
  receipt: WorkflowProposalFailedCleanupReceipt,
  intent: WorkflowProposalFailedCleanupIntent,
  source?: WorkflowPrivilegedSourceSnapshot,
): void {
  if (
    receipt.runId !== intent.runId
    || receipt.intentHash !== intent.intentHash
    || stableJson(receipt.retiredObjectKeys)
      !== stableJson(intent.objects.map(objectKey))
    || source && (
      stableJson(receipt.removedStorageRoots)
        !== stableJson(terminalStorageRoots(source))
      || stableJson(receipt.removedQgroupIds)
        !== stableJson(source.quotas.map(quota => quota.qgroupId).sort())
    )
  ) {
    throw new Error("Proposal failed-cleanup receipt changed authority");
  }
}

async function readOptionalCleanupReceipt(
  target: string,
): Promise<WorkflowProposalTerminalCleanupReceipt | undefined> {
  const value = await readOptionalRootRecord(target);
  if (!value) return undefined;
  return normalizeWorkflowProposalTerminalCleanupReceipt(value);
}

export function normalizeWorkflowProposalTerminalCleanupReceipt(
  input: unknown,
): WorkflowProposalTerminalCleanupReceipt {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Proposal terminal cleanup receipt is invalid");
  }
  const receipt = input as WorkflowProposalTerminalCleanupReceipt;
  const { cleanupHash: _hash, ...body } = receipt;
  if (
    receipt.format !== "pi-workflow-proposal-terminal-cleanup"
    || receipt.formatVersion !== 3
    || !/^flow_[a-f0-9]{32}$/u.test(receipt.runId)
    || !HASH.test(receipt.evidenceHash)
    || !HASH.test(receipt.cleanupHash)
    || receipt.cleanupHash !== stableHash(body)
    || !Array.isArray(receipt.retiredObjectKeys)
    || !Array.isArray(receipt.removedStorageRoots)
    || !Array.isArray(receipt.removedQgroupIds)
    || !receipt.retiredObjectKeys.every(value =>
      typeof value === "string"
      && value.length <= 4_096
      && value.includes("\u0000"))
    || !receipt.removedStorageRoots.every(value =>
      typeof value === "string"
      && path.isAbsolute(value)
      && path.resolve(value) === value)
    || !receipt.removedQgroupIds.every(value =>
      typeof value === "string"
      && /^(?:0|[1-9][0-9]*)$/u.test(value))
    || !exactTime(receipt.completedAt)
  ) {
    throw new Error("Proposal terminal cleanup receipt changed shape");
  }
  return structuredClone(receipt);
}

async function readOptionalRootRecord(
  target: string,
): Promise<Record<string, unknown> | undefined> {
  let status: fs.Stats;
  try {
    status = await fs.promises.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || status.uid !== 0
    || status.gid !== 0
    || (status.mode & 0o7777) !== 0o600
    || status.size < 2
    || status.size > MAXIMUM_TERMINAL_EVIDENCE_BYTES
  ) {
    throw new Error("Proposal terminal record is unsafe");
  }
  const source = await fs.promises.readFile(target, "utf8");
  const value = JSON.parse(source) as Record<string, unknown>;
  if (`${stableJson(value)}\n` !== source) {
    throw new Error("Proposal terminal record is not canonical");
  }
  return value;
}

async function readCanonical(target: string): Promise<unknown> {
  const source = await fs.promises.readFile(target, "utf8");
  const value = JSON.parse(source) as unknown;
  if (`${stableJson(value)}\n` !== source) {
    throw new Error(`Proposal cleanup input is not canonical: ${target}`);
  }
  return value;
}

async function snapshotDatabaseForCleanup(
  sourcePath: string,
  runId: string,
  kind: "run" | "proposal",
): Promise<{
  databasePath: string;
  close(): Promise<void>;
}> {
  assertExactWorkflowRunId(runId);
  const root = "/run/pi-workflow-terminal-cleanup";
  await fs.promises.mkdir(root, { mode: 0o700 }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  const rootStatus = await fs.promises.lstat(root);
  if (
    !rootStatus.isDirectory()
    || rootStatus.isSymbolicLink()
    || rootStatus.uid !== 0
    || rootStatus.gid !== 0
    || (rootStatus.mode & 0o7777) !== 0o700
  ) {
    throw new Error("Proposal terminal database snapshot root is unsafe");
  }
  const directory = await fs.promises.mkdtemp(path.join(
    root,
    `${runId.slice("flow_".length)}-${kind}-`,
  ));
  await fs.promises.chmod(directory, 0o700);
  const databasePath = path.join(directory, `${kind}.sqlite`);
  try {
    await copyStableDatabaseFile(sourcePath, databasePath, false);
    await copyStableDatabaseFile(
      `${sourcePath}-wal`,
      `${databasePath}-wal`,
      true,
    );
    return {
      databasePath,
      async close() {
        await fs.promises.rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await fs.promises.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function copyStableDatabaseFile(
  sourcePath: string,
  targetPath: string,
  optional: boolean,
): Promise<void> {
  let source: fs.promises.FileHandle;
  try {
    source = await fs.promises.open(
      sourcePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
  } catch (error) {
    if (
      optional
      && (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return;
    }
    throw error;
  }
  let target: fs.promises.FileHandle;
  try {
    target = await fs.promises.open(targetPath, "wx", 0o600);
  } catch (error) {
    await source.close();
    throw error;
  }
  try {
    const before = await source.stat();
    if (
      !before.isFile()
      || before.isSymbolicLink()
      || before.nlink !== 1
      || (before.mode & 0o022) !== 0
      || (!optional && before.size < 1)
      || before.size > 2 * 1024 * 1024 * 1024
    ) {
      throw new Error(`Proposal terminal database file is unsafe: ${sourcePath}`);
    }
    if (optional && before.size === 0) {
      const after = await source.stat();
      if (
        after.dev !== before.dev
        || after.ino !== before.ino
        || after.size !== 0
        || after.mtimeMs !== before.mtimeMs
        || after.ctimeMs !== before.ctimeMs
      ) {
        throw new Error(
          `Proposal terminal database changed during snapshot: ${sourcePath}`,
        );
      }
      await fs.promises.rm(targetPath);
      return;
    }
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await source.read(
        buffer,
        0,
        buffer.byteLength,
        position,
      );
      if (bytesRead === 0) break;
      await target.write(buffer, 0, bytesRead, position);
      position += bytesRead;
    }
    const after = await source.stat();
    if (
      position !== before.size
      || after.dev !== before.dev
      || after.ino !== before.ino
      || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs
    ) {
      throw new Error(
        `Proposal terminal database changed during snapshot: ${sourcePath}`,
      );
    }
    await target.sync();
  } finally {
    await source.close();
    await target.close();
  }
}

async function writeCanonicalNew(
  target: string,
  value: unknown,
): Promise<void> {
  const bytes = `${stableJson(value)}\n`;
  if (Buffer.byteLength(bytes) > MAXIMUM_TERMINAL_EVIDENCE_BYTES) {
    throw new Error("Proposal terminal record exceeds its bounded limit");
  }
  const handle = await fs.promises.open(target, "wx", 0o600);
  try {
    await handle.writeFile(bytes, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  const parent = await fs.promises.open(path.dirname(target), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

function exactBindingRoot(input?: string): string {
  const value = input ?? process.env.PI_WORKFLOW_PRIVILEGED_BINDING_ROOT;
  if (!value || !path.isAbsolute(value) || path.resolve(value) !== value) {
    throw new Error("Proposal terminal cleanup lacks its binding root");
  }
  return value;
}

function exactReleaseRoot(input?: string): string {
  const moduleRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../..",
  );
  const value = path.resolve(input ?? (
    path.basename(moduleRoot) === "dist"
      || fs.existsSync(path.join(moduleRoot, "release.json"))
      ? moduleRoot
      : path.join(moduleRoot, "dist")
  ));
  if (!path.isAbsolute(value)) {
    throw new Error("Proposal terminal cleanup lacks its release root");
  }
  return value;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function nullableHash(value: string | null): boolean {
  return value === null || (typeof value === "string" && HASH.test(value));
}

function exactTime(value: string): boolean {
  if (typeof value !== "string") return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds)
    && new Date(milliseconds).toISOString() === value;
}
