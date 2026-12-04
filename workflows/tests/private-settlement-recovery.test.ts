import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { modelRootFileCustody } from "./fixtures/root-file-custody.js";
import { privateFinalProposalPlan } from "../src/runtime/private-final-plan.js";
import { settlePrivateFinalCandidate } from "../src/runtime/private-final-settle.js";
import { assessPrivateSettlementRecovery } from "../src/runtime/private-settlement-recovery.js";
import { assessPrivateRunRecovery, recoverPrivateRun } from "../src/runtime/private-terminal-recovery.js";
import { readPrivateExecutionCompletion } from "../src/runtime/private-execution-completion.js";
import { publishPrivateRecoveryBundle, readPrivateRecoveryBundle } from "../src/runtime/private-recovery-record.js";
import { publishTerminalEvidenceRecord } from "../src/runtime/terminal-evidence-files.js";
import { PrivateSettlementStore, withPrivateSettlementStore } from "../src/runtime/private-settlement-store.js";
import { BtrfsProposalLiveApplyBackend } from "../src/proposals/live-apply-backend.js";
import type { BtrfsImmutablePathState, BtrfsSubvolumeInspection } from "../src/workspaces/btrfs-native.js";
import { stableHash } from "../src/utils/hashes.js";
import { DIR, fd } from "../src/runtime/held.js";

type Bundle = Awaited<ReturnType<typeof assessPrivateSettlementRecovery>>["bundle"];
type VerificationOutcome = "passed" | "failed" | "error";
type Phase = "reviewed" | "rejected" | "retired";
const runId = `flow_${"d".repeat(32)}`;
const uuid = "11111111-1111-1111-1111-111111111111";
const zero = "00000000-0000-0000-0000-000000000000";
const roots: string[] = [];
const handles: fs.promises.FileHandle[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0).reverse()) await handle.close();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});
async function open(name: string) {
  const handle = await fs.promises.open(name, DIR);
  handles.push(handle);
  return handle;
}
const rootState = {
  format: "pi-workflow-btrfs-path-state" as const, kind: "directory" as const, mode: 0o700,
  uid: "1000", gid: "1000", linkCount: "1", statxAttributes: "0", statxAttributeMask: "0",
  xattrVisibility: "caller" as const, xattrs: [], inodeFlags: "0", fsxFlags: "0", projectId: "0",
  extentSizeHint: "0", cowExtentSizeHint: "0",
};
function tree(states: Record<string, BtrfsImmutablePathState>) {
  return { root: rootState, states, hash: stableHash({ root: rootState, states }) };
}

