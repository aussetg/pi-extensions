import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { PrivateSettlementStore, withPrivateSettlementStore, withRecoveredPrivateSettlementStore } from "../src/runtime/private-settlement-store.js";
import { modelRootFileCustody } from "./fixtures/root-file-custody.js";
import { stableHash } from "../src/utils/hashes.js";
import { stableJson } from "../src/utils/stable-json.js";
import { applyPrivateFinalCandidate, privateLiveApplicationText, readPrivateLiveApplication } from "../src/runtime/private-final-settle.js";
import { BtrfsProposalLiveApplyBackend, ProposalLiveApplyConflictError } from "../src/proposals/live-apply-backend.js";
import { proposalPathStateFromBtrfs } from "../src/proposals/inventory.js";
import { BtrfsNativeHelperError, type BtrfsImmutablePathState } from "../src/workspaces/btrfs-native.js";

afterEach(() => vi.restoreAllMocks());
const run = (name: string) => ({ runId: `flow_${stableHash(name).slice(7, 39)}`, admissionHash: stableHash(name) });
async function fixture(work: (root: string, directory: fs.promises.FileHandle) => Promise<void>) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-final-settlement-"));
  await fs.promises.chmod(root, 0o700);
  modelRootFileCustody(root);
  const directory = await fs.promises.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { await work(root, directory); }
  finally { await directory.close(); vi.restoreAllMocks(); await fs.promises.rm(root, { recursive: true, force: true }); }
}

const project = { projectRoot: "/project" };
/** Read-only view of one row; recovery is not an inspector. */
function status(root: string, name: string) {
  const database = new DatabaseSync(path.join(root, "settlements", "settlement.sqlite"), { readOnly: true });
  try {
    const row = database.prepare("SELECT status, acceptance, application FROM runs WHERE run_id=?").get(run(name).runId) as
      { status: string; acceptance: string | null; application: string | null };
    const parse = (value: string | null) => value === null ? null : JSON.parse(value) as Record<string, unknown>;
    return { status: row.status, acceptance: parse(row.acceptance), application: parse(row.application) };
  } finally { database.close(); }
}

it("atomically binds acceptance and rejects reconstructed tokens or duplicate acceptance", async () => {
  await fixture(async (_root, directory) => {
    await withPrivateSettlementStore(directory, project, run("one"), async store => {
      const accepted = store.accept({ finalHash: stableHash("F") });
      expect(() => store.assertAccepted({ ...accepted })).toThrow("live accepted token");
      expect(() => store.accept({})).toThrow("consumed");
      store.application(accepted, { outcome: "applied", hash: stableHash("apply") });
      store.retire({ objectsHash: stableHash("retained") });
    });
    await withPrivateSettlementStore(directory, project, run("two"), async store => {
      store.reject({ reason: "verification-failed" }); store.retire({});
    });
    await expect(withPrivateSettlementStore(directory, project, run("one"), async () => {})).rejects.toThrow("already exists");
  });
});

it("links the next acceptance to the retired predecessor", async () => {
  await fixture(async (_root, directory) => {
    let predecessor: object;
    await withPrivateSettlementStore(directory, project, run("first"), async store => {
      predecessor = store.accept({ finalHash: stableHash("first F") });
      store.application(predecessor, { outcome: "applied" }); store.retire({});
    });
    await withPrivateSettlementStore(directory, project, run("second"), async store => {
      const accepted = store.accept({ finalHash: stableHash("second F") });
      expect(accepted).toMatchObject({ predecessorAcceptanceHash: stableHash(predecessor!) });
      store.application(accepted, { outcome: "applied" }); store.retire({});
    });
  });
});

