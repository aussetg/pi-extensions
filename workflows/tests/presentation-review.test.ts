import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import { workflowDefinitionHash } from "../src/definition/workflow-identity.js";
import { WorkflowRunCatalog } from "../src/persistence/run-catalog.js";
import type { WorkflowRunProjection } from "../src/projection/types.js";
import { projectWorkflowDefinitionReview } from "../src/projection/run-projection.js";
import { WorkflowRegistry, type WorkflowDefinitionRef } from "../src/registry/structured-workflows.js";
import { defaultWorkflowRegistryPolicy } from "../src/registry/workflow-policy.js";
import { WorkflowNamedService } from "../src/runtime/named-workflow-service.js";
import type { WorkflowNamedClient } from "../src/runtime/named-workflow-types.js";
import * as materializer from "../src/runtime/workflow-run-materializer.js";
import { registerWorkflowNamedTool, workflowNamedToolParameters } from "../src/tool/named-workflow.js";
import { WorkflowConsoleActionDispatcher } from "../src/ui/workflow-console-actions.js";
import type { WorkflowConsoleSnapshot } from "../src/ui/workflow-console.js";
import { renderNamedWorkflowResult } from "../src/ui/flow-tool-renderer.js";
import { stableHash } from "../src/utils/hashes.js";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of directories.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});

function definition(sourceResult = "A"): WorkflowDefinitionRef {
  const source = `import { schema as s, workflow } from "pi/workflows";
    export default workflow({ description: "Review fixture",
      input: s.object({}), output: s.object({ result: s.string() }),
      async run(_flow, _input) { return { result: "${sourceResult}" }; } });`;
  const parsed = parseWorkflow(source, { fileName: "/project/check.flow.ts" });
  return {
    id: "user:check", name: "check", namespace: "user", exposure: "model",
    description: parsed.metadata.description, input: parsed.metadata.input, output: parsed.metadata.output,
    source, path: "/project/check.flow.ts", sourceHash: parsed.sourceHash,
    definitionHash: workflowDefinitionHash("user:check", parsed), parsed,
    policy: {
      ...defaultWorkflowRegistryPolicy("/project", "user"),
      model: ["check"], hash: stableHash({ namespace: "user", model: ["check"] }),
    },
  };
}

function context(root = "/project"): ExtensionContext {
  return {
    cwd: root, mode: "tui", isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => "session", getSessionFile: () => path.join(root, "session.jsonl"),
      getLeafId: () => "launch", getBranch: () => [{ id: "launch" }] },
    modelRegistry: { getAvailable: () => [] },
  } as unknown as ExtensionContext;
}

async function temp() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-presentation-"));
  directories.push(root);
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "agent"));
  await fs.promises.writeFile(path.join(root, "session.jsonl"), "saved session fixture\n");
  return root;
}

function toolHarness(client: WorkflowNamedClient, definitions = [definition()]) {
  const hooks: Array<(event: any) => unknown> = [];
  const tools: any[] = [];
  const pi = {
    on: (_name: string, hook: (event: any) => unknown) => hooks.push(hook),
    registerTool: (tool: unknown) => tools.push(tool),
  } as unknown as ExtensionAPI;
  registerWorkflowNamedTool(pi, client, { definitions, measurementProfiles: [] });
  return { pi, hooks, tools };
}

