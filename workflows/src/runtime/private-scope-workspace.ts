import fs from "node:fs";
import path from "node:path";
import { PrivateScopeCustody } from "./private-scope-custody.js";
import type { PrivateExecutionContext } from "./private-execution.js";
import type { PrivateCheckpointReceipt } from "./private-workspace.js";
import { BtrfsNativeHelper, btrfsPhysicalAuthority, btrfsSnapshotInspection,
  type BtrfsSnapshotResult, type BtrfsBootstrapResult } from "../workspaces/btrfs-native.js";
import { checkedPrivateQuota, type PrivateQuotaObservation } from "./private-storage-quota.js";
import { WORKFLOW_STORAGE_POLICY } from "../workspaces/storage-policy.js";
import { readRootLifecycleRecord } from "./root-directory-custody.js";
import { publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import { stableHash } from "../utils/hashes.js";
import { PROPOSAL_VERIFICATION_LIMITS } from "../proposals/verification-policy.js";
import { STORAGE_UID } from "./identities.js";
import { DIR, fd } from "./held.js";

type Inspection = Awaited<ReturnType<BtrfsNativeHelper["inspect"]>>;
export interface PrivateHeldScopeTree {
  readonly objectName: string;
  readonly handle: fs.promises.FileHandle;
  readonly inspection: Inspection;
  readonly capture?: PrivateCheckpointReceipt;
}
export interface PrivateFinalWorkspace {
  curate(): Promise<PrivateHeldScopeTree>;
  seal(curated: PrivateHeldScopeTree): Promise<PrivateHeldScopeTree>;
  verify<T>(final: PrivateHeldScopeTree, work: (derivative: PrivateHeldScopeTree, scratch: PrivateHeldScopeTree) => Promise<T>): Promise<T>;
  settle<T>(final: PrivateHeldScopeTree, work: () => Promise<T>): Promise<T>;
  retention(): Promise<Array<{ objectName: string; inspection: Inspection }>>;
  retire(): Promise<{ objectsHash: string; objectCount: number; disposition: "immutable-retained-evidence" }>;
}

type Admitted = { qName: string; wName: string; q: BtrfsBootstrapResult; w: BtrfsSnapshotResult; quota: PrivateQuotaObservation };
type ScopeStorage = Parameters<typeof withPrivateScopeWorkspace>[2];
type SnapshotInput = Parameters<ConstructorParameters<typeof PrivateScopeCustody<PrivateHeldScopeTree>>[2]["snapshot"]>[1];

/** Physical implementation of the live scope table, inside original intake
 * custody. No worker-modified database, content or path is parsed here. Objects
 * are retained on every exit. Closing handles is not retiring filesystems. */
export async function withPrivateScopeWorkspace<T>(
  context: PrivateExecutionContext,
  rootScopeId: string,
  storage: {
    helper: BtrfsNativeHelper;
    quota(input: {
      root: fs.promises.FileHandle; runId: string; filesystemUuid: string;
      metadataUuid: string; subvolumeId: string;
    }): Promise<PrivateQuotaObservation>;
  },
  operate: (owner: PrivateScopeCustody<PrivateHeldScopeTree>, checkStorage: () => Promise<void>,
    finalWorkspace: PrivateFinalWorkspace) => Promise<T>,
): Promise<T> {
  if (process.geteuid?.() !== 0) throw new Error("Private scope workspace requires root");
  const { workspace } = context;
  const base = fd(workspace.directory);
  const admitted = await readRootLifecycleRecord(base, "admitted.json") as Admitted | undefined;
  if (!admitted || stableHash(admitted) !== workspace.admissionHash) {
    throw new Error(`Private scope workspace of run ${context.runId} differs from its original admission`);
  }
  await fs.promises.mkdir(`${base}/scope-workspaces`, { mode: 0o700 });
  const trees = new HeldTrees(context, storage, admitted, await fs.promises.open(`${base}/scope-workspaces`, DIR));
  const owner = new PrivateScopeCustody(rootScopeId, trees.root, {
    record: event => trees.record(event),
    snapshot: (source, input) => trees.snapshot(source, input),
  });
  const final = new FinalTrees(context, trees, owner);
  let failure: unknown;
  try {
    await trees.checkAll();
    const result = await operate(owner, trees.checkStorage, final);
    final.assertIdle();
    // close() refuses live leases and experiments for every outcome. A
    // joined graph is required only of a completed run (its caller checks):
    // a stopped or failed run legitimately leaves lanes unjoined.
    await owner.close();
    await trees.checkAll();
    return result;
  } catch (error) { failure = error; throw error; }
  finally {
    const errors: unknown[] = [];
    try { await final.verificationTask; } catch (error) { if (error !== failure) errors.push(error); }
    try { await owner.close(); } catch (error) { if (error !== failure) errors.push(error); }
    for (const handle of trees.handles.reverse()) try { await handle.close(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(
      [...(failure === undefined ? [] : [failure]), ...errors], "Private scope custody cleanup failed");
  }
}

/** Every Btrfs object this run holds, by name, with the receipts that let
 * root re-check each one's physical authority and run-quota membership. */
class HeldTrees {
  readonly handles: fs.promises.FileHandle[];
  readonly root: PrivateHeldScopeTree;
  private readonly objects = new Map<string, PrivateHeldScopeTree>();
  private readonly base: string;
  readonly helper: BtrfsNativeHelper;
  private sequence = 0;
  private events = 0;

  constructor(readonly context: PrivateExecutionContext, private readonly storage: ScopeStorage,
    readonly admitted: Admitted, readonly journal: fs.promises.FileHandle) {
    this.handles = [journal];
    this.base = fd(context.workspace.directory);
    this.helper = storage.helper;
    const { createIoctlErrno: _create, sourceRoot: _source, rootGit: _git,
      construction: _construction, ...qInspection } = admitted.q;
    this.retain(admitted.qName, context.workspace.q, qInspection);
    this.root = this.retain(admitted.wName, context.workspace.w, btrfsSnapshotInspection(admitted.w));
  }

  get q() { return this.objects.get(this.admitted.qName)!; }
  get storageRunId() { return this.admitted.quota.mode === "qgroup" ? this.context.runId : undefined; }

  retain(objectName: string, handle: fs.promises.FileHandle, inspection: Inspection,
    capture?: PrivateCheckpointReceipt): PrivateHeldScopeTree {
    const tree = Object.freeze({ objectName, handle, inspection: Object.freeze({ ...inspection }),
      ...(capture ? { capture: Object.freeze({ ...capture }) } : {}) });
    this.objects.set(objectName, tree);
    return tree;
  }

  /** Opens and holds a newly created object directory. */
  async open(objectName: string) {
    const handle = await fs.promises.open(path.join(this.base, objectName), DIR);
    this.handles.push(handle);
    return handle;
  }

  async publish(name: string, record: unknown) {
    await publishTerminalEvidenceRecord(fd(this.journal), name, record);
  }

  /** Same name, same inode, same physical authority, still a leaf. */
  async check(tree: PrivateHeldScopeTree) {
    const { helper } = this;
    if (this.objects.get(tree.objectName)?.handle !== tree.handle) throw new Error(`Private scope tree ${tree.objectName} is not held`);
    const named = await fs.promises.lstat(`${this.base}/${tree.objectName}`);
    const held = await tree.handle.stat();
    const inspection = await helper.inspect(tree.handle);
    if (named.dev !== held.dev || named.ino !== held.ino || held.uid !== STORAGE_UID || held.gid !== STORAGE_UID
      || stableHash(btrfsPhysicalAuthority(inspection)) !== stableHash(btrfsPhysicalAuthority(tree.inspection))
      || (tree.inspection.readOnly && stableHash(inspection) !== stableHash(tree.inspection))
      || (await helper.children(tree.handle)).hasChildren) {
      throw new Error(`Private scope tree ${tree.objectName} changed held physical authority`);
    }
    return inspection;
  }

  async member(tree: PrivateHeldScopeTree) {
    const { context, admitted } = this, runId = context.runId;
    const observation = await this.storage.quota({
      root: context.workspace.directory, runId, filesystemUuid: admitted.q.filesystemUuid,
      metadataUuid: admitted.q.metadataUuid, subvolumeId: tree.inspection.subvolumeId,
    });
    checkedPrivateQuota(observation, runId, admitted.q.filesystemUuid, admitted.quota.mode, true);
    return { objectName: tree.objectName, subvolumeId: tree.inspection.subvolumeId, observation };
  }

  /** Cheap and run-wide: cancellation, custody, reserve and the run qgroup,
   * observed once through Q. Objects are checked where they are used. */
  readonly checkStorage = async () => {
    const { context } = this;
    context.signal?.throwIfAborted();
    await context.workspace.checkScratch();
    const custody = await context.workspace.directory.stat();
    if (custody.uid || custody.gid || (custody.mode & 0o7777) !== 0o700) {
      throw new Error("Private scope workspace lost directory custody");
    }
    const space = await fs.promises.statfs(this.base, { bigint: true });
    if (space.bavail * space.bsize < BigInt(WORKFLOW_STORAGE_POLICY.filesystem.emergencyReserveBytes)) {
      throw new Error("Private scope emergency reserve unavailable");
    }
    await this.member(this.q);
    context.signal?.throwIfAborted();
  };

  /** The whole held table: every object's physical authority and quota
   * membership. At entry, exit, settlement and retirement only. */
  async checkAll() {
    await this.checkStorage();
    const held = [];
    for (const tree of this.objects.values()) held.push({ objectName: tree.objectName, inspection: await this.check(tree), quota: await this.member(tree) });
    this.context.signal?.throwIfAborted();
    return held;
  }

  /** Seals every writable object read-only, in place. Nothing is deleted. */
  async sealAll() {
    const retired = [];
    for (const tree of this.objects.values()) {
      this.context.signal?.throwIfAborted();
      const before = await this.check(tree);
      await this.publish(`retire-${tree.objectName}-intent.json`, { objectName: tree.objectName, before });
      const after = before.readOnly ? before : await this.helper.sealHeld(tree.handle, before);
      this.retain(tree.objectName, tree.handle, after, tree.capture);
      retired.push({ objectName: tree.objectName, inspection: after });
      await this.publish(`retire-${tree.objectName}-complete.json`, retired.at(-1)!);
    }
    return retired;
  }

  async record(event: Readonly<Record<string, unknown>>) {
    await this.publish(`event-${String(++this.events).padStart(4, "0")}.json`, {
      format: "pi-workflow-private-scope-event", productionAdmission: false,
      runId: this.context.runId, admissionHash: this.context.workspace.admissionHash, ...event,
    });
  }

  /** Custody's snapshot hook: a journaled, quota-accounted Btrfs snapshot.
   * An agent capture also gets its checkpoint receipt. */
  async snapshot(source: PrivateHeldScopeTree, input: SnapshotInput) {
    const { context, helper } = this, { runId, workspace } = context;
    context.signal?.throwIfAborted();
    if (++this.sequence > 384) throw new Error(`Private scope snapshots of run ${runId} exceed 384`);
    const sequence = this.sequence;
    await this.checkStorage();
    const expectedSource = await this.check(source);
    const objectName = `obj_${stableHash({
      admissionHash: workspace.admissionHash, role: "scope-object", sequence,
    }).slice(7, 39)}`;
    const intent = {
      format: "pi-workflow-private-scope-snapshot", productionAdmission: false,
      runId, admissionHash: workspace.admissionHash, sequence, objectName, ...input,
      source: btrfsPhysicalAuthority(expectedSource),
    };
    const prefix = `snapshot-${String(sequence).padStart(4, "0")}`;
    await this.publish(`${prefix}-intent.json`, intent);
    const observed: BtrfsSnapshotResult = await helper.snapshot({
      sourcePath: source.handle, parentPath: workspace.directory, name: objectName,
      expectedSource, readOnly: input.readOnly, runId: this.storageRunId,
    });
    await this.publish(`${prefix}-created.json`, observed);
    // Preserve the creating observation even if cancellation won the ioctl.
    const handle = await this.open(objectName);
    const tree = this.retain(objectName, handle, btrfsSnapshotInspection(observed));
    if (observed.snapshotIoctlErrno !== 0 || observed.readOnly !== input.readOnly
      || observed.parentUuid !== source.inspection.subvolumeUuid) {
      throw new Error(`Private scope snapshot ${objectName} lost its creating receipt`);
    }
    await this.check(tree);
    const accounting = { intentHash: stableHash(intent), observationHash: stableHash(observed),
      member: await this.member(tree) };
    await this.publish(`${prefix}-accounted.json`, accounting);
    context.signal?.throwIfAborted();
    if (input.role !== "agent") return tree;
    const capture: PrivateCheckpointReceipt = {
      format: "pi-workflow-private-checkpoint-complete", runId,
      admissionHash: workspace.admissionHash, intentHash: stableHash(intent),
      observationHash: stableHash(observed), accountingHash: stableHash(accounting),
      objectName, generation: input.agentOrdinal!, disposition: "captured-not-accepted",
    };
    await this.publish(`${prefix}-complete.json`, capture);
    context.signal?.throwIfAborted();
    return this.retain(objectName, handle, tree.inspection, capture);
  }
}

/** The final-settlement objects and their one-way state: C from Q, F as a
 * clean import of C, verification derivatives of F, then settle and retire.
 * Each step is consumed once; a failed verification blocks the rest. */
class FinalTrees implements PrivateFinalWorkspace {
  verificationTask?: Promise<unknown>;
  private curated?: PrivateHeldScopeTree;
  private final?: PrivateHeldScopeTree;
  private candidateStarted = false;
  private finalStarted = false;
  private verificationOrdinal = 0;
  private verificationBusy = false;
  private verificationFailed = false;
  private settlementConsumed = false;
  private retirementConsumed = false;

  constructor(private readonly context: PrivateExecutionContext, private readonly trees: HeldTrees,
    private readonly owner: PrivateScopeCustody<PrivateHeldScopeTree>) {}

  assertIdle() {
    if (this.verificationBusy || this.verificationFailed) throw new Error("Private verification requires reconciliation");
  }

  async retention() {
    if (!this.settlementConsumed || this.verificationBusy || this.verificationFailed) {
      throw new Error("Private retention requires settled verification");
    }
    return (await this.trees.checkAll()).map(({ objectName, inspection }) => ({ objectName, inspection }));
  }

  async settle<T>(source: PrivateHeldScopeTree, work: () => Promise<T>) {
    this.owner.assertProposalSealed();
    if (!this.final || source !== this.final || this.settlementConsumed || this.verificationBusy || this.verificationFailed) {
      throw new Error("Private settlement requires its exact available F");
    }
    this.settlementConsumed = true;
    await this.trees.checkAll();
    return await work();
  }

  async retire() {
    this.owner.assertProposalSealed();
    if (!this.settlementConsumed || this.retirementConsumed || this.verificationBusy || this.verificationFailed) {
      throw new Error("Private retirement requires consumed settlement custody");
    }
    this.retirementConsumed = true;
    await this.trees.checkAll();
    const retired = await this.trees.sealAll();
    await this.trees.checkAll();
    return { objectsHash: stableHash(retired), objectCount: retired.length, disposition: "immutable-retained-evidence" as const };
  }

  async curate() {
    if (this.candidateStarted) throw new Error("Private candidate is already consumed");
    this.candidateStarted = true;
    return this.curated = await this.candidate("C");
  }

  async seal(source: PrivateHeldScopeTree) {
    if (!this.curated || source !== this.curated || this.finalStarted) throw new Error("Private F requires its exact unconsumed C");
    this.finalStarted = true;
    return this.final = await this.candidate("F");
  }

  verify<T>(source: PrivateHeldScopeTree, work: (derivative: PrivateHeldScopeTree, scratch: PrivateHeldScopeTree) => Promise<T>) {
    this.owner.assertProposalSealed();
    if (!this.final || source !== this.final || this.settlementConsumed || this.verificationBusy || this.verificationFailed
      || this.verificationOrdinal >= PROPOSAL_VERIFICATION_LIMITS.maximumChecks) {
      throw new Error("Private verification requires its exact available F");
    }
    this.verificationBusy = true;
    const ordinal = ++this.verificationOrdinal;
    const task = (async () => {
      await this.trees.checkStorage();
      const expectedSource = await this.trees.check(source);
      const tree = await this.derivative(source, expectedSource, ordinal, "project");
      // Only fresh subdirectories of this second, quota-accounted tree are
      // mounted. Scratch cannot bypass the run quota or alter project input.
      const scratch = await this.derivative(source, expectedSource, ordinal, "scratch");
      const result = await work(tree, scratch);
      await this.trees.checkStorage();
      return result;
    })().catch(error => { this.verificationFailed = true; throw error; })
      .finally(() => { this.verificationBusy = false; });
    this.verificationTask = task;
    // Custody also observes an accidentally unawaited task before closing
    // any descriptor. This does not hide its rejection from the caller.
    void task.catch(() => {});
    return task;
  }

  /** A fresh writable snapshot of F for one verification check. */
  private async derivative(source: PrivateHeldScopeTree, expectedSource: Inspection, ordinal: number,
    purpose: "project" | "scratch") {
    const { runId, workspace } = this.context, trees = this.trees;
    const objectName = `obj_${stableHash({
      admissionHash: workspace.admissionHash, role: "verification", ordinal, purpose,
    }).slice(7, 39)}`;
    const prefix = `verification-${ordinal}${purpose === "scratch" ? "-scratch" : ""}`;
    const intent = { runId, admissionHash: workspace.admissionHash, objectName, ordinal, purpose,
      source: btrfsPhysicalAuthority(expectedSource), construction: "fresh-F-derivative" };
    await trees.publish(`${prefix}-intent.json`, intent);
    const created = await trees.helper.snapshot({
      sourcePath: source.handle, parentPath: workspace.directory, name: objectName,
      expectedSource, readOnly: false, runId: trees.storageRunId,
    });
    await trees.publish(`${prefix}-created.json`, created);
    const tree = trees.retain(objectName, await trees.open(objectName), btrfsSnapshotInspection(created));
    if (created.snapshotIoctlErrno !== 0 || created.readOnly
      || created.parentUuid !== source.inspection.subvolumeUuid) {
      throw new Error(`Private verification derivative ${objectName} lost its F snapshot receipt`);
    }
    await trees.check(tree);
    await trees.publish(`${prefix}-accounted.json`, {
      intentHash: stableHash(intent), observationHash: stableHash(created), member: await trees.member(tree),
    });
    return tree;
  }

  /** C is a writable snapshot of Q; F is a read-only clean import of C. */
  private async candidate(role: "C" | "F") {
    const { context, trees } = this, { runId, workspace } = context, helper = trees.helper;
    this.owner.assertProposalSealed();
    if (!context.requiresSettlement) throw new Error("Private candidate requires original writer admission");
    await trees.checkStorage();
    const objectName = `obj_${stableHash({ admissionHash: workspace.admissionHash, role: `final-${role}` }).slice(7, 39)}`;
    const source = role === "C" ? trees.q : this.curated!;
    const expectedSource = await trees.check(source);
    const intent = { runId, admissionHash: workspace.admissionHash, role, objectName,
      source: btrfsPhysicalAuthority(expectedSource),
      construction: role === "C" ? "Q-snapshot" : "clean-import-from-C" };
    await trees.publish(`candidate-${role}-intent.json`, intent);
    const created = role === "C"
      ? await helper.snapshot({ sourcePath: source.handle, parentPath: workspace.directory,
          name: objectName, expectedSource, readOnly: false, runId: trees.storageRunId })
      : await helper.bootstrap({ sourcePath: source.handle, parentPath: workspace.directory,
          name: objectName, storageRunId: runId, storageQuota: trees.admitted.quota.mode === "qgroup" });
    await trees.publish(`candidate-${role}-created.json`, created);
    const handle = await trees.open(objectName);
    const inspection = await helper.inspect(handle);
    const candidate = trees.retain(objectName, handle, inspection);
    if (role === "C") {
      const observed = created as BtrfsSnapshotResult;
      if (observed.snapshotIoctlErrno !== 0 || observed.readOnly
        || observed.parentUuid !== trees.admitted.q.subvolumeUuid
        || stableHash(inspection) !== stableHash(btrfsSnapshotInspection(observed))) throw new Error("Private C lost Q snapshot custody");
    } else {
      const observed = created as BtrfsBootstrapResult;
      const { createIoctlErrno, sourceRoot, rootGit: _git, construction: _construction, ...expected } = observed;
      if (createIoctlErrno !== 0 || !observed.readOnly
        || observed.parentUuid !== "00000000-0000-0000-0000-000000000000"
        || sourceRoot.subvolumeId !== this.curated!.inspection.subvolumeId
        || stableHash(sourceRoot) !== stableHash(await helper.inspectPathIdentity(this.curated!.handle))
        || stableHash(inspection) !== stableHash(expected)) throw new Error("Private F lost clean construction custody");
    }
    await trees.check(candidate);
    await trees.publish(`candidate-${role}-accounted.json`, {
      intentHash: stableHash(intent), observationHash: stableHash(created), member: await trees.member(candidate),
    });
    return candidate;
  }

}