it("settles distinct projects concurrently and refuses overlapping roots while a live owner holds the lane", async () => {
  await fixture(async (root, directory) => {
    const work = vi.fn();
    await withPrivateSettlementStore(directory, project, run("live"), async () => {
      for (const projectRoot of ["/project", "/project/sub", "/"]) {
        await expect(withPrivateSettlementStore(directory, { projectRoot }, run(`blocked-${projectRoot}`), work))
          .rejects.toThrow(`held by running ${run("live").runId}`);
      }
      for (const projectRoot of ["/other", "/projectile"]) {
        await withPrivateSettlementStore(directory, { projectRoot }, run(`free-${projectRoot}`), async store => {
          store.reject({ outcome: "rejected" }); store.retire({});
        });
      }
    });
    expect(work).not.toHaveBeenCalled();
    expect(status(root, "live").status).toBe("abandoned");
  });
});

it.each([
  ["failure", () => { throw new Error("verification command crashed"); }, "verification command crashed"],
  ["cancellation", () => { throw AbortSignal.abort(new Error("Private owner received SIGTERM")).reason; }, "SIGTERM"],
] as const)("abandons an executing row on %s and lets the next writer start", async (_name, end, message) => {
  await fixture(async (root, directory) => {
    await expect(withPrivateSettlementStore(directory, project, run("ended"), async () => end())).rejects.toThrow(message);
    const ended = status(root, "ended");
    expect(ended).toMatchObject({ status: "abandoned", acceptance: null,
      application: { outcome: "abandoned", reason: "settlement-ended" } });
    expect(String(ended.application!.error)).toContain(message);
    expect((await fs.promises.readdir(path.join(root, "settlements"))).filter(name => name.endsWith(".lane"))).toEqual([]);
    await withPrivateSettlementStore(directory, project, run("next"), async store => {
      const accepted = store.accept({ finalHash: stableHash("next") });
      expect(accepted).toMatchObject({ predecessorAcceptanceHash: null });
      store.application(accepted, { outcome: "applied" }); store.retire({});
    });
  });
});

it("abandons an executing row whose owner died before its finally ran", async () => {
  await fixture(async (root, directory) => {
    // The owner disappears without recording anything: its lease is released
    // by the kernel, its row still says executing and its lane entry remains.
    vi.spyOn(PrivateSettlementStore.prototype, "abandon").mockImplementationOnce(() => { throw new Error("SIGKILL"); });
    await expect(withPrivateSettlementStore(directory, project, run("killed"), async () => {})).rejects.toThrow("lane release");
    expect(status(root, "killed").status).toBe("executing");
    expect(await fs.promises.readdir(path.join(root, "settlements"))).toContain(`${run("killed").runId}.lane`);
    await withPrivateSettlementStore(directory, { projectRoot: "/project/sub" }, run("successor"), async store => {
      store.reject({ outcome: "rejected" }); store.retire({});
    });
    expect(status(root, "killed")).toMatchObject({ status: "abandoned",
      application: { outcome: "abandoned", reason: "owner-lost", releasedBy: run("successor").runId } });
    expect(await fs.promises.readdir(path.join(root, "settlements"))).not.toContain(`${run("killed").runId}.lane`);
  });
});

it.each(["same-root", "nested-root", "ancestor-root"] as const)(
  "an accepted but unapplied run keeps the %s lane after its owner exits", async relation => {
    await fixture(async (root, directory) => {
      await withPrivateSettlementStore(directory, project, run("pending"), async store => {
        store.accept({ finalHash: stableHash("pending F") });
        throw new Error("live application interrupted");
      }).catch(error => expect(String(error)).toContain("interrupted"));
      expect(status(root, "pending").status).toBe("accepted");
      const projectRoot = relation === "same-root" ? "/project" : relation === "nested-root" ? "/project/sub" : "/";
      const work = vi.fn();
      await expect(withPrivateSettlementStore(directory, { projectRoot }, run(`after-${relation}`), work))
        .rejects.toThrow("accepted but not yet applied");
      expect(work).not.toHaveBeenCalled();
      await withPrivateSettlementStore(directory, { projectRoot: "/other" }, run(`other-${relation}`), async store => {
        store.reject({ outcome: "rejected" }); store.retire({});
      });
    });
  },
);

