import fs from "node:fs";
import type { PrivateRecoveryWorkspace } from "./private-workspace.js";
import { BtrfsNativeHelper, btrfsPhysicalAuthority, type BtrfsSubvolumeInspection, type BtrfsBootstrapSourceIdentity } from "../workspaces/btrfs-native.js";
import type { PrivateHeldScopeTree } from "./private-scope-workspace.js";
import { privateFinalProposalPlan, type PrivateFinalProposal } from "./private-final-plan.js";
import type { PrivateFinalCandidate, verifyPrivateFinalCandidate } from "./private-final-candidate.js";
import type { PrivateScratchStorage } from "./private-scratch-storage.js";
import { checkedPrivateQuota, type PrivateQuotaObservation } from "./private-storage-quota.js";
import type { WorkflowSemanticRunOutcome } from "./semantic-engine.js";
import { readPrivateRecoveryBundle, readPrivateRecoveryRecord } from "./private-recovery-record.js";
import { withRecoveredPrivateSettlementStore } from "./private-settlement-store.js";
import { applyPrivateFinalCandidate, assertPrivateSettlementAbsence, privateFinalReviewDisposition, privateLiveApplicationText,
  readPrivateLiveApplication, type PrivateLiveApplicationPaths } from "./private-final-settle.js";
import { privateMeasurementTree } from "./private-measurement-tree.js";
import { publishPrivateExecutionCompletion } from "./private-execution-completion.js";
import { publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import { WORKFLOW_STORAGE_POLICY } from "../workspaces/storage-policy.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { STORAGE_UID } from "./identities.js";
import { DIR, fd } from "./held.js";

const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);
const refused = () => new Error("Private settlement recovery changed original authority; reconciliation required");
type CandidateReceipt = PrivateFinalCandidate["receipt"];
interface RecoveryBundle {
  format: string; productionAdmission: false; runId: string; admissionHash: string;
  semanticOutcome: Extract<WorkflowSemanticRunOutcome, { status: "completed" }>;
  review: Record<string, unknown>; proposal: PrivateFinalProposal["envelope"]; candidate: CandidateReceipt;
  verification: Awaited<ReturnType<typeof verifyPrivateFinalCandidate>>; verificationAuthority: unknown;
  liveRoot: BtrfsBootstrapSourceIdentity;
  objects: Array<{ objectName: string; inspection: BtrfsSubvolumeInspection }>;
  scratch: BtrfsSubvolumeInspection;
}

/** Assessment for service dispatch. It confers no physical permission: the
 * new run-ID owner must hold identity/intake/lane leases and validate objects. */
export async function assessPrivateSettlementRecovery(workspace: PrivateRecoveryWorkspace) {
  const { value, hash } = await readPrivateRecoveryBundle<RecoveryBundle>(`${fd(workspace.directory)}/final-settlement`);
  if (value.format !== "pi-workflow-private-settlement-recovery" || value.productionAdmission !== false
    || value.runId !== workspace.input.runId || value.admissionHash !== workspace.admissionHash
    || value.semanticOutcome?.status !== "completed" || value.semanticOutcome.result === undefined
    || value.review?.runId !== value.runId || value.review.admissionHash !== value.admissionHash
    || value.review.semanticOutcomeHash !== stableHash(value.semanticOutcome)
    || value.review.proposalPlanHash !== stableHash(value.proposal)
    || value.review.candidateHash !== stableHash(value.candidate)
    || value.review.verificationHash !== stableHash(value.verification)
    || value.verification.planHash !== stableHash(value.verificationAuthority)
    || value.verification.candidateHash !== stableHash(value.candidate)
    || !["passed", "failed", "error"].includes(value.verification.outcome)
    || value.proposal.runId !== value.runId || value.proposal.admissionHash !== value.admissionHash
    || value.candidate.runId !== value.runId || value.candidate.admissionHash !== value.admissionHash
    || value.candidate.planHash !== stableHash(value.proposal.plan)
    || value.review.finalObjectName !== value.candidate.final.objectName
    || !same(value.review.finalInspection, value.candidate.final.inspection)
    || value.review.finalTreeHash !== value.candidate.actualTreeHash
    || value.review.baselineHash !== value.proposal.plan.baselineHash
    || value.candidate.actualTreeHash !== value.proposal.plan.selectedTreeHash
    || !Array.isArray(value.objects) || value.objects.length < 4 || value.objects.length > 1024
    || new Set(value.objects.map(o => o.objectName)).size !== value.objects.length
    || value.objects.some(o => !/^obj_[a-f0-9]{32}$/u.test(o.objectName))
    || !Array.isArray(value.proposal.plan.entries)
    || value.proposal.plan.entries.length > WORKFLOW_STORAGE_POLICY.inventory.maximumChangedPaths) throw refused();
  const expected = privateFinalReviewDisposition(value.proposal.plan, value.verification.outcome);
  if (value.review.outcome !== expected.outcome || value.review.refusal !== expected.refusal) throw refused();
  const review: Record<string, unknown> = { ...value.review, recoveryHash: hash };
  return { bundle: value, hash, review };
}

