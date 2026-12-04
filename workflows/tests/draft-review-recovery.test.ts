import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { routeFlowCommand } from "../src/commands/flow-command.js";
import { WorkflowDraftService } from "../src/drafts/service.js";
import { WorkflowDraftStore } from "../src/drafts/store.js";
import { WorkflowRegistry } from "../src/registry/structured-workflows.js";
import { WORKFLOW_REGISTRY_PROMOTION_FILE, readWorkflowRegistryPolicy } from "../src/registry/workflow-policy.js";
import type { WorkflowNamedClient } from "../src/runtime/named-workflow-types.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});
const SOURCE = `import { schema as s, workflow } from "pi/workflows";
  export default workflow({ description: "Draft recovery fixture",
    input: s.object({}), output: s.object({}),
    async run(_flow, _input) { return {}; } });`;

async function fixture(fault?: string) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-draft-review-"));
  roots.push(root);
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "agent"));
  const target = path.join(root, "installed");
  let fail = true;
  const store = new WorkflowDraftStore({
    root: path.join(root, "drafts"), userTargetDir: target,
    projectTargetDir: () => path.join(root, "project-installed"),
    promotionFault: point => { if (fail && point === fault) { fail = false; throw new Error(`interrupted ${point}`); } },
  });
  const service = new WorkflowDraftService({ getThinkingLevel: () => "low" }, { store });
  const ctx = {
    cwd: root, mode: "rpc", isProjectTrusted: () => true,
    modelRegistry: { getAvailable: () => [] },
  } as unknown as ExtensionCommandContext;
  const workflows = {
    bindContext: vi.fn(), refreshDefinitions: vi.fn(),
  } as unknown as WorkflowNamedClient;
  await service.create({ namespace: "user", name: "check", source: SOURCE }, ctx);
  const dependencies = { drafts: service, workflows };
  const command = { action: "promote", draftId: "user:check", exposure: "model" } as const;
  return { root, target, store, service, ctx, dependencies, command };
}

