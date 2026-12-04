import fs from "node:fs";
import { privateInterruptedOutcome, readPrivateReconcileRequest, type PrivateRecoveryWorkspace } from "./private-workspace.js";
import type { WorkflowSemanticRunOutcome } from "./semantic-engine.js";
import type { PrivateSettlementSummary } from "./private-execution.js";
import type { PrivateScratchStorage } from "./private-scratch-storage.js";
import { BtrfsNativeHelper, btrfsPhysicalAuthority, type BtrfsSubvolumeInspection } from "../workspaces/btrfs-native.js";
import { assertPrivateSettlementAbsence } from "./private-final-settle.js";
import { assessPrivateSettlementRecovery, recoverPrivateSettlement } from "./private-settlement-recovery.js";
import { readPrivateRecoveryBundle, readPrivateRecoveryRecord } from "./private-recovery-record.js";
import { publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import { publishPrivateExecutionCompletion } from "./private-execution-completion.js";
import { stableHash } from "../utils/hashes.js";
import { DIR, fd } from "./held.js";
interface SemanticIntent {
  format: string; productionAdmission: false; runId: string; admissionHash: string;
  outcome: WorkflowSemanticRunOutcome; settlement?: PrivateSettlementSummary; scratch: BtrfsSubvolumeInspection;
}
async function semanticIntent(workspace: PrivateRecoveryWorkspace) {
  const base = fd(workspace.directory);
  if (!await readPrivateRecoveryRecord(base, "semantic-complete.json")) return undefined;
  const { value } = await readPrivateRecoveryBundle<SemanticIntent>(base, "semantic");
  if (value.format !== "pi-workflow-private-semantic-completion-intent" || value.productionAdmission !== false
    || value.runId !== workspace.input.runId || value.admissionHash !== workspace.admissionHash
    || !["completed", "waiting", "failed", "paused", "stopped"].includes(value.outcome?.status)
    || (value.outcome.status === "completed" ? value.outcome.result === undefined : !value.outcome.failure)
    || (value.settlement?.outcome === "applied" && (value.outcome.status !== "completed"
      || !value.settlement.acceptanceHash || !value.settlement.retirementHash))) {
    throw new Error("Private terminal recovery changed completion intent");
  }
  return value;
}

/** The settlement bundle commits before acceptance. Without its marker no
 * live path was ever touched, so the run may be concluded as interrupted. */
async function settlementCommitted(workspace: PrivateRecoveryWorkspace) {
  return !!await readPrivateRecoveryRecord(`${fd(workspace.directory)}/final-settlement`, "recovery-complete.json");
}
/** Nothing committed and nobody asked to conclude: refuse, never guess. */
async function interrupted(workspace: PrivateRecoveryWorkspace) {
  if (!await readPrivateReconcileRequest(fd(workspace.intake), workspace.input.runId)) {
    throw new Error(`Private execution has no committed result or recovery bundle; reconciliation required: /flow reconcile ${workspace.input.runId}`);
  }
}

export async function assessPrivateRunRecovery(workspace: PrivateRecoveryWorkspace) {
  const intent = await semanticIntent(workspace);
  if (intent) return intent;
  if (await settlementCommitted(workspace)) return await assessPrivateSettlementRecovery(workspace);
  await interrupted(workspace);
  return undefined;
}
export async function recoverPrivateRun(
  workspace: PrivateRecoveryWorkspace, dependencies: Parameters<typeof recoverPrivateSettlement>[1],
) {
  const intent = await semanticIntent(workspace);
  if (!intent && await settlementCommitted(workspace)) return recoverPrivateSettlement(workspace, dependencies);
  if (!intent) await interrupted(workspace);
  const outcome = intent?.outcome ?? privateInterruptedOutcome();
  const { helper, groups, signal } = dependencies;
  const absence = async () => { signal?.throwIfAborted(); await assertPrivateSettlementAbsence(groups); };
  await absence();
  await sealScratch(workspace, intent?.scratch, helper, dependencies.scratch, absence);
  await absence();
  await publishPrivateExecutionCompletion(fd(workspace.directory), {
    runId: workspace.input.runId, admissionHash: workspace.admissionHash,
  }, outcome, intent?.settlement);
  return { outcome };
}
/** `expected` is the inspection a semantic completion recorded. An interrupted
 * run recorded none; its admitted scratch identity is then the only witness. */
async function sealScratch(
  workspace: PrivateRecoveryWorkspace, expected: BtrfsSubvolumeInspection | undefined,
  helper: BtrfsNativeHelper, storage: PrivateScratchStorage, absence: () => Promise<void>,
) {
  const base = fd(workspace.directory), admitted = workspace.admitted;
  const held = await fs.promises.open(`${base}/scratch`, DIR);
  try {
    const current = await helper.inspect(held), stat = await held.stat();
    const oldIntent = await readPrivateRecoveryRecord(base, "scratch-retirement-intent.json");
    if (stat.uid || stat.gid || (stat.mode & 0o7777) !== 0o700
      || current.subvolumeId !== admitted.scratch.subvolumeId || current.subvolumeUuid !== admitted.scratch.subvolumeUuid
      || current.filesystemUuid !== admitted.q.filesystemUuid || current.metadataUuid !== admitted.q.metadataUuid
      || (expected && stableHash(btrfsPhysicalAuthority(current)) !== stableHash({ ...btrfsPhysicalAuthority(expected), readOnly: current.readOnly }))
      || (current.readOnly && stableHash(oldIntent) !== stableHash(admitted.scratch))
      || (await helper.children(held)).hasChildren) throw new Error("Private terminal recovery changed scratch authority");
    const leaf = await storage.inspect({ root: workspace.directory, runId: workspace.input.runId,
      filesystemUuid: admitted.q.filesystemUuid, metadataUuid: admitted.q.metadataUuid });
    if (leaf.subvolumeId !== current.subvolumeId || leaf.subvolumeUuid !== current.subvolumeUuid
      || leaf.mode !== admitted.scratch.mode || leaf.qgroupId !== admitted.scratch.qgroupId
      || leaf.maximumReferencedBytes !== admitted.scratch.maximumReferencedBytes
      || leaf.readOnly !== current.readOnly) throw new Error("Private terminal recovery changed scratch quota");
    await publishTerminalEvidenceRecord(base, "scratch-retirement-intent.json", admitted.scratch);
    await absence();
    const after = current.readOnly ? current : await helper.sealHeld(held, current);
    await publishTerminalEvidenceRecord(base, "scratch-retirement-complete.json", {
      subvolumeId: admitted.scratch.subvolumeId, inspection: after, disposition: "immutable-retained-scratch",
    });
  } finally { await held.close(); }
}
