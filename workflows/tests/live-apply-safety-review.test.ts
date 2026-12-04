import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { BtrfsNativeHelper } from "../src/workspaces/btrfs-native.js";
import { BtrfsProposalLiveApplyBackend, ProposalLiveApplyConflictError } from "../src/proposals/live-apply-backend.js";
import { proposalPathStateFromBtrfs } from "../src/proposals/inventory.js";
import { stableHash } from "../src/utils/hashes.js";
import type { ProposalPublicationManifestEntry } from "../src/proposals/settlement-types.js";
import { applyPrivateFinalCandidate } from "../src/runtime/private-final-settle.js";
import { modelRootFileCustody } from "./fixtures/root-file-custody.js";

const signal = new AbortController().signal;
const authority = { format: "pi-workflow-btrfs-physical-authority" as const, filesystemUuid: "11111111-1111-1111-1111-111111111111",
  metadataUuid: "11111111-1111-1111-1111-111111111111", subvolumeUuid: "11111111-1111-1111-1111-111111111111",
  parentUuid: "00000000-0000-0000-0000-000000000000", receivedUuid: "00000000-0000-0000-0000-000000000000",
  readOnly: true };
let tools: string, native: BtrfsNativeHelper;
beforeAll(async () => {
  expect(process.geteuid?.()).not.toBe(0);
  tools = await fs.promises.mkdtemp(path.join(os.tmpdir(), "live-apply-native-"));
  const binary = path.join(tools, "helper");
  const compile = spawnSync("gcc", ["-std=gnu11", "-O1", "native/workflow-btrfs-helper.c", "-o", binary, "-lcrypto"],
    { encoding: "utf8", timeout: 60_000 });
  expect(compile.status, compile.stderr).toBe(0);
  native = new BtrfsNativeHelper({ helperPath: binary });
}, 65_000);
afterAll(async () => { if (tools) await fs.promises.rm(tools, { recursive: true, force: true }); });

async function fixture(work: (f: Awaited<ReturnType<typeof prepare>>) => Promise<void>) {
  const f = await prepare();
  try { await work(f); }
  finally { vi.restoreAllMocks(); await fs.promises.rm(f.root, { recursive: true, force: true }); }
}
async function prepare() {
  // Vitest's ordinary TMPDIR is tmpfs in the guest. These actual host-state
  // ioctls need the lab source's Btrfs filesystem, not a synthetic stat adapter.
  const root = await fs.promises.mkdtemp(path.join(process.cwd(), ".live-apply-safety-"));
  const live = path.join(root, "live"), final = path.join(root, "final");
  await fs.promises.mkdir(live); await fs.promises.mkdir(final);
  await fs.promises.writeFile(path.join(live, "file"), "Q", { mode: 0o600 });
  await fs.promises.writeFile(path.join(final, "file"), "F", { mode: 0o600 });
  // Only immutable-F validation is substituted. Host inspection, no-follow
  // traversal, renameat2 and synchronization execute the actual C helper.
  const helper = {
    inspectHostPath: native.inspectHostPath.bind(native),
    inspectImmutablePath: (options: Parameters<typeof native.inspectImmutablePath>[0]) =>
      native.inspectHostPath({ rootPath: options.rootPath, semanticPath: options.semanticPath, signal: options.signal }),
    renameWithinHost: native.renameWithinHost.bind(native),
  };
  const backend = new BtrfsProposalLiveApplyBackend({ projectRoot: live, finalRoot: final, finalAuthority: authority, helper: helper as never });
  // F states come from the immutable final tree, as the private plan supplies them.
  const inspectFinal = async (semanticPath: string) =>
    proposalPathStateFromBtrfs(await helper.inspectImmutablePath({ rootPath: final, semanticPath, signal } as never));
  const before = await backend.inspectLive("file", signal), after = await inspectFinal("file");
  const entry = { path: "file", operation: "replace", entryHash: stableHash("file") } as ProposalPublicationManifestEntry;
  const stage = `.pi-live-apply-${entry.entryHash.slice(7, 31)}.stage`;
  const retired = stage.replace(/stage$/u, "retired");
  return { root, live, final, helper, backend, inspectFinal, before, after, entry, stage, retired };
}