type RecoveryDependencies = {
  helper: BtrfsNativeHelper; groups: fs.promises.FileHandle; scratch: PrivateScratchStorage;
  quota(input: { root: fs.promises.FileHandle; runId: string; filesystemUuid: string;
    metadataUuid: string; subvolumeId: string }): Promise<PrivateQuotaObservation>;
  signal?: AbortSignal;
};
type Settlement = { outcome: "applied" | "conflicted" | "rejected"; acceptanceHash: string | null;
  applicationHash: string; retirementHash: string | null; live?: PrivateLiveApplicationPaths };
type SettlementStore = Parameters<Parameters<typeof withRecoveredPrivateSettlementStore>[3]>[0];

/** Reconcile a completed authored writer from its original root bundle. No
 * SDK, control, verification, snapshot or quota creation path is available. */
export async function recoverPrivateSettlement(workspace: PrivateRecoveryWorkspace, dependencies: RecoveryDependencies) {
  const assessed = await assessPrivateSettlementRecovery(workspace);
  const recovery = new SettlementRecovery(workspace, dependencies, assessed.bundle, assessed.review);
  try { return { outcome: await recovery.run(), bundleHash: assessed.hash }; }
  finally { for (const handle of recovery.handles.reverse()) await handle.close(); }
}

/** One recovery pass. Every held object, the live project and scratch must
 * match the bundle exactly before the store's recorded step is resumed. */
class SettlementRecovery {
  readonly handles: fs.promises.FileHandle[] = [];
  private readonly trees = new Map<string, PrivateHeldScopeTree>();
  private readonly runId: string;
  private readonly base: string;
  private readonly journal: string;
  private readonly scope: string;

  constructor(private readonly workspace: PrivateRecoveryWorkspace, private readonly dependencies: RecoveryDependencies,
    private readonly bundle: RecoveryBundle, private readonly review: Record<string, unknown>) {
    this.runId = workspace.input.runId;
    this.base = fd(workspace.directory);
    this.journal = `${this.base}/final-settlement`;
    this.scope = `${this.base}/scope-workspaces`;
  }

  async run(): Promise<WorkflowSemanticRunOutcome> {
    const { workspace, dependencies, bundle, base, runId } = this, { helper } = dependencies;
    const { admitted, admissionHash, input } = workspace;
    await this.absence();
    await this.holdObjects();
    const { plan, final, finalState } = await this.recomputePlan();
    const project = await this.openLiveProject();
    const scratch = await this.openScratch();
    const context = { runId, ...(dependencies.signal ? { signal: dependencies.signal } : {}),
      workspace: { directory: workspace.directory, project, projectRoot: input.projectRoot, admissionHash } };
    const identity = { projectRoot: input.projectRoot, filesystemUuid: admitted.q.filesystemUuid, metadataUuid: admitted.q.metadataUuid };
    const resumed = await withRecoveredPrivateSettlementStore(workspace.parent, identity, { runId, admissionHash },
      store => this.resume(store, async acceptanceHash => {
        const application = await applyPrivateFinalCandidate(context, { plan }, { final }, { helper }, acceptanceHash);
        return { application, unchanged: async () => (await privateMeasurementTree(final, helper, workspace.ignored, workspace.ignorePolicy)).hash === finalState.hash };
      }));
    const live = resumed && resumed.outcome !== "rejected" ? await readPrivateLiveApplication(workspace.directory) : undefined;
    const settlement = resumed && live ? { ...resumed, live } : resumed;
    await this.absence();
    await publishTerminalEvidenceRecord(base, "scratch-retirement-intent.json", admitted.scratch);
    const scratchBefore = await helper.inspect(scratch);
    const scratchAfter = scratchBefore.readOnly ? scratchBefore : await helper.sealHeld(scratch, scratchBefore);
    await publishTerminalEvidenceRecord(base, "scratch-retirement-complete.json", {
      subvolumeId: admitted.scratch.subvolumeId, inspection: scratchAfter, disposition: "immutable-retained-scratch",
    });
    const outcome = recoveredOutcome(bundle, settlement);
    await this.absence();
    await publishPrivateExecutionCompletion(base, { runId, admissionHash }, outcome, settlement);
    return outcome;
  }