describe("advertised definition binding", () => {
  it("carries the advertised identity, including a unique bare name", async () => {
    const ref = definition();
    const invoke = vi.fn().mockResolvedValue({
      runId: "flow_test", status: "completed", summary: { workflowId: ref.id, shortRunId: "test" }, handoff: false,
    });
    const open = vi.fn().mockResolvedValue({ attention: [], projectionIssues: [] });
    const h = toolHarness({ invoke, open } as unknown as WorkflowNamedClient, [ref]);
    await h.tools[0].execute("call", { name: "check", args: {} }, undefined, undefined, context());
    expect(invoke.mock.calls[0]![3]).toMatchObject({
      expectedDefinitionHash: ref.definitionHash, expectedPolicyHash: ref.policy.hash,
    });
    await expect(h.tools[0].execute("call", { name: "user:new", args: {} }, undefined, undefined, context()))
      .rejects.toThrow("not advertised");
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("omits bare names ambiguous with human-only definitions", () => {
    const ref = definition();
    const human = { ...ref, id: "project:check", namespace: "project", exposure: "human" } as WorkflowDefinitionRef;
    const parameters = workflowNamedToolParameters({ definitions: [ref, human], measurementProfiles: [] }) as any;
    expect(parameters.oneOf[0].properties.name.enum).toEqual(["user:check"]);
  });

  it.each(["body", "policy", "removed", "ambiguous", "trust", "exposure", "unbound"] as const)(
    "refuses %s drift before launching or preparing resources", async change => {
      const root = await temp();
      const ref = definition();
      const registry = new WorkflowRegistry();
      const service = new WorkflowNamedService({ getThinkingLevel: () => "low" } as unknown as ExtensionAPI, { registry });
      const ctx = context(root);
      const changed = change === "body" ? definition("B")
        : change === "policy" ? { ...ref, policy: { ...ref.policy, hash: "different" } }
        : change === "exposure" ? { ...ref, exposure: "human" as const } : ref;
      vi.spyOn(service, "refreshDefinitions").mockResolvedValue();
      vi.spyOn(registry, "resolve").mockImplementation(() => {
        if (["removed", "ambiguous", "trust"].includes(change)) throw new Error(`Unavailable: ${change}`);
        return changed;
      });
      const prepare = vi.spyOn(service as any, "prepareLaunch");
      const launch = vi.spyOn(service as any, "launch");
      const options = change === "unbound" ? {} : {
        expectedDefinitionHash: ref.definitionHash, expectedPolicyHash: ref.policy.hash,
      };
      await expect(service.invoke({ name: ref.id, args: {}, mode: "await" }, "model", ctx, options)).rejects.toThrow();
      expect(prepare).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      service.detachContext();
    },
  );

  it("preserves the advertised binding of an already pending tool after re-registration", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("stale definition"));
    const h = toolHarness({ invoke } as unknown as WorkflowNamedClient);
    const old = h.tools[0];
    const next = definition("B");
    registerWorkflowNamedTool(h.pi, { invoke } as unknown as WorkflowNamedClient, {
      definitions: [next], measurementProfiles: [],
    });
    expect(h.hooks).toHaveLength(1);
    await expect(old.execute("call", { name: "check", args: {} }, undefined, undefined, context())).rejects.toThrow("stale");
    expect(invoke.mock.calls[0]![3].expectedDefinitionHash).toBe(definition().definitionHash);
    await expect(h.tools[1].execute("call", { name: "check", args: {} }, undefined, undefined, context())).rejects.toThrow("stale");
    expect(invoke.mock.calls[1]![3].expectedDefinitionHash).toBe(next.definitionHash);
  });
});

describe("exact console launch", () => {
  it("refuses an unsaved branch before persisting an anchor or allocating a run", async () => {
    const root = await temp(), ref = definition(), ctx = context(root);
    await fs.promises.unlink(path.join(root, "session.jsonl"));
    const appendEntry = vi.fn();
    const service = new WorkflowNamedService({ appendEntry, getThinkingLevel: () => "off" } as unknown as ExtensionAPI);
    vi.spyOn(service, "refreshDefinitions").mockResolvedValue();
    vi.spyOn(service.registry, "resolve").mockReturnValue(ref);
    const allocate = vi.spyOn(materializer, "materializeWorkflowRun");
    await expect(service.invoke({ name: ref.id, args: {}, mode: "await" }, "user", ctx)).rejects.toThrow("saved conversation branch");
    expect(appendEntry).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
  });
  it.each(["unchanged", "resource-drift", "trust-drift"] as const)(
    "compares the prepared template before materialization: %s", async change => {
      const root = await temp();
      const ref = definition();
      const ctx = context(root);
      const registry = new WorkflowRegistry();
      const catalog = { list: async () => [] } as unknown as WorkflowRunCatalog;
      const service = new WorkflowNamedService({ getThinkingLevel: () => "low", appendEntry: vi.fn() } as unknown as ExtensionAPI, { registry, catalog });
      vi.spyOn(service, "refreshDefinitions").mockResolvedValue();
      vi.spyOn(registry, "resolve").mockReturnValue(ref);
      const review = await service.reviewLaunch({ name: ref.id, args: {}, expectedDefinitionHash: ref.definitionHash }, ctx);
      const allocate = vi.spyOn(materializer, "materializeWorkflowRun").mockRejectedValue(new Error("allocation reached"));
      if (change === "resource-drift") {
        const original = (service as any).prepareLaunch.bind(service);
        vi.spyOn(service as any, "prepareLaunch").mockImplementation(async (...args: any[]) => ({
          ...await original(...args), contextIdentityHash: "changed resource",
        }));
      }
      if (change === "trust-drift") (ctx as any).isProjectTrusted = () => false;
      await expect(service.invoke({ name: ref.id, args: {}, mode: "async" }, "user", ctx, {
        expectedDefinitionHash: ref.definitionHash, expectedLaunchHash: review.reviewHash,
      })).rejects.toThrow(change === "unchanged" ? "allocation reached" : "review is stale");
      expect(allocate).toHaveBeenCalledTimes(change === "unchanged" ? 1 : 0);
      service.detachContext();
    },
  );

  it("binds the resource review shown in confirmation to the invocation", async () => {
    const ref = projectWorkflowDefinitionReview(definition());
    const reviewLaunch = vi.fn().mockResolvedValue({ definition: ref, reviewHash: "exact template" });
    const invoke = vi.fn().mockResolvedValue({ runId: "flow_test", summary: { workflowId: ref.workflowId, shortRunId: "test" } });
    const confirm = vi.fn().mockResolvedValue(true);
    const dispatcher = new WorkflowConsoleActionDispatcher({
      workflows: { refreshDefinitions: vi.fn(), reviewLaunch, invoke } as unknown as WorkflowNamedClient,
      context: { ui: { editor: async () => "{}", confirm, notify: vi.fn() } } as unknown as ExtensionContext,
      readSnapshot: async () => ({ definitions: [ref] }) as unknown as WorkflowConsoleSnapshot,
    });
    expect((await dispatcher.dispatch({ kind: "launch", workflowId: ref.workflowId })).status).toBe("committed");
    expect(reviewLaunch).toHaveBeenCalledWith(expect.objectContaining({ expectedDefinitionHash: ref.definitionHash }), expect.anything());
    expect(invoke.mock.calls[0]![3]).toEqual({
      expectedDefinitionHash: ref.definitionHash, expectedPolicyHash: ref.policyHash, expectedLaunchHash: "exact template",
    });
  });
});