it("preserves two editor saves at the exchange and displaced-inspection barriers, including retry", async () => {
  await fixture(async f => {
    let exchanges = 0;
    const rename = f.helper.renameWithinHost;
    f.helper.renameWithinHost = async options => {
      if (options.mode === "exchange") { exchanges++; await fs.promises.writeFile(path.join(f.live, "file"), "U1"); }
      await rename(options);
    };
    const inspect = f.helper.inspectHostPath;
    f.helper.inspectHostPath = async options => {
      const observed = await inspect(options);
      if (options.semanticPath === f.stage && observed.kind === "file" && observed.bytes === "2") {
        await fs.promises.writeFile(path.join(f.live, "file"), "U2");
      }
      return observed;
    };
    await expect(f.backend.publish(f.entry, f.before, f.after, signal)).rejects.toMatchObject({
      name: "ProposalLiveApplyConflictError", retainedPath: f.stage,
    });
    expect(await fs.promises.readFile(path.join(f.live, "file"), "utf8")).toBe("U2");
    expect(await fs.promises.readFile(path.join(f.live, f.stage), "utf8")).toBe("U1");
    await expect(f.backend.publish(f.entry, f.before, f.after, signal)).rejects.toBeInstanceOf(ProposalLiveApplyConflictError);
    expect(exchanges).toBe(1);
    expect(await fs.promises.readFile(path.join(f.live, "file"), "utf8")).toBe("U2");
  });
});

it.each(["replace", "delete"] as const)("retains an inode writable through an editor fd after %s", async operation => {
  await fixture(async f => {
    const editor = await fs.promises.open(path.join(f.live, "file"), "r+");
    try {
      const after = operation === "delete" ? proposalPathStateFromBtrfs({ format: "pi-workflow-btrfs-path-state", kind: "absent" }) : f.after;
      const result = await f.backend.publish({ ...f.entry, operation }, f.before, after, signal);
      expect(result).toEqual(after);
      await editor.write(Buffer.from("editor-after-retirement"), 0, 23, 0);
      await editor.sync();
      const retained = operation === "delete" ? f.retired : f.stage;
      expect(await fs.promises.readFile(path.join(f.live, retained), "utf8")).toBe("editor-after-retirement");
      await expect(f.backend.publish({ ...f.entry, operation }, f.before, after, signal)).rejects.toMatchObject({ retainedPath: retained });
    } finally { await editor.close(); }
  });
});

