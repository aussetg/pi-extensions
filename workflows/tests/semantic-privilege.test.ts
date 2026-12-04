import { afterEach, expect, it, vi } from "vitest";
import { WorkflowExecutableRuntime } from "../src/runtime/executable-runtime.js";
import { WorkflowSemanticEngine } from "../src/runtime/semantic-engine.js";
import { runSdkAgentWorker } from "../src/agents/sdk-worker.js";
import { finalizePrivateAgentCompletion } from "../src/runtime/private-agent-finalizer.js";
import { withPrivateWorkspace } from "../src/runtime/private-workspace.js";
import { launchPrivateWorkflow } from "../src/runtime/private-launcher.js";
import { launchWorkflowPrivilegedProposalCoordinator } from "../src/runtime/privileged-launcher.js";
import fs from "node:fs";

afterEach(() => vi.restoreAllMocks());

it("refuses unprivileged private command and service admission before opening inputs", async () => {
  vi.spyOn(process, "geteuid").mockReturnValue(1000);
  const runId = `flow_${"a".repeat(32)}`;
  await expect(launchPrivateWorkflow(runId)).rejects.toThrow("requires root");
  await expect(launchWorkflowPrivilegedProposalCoordinator(runId)).rejects.toThrow("requires root");
});

it("keeps the private launch route free of the retired coordinator and native probe entry", () => {
  const source = (file: string) => fs.readFileSync(new URL(file, import.meta.url), "utf8");
  expect(source("../src/runtime/privileged-launcher.ts")).toContain('"launch-private"');
  expect(source("../src/runtime/privileged-launcher.ts")).not.toContain("snapshotRunSource(");
  expect(source("../src/runtime/privileged-run-binding.ts")).not.toContain("function prepareWorkflowPrivilegedRun(");
  expect(source("../native/workflow-private-exec.h")).not.toContain("int main(");
  expect(source("../native/workflow-private-exec.h")).not.toContain("/lab/");
});

it("refuses root before touching executable-runtime dependencies", () => {
  vi.spyOn(process, "geteuid").mockReturnValue(0);
  expect(() => new WorkflowExecutableRuntime(undefined as never)).toThrow("must run unprivileged");
});

it("refuses a direct root semantic-engine bypass before database access", () => {
  vi.spyOn(process, "geteuid").mockReturnValue(0);
  expect(() => new WorkflowSemanticEngine(undefined as never, [])).toThrow("must run unprivileged");
});

it("refuses root SDK execution before loading resources or invoking inference", async () => {
  vi.spyOn(process, "geteuid").mockReturnValue(0);
  await expect(runSdkAgentWorker(undefined as never, undefined as never)).rejects.toThrow("must run unprivileged");
});

it("refuses privileged evidence finalization before opening worker data", async () => {
  vi.spyOn(process, "geteuid").mockReturnValue(0);
  await expect(finalizePrivateAgentCompletion("/nonexistent", undefined as never, undefined as never))
    .rejects.toThrow("must run unprivileged");
});

it("refuses unprivileged workspace ownership before callbacks", async () => {
  vi.spyOn(process, "geteuid").mockReturnValue(1000);
  const callback = vi.fn();
  await expect(withPrivateWorkspace(`flow_${"a".repeat(32)}`, undefined as never, undefined as never, callback))
    .rejects.toThrow("requires root");
  expect(callback).not.toHaveBeenCalled();
});