it("recovery leases the lane of its accepted row again", async () => {
  await fixture(async (_root, directory) => {
    const identity = run("resumed");
    const review = { ...identity, finalHash: stableHash("F") };
    await withPrivateSettlementStore(directory, project, identity, async store => { store.accept(review); });
    await withRecoveredPrivateSettlementStore(directory, project, identity, async store => {
      await expect(withRecoveredPrivateSettlementStore(directory, project, identity, async () => {}))
        .rejects.toThrow("live owner");
      await expect(withPrivateSettlementStore(directory, project, run("contender"), async () => {}))
        .rejects.toThrow(`held by running ${identity.runId}`);
      store.application(store.recoverAccepted(review), { outcome: "applied" }); store.retire({});
    });
    await withPrivateSettlementStore(directory, project, run("contender"), async store => {
      store.reject({ outcome: "rejected" }); store.retire({});
    });
  });
});

it("a conflicted settlement is evidence, not a lane", async () => {
  await fixture(async (root, directory) => {
    let conflicted: object;
    await withPrivateSettlementStore(directory, project, run("conflicted"), async store => {
      conflicted = store.accept({ finalHash: stableHash("conflicted F") });
      store.application(conflicted, { outcome: "conflicted" });
      expect(() => store.retire({})).toThrow("reconciliation");
    });
    await withPrivateSettlementStore(directory, project, run("after"), async store => {
      const accepted = store.accept({ finalHash: stableHash("after F") });
      expect(accepted).toMatchObject({ predecessorAcceptanceHash: stableHash(conflicted!) });
      store.application(accepted, { outcome: "applied" }); store.retire({});
    });
    // The later head does not cut the conflicted run off its lineage.
    expect(status(root, "conflicted")).toMatchObject({ status: "conflicted",
      application: { outcome: "conflicted" } });
  });
});

it("keeps accepted predecessor chains separate per project", async () => {
  await fixture(async (_root, directory) => {
    let first: object | undefined;
    for (const [name, projectRoot] of [["one", "/project"], ["other", "/other"], ["two", "/project"]] as const) {
      await withPrivateSettlementStore(directory, { projectRoot }, run(name), async store => {
        const accepted = store.accept({ finalHash: stableHash(name) });
        expect(accepted).toMatchObject({ predecessorAcceptanceHash: name === "two" ? stableHash(first!) : null,
          projectHash: stableHash({ projectRoot }) });
        if (name === "one") first = accepted;
        store.application(accepted, { outcome: "applied" }); store.retire({});
      });
    }
  });
});

