import fs from "node:fs";
import path from "node:path";
import { BtrfsProposalLiveApplyBackend, ProposalLiveApplyConflictError, ProposalLiveApplyPublicationError } from "../proposals/live-apply-backend.js";
import { proposalPathStateFromBtrfs } from "../proposals/inventory.js";
import { btrfsPhysicalAuthority, BtrfsNativeHelperError, type BtrfsImmutablePathState } from "../workspaces/btrfs-native.js";
import type { ProposalPathState, ProposalPublicationManifestEntry } from "../proposals/settlement-types.js";
import type { PrivateExecutionContext } from "./private-execution.js";
import type { PrivateFinalWorkspace } from "./private-scope-workspace.js";
import type { PrivateFinalEnvironment, PrivateFinalProposal } from "./private-final-plan.js";
import type { PrivateFinalCandidate, verifyPrivateFinalCandidate } from "./private-final-candidate.js";
import type { PrivateSettlementStore } from "./private-settlement-store.js";
import type { PrivateSemanticResult } from "./private-semantic.js";
import { privateMeasurementTree } from "./private-measurement-tree.js";
import { publishTerminalEvidenceFile, publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import { publishPrivateRecoveryBundle, readPrivateRecoveryRecord } from "./private-recovery-record.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { WORKER_UID } from "./identities.js";
import { DIR, fd } from "./held.js";

/* Final settlement, stage 3 of 3: settle. Review F under fresh process
 * absence, commit acceptance, publish the selection into the live project with
 * per-path conflict checks, then retire the run's storage objects. */

/** Fresh absence under the still-held identity lease and parent cgroup.
 * Saved process receipts cannot substitute for this observation. */
export async function assertPrivateSettlementAbsence(groups: fs.promises.FileHandle) {
  if (process.geteuid?.() !== 0) throw new Error("Private absence requires root");
  if ((await fs.promises.readdir(fd(groups), { withFileTypes: true })).some(e => e.isDirectory())
    || (await fs.promises.readFile(`${fd(groups)}/cgroup.procs`, "utf8")).trim()) {
    throw new Error("Private settlement still has issued process groups");
  }
  for (const pid of await fs.promises.readdir("/proc")) {
    if (!/^\d+$/u.test(pid)) continue;
    try {
      const status = await fs.promises.readFile(`/proc/${pid}/status`, "utf8");
      const ids = /^Uid:\s+([^\n]+)$/mu.exec(status)?.[1]?.trim().split(/\s+/u);
      if (ids?.includes(String(WORKER_UID))) throw new Error(`Private settlement has a surviving issued identity: process ${pid}`);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const stat = await groups.stat();
  return { device: stat.dev, inode: stat.ino, issuedGroups: 0, residentIssuedIdentity: 0,
    disposition: "fresh-owner-observation" };
}

/** A protected-only delta is refused even when verification passes. Creation
 * and recovery must derive the same review without rewriting verifier facts. */
export function privateFinalReviewDisposition(
  plan: Pick<PrivateFinalProposal["plan"], "entries">,
  verificationOutcome: Awaited<ReturnType<typeof verifyPrivateFinalCandidate>>["outcome"],
) {
  const protectedOnly = plan.entries.length > 0 && plan.entries.every(entry => entry.action === "exclude");
  return {
    outcome: protectedOnly ? "failed" as const : verificationOutcome,
    refusal: protectedOnly ? "protected-only-delta-is-not-an-empty-proposal" : null,
  };
}

/** Complete fixed host review and atomic acceptance, followed by the separate
 * conflict-checked publication stage. No agent acknowledgement or source DB
 * reconstruction can produce the live accepted token. */
export async function settlePrivateFinalCandidate(
  context: PrivateExecutionContext, proposal: PrivateFinalProposal, candidate: PrivateFinalCandidate,
  verification: Awaited<ReturnType<typeof verifyPrivateFinalCandidate>>,
  storage: PrivateFinalWorkspace, environment: PrivateFinalEnvironment,
  store: PrivateSettlementStore, semantic: PrivateSemanticResult,
) {
  const journal = `${fd(context.workspace.directory)}/final-settlement`;
  return storage.settle(candidate.final, async () => {
    context.signal?.throwIfAborted();
    await environment.common.beforeGrant();
    const absence = await assertPrivateSettlementAbsence(environment.common.groups);
    const actual = await privateMeasurementTree(candidate.final, environment.helper, context.workspace.ignored, context.workspace.ignorePolicy);
    if (actual.hash !== candidate.tree.hash || actual.hash !== proposal.plan.selectedTreeHash
      || verification.candidateHash !== stableHash(candidate.receipt)
      || verification.planHash !== stableHash(context.verificationAuthority)
      || verification.finalTreeHash !== actual.hash
      || verification.finalObjectName !== candidate.final.objectName
      || verification.checks.length !== context.verificationAuthority!.checks.length) {
      throw new Error(`Private settlement of run ${context.runId}: F ${candidate.final.objectName} differs from the verified candidate`);
    }
    const reviewEvidence = { format: "pi-workflow-private-settlement-review", productionAdmission: false,
      runId: context.runId, admissionHash: context.workspace.admissionHash,
      proposalPlanHash: stableHash(proposal.envelope), candidateHash: stableHash(candidate.receipt),
      verificationHash: stableHash(verification), processAbsence: absence,
      selectionPolicyHash: proposal.plan.selectionPolicyHash,
      finalObjectName: candidate.final.objectName, finalInspection: candidate.final.inspection,
      finalTreeHash: actual.hash, ...privateFinalReviewDisposition(proposal.plan, verification.outcome),
      semanticOutcomeHash: stableHash(semantic.outcome),
      baselineHash: proposal.baseline.hash,
      authority: "original-admission-and-held-owner" };
    // Persist every fact needed to finish settlement before its first durable
    // outcome. A saved worker DB or a checkpoint cannot replace this bundle.
    const recoveryHash = await publishPrivateRecoveryBundle(journal, {
      format: "pi-workflow-private-settlement-recovery", productionAdmission: false,
      runId: context.runId, admissionHash: context.workspace.admissionHash,
      semanticOutcome: semantic.outcome, review: reviewEvidence, proposal: proposal.envelope,
      candidate: candidate.receipt, verification, verificationAuthority: context.verificationAuthority,
      liveRoot: await environment.helper.inspectPathIdentity(context.workspace.project),
      objects: await storage.retention(),
      scratch: await environment.helper.inspect(context.workspace.scratch),
    });
    const review = { ...reviewEvidence, recoveryHash };
    await publishTerminalEvidenceRecord(journal, "review-complete.json", review);
    await environment.common.beforeGrant();
    if (stableHash(await assertPrivateSettlementAbsence(environment.common.groups)) !== stableHash(absence)) {
      throw new Error(`Private settlement of run ${context.runId}: issued process groups changed during review`);
    }
    context.signal?.throwIfAborted();
    let acceptanceHash: string | null = null, application: { outcome: "applied" | "conflicted" | "rejected"; evidenceHash: string };
    if (review.outcome !== "passed") {
      application = { outcome: "rejected", evidenceHash: stableHash(review) };
      store.reject(application);
    } else {
      // No async gap between the final cancellation check and the synchronous
      // SQLite commit that binds acceptance and pending publication atomically.
      const accepted = store.accept(review);
      acceptanceHash = stableHash(accepted);
      await publishTerminalEvidenceRecord(journal, "accepted.json", accepted);
      context.signal?.throwIfAborted();
      store.assertAccepted(accepted);
      const applied = await applyPrivateFinalCandidate(context, proposal, candidate, environment, acceptanceHash);
      await environment.common.beforeGrant();
      if ((await privateMeasurementTree(candidate.final, environment.helper, context.workspace.ignored, context.workspace.ignorePolicy)).hash !== actual.hash) {
        throw new Error(`Private live application of run ${context.runId} changed immutable F ${candidate.final.objectName}`);
      }
      application = applied;
      store.application(accepted, applied);
      await publishTerminalEvidenceRecord(journal, "application-complete.json", applied);
    }
    let retirementHash: string | null = null;
    if (application.outcome !== "conflicted") {
      context.signal?.throwIfAborted();
      await assertPrivateSettlementAbsence(environment.common.groups);
      const retained = await storage.retire();
      const retirement = { runId: context.runId, admissionHash: context.workspace.admissionHash,
        acceptanceHash, applicationHash: application.evidenceHash, ...retained, productionAdmission: false };
      // Partial physical retirement or a lost commit remains unresolved.
      store.retire(retirement);
      retirementHash = stableHash(retirement);
      await publishTerminalEvidenceRecord(journal, "retirement-complete.json", retirement);
    }
    const live = application.outcome === "rejected" ? undefined : await readPrivateLiveApplication(context.workspace.directory);
    const result = { outcome: application.outcome, acceptanceHash,
      applicationHash: application.evidenceHash, retirementHash, ...(live ? { live } : {}) };
    context.recordSettlement(result);
    return result;
  });
}

type ApplyContext = Pick<PrivateExecutionContext, "runId" | "signal"> & {
  workspace: Pick<PrivateExecutionContext["workspace"], "directory" | "project" | "projectRoot" | "admissionHash">;
};
type Selected = PrivateFinalProposal["plan"]["entries"][number];
type Operation = "create" | "delete" | "replace";
interface ApplicationRecord {
  format: string; runId: string; admissionHash: string; acceptanceHash: string;
  outcome: "applied" | "conflicted"; observations: object[]; conflicts: object[]; selectedPaths: number;
  /** Every path whose publication was recorded as applied, in any attempt of this acceptance. */
  changed?: { path: string; operation: Operation }[];
  /** Displaced-object siblings (`.pi-live-apply-*`) still named after the attempt. */
  retained?: string[];
}

/** What one live application left in the project, bounded for presentation:
 * the paths it changed, the displaced originals it kept beside them and the
 * paths that conflicted. `omitted` counts the names cut by the byte bound. */
export type PrivateLiveApplicationPaths = {
  changed: string[]; retained: string[]; conflicts: string[]; omitted: number;
};
const PRESENTED_PATH_BYTES = 8192;

/** Reads the durable application record of `directory` (the run workspace). */
export async function readPrivateLiveApplication(directory: fs.promises.FileHandle): Promise<PrivateLiveApplicationPaths | undefined> {
  const record = await readPrivateRecoveryRecord<ApplicationRecord>(
    `${fd(directory)}/final-settlement`, "application.json", 16 * 1024 * 1024);
  if (!record) return undefined;
  let budget = PRESENTED_PATH_BYTES, omitted = 0;
  const take = (names: string[]) => names.filter(name => {
    if (typeof name !== "string" || Buffer.byteLength(name) + 2 > budget) { omitted++; return false; }
    budget -= Buffer.byteLength(name) + 2;
    return true;
  });
  const conflicts = take(record.conflicts.map(conflict => (conflict as { path: string }).path));
  const retained = take(record.retained ?? []);
  const changed = take((record.changed ?? []).map(entry => entry.path));
  return { changed, retained, conflicts, omitted };
}

/** One sentence per list, for the run's reason and `/flow` attention. */
export function privateLiveApplicationText(live: PrivateLiveApplicationPaths | undefined): string {
  if (!live) return "";
  const list = (names: string[]) => names.join(", ");
  return [
    live.conflicts.length ? ` Conflicting or left unapplied: ${list(live.conflicts)}.` : "",
    live.changed.length ? ` Already changed in the project: ${list(live.changed)}.` : " Nothing was changed in the project.",
    live.retained.length ? ` Displaced originals kept beside them: ${list(live.retained)}.` : "",
    live.omitted ? ` ${live.omitted} more path(s) are listed only in the root evidence.` : "",
  ].join("");
}

const absent: BtrfsImmutablePathState = { format: "pi-workflow-btrfs-path-state", kind: "absent" };
const depth = (entry: Selected) => entry.path.split("/").length;
const padded = (ordinal: number) => String(ordinal).padStart(5, "0");
// Directory link counts change as selected children are removed/created. They
// cannot classify the intermediate path; exact full F is checked at the end.
function comparable(state: BtrfsImmutablePathState): string {
  return stableHash(state.kind === "directory" ? { ...state, linkCount: "1" } : state);
}

/** Apply only the accepted fixed selection. All paths preflight before writes.
 * No third-state overwrite, recursive deletion, branch merge or worker replay.
 * Displaced originals stay named: even an exact Q preimage may still receive
 * editor writes through an open fd. Inspection cannot grant unlink custody. */
export async function applyPrivateFinalCandidate(
  context: ApplyContext, proposal: Pick<PrivateFinalProposal, "plan">,
  candidate: Pick<PrivateFinalCandidate, "final">,
  environment: Pick<PrivateFinalEnvironment, "helper">, acceptanceHash: string,
) {
  const live = new LiveApplication(context, proposal, candidate, environment, acceptanceHash);
  await live.checkLiveRoot();
  const previous = await readPrivateRecoveryRecord<ApplicationRecord>(live.journal, "application.json", 16 * 1024 * 1024);
  if (previous) {
    if (previous.format !== "pi-workflow-private-live-application" || previous.runId !== context.runId
      || previous.admissionHash !== context.workspace.admissionHash || previous.acceptanceHash !== acceptanceHash
      || previous.selectedPaths !== live.selected.length || !["applied", "conflicted"].includes(previous.outcome)
      || !Array.isArray(previous.conflicts) || !Array.isArray(previous.observations)
      || (previous.outcome === "applied" && previous.conflicts.length)) {
      throw new Error(`Private application record of run ${context.runId} differs from acceptance ${acceptanceHash}`);
    }
    // Publication already committed before a lost SQL acknowledgment. Later
    // editor changes are not permission to publish the proposal a second time.
    return { outcome: previous.outcome, evidenceHash: stableHash(previous),
      selectedPaths: live.selected.length, conflictPaths: previous.conflicts.length };
  }
  await publishTerminalEvidenceRecord(live.journal, "application-intent.json", {
    runId: context.runId, admissionHash: context.workspace.admissionHash, acceptanceHash,
    selectedPaths: live.selected.length, finalObjectName: candidate.final.objectName,
    disposition: "accepted-not-yet-applied", productionAdmission: false,
  });
  await live.preflight();
  if (!live.conflicts.length) {
    await live.remove();
    await live.update();
  }
  await live.checkExact();
  const result = { format: "pi-workflow-private-live-application", productionAdmission: false,
    runId: context.runId, admissionHash: context.workspace.admissionHash, acceptanceHash,
    outcome: live.conflicts.length ? "conflicted" as const : "applied" as const,
    observations: live.observations, conflicts: live.conflicts, selectedPaths: live.selected.length,
    ...await live.footprint() };
  await live.checkLiveRoot();
  const content = Buffer.from(`${stableJson(result)}\n`);
  if (content.length > 16 * 1024 * 1024) {
    throw new Error(`Private application evidence of run ${context.runId} exceeds its 16 MiB bound`);
  }
  await publishTerminalEvidenceFile({ target: `${live.journal}/application.json`, content, bytes: content.length, hash: sha256(content) });
  return { outcome: result.outcome, evidenceHash: stableHash(result), selectedPaths: live.selected.length, conflictPaths: live.conflicts.length };
}

/** One publication of F's selection into the live project. Deletions run
 * deepest first, then creations and replacements shallowest first. Every
 * operation is numbered by its fixed plan and journaled before it runs. */
class LiveApplication {
  readonly journal: string;
  readonly selected: Selected[];
  readonly conflicts: object[] = [];
  readonly observations: object[] = [];
  private readonly signal: AbortSignal;
  private readonly byPath: Map<string, Selected>;
  private readonly removals: Selected[];
  private readonly updates: Selected[];
  private readonly operations: { entry: Selected; operation: Operation }[];
  private readonly backend: BtrfsProposalLiveApplyBackend;

  constructor(
    private readonly context: ApplyContext, proposal: Pick<PrivateFinalProposal, "plan">,
    candidate: Pick<PrivateFinalCandidate, "final">, private readonly environment: Pick<PrivateFinalEnvironment, "helper">,
    private readonly acceptanceHash: string,
  ) {
    this.signal = context.signal ?? new AbortController().signal;
    this.journal = `${fd(context.workspace.directory)}/final-settlement`;
    this.selected = proposal.plan.entries.filter(entry => entry.action === "select");
    this.byPath = new Map(this.selected.map(entry => [entry.path, entry]));
    this.removals = this.selected.filter(e => e.before.kind !== "absent" && e.before.kind !== e.after.kind)
      .sort((a, b) => depth(b) - depth(a));
    this.updates = this.selected.filter(e => e.after.kind !== "absent").sort((a, b) => depth(a) - depth(b));
    this.operations = [
      ...this.removals.map(entry => ({ entry, operation: "delete" as const })),
      ...this.updates.map(entry => ({ entry, operation: entry.before.kind === "absent" || entry.before.kind !== entry.after.kind
        ? "create" as const : "replace" as const })),
    ];
    this.backend = new BtrfsProposalLiveApplyBackend({
      projectRoot: context.workspace.project, finalRoot: candidate.final.handle,
      finalAuthority: btrfsPhysicalAuthority(candidate.final.inspection), helper: environment.helper,
    });
  }

  async checkLiveRoot() {
    const { project, projectRoot } = this.context.workspace;
    const held = await project.stat();
    const named = await fs.promises.lstat(projectRoot);
    if (!named.isDirectory() || named.isSymbolicLink() || held.dev !== named.dev || held.ino !== named.ino
      || await fs.promises.realpath(projectRoot) !== projectRoot) {
      throw new Error(`Private live project ${projectRoot} no longer names the held directory`);
    }
  }

  /** Classifies every selected path and refuses directory removals that
   * would swallow unlisted live children. Writes nothing. */
  async preflight() {
    for (const entry of this.selected) { this.signal.throwIfAborted(); await this.classify(entry); }
    const counter = { paths: 0 };
    for (const entry of this.selected) {
      if (entry.before.kind !== "directory" || entry.after.kind === "directory"
        || (await this.read(entry.path)).kind !== "directory") continue;
      await this.withChild(entry.path, async child => {
        await this.inspectChildren(child, entry.path, 0, counter);
        if ((await fs.promises.readdir(`${fd(child)}/.`)).length) {
          // Child retirement must preserve writable displaced inodes. Without
          // an external retained-object store their names would prevent this
          // parent removal. Refuse the whole application before any write.
          this.conflicts.push({ path: entry.path, reason: "nonempty-directory-removal-requires-reconciliation" });
        }
      });
    }
  }

  async remove() {
    for (const entry of this.removals) {
      this.signal.throwIfAborted();
      const live = await this.classify(entry);
      if (this.conflicts.length) return;
      if (entry.after.kind !== "absent" && comparable(live) === comparable(entry.after)) {
        const retiredPath = this.retiredPath(entry.path);
        const retired = await this.read(retiredPath);
        if (retired.kind !== "absent" && comparable(retired) !== comparable(entry.before)) {
          this.conflicts.push({ path: entry.path, reason: "changed-displaced-type-preimage", retainedPath: retiredPath });
          return;
        }
        continue;
      }
      if (live.kind === "directory" && await this.withChild(entry.path,
        async child => (await fs.promises.readdir(`${fd(child)}/.`)).length > 0)) {
        this.conflicts.push({ path: entry.path, reason: "directory-not-empty" });
        return;
      }
      await this.publish(entry.path, proposalPathStateFromBtrfs(entry.before), proposalPathStateFromBtrfs(absent), "delete");
    }
  }

  async update() {
    for (const entry of this.updates) {
      if (this.conflicts.length) return;
      this.signal.throwIfAborted();
      const live = await this.read(entry.path);
      const typeChange = entry.before.kind !== entry.after.kind;
      if (comparable(live) !== comparable(entry.after) && comparable(live) !== comparable(typeChange ? absent : entry.before)) {
        this.conflicts.push({ path: entry.path, observedHash: stableHash(live), reason: "preimage-changed" });
        return;
      }
      const staged = entry.after.kind === "directory" ? { ...entry.after, linkCount: "1" } : entry.after;
      await this.publish(entry.path, proposalPathStateFromBtrfs(typeChange ? absent : entry.before), proposalPathStateFromBtrfs(staged),
        typeChange || entry.before.kind === "absent" ? "create" : "replace");
    }
  }

  /** Every selected path must now be exactly F, whatever happened above. */
  async checkExact() {
    for (const entry of this.selected) {
      const live = await this.read(entry.path);
      if (stableHash(live) !== stableHash(entry.after)
        && !this.conflicts.some(c => (c as { path: string }).path === entry.path)) {
        this.conflicts.push({ path: entry.path, observedHash: stableHash(live), finalHash: stableHash(entry.after), reason: "not-exact-F" });
      }
    }
  }

  private entryHash(name: string, operation: Operation) {
    return stableHash({ acceptanceHash: this.acceptanceHash, name, operation });
  }
  private ordinal(name: string, operation: Operation) {
    return this.operations.findIndex(value => value.entry.path === name && value.operation === operation) + 1;
  }
  private intent(name: string, operation: Operation) {
    return { path: name, operation, acceptanceHash: this.acceptanceHash, entryHash: this.entryHash(name, operation) };
  }
  /** Where the backend parks a type-changed path's displaced original. */
  private retiredPath(name: string) {
    const tag = this.entryHash(name, "delete").slice(7, 31);
    return path.posix.join(path.posix.dirname(name), `.pi-live-apply-${tag}.retired`);
  }
  /** Where a creation or replacement stages F; after an exchange it holds the original. */
  private stagePath(name: string, operation: Operation) {
    const tag = this.entryHash(name, operation).slice(7, 31);
    return path.posix.join(path.posix.dirname(name), `.pi-live-apply-${tag}.stage`);
  }

  /** Every operation applied for this acceptance, by this attempt or an
   * interrupted one, and the displaced-object sibling each attempted one
   * still leaves. Read from the journal, not from this attempt's memory. */
  async footprint() {
    const journaled = new Set(await fs.promises.readdir(this.journal));
    const changed: { path: string; operation: Operation }[] = [], retained: string[] = [];
    for (const [index, { entry, operation }] of this.operations.entries()) {
      if (!journaled.has(`apply-${padded(index + 1)}-intent.json`)) continue;
      if (journaled.has(`applied-${padded(index + 1)}.json`)) changed.push({ path: entry.path, operation });
      const sibling = operation === "delete" ? this.retiredPath(entry.path) : this.stagePath(entry.path, operation);
      try { if ((await this.read(sibling)).kind !== "absent") retained.push(sibling); }
      catch (error) { if (!(error instanceof BtrfsNativeHelperError && [2, 20].includes(error.errno ?? 0))) throw error; }
    }
    return { changed, retained };
  }

  private async read(name: string): Promise<BtrfsImmutablePathState> {
    try {
      return await this.environment.helper.inspectHostPath({ rootPath: this.context.workspace.project, semanticPath: name, signal: this.signal });
    } catch (error) {
      // A selected file→directory ancestor cannot yet contain its new children.
      // Do not treat arbitrary blocked/symlink parents as logical absence.
      const parts = name.split("/");
      const changingParent = parts.slice(0, -1).some((_part, index) => {
        const parent = this.byPath.get(parts.slice(0, index + 1).join("/"));
        return parent && parent.before.kind !== "directory" && parent.after.kind === "directory";
      });
      if (error instanceof BtrfsNativeHelperError && error.errno === 20 && changingParent) return absent;
      throw error;
    }
  }

  private async classify(entry: Selected) {
    const live = await this.read(entry.path);
    if (comparable(live) !== comparable(entry.before) && comparable(live) !== comparable(entry.after)) {
      if (live.kind === "absent" && entry.before.kind !== entry.after.kind) {
        const ordinal = this.ordinal(entry.path, "delete");
        const intent = ordinal && await readPrivateRecoveryRecord(this.journal, `apply-${padded(ordinal)}-intent.json`);
        // Only an exact displaced Q witness establishes the intermediate
        // absence between a recorded type-change removal and creation.
        if (intent && stableHash(intent) === stableHash(this.intent(entry.path, "delete"))
          && comparable(await this.read(this.retiredPath(entry.path))) === comparable(entry.before)) return live;
      }
      this.conflicts.push({ path: entry.path, beforeHash: stableHash(entry.before), finalHash: stableHash(entry.after),
        observedHash: stableHash(live) });
    }
    return live;
  }

  /** A directory removal may never recursively swallow an unlisted live child. */
  private async inspectChildren(directory: fs.promises.FileHandle, parent: string, depth: number, counter: { paths: number }) {
    if (depth > 32) throw new Error(`Private live topology below ${parent} exceeds depth 32`);
    for (const name of await fs.promises.readdir(`${fd(directory)}/.`)) {
      if (++counter.paths > 10000) throw new Error(`Private live topology below ${parent} exceeds 10000 paths`);
      const semantic = `${parent}/${name}`, entry = this.byPath.get(semantic), live = await this.read(semantic);
      if (!entry || entry.after.kind !== "absent") {
        this.conflicts.push({ path: semantic, reason: "unlisted-descendant-of-removed-directory", observedHash: stableHash(live) });
      }
      if (live.kind === "directory") {
        const child = await fs.promises.open(`${fd(directory)}/${name}`, DIR);
        try { await this.inspectChildren(child, semantic, depth + 1, counter); } finally { await child.close(); }
      }
    }
  }

  /** Opens the live directory `name` below the held project root. */
  private async withChild<T>(name: string, work: (child: fs.promises.FileHandle) => Promise<T>): Promise<T> {
    let current = await fs.promises.open(`${fd(this.context.workspace.project)}/.`, DIR);
    try {
      for (const part of name.split("/")) {
        const next = await fs.promises.open(`${fd(current)}/${part}`, DIR);
        await current.close(); current = next;
      }
      return await work(current);
    } finally { await current.close(); }
  }

  private async publish(name: string, before: ProposalPathState, after: ProposalPathState, operation: Operation) {
    await this.checkLiveRoot();
    const ordinal = this.ordinal(name, operation);
    if (!ordinal) throw new Error(`Private application ${operation} of ${name} is outside its fixed plan`);
    const entry = { path: name, operation, entryHash: this.entryHash(name, operation) } as ProposalPublicationManifestEntry;
    await publishTerminalEvidenceRecord(this.journal, `apply-${padded(ordinal)}-intent.json`, this.intent(name, operation));
    let result: ProposalPathState;
    try { result = await this.backend.publish(entry, before, after, this.signal); }
    catch (error) {
      if (!(error instanceof ProposalLiveApplyPublicationError)) throw error;
      this.conflicts.push({ path: name, reason: "retained-live-publication-conflict",
        observedHash: error instanceof ProposalLiveApplyConflictError ? error.observed.stateHash : null,
        retainedPath: error instanceof ProposalLiveApplyConflictError ? error.retainedPath ?? null : null });
      return;
    }
    if (result.stateHash !== after.stateHash) {
      this.conflicts.push({ path: name, reason: "live-publication-preimage-changed", observedHash: result.stateHash });
      return;
    }
    await publishTerminalEvidenceRecord(this.journal, `applied-${padded(ordinal)}.json`,
      { path: name, operation, stateHash: result.stateHash, acceptanceHash: this.acceptanceHash });
    this.observations.push({ path: name, operation, stateHash: result.stateHash });
  }
}