// Real root-record publication, SQLite, directory leases and absence checks.
// Btrfs/quota are modeled; this unprivileged test does not attest physical custody.
async function fixture(protectedOnly = true, outcome: VerificationOutcome = "passed", phase: Phase = "rejected") {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-settlement-recovery-"));
  roots.push(root);
  for (const name of ["workspace", "workspace/final-settlement", "workspace/scope-workspaces", "workspace/scratch", "project", "groups"]) {
    await fs.promises.mkdir(path.join(root, name), { mode: 0o700 });
  }
  await fs.promises.writeFile(path.join(root, "groups/cgroup.procs"), "");
  const names = ["1", "2", "3", "4"].map(n => `obj_${n.repeat(32)}`);
  for (const name of names) await fs.promises.mkdir(path.join(root, "workspace", name), { mode: 0o700 });
  modelRootFileCustody(root);
  // Only project object directories are storage-owned. All journals and
  // scratch keep the root-custody model supplied by the ordinary fixture.
  const originalOpen = vi.mocked(fs.promises.open).getMockImplementation()!;
  vi.mocked(fs.promises.open).mockImplementation(async (...args) => {
    const handle = await originalOpen(...args);
    if (names.includes(path.basename(await fs.promises.realpath(fd(handle))))) {
      const originalStat = vi.mocked(handle.stat).getMockImplementation()!;
      vi.mocked(handle.stat).mockImplementation((async (...args: Parameters<typeof originalStat>) => {
        const stat = await originalStat(...args);
        stat.uid = typeof stat.uid === "bigint" ? 1000n : 1000;
        stat.gid = typeof stat.gid === "bigint" ? 1000n : 1000;
        return stat;
      }) as typeof handle.stat);
    }
    return handle;
  });
  const [qName, wName, pName, fName] = names as [string, string, string, string];
  const physical = new Map<string, BtrfsSubvolumeInspection>();
  for (const [index, name] of [...names, "scratch"].entries()) {
    const readOnly = name !== wName && name !== "scratch";
    physical.set(name, {
      format: "pi-workflow-btrfs-inspection", filesystemUuid: uuid, metadataUuid: uuid,
      subvolumeUuid: `${String(index + 1).repeat(8)}-1111-1111-1111-111111111111`,
      parentUuid: zero, receivedUuid: zero, readOnly, subvolumeId: String(256 + index),
      generation: "1", changeTransaction: "1", creationTransaction: "1", rootItemFlags: readOnly ? "1" : "0",
    });
  }
  const inspection = (name: string) => structuredClone(physical.get(name)!);
  const nameOf = async (handle: fs.promises.FileHandle) => path.basename(await fs.promises.realpath(fd(handle)));
  const baseline = tree({});
  const proposed = protectedOnly ? tree({ "unsafe-link": {
    ...rootState, kind: "symlink", mode: 0o777, targetBase64: Buffer.from("/etc/passwd").toString("base64"),
  } }) : tree({ source: {
    ...rootState, kind: "file", mode: 0o600, bytes: "1", sha256: stableHash("P"), sparse: false,
  } });
  const plan = privateFinalProposalPlan(baseline, proposed);
  const finalState = protectedOnly ? baseline : proposed;
  const helper = {
    inspect: vi.fn(async (handle: fs.promises.FileHandle) => inspection(await nameOf(handle))),
    inspectImmutableTree: vi.fn(async ({ rootPath }: { rootPath: fs.promises.FileHandle }) =>
      await nameOf(rootPath) === qName ? baseline : await nameOf(rootPath) === pName ? proposed : finalState),
    inspectPathIdentity: vi.fn(async () => ({ format: "pi-workflow-btrfs-source", device: "1", inode: "2" })),
    children: vi.fn(async () => ({ hasChildren: false })),
    sealHeld: vi.fn(async (handle: fs.promises.FileHandle) => {
      const name = await nameOf(handle);
      physical.set(name, { ...inspection(name), readOnly: true, rootItemFlags: "1" });
      return inspection(name);
    }),
  };
  const parent = await open(root), directory = await open(path.join(root, "workspace"));
  const projectRoot = await fs.promises.realpath(path.join(root, "project"));
  const project = await open(projectRoot), scratch = await open(path.join(root, "workspace/scratch"));
  const scratchAuthority = {
    ...inspection("scratch"), format: "pi-workflow-private-scratch", mode: "unlimited",
    qgroupId: null, maximumReferencedBytes: null, referencedBytes: null,
  };
  const admitted = { qName, wName, q: inspection(qName), w: inspection(wName),
    scratch: scratchAuthority, quota: { mode: "unlimited", synced: true } };
  const admissionHash = stableHash(admitted);
  const workspace = { parent, directory, scratch, project, projectRoot,
    input: { runId, projectRoot }, admitted, admissionHash, ignored: [], ignorePolicy: null };
  const object = async (objectName: string) => ({
    objectName, handle: await open(path.join(root, "workspace", objectName)), inspection: inspection(objectName),
  });
  const proposal = {
    baseline, final: proposed, plan,
    envelope: { runId, admissionHash, proposal: { objectName: pName, inspection: inspection(pName) }, plan },
  };
  const final = await object(fName);
  const candidate = { final, tree: finalState, receipt: {
    runId, admissionHash, planHash: stableHash(plan), final: { objectName: fName, inspection: final.inspection },
    actualTreeHash: finalState.hash,
  } };
  const verificationAuthority = { checks: [] };
  const verification = { outcome, checks: [], candidateHash: stableHash(candidate.receipt),
    planHash: stableHash(verificationAuthority), finalTreeHash: finalState.hash, finalObjectName: fName };
  const context = { runId, workspace, verificationAuthority, recordSettlement() { throw new Error("Simulated owner loss"); } };
  let grants = 0;
  const groups = await open(path.join(root, "groups"));
  const environment = { helper, common: { groups, async beforeGrant() {
    if (++grants === 2 && phase === "reviewed") throw new Error("Simulated owner loss");
  } } };
  const objects = names.map(objectName => ({ objectName, inspection: inspection(objectName) }));
  const journal = path.join(root, "workspace/final-settlement");
  const storage = {
    settle: async (_final: unknown, work: () => Promise<unknown>) => work(),
    retention: async () => objects,
    async retire() {
      if (phase !== "retired") throw new Error("Simulated owner loss");
      const retired = [];
      for (const original of objects) {
        const target = await object(original.objectName), before = original.inspection;
        const scope = path.join(root, "workspace/scope-workspaces");
        await publishTerminalEvidenceRecord(scope, `retire-${original.objectName}-intent.json`, { objectName: original.objectName, before });
        const after = before.readOnly ? before : await helper.sealHeld(target.handle);
        retired.push({ objectName: original.objectName, inspection: after });
        await publishTerminalEvidenceRecord(scope, `retire-${original.objectName}-complete.json`, retired.at(-1)!);
      }
      return { objectsHash: stableHash(retired), objectCount: retired.length, disposition: "immutable-retained-evidence" };
    },
  };
  const accept = vi.spyOn(PrivateSettlementStore.prototype, "accept");
  const publish = vi.spyOn(BtrfsProposalLiveApplyBackend.prototype, "publish");
  // SIGKILL cannot run finally. Leave the executing row for recovery instead
  // of letting the ordinary error path deliberately abandon it.
  const abandon = phase === "reviewed" ? vi.spyOn(PrivateSettlementStore.prototype, "abandon")
    .mockImplementationOnce(() => { throw new Error("Simulated SIGKILL"); }) : undefined;
  await expect(withPrivateSettlementStore(parent, { projectRoot, filesystemUuid: uuid, metadataUuid: uuid },
    { runId, admissionHash }, store => settlePrivateFinalCandidate(context as never, proposal as never,
      candidate as never, verification as never, storage as never, environment as never, store,
      { outcome: { status: "completed", result: false, terminalKey: stableHash("semantic") } }))).rejects.toThrow();
  abandon?.mockRestore();
  const status = () => {
    const database = new DatabaseSync(path.join(root, "settlements/settlement.sqlite"), { readOnly: true });
    try { return database.prepare("SELECT status, acceptance FROM runs WHERE run_id=?").get(runId); }
    finally { database.close(); }
  };
  expect(status()).toMatchObject({ status: phase === "reviewed" ? "executing" : phase, acceptance: null });
  const dependencies = { helper, groups, scratch: {
    inspect: async () => ({ ...scratchAuthority, readOnly: inspection("scratch").readOnly }),
  }, quota: async () => ({ mode: "unlimited", synced: true }) };
  return { root, workspace, journal, dependencies, helper, accept, publish, status };
}

