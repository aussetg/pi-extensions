import { expect, it } from "vitest";
import { privateAgentAccess } from "../src/runtime/private-agent-access.js";
import { stableHash } from "../src/utils/hashes.js";

function fixture() {
  const hash = stableHash("fixture");
  const descriptors = ["read", "write"].map(access => ({
    kind: "agent-task", access, profile: "builtin:implementer",
    identity: { sourceSite: access, definitionHash: stableHash(access) },
  }));
  const authority = { capsuleHash: hash, profileHash: hash, routeHash: hash };
  const body = { definitionHash: hash, agents: Object.fromEntries(descriptors.map(d => {
    const binding = { selector: d.profile, authority };
    return [d.identity.sourceSite, { ...binding, hash: stableHash(binding) }];
  })), commands: {}, verifications: {}, measurements: {} };
  const resources = { ...body, hash: stableHash(body) };
  // Minimal static-review fixture: this tests grant derivation, not compilation.
  const workflow = { operations: [{ method: "agent" }], descriptors,
    review: { verificationProfiles: [], measurementProfiles: [] } };
  return { workflow, resources };
}

it("pins access to the admitted descriptor even when two sites share a profile and binding", () => {
  const { workflow, resources } = fixture();
  const select = privateAgentAccess(workflow as never, resources);
  const binding = resources.agents.read.hash;
  expect(select("read", binding)).toMatchObject({ access: "read", scope: "private-project" });
  expect(select("write", binding)).toMatchObject({ access: "write", scope: "private-project" });
  workflow.descriptors[0]!.access = "write";
  expect(select("read", binding).access).toBe("read");
  expect(Object.isFrozen(select("write", binding))).toBe(true);
  expect(() => select("absent", binding)).toThrow("not admitted");
  expect(() => select("write", stableHash("supplied"))).toThrow("not admitted");
  expect(() => select({ sourceSite: "write" }, binding)).toThrow("not admitted");
});

it("rejects tampered admission, unbound descriptors and unsupported effects", () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.resources.hash = stableHash("changed"); },
    (f: ReturnType<typeof fixture>) => { f.workflow.descriptors[0]!.identity.sourceSite = "unbound"; },
    (f: ReturnType<typeof fixture>) => { f.workflow.operations[0]!.method = "command"; },
    (f: ReturnType<typeof fixture>) => { f.workflow.operations[0]!.method = "map"; },
    (f: ReturnType<typeof fixture>) => { f.workflow.operations[0]!.method = "measureProposal"; },
    (f: ReturnType<typeof fixture>) => { f.workflow.descriptors[0]!.access = "other"; },
    (f: ReturnType<typeof fixture>) => { f.workflow.operations = []; },
    (f: ReturnType<typeof fixture>) => { f.workflow.operations = Array(65).fill({ method: "agent" }); },
  ]) {
    const f = fixture(); change(f);
    expect(() => privateAgentAccess(f.workflow as never, f.resources)).toThrow();
  }
});

it("admits writer worklists and structured descriptors without granting a physical tree", () => {
  const f = fixture();
  f.workflow.operations.push({ method: "unroll" }, { method: "item" });
  expect(privateAgentAccess(f.workflow as never, f.resources)("write", f.resources.agents.write.hash).access).toBe("write");
  for (const method of ["map", "parallel"]) {
    f.workflow.operations.push({ method });
    expect(privateAgentAccess(f.workflow as never, f.resources)("write", f.resources.agents.write.hash))
      .toEqual(expect.objectContaining({ access: "write", scope: "private-project" }));
    f.workflow.operations.pop();
  }
  for (const descriptor of f.workflow.descriptors) descriptor.access = "read";
  f.workflow.operations.push({ method: "map" }, { method: "parallel" });
  expect(privateAgentAccess(f.workflow as never, f.resources)("write", f.resources.agents.write.hash).access).toBe("read");
});