  private hold(handle: fs.promises.FileHandle) { this.handles.push(handle); return handle; }

  private async absence() {
    this.dependencies.signal?.throwIfAborted();
    await assertPrivateSettlementAbsence(this.dependencies.groups);
  }

  private async member(inspection: BtrfsSubvolumeInspection) {
    const { admitted } = this.workspace;
    const observation = await this.dependencies.quota({ root: this.workspace.directory, runId: this.runId,
      filesystemUuid: admitted.q.filesystemUuid, metadataUuid: admitted.q.metadataUuid,
      subvolumeId: inspection.subvolumeId });
    checkedPrivateQuota(observation, this.runId, admitted.q.filesystemUuid, admitted.quota.mode, true);
  }

  /** Exactly the bundle's objects exist, each unchanged or sealed by a
   * recorded retirement, and each still a member of the run quota. */
  private async holdObjects() {
    const { base, scope, bundle } = this, { helper } = this.dependencies, { admitted } = this.workspace;
    const names = (await fs.promises.readdir(base)).filter(name => /^obj_[a-f0-9]{32}$/u.test(name)).sort();
    if (!same(names, bundle.objects.map(o => o.objectName).sort())) throw refused();
    for (const original of bundle.objects) {
      const handle = this.hold(await fs.promises.open(`${base}/${original.objectName}`, DIR));
      const stat = await handle.stat(), current = await helper.inspect(handle);
      const retirementIntent = await readPrivateRecoveryRecord<{ objectName: string; before: BtrfsSubvolumeInspection }>(
        scope, `retire-${original.objectName}-intent.json`);
      const completion = await readPrivateRecoveryRecord<{ objectName: string; inspection: BtrfsSubvolumeInspection }>(
        scope, `retire-${original.objectName}-complete.json`);
      if (stat.uid !== STORAGE_UID || stat.gid !== STORAGE_UID || current.subvolumeId !== original.inspection.subvolumeId
        || current.filesystemUuid !== admitted.q.filesystemUuid || current.metadataUuid !== admitted.q.metadataUuid
        || !same(btrfsPhysicalAuthority(current), { ...btrfsPhysicalAuthority(original.inspection), readOnly: current.readOnly })
        || (original.inspection.readOnly && !same(current, original.inspection))
        || (!original.inspection.readOnly && current.readOnly && !retirementIntent)
        || (retirementIntent && (!same(retirementIntent, { objectName: original.objectName, before: original.inspection })))
        || (completion && (!retirementIntent || !current.readOnly || !same(completion, { objectName: original.objectName, inspection: current })))
        || (await helper.children(handle)).hasChildren) throw refused();
      await this.member(current);
      this.trees.set(original.objectName, { objectName: original.objectName, handle, inspection: current });
    }
  }

  /** Recomputes the plan from Q and P and checks it, and F, against the bundle. */
  private async recomputePlan() {
    const { bundle, trees } = this, { helper } = this.dependencies, { admitted, ignored, ignorePolicy } = this.workspace;
    const q = trees.get(admitted.qName), w = trees.get(admitted.wName), final = trees.get(bundle.candidate.final.objectName);
    const proposalTree = trees.get(bundle.proposal.proposal.objectName);
    if (!q || !w || !final || !proposalTree || q.inspection.subvolumeId !== admitted.q.subvolumeId
      || !same(btrfsPhysicalAuthority(q.inspection), btrfsPhysicalAuthority(admitted.q))
      || w.inspection.subvolumeId !== admitted.w.subvolumeId
      || !same(btrfsPhysicalAuthority(w.inspection), { ...btrfsPhysicalAuthority(admitted.w), readOnly: w.inspection.readOnly })
      || !same(final.inspection, bundle.candidate.final.inspection)
      || !same(proposalTree.inspection, bundle.proposal.proposal.inspection)) throw refused();
    const baseline = await privateMeasurementTree(q, helper, ignored, ignorePolicy);
    const proposal = await privateMeasurementTree(proposalTree, helper, ignored, ignorePolicy);
    const plan = privateFinalProposalPlan(baseline, proposal);
    const finalState = await privateMeasurementTree(final, helper, ignored, ignorePolicy);
    if (!same(plan, bundle.proposal.plan) || baseline.hash !== bundle.review.baselineHash
      || finalState.hash !== bundle.review.finalTreeHash || finalState.hash !== bundle.candidate.actualTreeHash) throw refused();
    return { plan, final, finalState };
  }

