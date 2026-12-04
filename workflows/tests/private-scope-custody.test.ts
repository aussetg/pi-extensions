import { expect, it } from "vitest";
import { PrivateScopeCustody } from "../src/runtime/private-scope-custody.js";
import { stableHash } from "../src/utils/hashes.js";

const id = (s: string) => `scope_${stableHash(s).slice(7, 39)}`;
const key = stableHash("terminal");
function fixture() {
  let sequence = 0;
  const records: Readonly<Record<string, unknown>>[] = [];
  const snapshots: Array<{ source: string; role: string; readOnly: boolean }> = [];
  const root = { objectName: "root", files: new Map([["base", "original"]]) };
  const owner = new PrivateScopeCustody(id("root"), root, {
    async snapshot(source, input) {
      snapshots.push({ source: source.objectName, role: input.role, readOnly: input.readOnly });
      return { objectName: `tree-${++sequence}`, files: new Map(source.files) };
    },
    async record(event) { records.push(event); },
  });
  const end = (scope: string, fork: string, outcome: "success" | "failure" | "cancelled" = "success") =>
    owner.completeLane(id(scope), { operationId: id(fork), outcome, terminalKey: key });
  return { owner, root, snapshots, records, end };
}

it("holds simultaneous independent writers and resumes the identical unchanged parent", async () => {
  const { owner, root, snapshots, records, end } = fixture();
  await owner.fork(id("root"), id("fork"), [id("left"), id("right")]);
  expect(() => owner.acquire(id("root"), id("forbidden"))).toThrow("dormant");
  const left = owner.acquire(id("left"), id("left-agent"));
  const right = owner.acquire(id("right"), id("right-agent"));
  expect(left.tree).not.toBe(right.tree);
  left.tree.files.set("base", "left edit");
  left.tree.files.set("unpublished.log", "forgotten auxiliary evidence");
  right.tree.files.set("base", "right edit");
  expect(() => owner.acquire(id("left"), id("second-left"))).toThrow("busy");
  const captured = await owner.capture(left, async () => {});
  expect(() => owner.evidence(right, captured.objectName)).toThrow("causally visible");
  await owner.capture(right, async () => {});
  await Promise.all([end("left", "fork"), end("right", "fork", "failure")]);
  const terminals = await owner.join(id("root"), id("fork"));
  expect(terminals.map(t => t.outcome)).toEqual(["success", "failure"]);
  const receiver = owner.acquire(id("root"), id("receiver"));
  expect(receiver.tree).toBe(root);
  expect(root.files.get("base")).toBe("original");
  expect(root.files.has("unpublished.log")).toBe(false);
  expect(owner.evidence(receiver, captured.objectName).files.get("unpublished.log")).toBe("forgotten auxiliary evidence");
  expect(owner.joinedEvidence(receiver)).toEqual(terminals);
  expect(snapshots.map(s => s.readOnly)).toEqual([true, false, false, true, true, true, true]);
  expect(records.at(-1)).toMatchObject({ unchangedParent: "root", disposition: "evidence-only-no-merge" });
  await owner.capture(receiver, async () => {});
  await owner.close();
});

it("nested forks inherit ancestors but cannot see an unjoined sibling or its descendants", async () => {
  const { owner, end } = fixture();
  const ancestor = owner.acquire(id("root"), id("ancestor"));
  const prior = await owner.capture(ancestor, async () => {});
  await owner.fork(id("root"), id("outer"), [id("a"), id("b")]);
  await owner.fork(id("a"), id("inner"), [id("a1")]);
  const a1 = owner.acquire(id("a1"), id("a1-agent"));
  const b = owner.acquire(id("b"), id("b-agent"));
  expect(owner.evidence(a1, prior.objectName)).toBe(prior);
  const deep = await owner.capture(a1, async () => {});
  await end("a1", "inner");
  await owner.join(id("a"), id("inner"));
  expect(() => owner.evidence(b, deep.objectName)).toThrow("causally visible");
  await owner.capture(b, async () => {});
  await Promise.all([end("a", "outer"), end("b", "outer", "cancelled")]);
  await owner.join(id("root"), id("outer"));
  const final = owner.acquire(id("root"), id("final"));
  expect(owner.evidence(final, deep.objectName)).toBe(deep);
  expect(owner.joinedEvidence(final).map(t => t.scopeId).sort()).toEqual([id("a"), id("a1"), id("b")].sort());
  await owner.capture(final, async () => {});
  await owner.close();
});