it.each(["reviewed", "rejected", "retired"] as const)(
  "recovers a protected-only proposal interrupted at %s without accepting or applying it", async phase => {
    const f = await fixture(true, "passed", phase);
    await expect(assessPrivateRunRecovery(f.workspace as never)).resolves.toMatchObject({
      review: { outcome: "failed", refusal: "protected-only-delta-is-not-an-empty-proposal" },
    });
    const { outcome } = await recoverPrivateRun(f.workspace as never, f.dependencies as never);
    expect(outcome).toMatchObject({ status: "waiting", failure: {
      code: "private-proposal-selection-rejected", semanticResult: false,
      verification: { outcome: "passed" },
      settlement: { outcome: "rejected", acceptanceHash: null, retirementHash: expect.any(String) },
      disposition: "captured-not-accepted",
    } });
    expect(outcome).toMatchObject({ failure: { message: expect.stringContaining("selection was refused") } });
    expect(f.status()).toMatchObject({ status: "retired", acceptance: null });
    expect(f.accept).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
    expect(await fs.promises.readdir(path.join(f.root, "project"))).toEqual([]);
    expect((await readPrivateExecutionCompletion(fd(f.workspace.directory), {
      runId, admissionHash: f.workspace.admissionHash,
    })).outcome).toEqual(outcome);
  },
);

it.each([true, false])("keeps verifier failures distinct from selection refusal (protected-only: %s)", async protectedOnly => {
  for (const verification of ["failed", "error"] as const) {
    const f = await fixture(protectedOnly, verification);
    const { outcome } = await recoverPrivateRun(f.workspace as never, f.dependencies as never);
    expect(outcome).toMatchObject({ status: "waiting", failure: {
      code: "private-proposal-verification-failed", verification: { outcome: verification },
    } });
    expect(f.accept).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
    // Each fixture's instrumentation models one owner, never several at once.
    for (const handle of handles.splice(0).reverse()) await handle.close();
    vi.restoreAllMocks();
  }
});

it.each([
  ["missing refusal", true, "passed", (bundle: Bundle) => { delete bundle.review.refusal; }],
  ["unknown refusal", true, "passed", (bundle: Bundle) => { bundle.review.refusal = "unknown"; }],
  ["protected success", true, "passed", (bundle: Bundle) => { bundle.review.outcome = "passed"; bundle.review.refusal = null; }],
  ["protected verifier outcome", true, "error", (bundle: Bundle) => { bundle.review.outcome = "error"; }],
  ["unprotected refusal", false, "failed", (bundle: Bundle) => { bundle.review.refusal = "protected-only-delta-is-not-an-empty-proposal"; }],
  ["unprotected outcome", false, "failed", (bundle: Bundle) => { bundle.review.outcome = "passed"; }],
  ["unknown verifier outcome", false, "failed", (bundle: Bundle) => {
    bundle.verification.outcome = "unknown" as never;
    bundle.review.outcome = "unknown";
    bundle.review.verificationHash = stableHash(bundle.verification);
  }],
] as const)("refuses a self-consistently rehashed bundle with %s", async (_label, protectedOnly, verification, mutate) => {
  const f = await fixture(protectedOnly, verification);
  const { value } = await readPrivateRecoveryBundle<Bundle>(f.journal);
  mutate(value);
  const forged = path.join(f.root, "forged");
  await fs.promises.mkdir(forged, { mode: 0o700 });
  await fs.promises.mkdir(path.join(forged, "final-settlement"), { mode: 0o700 });
  await publishPrivateRecoveryBundle(path.join(forged, "final-settlement"), value);
  await expect(assessPrivateSettlementRecovery({
    ...f.workspace, directory: await open(forged),
  } as never)).rejects.toThrow("changed original authority");
  expect(f.accept).not.toHaveBeenCalled();
  expect(f.publish).not.toHaveBeenCalled();
});