it.each(["replace", "delete"] as const)("retains late editor writes after a complete private %s and its replay", async operation => {
  await fixture(async f => {
    const before = await f.helper.inspectHostPath({ rootPath: f.live, semanticPath: "file", signal });
    const after = operation === "delete" ? { format: "pi-workflow-btrfs-path-state" as const, kind: "absent" as const }
      : await f.helper.inspectImmutablePath({ rootPath: f.final, expectedRoot: authority, semanticPath: "file", signal });
    await fs.promises.mkdir(path.join(f.root, "final-settlement"), { mode: 0o700 });
    const directory = await fs.promises.open(f.root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const project = await fs.promises.open(f.live, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const final = await fs.promises.open(f.final, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const editor = await fs.promises.open(path.join(f.live, "file"), "r+");
    try {
      // Model only root-owned evidence metadata. Publication and path inspection
      // still use the real native helper, including exchange and retirement.
      modelRootFileCustody(f.root);
      const acceptanceHash = stableHash("accepted");
      const context = { runId: `flow_${"1".repeat(32)}`,
        workspace: { directory, project, projectRoot: f.live, admissionHash: stableHash("admitted") } };
      const proposal = { plan: { entries: [{ path: "file", before, after, action: "select" }] } };
      const candidate = { final: { objectName: `obj_${"1".repeat(32)}`, handle: final,
        inspection: { ...authority, format: "pi-workflow-btrfs-inspection", subvolumeId: "256",
          generation: "1", changeTransaction: "1", creationTransaction: "1", rootItemFlags: "1" } } };
      const apply = () => applyPrivateFinalCandidate(context, proposal as never, candidate as never,
        { helper: f.helper } as never, acceptanceHash);
      const applied = await apply();
      expect(applied.outcome).toBe("applied");
      const tag = stableHash({ acceptanceHash, name: "file", operation }).slice(7, 31);
      const sibling = `.pi-live-apply-${tag}.${operation === "delete" ? "retired" : "stage"}`;
      const record = JSON.parse(await fs.promises.readFile(path.join(f.root, "final-settlement/application.json"), "utf8"));
      expect(record.retained).toEqual([sibling]);
      expect(record).not.toHaveProperty("discarded");
      expect(await fs.promises.readFile(path.join(f.live, sibling), "utf8")).toBe("Q");

      // This fd predates publication. A baseline hash checked during cleanup
      // cannot predict this later save, and a snapshot of Q cannot preserve it.
      const save = Buffer.from("editor-after-application");
      await editor.write(save, 0, save.length, 0);
      await editor.sync();
      expect((await editor.stat()).nlink).toBe(1);
      expect(await fs.promises.readFile(path.join(f.live, sibling), "utf8")).toBe(save.toString());
      expect(await apply()).toEqual(applied);
      expect(await fs.promises.readFile(path.join(f.live, sibling), "utf8")).toBe(save.toString());
      if (operation === "delete") expect(fs.existsSync(path.join(f.live, "file"))).toBe(false);
      else expect(await fs.promises.readFile(path.join(f.live, "file"), "utf8")).toBe("F");
    } finally {
      for (const handle of [editor, final, project, directory]) await handle.close();
    }
  });
});

it("never deletes a foreign stage when its exclusive open fails", async () => {
  await fixture(async f => {
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, "open").mockImplementation(async (name, flags, mode) => {
      if (String(name).endsWith(`/${f.stage}`) && typeof flags === "number" && (flags & fs.constants.O_EXCL)) {
        await fs.promises.writeFile(path.join(f.live, f.stage), "foreign-stage", { mode: 0o600 });
      }
      return open(name, flags, mode);
    });
    await expect(f.backend.publish(f.entry, f.before, f.after, signal)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.promises.readFile(path.join(f.live, f.stage), "utf8")).toBe("foreign-stage");
    expect(await fs.promises.readFile(path.join(f.live, "file"), "utf8")).toBe("Q");
  });
});

it("preserves a recreated deletion target and its displaced predecessor", async () => {
  await fixture(async f => {
    const absent = proposalPathStateFromBtrfs({ format: "pi-workflow-btrfs-path-state", kind: "absent" });
    await f.backend.publish({ ...f.entry, operation: "delete" }, f.before, absent, signal);
    await fs.promises.writeFile(path.join(f.live, "file"), "recreated");
    await expect(f.backend.publish({ ...f.entry, operation: "delete" }, f.before, absent, signal)).rejects.toMatchObject({ retainedPath: f.retired });
    expect(await fs.promises.readFile(path.join(f.live, "file"), "utf8")).toBe("recreated");
    expect(await fs.promises.readFile(path.join(f.live, f.retired), "utf8")).toBe("Q");
  });
});

it("preserves a creation race and its stage without an automatic unlink", async () => {
  await fixture(async f => {
    await fs.promises.unlink(path.join(f.live, "file"));
    const before = await f.backend.inspectLive("file", signal);
    const rename = f.helper.renameWithinHost;
    f.helper.renameWithinHost = async options => {
      await fs.promises.writeFile(path.join(f.live, "file"), "editor creation");
      await rename(options);
    };
    const result = await f.backend.publish({ ...f.entry, operation: "create" }, before, f.after, signal);
    expect(result.stateHash).not.toBe(f.after.stateHash);
    expect(await fs.promises.readFile(path.join(f.live, "file"), "utf8")).toBe("editor creation");
    expect(await fs.promises.readFile(path.join(f.live, f.stage), "utf8")).toBe("F");
  });
});

it("leaves a partially written stage on cancellation instead of unlinking its name", async () => {
  await fixture(async f => {
    const controller = new AbortController();
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, "open").mockImplementation(async (name, flags, mode) => {
      const handle = await open(name, flags, mode);
      if (String(name).endsWith(`/${f.stage}`) && typeof flags === "number" && (flags & fs.constants.O_EXCL)) {
        controller.abort(new Error("copy interrupted"));
      }
      return handle;
    });
    await expect(f.backend.publish(f.entry, f.before, f.after, controller.signal)).rejects.toThrow("copy interrupted");
    expect((await fs.promises.stat(path.join(f.live, f.stage))).isFile()).toBe(true);
    expect(await fs.promises.readFile(path.join(f.live, "file"), "utf8")).toBe("Q");
  });
});

it("resumes a prepared stage or an interrupted exchange without deleting either inode", async () => {
  await fixture(async f => {
    await fs.promises.copyFile(path.join(f.final, "file"), path.join(f.live, f.stage));
    expect(await f.backend.publish(f.entry, f.before, f.after, signal)).toEqual(f.after);
    expect(await f.backend.publish(f.entry, f.before, f.after, signal)).toEqual(f.after);
    expect(await fs.promises.readFile(path.join(f.live, f.stage), "utf8")).toBe("Q");
  });
});

it("changes directory mode in place without displacing unselected children", async () => {
  await fixture(async f => {
    for (const base of [f.live, f.final]) await fs.promises.mkdir(path.join(base, "d"), { mode: base === f.live ? 0o700 : 0o755 });
    await fs.promises.writeFile(path.join(f.live, "d/keep"), "unselected");
    const inode = (await fs.promises.stat(path.join(f.live, "d"))).ino;
    const before = await f.backend.inspectLive("d", signal), after = await f.inspectFinal("d");
    expect(await f.backend.publish({ ...f.entry, path: "d" }, before, after, signal)).toEqual(after);
    expect((await fs.promises.stat(path.join(f.live, "d"))).ino).toBe(inode);
    expect(await fs.promises.readFile(path.join(f.live, "d/keep"), "utf8")).toBe("unselected");
    expect(await fs.promises.readdir(f.live)).toEqual(["d", "file"]);
  });
});

it("retains empty directory deletion and refuses nonempty deletion or whole-directory replacement", async () => {
  await fixture(async f => {
    await fs.promises.mkdir(path.join(f.live, "empty"), { mode: 0o700 });
    const before = await f.backend.inspectLive("empty", signal);
    const absent = proposalPathStateFromBtrfs({ format: "pi-workflow-btrfs-path-state", kind: "absent" });
    const deletion = { ...f.entry, path: "empty", operation: "delete" as const };
    expect(await f.backend.publish(deletion, before, absent, signal)).toEqual(absent);
    expect(await f.backend.publish(deletion, before, absent, signal)).toEqual(absent);
    await fs.promises.writeFile(path.join(f.live, f.retired, "added-later"), "keep");
    await expect(f.backend.publish(deletion, before, absent, signal)).rejects.toMatchObject({ retainedPath: f.retired });
    await fs.promises.mkdir(path.join(f.live, "other"));
    await fs.promises.writeFile(path.join(f.live, "other/keep"), "keep");
    const other = await f.backend.inspectLive("other", signal);
    await expect(f.backend.publish({ ...deletion, path: "other", entryHash: stableHash("other") }, other, absent, signal)).rejects.toBeInstanceOf(ProposalLiveApplyConflictError);
    await expect(f.backend.publish({ ...f.entry, path: "other", entryHash: stableHash("other-replace") }, other, f.after, signal))
      .rejects.toThrow("separate removal");
    expect(await fs.promises.readFile(path.join(f.live, "other/keep"), "utf8")).toBe("keep");
  });
});