it("consumes leases by identity, requires a live fence and refuses replay", async () => {
  const { owner } = fixture();
  const lease = owner.acquire(id("root"), id("agent"));
  expect(() => owner.capture({ ...lease }, async () => {})).toThrow("foreign");
  let release!: () => void;
  const capture = owner.capture(lease, () => new Promise<void>(resolve => { release = resolve; }));
  expect(() => owner.capture(lease, async () => {})).toThrow("consumed");
  expect(() => owner.acquire(id("root"), id("other"))).toThrow("busy");
  await Promise.resolve();
  release();
  await capture;
  expect(() => owner.acquire(id("root"), id("agent"))).toThrow("consumed");
  expect(() => owner.evidence(lease, "root")).toThrow("live SDK lease");
  await owner.close();
  expect(() => owner.acquire(id("root"), id("later"))).toThrow("reconciliation");
});

it("reserves child identities before asynchronous fork work and consumes a join once", async () => {
  const { owner, end } = fixture();
  await owner.fork(id("root"), id("outer"), [id("a"), id("b")]);
  const children = [id("claimed")];
  const fork = owner.fork(id("a"), id("first"), children);
  children[0] = id("altered");
  expect(() => owner.fork(id("b"), id("second"), [id("claimed")])).toThrow("already owned");
  await fork;
  expect(() => owner.join(id("a"), id("first"))).toThrow("unfinished");
  await end("claimed", "first");
  const join = owner.join(id("a"), id("first"));
  expect(() => owner.join(id("a"), id("first"))).toThrow("dormant parent");
  await join;
  await Promise.all([end("a", "outer"), end("b", "outer")]);
  await owner.join(id("root"), id("outer"));
  await owner.close();
});

it("poisons custody after a failed fence without taking a snapshot or allowing relaunch", async () => {
  const { owner, snapshots } = fixture();
  const lease = owner.acquire(id("root"), id("agent"));
  await expect(owner.capture(lease, async () => { throw new Error("still populated"); })).rejects.toThrow("still populated");
  expect(snapshots).toEqual([]);
  expect(() => owner.acquire(id("root"), id("retry"))).toThrow("reconciliation");
  await expect(owner.close()).rejects.toThrow("still populated");
});

it("supports empty forks and refuses premature closure with a live SDK", async () => {
  const { owner } = fixture();
  await owner.fork(id("root"), id("empty"), []);
  expect(await owner.join(id("root"), id("empty"))).toEqual([]);
  owner.acquire(id("root"), id("agent"));
  await expect(owner.close()).rejects.toThrow("outstanding SDK leases");
});

it("consumes cancellation before launch without fabricating an SDK capture", async () => {
  const { owner, snapshots, records } = fixture();
  const lease = owner.acquire(id("root"), id("cancelled"));
  await owner.discardUnissued(lease);
  expect(snapshots).toEqual([]);
  expect(records.at(-1)).toMatchObject({ kind: "agent-not-issued", ordinal: 1 });
  expect(() => owner.capture(lease, async () => {})).toThrow("consumed");
  expect(() => owner.acquire(id("root"), id("cancelled"))).toThrow("consumed");
  owner.assertComplete();
  await owner.close();
});

it("rejects false lane outcomes before consuming a join or resuming its parent", async () => {
  const { owner, end } = fixture();
  await owner.fork(id("root"), id("fork"), [id("child")]);
  await end("child", "fork", "failure");
  expect(() => owner.join(id("root"), id("fork"), [
    { scopeId: id("child"), outcome: "success", terminalKey: key },
  ])).toThrow("changed held lane outcomes");
  expect(() => owner.acquire(id("root"), id("early"))).toThrow("dormant");
  expect(() => owner.assertComplete()).toThrow("unfinished");
  await owner.join(id("root"), id("fork"), [{ scopeId: id("child"), outcome: "failure", terminalKey: key }]);
  expect(() => owner.acquire(id("root"), id("fork"))).toThrow("consumed");
  owner.assertComplete();
  await owner.close();
});