  /** Opens the original live directory component by component. Content
   * changes are handled by application; replacing the directory is forbidden. */
  private async openLiveProject() {
    const { projectRoot } = this.workspace.input;
    let project = this.hold(await fs.promises.open("/", DIR));
    for (const component of projectRoot.split("/").filter(Boolean)) {
      project = this.hold(await fs.promises.open(`${fd(project)}/${component}`, DIR));
    }
    if (!same(await this.dependencies.helper.inspectPathIdentity(project), this.bundle.liveRoot)
      || await fs.promises.realpath(projectRoot) !== projectRoot) throw refused();
    return project;
  }

  private async openScratch() {
    const { base, bundle, runId } = this, { helper } = this.dependencies, { admitted } = this.workspace;
    const scratch = this.hold(await fs.promises.open(`${base}/scratch`, DIR));
    const scratchStat = await scratch.stat(), scratchCurrent = await helper.inspect(scratch);
    const scratchIntent = await readPrivateRecoveryRecord(base, "scratch-retirement-intent.json");
    if (scratchStat.uid || scratchStat.gid || (scratchStat.mode & 0o7777) !== 0o700
      || scratchCurrent.subvolumeId !== bundle.scratch.subvolumeId
      || !same(btrfsPhysicalAuthority(scratchCurrent), { ...btrfsPhysicalAuthority(bundle.scratch), readOnly: scratchCurrent.readOnly })
      || (scratchCurrent.readOnly && !same(scratchIntent, admitted.scratch))
      || (await helper.children(scratch)).hasChildren) throw refused();
    const leaf = await this.dependencies.scratch.inspect({ root: this.workspace.directory, runId,
      filesystemUuid: admitted.q.filesystemUuid, metadataUuid: admitted.q.metadataUuid });
    if (leaf.subvolumeId !== admitted.scratch.subvolumeId || leaf.subvolumeUuid !== admitted.scratch.subvolumeUuid
      || leaf.mode !== admitted.scratch.mode || leaf.qgroupId !== admitted.scratch.qgroupId
      || leaf.maximumReferencedBytes !== admitted.scratch.maximumReferencedBytes
      || leaf.readOnly !== scratchCurrent.readOnly) throw refused();
    return scratch;
  }

