import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { modelRootFileCustody } from "./fixtures/root-file-custody.js";
import { assessPrivateRunRecovery, recoverPrivateRun } from "../src/runtime/private-terminal-recovery.js";
import { readPrivateExecutionCompletion } from "../src/runtime/private-execution-completion.js";
import { publishTerminalEvidenceRecord } from "../src/runtime/terminal-evidence-files.js";
import { stableHash } from "../src/utils/hashes.js";
import type { PrivateRecoveryWorkspace } from "../src/runtime/private-workspace.js";

// Unprivileged model of the root run-ID owner concluding an interrupted run:
// real records, held directories and absence scan; Btrfs and quota are fakes.
afterEach(() => vi.restoreAllMocks());
const runId = `flow_${"c".repeat(32)}`;
const uuid = "22222222-2222-2222-2222-222222222222";
const zero = "00000000-0000-0000-0000-000000000000";
const scratch = { format: "pi-workflow-private-scratch" as const, subvolumeId: "300", subvolumeUuid: uuid,
  mode: "qgroup" as const,
  qgroupId: "1/300", maximumReferencedBytes: "1024", referencedBytes: "0", readOnly: false };
const inspection = (readOnly: boolean) => ({ format: "pi-workflow-btrfs-inspection", filesystemUuid: uuid, metadataUuid: uuid,
  subvolumeUuid: uuid, parentUuid: zero, receivedUuid: zero, readOnly, subvolumeId: "300",
  generation: "1", changeTransaction: "1", creationTransaction: "1", rootItemFlags: readOnly ? "1" : "0" });

async function fixture(work: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>, mode = "qgroup") {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-reconciliation-"));
  try { await work(await setup(root, mode)); }
  finally {
    for (const handle of handles.splice(0)) await handle.close();
    vi.restoreAllMocks();
    await fs.promises.rm(root, { recursive: true, force: true });
  }
}
const handles: fs.promises.FileHandle[] = [];
async function setup(root: string, mode: string) {
  for (const name of ["intake", "intake/workspace", "intake/workspace/scratch", "groups"]) {
    await fs.promises.mkdir(path.join(root, name), { mode: 0o700 });
  }
  await fs.promises.writeFile(path.join(root, "groups/cgroup.procs"), "");
  modelRootFileCustody(root);
  const open = async (name: string) => {
    const handle = await fs.promises.open(path.join(root, name), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    handles.push(handle);
    return handle;
  };
  let sealed = false;
  const helper = {
    inspect: vi.fn(async () => inspection(sealed)),
    sealHeld: vi.fn(async () => { sealed = true; return inspection(true); }),
    children: vi.fn(async () => ({ hasChildren: false })),
  };
  const scratchObservation = mode === "qgroup" ? scratch : {
    ...scratch, mode: "unlimited", qgroupId: null, maximumReferencedBytes: null, referencedBytes: null,
  };
  const storage = { inspect: vi.fn(async () => ({ ...scratchObservation, readOnly: sealed })) };
  const admitted = { scratch: scratchObservation, q: { filesystemUuid: uuid, metadataUuid: uuid } };
  const workspace = {
    parent: await open("."), intake: await open("intake"), directory: await open("intake/workspace"),
    input: { runId }, ignored: [], ignorePolicy: null, admissionHash: stableHash(admitted), admitted,
  } as unknown as PrivateRecoveryWorkspace;
  const dependencies = { helper, groups: await open("groups"), scratch: storage, quota: vi.fn() } as never;
  const request = () => publishTerminalEvidenceRecord(path.join(root, "intake"), "reconcile.json", {
    format: "pi-workflow-private-reconcile-request", productionAdmission: false, runId, requestedAt: "2026-01-01T00:00:00.000Z",
  });
  return { root, helper, workspace, dependencies, request };
}

it.each(["qgroup", "unlimited"])("reconciles an interrupted %s run and seals its scratch only on request", async mode => {
  await fixture(async f => {
    await expect(assessPrivateRunRecovery(f.workspace)).rejects.toThrow(`/flow reconcile ${runId}`);
    await expect(recoverPrivateRun(f.workspace, f.dependencies)).rejects.toThrow("reconciliation required");
    expect(f.helper.sealHeld).not.toHaveBeenCalled();
    await f.request();
    expect(await assessPrivateRunRecovery(f.workspace)).toBeUndefined();
    const { outcome } = await recoverPrivateRun(f.workspace, f.dependencies);
    expect(outcome).toMatchObject({ status: "failed", failure: { code: "interrupted-private-execution", retryable: false } });
    expect(f.helper.sealHeld).toHaveBeenCalledOnce();
    const saved = await readPrivateExecutionCompletion(path.join(f.root, "intake/workspace"),
      { runId, admissionHash: f.workspace.admissionHash });
    expect(saved).toMatchObject({ completion: { status: "failed" }, outcome });
    expect(fs.existsSync(path.join(f.root, "intake/workspace/scratch-retirement-complete.json"))).toBe(true);
  }, mode);
});

it("never concludes a run whose settlement bundle committed as interrupted", async () => {
  await fixture(async f => {
    await f.request();
    const journal = path.join(f.root, "intake/workspace/final-settlement");
    await fs.promises.mkdir(journal, { mode: 0o700 });
    await publishTerminalEvidenceRecord(journal, "recovery-complete.json", {
      format: "pi-workflow-private-recovery-complete", bytes: 1, fileHash: stableHash("missing"), bundleHash: stableHash("missing"),
    });
    await expect(recoverPrivateRun(f.workspace, f.dependencies)).rejects.toThrow();
    expect(f.helper.sealHeld).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(f.root, "intake/workspace/execution-complete.json"))).toBe(false);
  });
});

it("refuses to conclude while an issued group remains", async () => {
  await fixture(async f => {
    await f.request();
    await fs.promises.mkdir(path.join(f.root, "groups/flow-lane"));
    await expect(recoverPrivateRun(f.workspace, f.dependencies)).rejects.toThrow("issued process groups");
    expect(f.helper.sealHeld).not.toHaveBeenCalled();
  });
});

it("reports a group that will not drain once, names its tasks, and keeps draining", async () => {
  const { drainPrivateGroup, onPrivateWedge, PRIVATE_WEDGE_AFTER_MS } = await import("../src/runtime/private-native-process.js");
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "private-wedge-"));
  const group = await fs.promises.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    await fs.promises.writeFile(path.join(root, "cgroup.events"), "populated 1\n");
    await fs.promises.writeFile(path.join(root, "cgroup.kill"), "");
    await fs.promises.writeFile(path.join(root, "cgroup.procs"), `${process.pid}\n`);
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const seen: unknown[] = [];
    onPrivateWedge(async wedge => {
      seen.push(wedge);
      // The stuck task finally exits: the drain, not the report, ends the wait.
      await fs.promises.writeFile(path.join(root, "cgroup.events"), "populated 0\n");
    });
    const draining = drainPrivateGroup(group);
    await vi.waitFor(async () => expect(await fs.promises.readFile(path.join(root, "cgroup.kill"), "utf8")).toBe("1"));
    expect(seen).toEqual([]);
    now += PRIVATE_WEDGE_AFTER_MS;
    await draining;
    expect(seen).toEqual([{ format: "pi-workflow-private-wedge", observedAt: expect.any(String), group: root,
      tasks: [{ pid: process.pid, state: expect.stringMatching(/^[RS]$/u), wchan: expect.any(String) }] }]);
  } finally {
    onPrivateWedge(undefined);
    await group.close();
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});
