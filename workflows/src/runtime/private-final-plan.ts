import fs from "node:fs";
import type { PrivateExecutionContext } from "./private-execution.js";
import type { PrivateScopeCustody } from "./private-scope-custody.js";
import type { PrivateHeldScopeTree } from "./private-scope-workspace.js";
import type { runPrivateNativeProcess } from "./private-native-process.js";
import { privateMeasurementTree, privateMeasurementChanges, type PrivateMeasurementTree } from "./private-measurement-tree.js";
import { proposalProtectionReasons } from "../proposals/inventory.js";
import { PROPOSAL_SELECTION_POLICY_HASH } from "../proposals/selection-policy.js";
import { isWorkflowInternalProposalPath } from "../proposals/settlement-contract.js";
import { btrfsPhysicalAuthority, type BtrfsNativeHelper, type BtrfsImmutablePathState } from "../workspaces/btrfs-native.js";
import { publishTerminalEvidenceFile, publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { WORKFLOW_STORAGE_POLICY } from "../workspaces/storage-policy.js";
import { stableJson } from "../utils/stable-json.js";
import { fd } from "./held.js";

/* Final settlement, stage 1 of 3: plan. Compare the held baseline Q with the
 * sealed proposal P, select every unprotected change and write the complete
 * inventory. Stage 2 (private-final-candidate.ts) builds and verifies F;
 * stage 3 (private-final-settle.ts) accepts, applies and retires. */

type Tree = PrivateMeasurementTree;
const absent: BtrfsImmutablePathState = { format: "pi-workflow-btrfs-path-state", kind: "absent" };

/** Complete tree preflight and mechanical selection only. This is not the
 * projection, verification or settlement receipt. No list of files from a
 * worker, handoff or incoming mount is used. */
export function privateFinalProposalPlan(baseline: Tree, proposal: Tree) {
  const changed = privateMeasurementChanges(baseline, proposal);
  const limit = WORKFLOW_STORAGE_POLICY.inventory.maximumChangedPaths;
  if (changed.length > limit) {
    throw new Error(`Private final proposal changes ${changed.length} paths; at most ${limit} are admitted`);
  }
  const entries = changed.map(path => {
    if (isWorkflowInternalProposalPath(path)) throw new Error("Private final proposal contains workflow-internal state");
    const before = Object.hasOwn(baseline.states, path) ? baseline.states[path]! : absent;
    const after = Object.hasOwn(proposal.states, path) ? proposal.states[path]! : absent;
    const reasons = proposalProtectionReasons({ path, before, after });
    return { path, before, after, action: reasons.length ? "exclude" as const : "select" as const, reasons };
  });
  // A selected descendant may not depend on an excluded creation/deletion or
  // type change of its ancestor. Refuse incoherent projection, never silently
  // promote the protected ancestor or omit the selected child.
  const selected: Tree["states"] = Object.assign(Object.create(null), baseline.states);
  for (const entry of entries) {
    if (entry.action !== "select") continue;
    if (entry.after.kind === "absent") delete selected[entry.path];
    else selected[entry.path] = entry.after;
  }
  for (const path of Object.keys(selected)) {
    const parent = path.split("/").slice(0, -1).join("/");
    if (parent && selected[parent]?.kind !== "directory") {
      throw new Error("Private final proposal selection has an incompatible parent");
    }
  }
  return {
    format: "pi-workflow-private-final-proposal-plan",
    productionAdmission: false, selectionPolicyHash: PROPOSAL_SELECTION_POLICY_HASH,
    baselineHash: baseline.hash, proposalHash: proposal.hash,
    selectedTreeHash: stableHash({ root: baseline.root, states: selected }),
    entries, emptyProposal: entries.length === 0,
    disposition: "preflight-not-settlement",
  } as const;
}

/** Called inside live scope custody after the control group drains. Closing
 * this function retains Q/W/P and the plan; it does not grant recovery authority
 * or create any candidate, accepted lineage, application or deletion record. */
export async function preparePrivateFinalProposal(
  context: PrivateExecutionContext,
  owner: PrivateScopeCustody<PrivateHeldScopeTree>,
  helper: BtrfsNativeHelper,
  checkStorage: () => Promise<void>,
) {
  if (process.geteuid?.() !== 0 || !context.requiresSettlement) {
    throw new Error("Private final proposal requires original writer admission");
  }
  context.signal?.throwIfAborted();
  const { source, proposal } = await owner.sealProposal();
  await checkStorage();
  const baseline = await privateMeasurementTree({
    objectName: context.launch.objectId, handle: context.workspace.q,
    inspection: await helper.inspect(context.workspace.q),
  }, helper, context.workspace.ignored, context.workspace.ignorePolicy);
  const final = await privateMeasurementTree(proposal, helper, context.workspace.ignored, context.workspace.ignorePolicy);
  context.signal?.throwIfAborted();
  const plan = privateFinalProposalPlan(baseline, final);
  const envelope = {
    runId: context.runId, admissionHash: context.workspace.admissionHash,
    rootScopeId: context.rootScopeId,
    source: { objectName: source.objectName, authority: btrfsPhysicalAuthority(source.inspection) },
    proposal: { objectName: proposal.objectName, inspection: proposal.inspection },
    plan,
  };
  const content = Buffer.from(`${stableJson(envelope)}\n`);
  if (content.length > 16 * 1024 * 1024) {
    throw new Error("Private final proposal plan exceeds record bound");
  }
  // The complete path inventory is a bounded artifact, not a 64 KiB lifecycle
  // record. Its small completion record below binds the exact canonical body.
  await publishTerminalEvidenceFile({
    target: `${fd(context.workspace.directory)}/final-proposal-plan.json`,
    content, bytes: content.length, hash: sha256(content),
  });
  await checkStorage();
  context.signal?.throwIfAborted();
  await publishTerminalEvidenceRecord(fd(context.workspace.directory), "final-proposal-complete.json", {
    format: "pi-workflow-private-final-proposal-complete", productionAdmission: false,
    runId: context.runId, admissionHash: context.workspace.admissionHash,
    planHash: stableHash(envelope), proposalObjectName: proposal.objectName,
    disposition: "preflight-not-settlement",
  });
  return { source, proposal, baseline, final, plan, envelope };
}

type Native = Parameters<typeof runPrivateNativeProcess>[0];
export type PrivateFinalProposal = Awaited<ReturnType<typeof preparePrivateFinalProposal>>;
export interface PrivateFinalEnvironment {
  common: Pick<Native, "program" | "root" | "groups" | "lease" | "identity" | "runtime" | "capsule" | "beforeGrant">;
  helper: BtrfsNativeHelper;
  fresh(parent: fs.promises.FileHandle, name: string): Promise<fs.promises.FileHandle>;
}

/** The exhaustive Q→P delta is the complete comparison of the two held
 * immutable trees, descendants of renamed directories included. It opens the
 * settlement journal; nothing here accepts, constructs or applies. */
export async function inventoryPrivateFinalProposal(context: PrivateExecutionContext, held: PrivateFinalProposal) {
  const base = fd(context.workspace.directory);
  await fs.promises.mkdir(`${base}/final-settlement`, { mode: 0o700 });
  await context.workspace.directory.sync();
  const journal = `${base}/final-settlement`;
  const inventory = {
    format: "pi-workflow-private-final-inventory", productionAdmission: false,
    runId: context.runId, admissionHash: context.workspace.admissionHash,
    proposalPlanHash: stableHash(held.envelope),
    baselineHash: held.baseline.hash, proposalHash: held.final.hash, entries: held.plan.entries,
    ignored: { count: context.workspace.ignored.length, hash: stableHash(context.workspace.ignored),
      policyHash: stableHash(context.workspace.ignorePolicy) },
    completeness: "whole-held-immutable-trees-minus-admitted-ignored-paths",
    disposition: "inventoried-not-accepted",
  };
  const content = Buffer.from(`${stableJson(inventory)}\n`);
  if (content.length > 16 * 1024 * 1024) {
    throw new Error(`Private final inventory of run ${context.runId} exceeds its 16 MiB artifact bound`);
  }
  await publishTerminalEvidenceFile({ target: `${journal}/inventory.json`, content,
    bytes: content.length, hash: sha256(content) });
  context.signal?.throwIfAborted();
  await publishTerminalEvidenceRecord(journal, "inventory-complete.json", {
    inventoryHash: stableHash(inventory), proposalObjectName: held.proposal.objectName,
    disposition: "inventoried-not-accepted",
  });
  return inventory;
}