describe("truthful presentation", () => {
  it("reports invalid evidence in model content, the error hook and the TUI", async () => {
    const projection: WorkflowRunProjection = {
      runId: "flow_test", workflowId: "user:check", workflowName: "check", status: "completed",
      shortRunId: "test", description: "Projection fixture", revision: 1,
      attention: [], projectionIssues: [{ facetKind: "experiment-series", code: "invalid-evidence", summary: "Contradictory measurements." }],
      launch: { authority: "user", exposure: "model", policyHash: "sha256:fixture", projectTrusted: true },
      origin: { kind: "interactive", authority: "user", mode: "await", sessionId: "session", projectRoot: "/project" },
      capabilities: [], safety: { concurrency: 1, maximumAgentLaunches: 1 },
      operations: [], operationCounts: {}, operationOmittedCount: 0, structures: [],
      facets: [], worklistFacetOmittedCount: 0, resources: [], humanInteractions: [], artifacts: [],
      observability: { updateToken: "fixture", attempts: [], attemptOmittedCount: 0, effectProgress: [] },
      latestEventSequence: 0,
      createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.000Z",
    };
    const h = toolHarness({
      invoke: async () => ({ runId: "flow_test", status: "completed", summary: { workflowId: "user:check", shortRunId: "test" }, handoff: false }),
      open: async () => projection,
    } as unknown as WorkflowNamedClient);
    const result = await h.tools[0].execute("call", { name: "check", args: {} }, undefined, undefined, context());
    expect(result.content[0].text).toContain("evidence invalid");
    expect(result.content[0].text).toContain("Contradictory measurements.");
    expect(h.hooks[0]!({ toolName: "workflow", details: result.details })).toEqual({ isError: true });
    expect(renderNamedWorkflowResult(result).render(100).join("\n")).toContain("Contradictory measurements.");
    expect(h.hooks[0]!({ toolName: "workflow", details: { projection: { status: "completed", projectionIssues: [] } } })).toBeUndefined();
  });

  it.each(["first question", "different question", "long ".repeat(16_000)])(
    "shows the exact prompt in the editor on a valid first response", async prompt => {
      const editor = vi.fn().mockResolvedValue("true");
      const respond = vi.fn().mockResolvedValue({ workflowId: "user:check", shortRunId: "test" });
      const dispatcher = new WorkflowConsoleActionDispatcher({
        workflows: {
          humanChallenge: async () => ({
            kind: "ask", interactionId: "question", token: "exact challenge",
            summary: { runId: "run" }, request: { title: "Input", prompt, responseSchema: { type: "boolean" } },
          }), respond,
        } as unknown as WorkflowNamedClient,
        context: { ui: { editor, notify: vi.fn() } } as unknown as ExtensionContext,
        readSnapshot: async () => ({
          runs: [{ runId: "run" }], attention: [{ id: "ask", kind: "ask", runId: "run", interactionId: "question" }],
        }) as unknown as WorkflowConsoleSnapshot,
      });
      expect((await dispatcher.dispatch({ kind: "review", attentionId: "ask", runId: "run" })).status).toBe("committed");
      expect(editor.mock.calls[0]![0]).toContain(prompt);
      expect(respond).toHaveBeenCalledWith("run", "question", "exact challenge", true, expect.anything());
    },
  );
});