describe("command-level exact draft recovery", () => {
  it.each(["after-marker", "after-source", "after-policy", "after-commit"])(
    "recovers the exact command at %s without a fresh review", async fault => {
      const f = await fixture(fault);
      const prepared = await f.service.promotionChallenge("user:check", "model", f.ctx);
      const command = { ...f.command, challenge: prepared.challenge.challengeHash };
      await expect(routeFlowCommand(command, f.dependencies, f.ctx)).rejects.toThrow("interrupted");
      const marker = path.join(f.target, WORKFLOW_REGISTRY_PROMOTION_FILE);
      if (fault !== "after-commit") {
        await expect(readWorkflowRegistryPolicy(f.target, "user")).rejects.toThrow("incomplete promotion");
        expect(await fs.promises.readFile(marker, "utf8")).toContain(prepared.challenge.challengeHash);
      } else {
        expect(await readWorkflowRegistryPolicy(f.target, "user")).toMatchObject({ model: ["check"] });
      }
      const newReview = vi.spyOn(f.service, "promotionChallenge").mockRejectedValue(new Error("must not request fresh review"));
      expect(await routeFlowCommand(command, f.dependencies, f.ctx)).toMatchObject({ ok: true, kind: "flow-draft-promoted" });
      expect(newReview).not.toHaveBeenCalled();
      expect(await fs.promises.readFile(path.join(f.target, "check.flow.ts"), "utf8")).toBe(SOURCE);
      await expect(fs.promises.access(marker)).rejects.toThrow();
      await expect(f.store.inspect("user", "check", f.root)).rejects.toThrow();
      const registry = new WorkflowRegistry();
      await registry.refresh(f.root, { builtinDir: path.join(f.root, "no-builtins"), userDir: f.target, includeProject: false });
      expect(registry.listInvalid()).toEqual([]);
      expect(registry.resolve("user:check").exposure).toBe("model");
    },
  );

  it.each(["challenge", "exposure", "draft", "source", "policy", "target"])(
    "refuses changed %s without consuming the pending transaction", async change => {
      const f = await fixture("after-marker");
      const prepared = await f.service.promotionChallenge("user:check", "model", f.ctx);
      let command = { ...f.command, challenge: prepared.challenge.challengeHash } as any;
      await expect(routeFlowCommand(command, f.dependencies, f.ctx)).rejects.toThrow("interrupted");
      const marker = path.join(f.target, WORKFLOW_REGISTRY_PROMOTION_FILE);
      const before = await fs.promises.readFile(marker);
      if (change === "challenge") command.challenge = `sha256:${"f".repeat(64)}`;
      if (change === "exposure") command.exposure = "human";
      if (change === "draft") await f.service.replace({
        namespace: "user", name: "check", expectedSourceHash: prepared.challenge.draftHash,
        source: SOURCE.replace("Draft recovery fixture", "Changed draft"),
      }, f.ctx);
      if (change === "source") await fs.promises.writeFile(path.join(f.target, "check.flow.ts"), "different preimage");
      if (change === "policy") await fs.promises.writeFile(path.join(f.target, "registry.json"), '{"model":["other"]}\n');
      if (change === "target") f.dependencies.drafts = new WorkflowDraftService({ getThinkingLevel: () => "low" }, {
        root: path.join(f.root, "drafts"), userTargetDir: path.join(f.root, "other-target"),
      });
      const beforeSource = await fs.promises.readFile(path.join(f.target, "check.flow.ts")).catch(() => null);
      const beforePolicy = await fs.promises.readFile(path.join(f.target, "registry.json")).catch(() => null);
      await expect(routeFlowCommand(command, f.dependencies, f.ctx)).rejects.toThrow();
      expect(await fs.promises.readFile(marker)).toEqual(before);
      expect(await fs.promises.readFile(path.join(f.target, "check.flow.ts")).catch(() => null)).toEqual(beforeSource);
      expect(await fs.promises.readFile(path.join(f.target, "registry.json")).catch(() => null)).toEqual(beforePolicy);
      expect(await f.store.inspect("user", "check", f.root)).toBeDefined();
    },
  );

  it("does not repair a committed result modified before consumption", async () => {
    const f = await fixture("after-commit");
    const prepared = await f.service.promotionChallenge("user:check", "model", f.ctx);
    const command = { ...f.command, challenge: prepared.challenge.challengeHash };
    await expect(routeFlowCommand(command, f.dependencies, f.ctx)).rejects.toThrow("interrupted");
    const installed = path.join(f.target, "check.flow.ts");
    await fs.promises.writeFile(installed, "later edit");
    await expect(routeFlowCommand(command, f.dependencies, f.ctx)).rejects.toThrow("changed before draft consumption");
    expect(await fs.promises.readFile(installed, "utf8")).toBe("later edit");
    expect(await f.store.inspect("user", "check", f.root)).toBeDefined();
  });
});

describe("draft namespace trust", () => {
  it("does not read malformed project drafts in an untrusted unqualified listing", async () => {
    const f = await fixture();
    await f.service.create({ namespace: "project", name: "broken", source: SOURCE }, f.ctx);
    const projectHead = f.store.headPath("project", "broken", f.root);
    await fs.promises.writeFile(projectHead, "not JSON");
    const list = vi.spyOn(f.store, "list");
    const untrusted = { ...f.ctx, isProjectTrusted: () => false } as ExtensionContext;
    expect((await f.service.list(untrusted)).map(draft => draft.id)).toEqual(["user:check"]);
    expect(list).toHaveBeenCalledWith(f.root, "user");
    await expect(f.service.list(untrusted, "project")).rejects.toThrow("trusted project");
    await expect(f.service.list(f.ctx)).rejects.toThrow("not JSON");
    expect(await fs.promises.readFile(projectHead, "utf8")).toBe("not JSON");
  });
});