it("refuses a journal written before per-project lanes", async () => {
  await fixture(async (root, directory) => {
    await fs.promises.mkdir(path.join(root, "settlements"), { mode: 0o700 });
    const file = path.join(root, "settlements", "settlement.sqlite");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE runs(run_id TEXT PRIMARY KEY, admission_hash TEXT NOT NULL, project_hash TEXT NOT NULL,
      status TEXT NOT NULL, acceptance TEXT, application TEXT, retirement TEXT);
      CREATE UNIQUE INDEX active_lane ON runs((1)) WHERE status != 'retired';`);
    old.close();
    await fs.promises.chmod(file, 0o600);
    const work = vi.fn();
    await expect(withPrivateSettlementStore(directory, project, run("new"), work)).rejects.toThrow("predates per-project");
    expect(work).not.toHaveBeenCalled();
  });
});

it("refuses a non-canonical project root", async () => {
  await fixture(async (_root, directory) => {
    for (const projectRoot of ["project", "/project/", "/project/../other", "/project//sub"]) {
      await expect(withPrivateSettlementStore(directory, { projectRoot }, run(projectRoot), async () => {}))
        .rejects.toThrow("canonical project root");
    }
  });
});

it.each(["settlement_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", `flow_${"a".repeat(32)}.source-snapshot.json`])(
  "does not hide older retained authority %s", async name => {
    await fixture(async (root, directory) => {
      await fs.promises.writeFile(path.join(root, name), "retained unresolved authority");
      const work = vi.fn();
      await expect(withPrivateSettlementStore(directory, { projectRoot: "/project" }, run("new"), work))
        .rejects.toThrow("Older settlement authority");
      expect(work).not.toHaveBeenCalled();
      expect(await fs.promises.readdir(root)).toEqual([name]);
      expect(await fs.promises.readFile(path.join(root, name), "utf8")).toBe("retained unresolved authority");
    });
  },
);

const base = { format: "pi-workflow-btrfs-path-state" as const, mode: 0o600, uid: "1000", gid: "1000", linkCount: "1",
  statxAttributes: "0", statxAttributeMask: "0", xattrVisibility: "caller" as const, xattrs: [],
  inodeFlags: "0", fsxFlags: "0", projectId: "0", extentSizeHint: "0", cowExtentSizeHint: "0" };
const file = (body: string): BtrfsImmutablePathState => ({ ...base, kind: "file", bytes: String(body.length), sha256: stableHash(body), sparse: false });
const absent: BtrfsImmutablePathState = { format: base.format, kind: "absent" };
const uuid = "11111111-1111-1111-1111-111111111111";
const inspection = { format: "pi-workflow-btrfs-inspection", filesystemUuid: uuid, metadataUuid: uuid,
  subvolumeUuid: uuid, parentUuid: "00000000-0000-0000-0000-000000000000",
  receivedUuid: "00000000-0000-0000-0000-000000000000", readOnly: true,
  subvolumeId: "256", generation: "1", changeTransaction: "1", creationTransaction: "1", rootItemFlags: "1" };

it.each([true, false])("treats ENOTDIR as absent only with selected parent conversion: %s", async selectedConversion => {
  await fixture(async (root, directory) => {
    await fs.promises.mkdir(path.join(root, "final-settlement"), { mode: 0o700 });
    const targetDirectory: BtrfsImmutablePathState = { ...base, kind: "directory", mode: 0o755 };
    const live = new Map<string, BtrfsImmutablePathState>([["node", file("Q")]]);
    const publish = vi.spyOn(BtrfsProposalLiveApplyBackend.prototype, "publish").mockImplementation(async (entry, _before, after) => {
      live.set(entry.path, after.kind === "absent" ? absent : entry.path === "node" ? targetDirectory : file("F"));
      return after;
    });
    const helper = { inspectHostPath: async ({ semanticPath }: { semanticPath: string }) => {
      if (semanticPath === "node/child" && live.get("node")?.kind === "file") throw new BtrfsNativeHelperError("host-state", "ENOTDIR", 20);
      return live.get(semanticPath) ?? absent;
    } };
    const applying = applyPrivateFinalCandidate({
      runId: run("one").runId, workspace: { directory, project: directory, projectRoot: root, admissionHash: stableHash("admission") },
    } as never, { plan: { entries: [
      ...(selectedConversion ? [{ path: "node", before: file("Q"), after: targetDirectory, action: "select" }] : []),
      { path: "node/child", before: absent, after: file("F"), action: "select" },
    ] } } as never, { final: { objectName: `obj_${"1".repeat(32)}`, handle: directory, inspection } } as never,
    { helper } as never, stableHash("accepted"));
    if (selectedConversion) {
      expect((await applying).outcome).toBe("applied"); expect(live.get("node/child")).toEqual(file("F"));
    } else {
      await expect(applying).rejects.toThrow("ENOTDIR"); expect(publish).not.toHaveBeenCalled();
    }
  });
});

it("preflights all live paths and preserves a third state without publishing anything", async () => {
  await fixture(async (root, directory) => {
    await fs.promises.mkdir(path.join(root, "final-settlement"), { mode: 0o700 });
    const publish = vi.spyOn(BtrfsProposalLiveApplyBackend.prototype, "publish");
    const result = await applyPrivateFinalCandidate({
      runId: run("one").runId, workspace: { directory, project: directory, projectRoot: root, admissionHash: stableHash("admission") },
    } as never, { plan: { entries: [
      { path: "a", before: file("Q"), after: file("F"), action: "select" },
      { path: "b", before: file("Q"), after: file("F"), action: "select" },
    ] } } as never, { final: { objectName: `obj_${"1".repeat(32)}`, handle: directory, inspection } } as never, {
      helper: { inspectHostPath: async ({ semanticPath }: { semanticPath: string }) => file(semanticPath === "a" ? "Q" : "user edit") },
    } as never, stableHash("accepted"));
    expect(result.outcome).toBe("conflicted");
    expect(publish).not.toHaveBeenCalled();
  });
});

it("refuses an unlisted live descendant before deleting a selected directory", async () => {
  await fixture(async (root, directory) => {
    await fs.promises.mkdir(path.join(root, "final-settlement"), { mode: 0o700 });
    await fs.promises.mkdir(path.join(root, "old"), { mode: 0o700 });
    await fs.promises.writeFile(path.join(root, "old/user-file"), "keep");
    const before: BtrfsImmutablePathState = { ...base, mode: 0o700, kind: "directory" };
    const publish = vi.spyOn(BtrfsProposalLiveApplyBackend.prototype, "publish");
    const result = await applyPrivateFinalCandidate({
      runId: run("one").runId, workspace: { directory, project: directory, projectRoot: root, admissionHash: stableHash("admission") },
    } as never, { plan: { entries: [{ path: "old", before, after: absent, action: "select" }] } } as never,
    { final: { objectName: `obj_${"1".repeat(32)}`, handle: directory, inspection } } as never, {
      helper: { inspectHostPath: async ({ semanticPath }: { semanticPath: string }) => semanticPath === "old" ? before : file("keep") },
    } as never, stableHash("accepted"));
    expect(result.outcome).toBe("conflicted"); expect(publish).not.toHaveBeenCalled();
    expect(await fs.promises.readFile(path.join(root, "old/user-file"), "utf8")).toBe("keep");
  });
});

it("records a displaced conflict even when the selected live target now equals F", async () => {
  await fixture(async (root, directory) => {
    await fs.promises.mkdir(path.join(root, "final-settlement"), { mode: 0o700 });
    let live = file("Q");
    vi.spyOn(BtrfsProposalLiveApplyBackend.prototype, "publish").mockImplementation(async () => {
      live = file("F");
      throw new ProposalLiveApplyConflictError("a", proposalPathStateFromBtrfs(file("editor")), ".pi-live-apply-test.stage");
    });
    const result = await applyPrivateFinalCandidate({
      runId: run("one").runId, workspace: { directory, project: directory, projectRoot: root, admissionHash: stableHash("admission") },
    } as never, { plan: { entries: [{ path: "a", before: file("Q"), after: file("F"), action: "select" }] } } as never,
    { final: { objectName: `obj_${"1".repeat(32)}`, handle: directory, inspection } } as never,
    { helper: { inspectHostPath: async () => live } } as never, stableHash("accepted"));
    expect(result.outcome).toBe("conflicted");
    const evidence = JSON.parse(await fs.promises.readFile(path.join(root, "final-settlement/application.json"), "utf8"));
    expect(evidence.conflicts).toMatchObject([{ path: "a", retainedPath: ".pi-live-apply-test.stage" }]);
  });
});

it("lists what a mid-apply conflict already changed and every displaced original it kept", async () => {
  await fixture(async (root, directory) => {
    await fs.promises.mkdir(path.join(root, "final-settlement"), { mode: 0o700 });
    const live = new Map<string, BtrfsImmutablePathState>([["a", file("Q")], ["b", file("Q")], ["c", file("Q")]]);
    const publish = vi.spyOn(BtrfsProposalLiveApplyBackend.prototype, "publish").mockImplementation(async (entry, _before, after) => {
      // Replacement exchanges F in; the original stays named beside it.
      live.set(entry.path, file("F"));
      live.set(`.pi-live-apply-${entry.entryHash.slice(7, 31)}.stage`, file("Q"));
      live.set("b", file("editor save during application"));
      return after;
    });
    const result = await applyPrivateFinalCandidate({
      runId: run("one").runId, workspace: { directory, project: directory, projectRoot: root, admissionHash: stableHash("admission") },
    } as never, { plan: { entries: ["a", "b", "c"].map(name => ({ path: name, before: file("Q"), after: file("F"), action: "select" })) } } as never,
    { final: { objectName: `obj_${"1".repeat(32)}`, handle: directory, inspection } } as never,
    { helper: { inspectHostPath: async ({ semanticPath }: { semanticPath: string }) => live.get(semanticPath) ?? absent } } as never,
    stableHash("accepted"));
    expect(result.outcome).toBe("conflicted");
    expect(publish).toHaveBeenCalledOnce();
    const stage = [...live.keys()].find(name => name.startsWith(".pi-live-apply-"))!;
    const evidence = JSON.parse(await fs.promises.readFile(path.join(root, "final-settlement/application.json"), "utf8"));
    expect(evidence).toMatchObject({ changed: [{ path: "a", operation: "replace" }], retained: [stage] });
    const paths = await readPrivateLiveApplication(directory);
    // c was never reached: exact-F checking lists it with the conflict.
    expect(paths).toEqual({ changed: ["a"], retained: [stage], conflicts: ["b", "c"], omitted: 0 });
    const text = privateLiveApplicationText(paths);
    expect(text).toContain("Conflicting or left unapplied: b, c.");
    expect(text).toContain("Already changed in the project: a.");
    expect(text).toContain(`Displaced originals kept beside them: ${stage}.`);
    expect(live.get("c")).toEqual(file("Q"));
  });
});

it("bounds the presented path lists and counts what it leaves out", async () => {
  const many = Array.from({ length: 2000 }, (_, index) => `directory/file-${index}`);
  expect(privateLiveApplicationText({ changed: [], retained: [], conflicts: [], omitted: 0 })).toBe(" Nothing was changed in the project.");
  await fixture(async (root, directory) => {
    await fs.promises.mkdir(path.join(root, "final-settlement"), { mode: 0o700 });
    await fs.promises.writeFile(path.join(root, "final-settlement/application.json"), `${stableJson({
      conflicts: [{ path: "conflict" }], changed: many.map(name => ({ path: name, operation: "replace" })), retained: [],
    })}\n`, { mode: 0o600 });
    const paths = (await readPrivateLiveApplication(directory))!;
    expect(paths.conflicts).toEqual(["conflict"]);
    expect(paths.changed.length).toBeGreaterThan(100);
    expect(paths.changed.length + paths.omitted).toBe(many.length);
    expect(Buffer.byteLength(paths.changed.join(", "))).toBeLessThanOrEqual(8192);
  });
});

it("refuses nonempty directory removal before publishing even its listed descendants", async () => {
  await fixture(async (root, directory) => {
    await fs.promises.mkdir(path.join(root, "final-settlement"), { mode: 0o700 });
    await fs.promises.mkdir(path.join(root, "old"), { mode: 0o700 });
    await fs.promises.writeFile(path.join(root, "old/selected"), "keep until reconciliation");
    const before: BtrfsImmutablePathState = { ...base, mode: 0o700, kind: "directory" };
    const publish = vi.spyOn(BtrfsProposalLiveApplyBackend.prototype, "publish");
    const result = await applyPrivateFinalCandidate({
      runId: run("one").runId, workspace: { directory, project: directory, projectRoot: root, admissionHash: stableHash("admission") },
    } as never, { plan: { entries: [
      { path: "old", before, after: absent, action: "select" },
      { path: "old/selected", before: file("Q"), after: absent, action: "select" },
    ] } } as never, { final: { objectName: `obj_${"1".repeat(32)}`, handle: directory, inspection } } as never,
    { helper: { inspectHostPath: async ({ semanticPath }: { semanticPath: string }) => semanticPath === "old" ? before : file("Q") } } as never,
    stableHash("accepted"));
    expect(result.outcome).toBe("conflicted"); expect(publish).not.toHaveBeenCalled();
    expect(await fs.promises.readFile(path.join(root, "old/selected"), "utf8")).toBe("keep until reconciliation");
  });
});
it.each([false, true])("keeps unselected directory children and rechecks a late mode conflict: %s", async conflict => {
  await fixture(async (root, directory) => {
    await fs.promises.mkdir(path.join(root, "final-settlement"), { mode: 0o700 });
    const target = path.join(root, "mode");
    await fs.promises.mkdir(target, { mode: 0o700 });
    await fs.promises.writeFile(path.join(target, "keep"), "unselected");
    // The custody adapter models root ownership for these actual descriptors.
    const before: BtrfsImmutablePathState = { ...base, kind: "directory", uid: "0", gid: "0", mode: 0o700 };
    const after = { ...before, mode: 0o755 };
    let reads = 0;
    const helper = { inspectHostPath: async () => {
      if (reads++ === 2 && conflict) await fs.promises.chmod(target, 0o750);
      return { ...before, mode: (await fs.promises.stat(target)).mode & 0o7777 };
    }, inspectImmutablePath: async () => after };
    const result = await applyPrivateFinalCandidate({
      runId: run("one").runId, workspace: { directory, project: directory, projectRoot: root, admissionHash: stableHash("admission") },
    } as never, { plan: { entries: [{ path: "mode", before, after, action: "select" }] } } as never,
    { final: { objectName: `obj_${"1".repeat(32)}`, handle: directory, inspection } } as never,
    { helper } as never, stableHash("accepted"));
    expect(result.outcome).toBe(conflict ? "conflicted" : "applied");
    expect((await fs.promises.stat(target)).mode & 0o7777).toBe(conflict ? 0o750 : 0o755);
    expect(await fs.promises.readFile(path.join(target, "keep"), "utf8")).toBe("unselected");
  });
});

it.each(["Q", "F"])("applies exact %s states without treating already-applied files as conflicts", async initial => {
  await fixture(async (root, directory) => {
    await fs.promises.mkdir(path.join(root, "final-settlement"), { mode: 0o700 });
    let live = file(initial);
    const final = file("F");
    const publish = vi.spyOn(BtrfsProposalLiveApplyBackend.prototype, "publish").mockImplementation(async (_entry, _before, after) => {
      live = final; return after;
    });
    const result = await applyPrivateFinalCandidate({
      runId: run("one").runId, workspace: { directory, project: directory, projectRoot: root, admissionHash: stableHash("admission") },
    } as never, { plan: { entries: [{ path: "a", before: file("Q"), after: final, action: "select" }] } } as never,
    { final: { objectName: `obj_${"1".repeat(32)}`, handle: directory, inspection } } as never,
    { helper: { inspectHostPath: async () => live } } as never, stableHash("accepted"));
    expect(result.outcome).toBe("applied");
    // Even F requires the backend to validate any displaced/staged witness.
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

it("reopens the original pending acceptance without accepting it again", async () => {
  await fixture(async (_root, directory) => {
    const identity = run("recover");
    const review = { ...identity, finalHash: stableHash("F"), recoveryHash: stableHash("bundle") };
    let original: object;
    await withPrivateSettlementStore(directory, project, identity, async store => { original = store.accept(review); });
    await withRecoveredPrivateSettlementStore(directory, project, identity, async store => {
      expect(store.snapshot().status).toBe("accepted");
      expect(() => store.recoverAccepted({ ...review, finalHash: stableHash("other") })).toThrow("changed");
      const accepted = store.recoverAccepted(review);
      expect(accepted).toEqual(original!);
      expect(() => store.assertAccepted({ ...accepted })).toThrow("live accepted token");
      store.application(accepted, { outcome: "applied", evidenceHash: stableHash("application") });
      store.retire({ objectsHash: stableHash("retained") });
    });
    await expect(withRecoveredPrivateSettlementStore(directory, project, {
      ...identity, admissionHash: stableHash("substitute"),
    }, async () => {})).rejects.toThrow("authority");
  });
});

it("recovers an older retired acceptance through its retained successor chain", async () => {
  await fixture(async (_root, directory) => {
    for (const name of ["history-one", "history-two"]) {
      const identity = run(name);
      await withPrivateSettlementStore(directory, project, identity, async store => {
        const accepted = store.accept({ ...identity, finalHash: stableHash(name) });
        store.application(accepted, { outcome: "applied" }); store.retire({ objectsHash: stableHash(name) });
      });
    }
    await withRecoveredPrivateSettlementStore(directory, project, run("history-one"), async store => {
      expect(store.snapshot().status).toBe("retired");
      expect(() => store.recoverAccepted({})).toThrow("pending acceptance");
    });
    await expect(withRecoveredPrivateSettlementStore(directory, { projectRoot: "/changed" }, run("history-one"), async () => {}))
      .rejects.toThrow("authority");
  });
});

it("committed application is acknowledged without touching subsequent editor changes", async () => {
  await fixture(async (root, directory) => {
    await fs.promises.mkdir(path.join(root, "final-settlement"), { mode: 0o700 });
    const state = { runId: run("one").runId, workspace: {
      directory, project: directory, projectRoot: root, admissionHash: stableHash("admission"),
    } };
    const candidate = { final: { objectName: `obj_${"1".repeat(32)}`, handle: directory, inspection } };
    const proposal = { plan: { entries: [{ path: "a", before: file("Q"), after: file("F"), action: "select" }] } };
    const publish = vi.spyOn(BtrfsProposalLiveApplyBackend.prototype, "publish").mockResolvedValue(proposalPathStateFromBtrfs(file("F")));
    const helper = { inspectHostPath: vi.fn().mockResolvedValue(file("Q")) };
    const acceptance = stableHash("accepted");
    const first = await applyPrivateFinalCandidate(state as never, proposal as never, candidate as never, { helper } as never, acceptance);
    const reads = helper.inspectHostPath.mock.calls.length;
    helper.inspectHostPath.mockResolvedValue(file("editor after application"));
    const second = await applyPrivateFinalCandidate(state as never, proposal as never, candidate as never, { helper } as never, acceptance);
    expect(second).toEqual(first); expect(publish).toHaveBeenCalledTimes(1);
    expect(helper.inspectHostPath).toHaveBeenCalledTimes(reads);
  });
});

it.each(["Q", "editor save"])("retains the displaced original after a clean replacement: %s", async displaced => {
  await fixture(async (root, directory) => {
    await fs.promises.mkdir(path.join(root, "final-settlement"), { mode: 0o700 });
    const live = new Map<string, BtrfsImmutablePathState>([["a", file("Q")]]);
    let stage = "";
    vi.spyOn(BtrfsProposalLiveApplyBackend.prototype, "publish").mockImplementation(async (entry, _before, after) => {
      // The exchange leaves the displaced original named beside the target.
      stage = `.pi-live-apply-${entry.entryHash.slice(7, 31)}.stage`;
      await fs.promises.writeFile(path.join(root, stage), displaced);
      live.set(entry.path, file("F"));
      live.set(stage, file(displaced));
      return after;
    });
    const result = await applyPrivateFinalCandidate({
      runId: run("one").runId, workspace: { directory, project: directory, projectRoot: root, admissionHash: stableHash("admission") },
    } as never, { plan: { entries: [{ path: "a", before: file("Q"), after: file("F"), action: "select" }] } } as never,
    { final: { objectName: `obj_${"1".repeat(32)}`, handle: directory, inspection } } as never,
    { helper: { inspectHostPath: async ({ semanticPath }: { semanticPath: string }) =>
      fs.existsSync(path.join(root, semanticPath)) || semanticPath === "a" ? live.get(semanticPath) ?? absent : absent } } as never,
    stableHash("accepted"));
    expect(result.outcome).toBe("applied");
    const evidence = JSON.parse(await fs.promises.readFile(path.join(root, "final-settlement/application.json"), "utf8"));
    expect(await fs.promises.readFile(path.join(root, stage), "utf8")).toBe(displaced);
    expect(evidence).toMatchObject({ retained: [stage] });
    expect(evidence).not.toHaveProperty("discarded");
  });
});