  /** Continues from the store's recorded step: review → accept/reject →
   * apply → retire. Application is idempotent: a recorded one is re-observed. */
  private async resume(store: SettlementStore, apply: (acceptanceHash: string) => Promise<{
    application: { outcome: "applied" | "conflicted"; evidenceHash: string }; unchanged(): Promise<boolean>;
  }>): Promise<Settlement | undefined> {
    const { journal, review } = this;
    let state = store.snapshot();
    // A later writer found this owner gone before acceptance and took the lane.
    if (state.status === "abandoned") return undefined;
    let liveAcceptance: object | undefined;
    let acceptanceHash: string | null = state.acceptance ? stableHash(state.acceptance) : null;
    if (state.acceptance) {
      const { predecessorAcceptanceHash: _head, projectHash: _project, disposition: _disposition, ...saved } = state.acceptance;
      if (!same(saved, review)) throw refused();
    }
    await this.absence();
    if (state.status === "executing") {
      await publishTerminalEvidenceRecord(journal, "review-complete.json", review);
      if (review.outcome !== "passed") store.reject({ outcome: "rejected", evidenceHash: stableHash(review) });
      else { liveAcceptance = store.accept(review); acceptanceHash = stableHash(liveAcceptance); }
      state = store.snapshot();
    }
    if (state.acceptance) await publishTerminalEvidenceRecord(journal, "accepted.json", state.acceptance);
    if (state.status === "accepted") {
      const token = liveAcceptance ?? store.recoverAccepted(review);
      const { application, unchanged } = await apply(acceptanceHash!);
      await this.absence();
      if (!await unchanged()) throw refused();
      store.application(token, application);
      await publishTerminalEvidenceRecord(journal, "application-complete.json", application);
      state = store.snapshot();
    }
    const application = state.application as { outcome: "applied" | "conflicted" | "rejected"; evidenceHash: string } | null;
    if (!application || !["applied", "conflicted", "rejected"].includes(application.outcome)
      || !/^sha256:[a-f0-9]{64}$/u.test(application.evidenceHash)) throw refused();
    if (application.outcome !== "rejected") {
      const { application: observed } = await apply(acceptanceHash!);
      if (!same(observed, application)) throw refused();
      await publishTerminalEvidenceRecord(journal, "application-complete.json", application);
    } else if (application.evidenceHash !== stableHash(review) || review.outcome === "passed") throw refused();
    let retirementHash: string | null = state.retirement ? stableHash(state.retirement) : null;
    if (state.status === "applied" || state.status === "rejected" || state.status === "retired") {
      const retired = await this.sealObjects();
      const retirement = { runId: this.runId, admissionHash: this.workspace.admissionHash, acceptanceHash,
        applicationHash: application.evidenceHash, objectsHash: stableHash(retired), objectCount: retired.length,
        disposition: "immutable-retained-evidence", productionAdmission: false };
      if (state.status === "retired") { if (!same(state.retirement, retirement)) throw refused(); }
      else store.retire(retirement);
      retirementHash = stableHash(retirement);
      await publishTerminalEvidenceRecord(journal, "retirement-complete.json", retirement);
    }
    return { outcome: application.outcome, acceptanceHash, applicationHash: application.evidenceHash, retirementHash };
  }

  private async sealObjects() {
    const { helper } = this.dependencies;
    const retired = [];
    for (const original of this.bundle.objects) {
      await this.absence();
      const tree = this.trees.get(original.objectName)!;
      const before = await helper.inspect(tree.handle);
      await this.member(before);
      await publishTerminalEvidenceRecord(this.scope, `retire-${tree.objectName}-intent.json`, {
        objectName: tree.objectName, before: original.inspection,
      });
      const after = before.readOnly ? before : await helper.sealHeld(tree.handle, before);
      retired.push({ objectName: tree.objectName, inspection: after });
      await publishTerminalEvidenceRecord(this.scope, `retire-${tree.objectName}-complete.json`, retired.at(-1)!);
    }
    return retired;
  }
}

/** The run's terminal outcome after recovery. Only an applied settlement
 * reports the authored result; anything else fails or waits with the reason. */
function recoveredOutcome(bundle: RecoveryBundle, settlement: Settlement | undefined): WorkflowSemanticRunOutcome {
  if (!settlement) return {
    status: "failed", failure: {
      code: "private-proposal-abandoned",
      message: "Private proposal settlement was abandoned before acceptance; no files were accepted or applied.",
      retryable: false, semanticResult: bundle.semanticOutcome.result, disposition: "captured-not-accepted",
    },
  };
  if (settlement.outcome === "applied") return bundle.semanticOutcome;
  const selectionRejected = settlement.outcome === "rejected" && bundle.verification.outcome === "passed";
  return {
    status: "waiting", failure: {
      code: settlement.outcome === "conflicted" ? "private-proposal-live-conflict"
        : selectionRejected ? "private-proposal-selection-rejected" : "private-proposal-verification-failed",
      message: settlement.outcome === "conflicted"
        ? `Private proposal was accepted, but live files conflict; resolve them by hand.${privateLiveApplicationText(settlement.live)}`
        : selectionRejected ? "Private proposal selection was refused; no files were accepted or applied."
        : "Private proposal verification did not pass; no files were accepted or applied.",
      retryable: false, semanticResult: bundle.semanticOutcome.result, settlement: { ...settlement },
      verification: { outcome: bundle.verification.outcome, evidenceHash: stableHash(bundle.verification),
        checks: bundle.verification.checks.map(({ name, outcome }) => ({ name, outcome })) },
      disposition: settlement.acceptanceHash ? "accepted-not-applied" : "captured-not-accepted",
    },
  };
}
