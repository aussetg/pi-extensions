import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/definition/workflow-frontend.js", async importOriginal => {
  const original = await importOriginal<
    typeof import("../src/definition/workflow-frontend.js")
  >();
  return {
    ...original,
    parseWorkflow: vi.fn(original.parseWorkflow),
  };
});

import { workflowDefinitionHash } from "../src/definition/workflow-identity.js";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import {
  createWorkflowInvocationSnapshot,
  readWorkflowInvocationSnapshot,
  workflowInvocationFilesystemPaths,
  writeWorkflowInvocationSnapshot,
} from "../src/persistence/workflow-invocation.js";
import type {
  WorkflowDefinitionRef,
} from "../src/registry/structured-workflows.js";
import {
  readWorkflowRegistryPolicy,
  workflowExposure,
} from "../src/registry/workflow-policy.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory =>
    fs.promises.rm(directory, { recursive: true, force: true })));
});

describe("workflow invocation validation cache", () => {
  it("validates an exact snapshot once without hiding later file corruption", async () => {
    const runDirectory = path.join(await temporaryDirectory(), "run");
    const sourcePath = path.resolve("src/builtins/disabled/coding.flow.ts");
    const source = await fs.promises.readFile(sourcePath, "utf8");
    const parsed = parseWorkflow(source, { fileName: sourcePath });
    const policy = await readWorkflowRegistryPolicy(
      path.dirname(sourcePath),
      "builtin",
    );
    const workflowId = "builtin:coding";
    const definition: WorkflowDefinitionRef = {
      id: workflowId,
      namespace: "builtin",
      name: "coding",
      ...(parsed.metadata.title ? { title: parsed.metadata.title } : {}),
      description: parsed.metadata.description,
      input: parsed.metadata.input,
      output: parsed.metadata.output,
      ...(parsed.metadata.concurrency !== undefined
        ? { concurrency: parsed.metadata.concurrency }
        : {}),
      exposure: workflowExposure(policy, "coding"),
      policy,
      path: sourcePath,
      source,
      sourceHash: parsed.sourceHash,
      definitionHash: workflowDefinitionHash(workflowId, parsed),
      parsed,
    };
    const snapshot = createWorkflowInvocationSnapshot(
      definition,
      { objective: `cache-${crypto.randomUUID()}` },
      { authority: "user", projectTrusted: true },
    );
    const frontend = vi.mocked(parseWorkflow);
    frontend.mockClear();

    await writeWorkflowInvocationSnapshot(runDirectory, snapshot);
    const first = await readWorkflowInvocationSnapshot(runDirectory);
    const second = await readWorkflowInvocationSnapshot(runDirectory);

    expect(first).toEqual(snapshot);
    expect(second).toEqual(snapshot);
    expect(frontend).toHaveBeenCalledTimes(1);

    await fs.promises.appendFile(
      workflowInvocationFilesystemPaths(runDirectory).source,
      "\n",
    );
    await expect(readWorkflowInvocationSnapshot(runDirectory)).rejects.toThrow(
      "source transform is corrupt",
    );
    expect(frontend).toHaveBeenCalledTimes(1);
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-invocation-cache-"),
  );
  temporaryDirectories.push(directory);
  return await fs.promises.realpath(directory);
}
