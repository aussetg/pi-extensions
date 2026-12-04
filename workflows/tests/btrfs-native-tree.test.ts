import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BtrfsNativeHelper, type BtrfsDirectoryPathState, type BtrfsSubvolumeInspection } from "../src/workspaces/btrfs-native.js";
import { privateMeasurementTree } from "../src/runtime/private-measurement-tree.js";
import { stableHash } from "../src/utils/hashes.js";

const directory: BtrfsDirectoryPathState = {
  format: "pi-workflow-btrfs-path-state", kind: "directory", mode: 0o700,
  uid: "1000", gid: "1000", linkCount: "1", statxAttributes: "0", statxAttributeMask: "0",
  xattrVisibility: "caller", xattrs: [], inodeFlags: "0", fsxFlags: "0",
  projectId: "0", extentSizeHint: "0", cowExtentSizeHint: "0",
};
const file = { ...directory, kind: "file", mode: 0o600, bytes: "3", sparse: false, sha256: `sha256:${"a".repeat(64)}` };
const authority = {
  format: "pi-workflow-btrfs-physical-authority" as const, readOnly: true,
  filesystemUuid: "11111111-1111-1111-1111-111111111111", metadataUuid: "11111111-1111-1111-1111-111111111111",
  subvolumeUuid: "22222222-2222-2222-2222-222222222222", parentUuid: "00000000-0000-0000-0000-000000000000",
  receivedUuid: "00000000-0000-0000-0000-000000000000",
};
const { format: _format, ...identity } = authority;
const inspection: BtrfsSubvolumeInspection = {
  format: "pi-workflow-btrfs-inspection", ...identity, subvolumeId: "300", generation: "9",
  changeTransaction: "9", creationTransaction: "8", rootItemFlags: "1",
};

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true }); });

/** A stand-in helper: records argv and stdin, then prints fixed lines. */
async function fakeHelper(lines: unknown[]) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-fake-helper-"));
  roots.push(root);
  const script = path.join(root, "helper");
  const body = lines.map(line => typeof line === "string" ? line : JSON.stringify(line)).join("\n");
  await fs.promises.writeFile(path.join(root, "out"), `${body}\n`);
  await fs.promises.writeFile(script, `#!/bin/sh\nprintf '%s\\n' "$*" > ${root}/argv\ncat > ${root}/stdin\ncat ${root}/out\n`, { mode: 0o700 });
  return { helper: new BtrfsNativeHelper({ helperPath: script }), root };
}
const summary = (entries: number) => ({ ok: true, operation: "tree", root: directory, entries: String(entries), bytes: "3", excluded: "1" });

it("streams one helper process for the whole tree and hands it the exact exclusions", async () => {
  const { helper, root } = await fakeHelper([{ path: "src", state: directory }, { path: "src/a", state: file }, summary(2)]);
  const tree = await helper.inspectImmutableTree({ rootPath: root, expectedRoot: authority, exclude: ["node_modules", "x/y"] });
  expect(Object.keys(tree.states)).toEqual(["src", "src/a"]);
  expect(tree.root).toEqual(directory);
  expect(await fs.promises.readFile(path.join(root, "stdin"), "utf8")).toBe("node_modules\0x/y\0");
  expect((await fs.promises.readFile(path.join(root, "argv"), "utf8")).trim().split(" ").at(-1)).toBe("2");
});

it.each([
  ["a repeated path", [{ path: "a", state: file }, { path: "a", state: file }, summary(2)], "repeated"],
  ["a wrong count", [{ path: "a", state: file }, summary(2)], "summary"],
  ["an entry after the summary", [summary(0), { path: "a", state: file }], "past its final line"],
  ["an absent entry", [{ path: "a", state: { format: "pi-workflow-btrfs-path-state", kind: "absent" } }, summary(1)], "invalid"],
  ["a native refusal", [{ path: "a", state: file }, { ok: false, operation: "tree", errno: 7 }], "errno 7"],
  ["a truncated stream", [{ path: "a", state: file }], "invalid output"],
] as const)("refuses %s", async (_, lines, message) => {
  const { helper, root } = await fakeHelper([...lines]);
  await expect(helper.inspectImmutableTree({ rootPath: root, expectedRoot: authority, exclude: [] })).rejects.toThrow(message);
});

it("refuses unsorted or unrepresentable exclusions before any process starts", async () => {
  const { helper, root } = await fakeHelper([summary(0)]);
  for (const exclude of [["b", "a"], ["a", "a"], ["/a"], ["a/../b"]]) {
    await expect(helper.inspectImmutableTree({ rootPath: root, expectedRoot: authority, exclude })).rejects.toThrow(TypeError);
  }
  expect(fs.existsSync(path.join(root, "argv"))).toBe(false);
});

it("walks each held immutable object once and later only reinspects it", async () => {
  const handle = await fs.promises.open(os.tmpdir(), "r");
  try {
    const helper = {
      inspect: vi.fn(async () => inspection),
      inspectImmutableTree: vi.fn(async () => ({ root: directory, states: { a: file }, bytes: "3", excluded: "0" })),
    } as unknown as BtrfsNativeHelper;
    const held = { objectName: `obj_${"a".repeat(32)}`, handle, inspection };
    const first = await privateMeasurementTree(held, helper, [], null);
    expect(first.hash).toBe(stableHash({ root: directory, states: { a: file } }));
    expect(await privateMeasurementTree(held, helper, [], null)).toBe(first);
    expect(helper.inspectImmutableTree).toHaveBeenCalledTimes(1);
    expect(helper.inspect).toHaveBeenCalledTimes(2);
    await privateMeasurementTree(held, helper, ["other"], null);
    expect(helper.inspectImmutableTree).toHaveBeenCalledTimes(2);
    vi.mocked(helper.inspect).mockResolvedValueOnce({ ...inspection, generation: "10" });
    await expect(privateMeasurementTree(held, helper, [], null)).rejects.toThrow("changed");
  } finally { await handle.close(); }
});
