import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseWorkflow,
} from "../src/definition/workflow-frontend.js";
import {
  workflowDefinitionHash,
} from "../src/definition/workflow-identity.js";
import {
  createWorkflowInvocationSnapshot,
  writePreparedWorkflowInvocationSnapshot,
} from "../src/persistence/workflow-invocation.js";
import type {
  WorkflowDefinitionRef,
} from "../src/registry/structured-workflows.js";
import {
  defaultWorkflowRegistryPolicy,
} from "../src/registry/workflow-policy.js";
import {
  readPrivilegedProposalInvocation,
} from "../src/runtime/privileged-run-binding.js";
import type {
  VerifiedWorkflowRelease,
} from "../src/runtime/release-manifest.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory =>
    fs.promises.rm(directory, { recursive: true, force: true })));
});

describe("privileged workflow source review", () => {
  it("admits a snapshotted user write workflow without an ID allowlist", async () => {
    const root = await temporaryDirectory();
    const sourcePath = path.join(root, "personal-coding.flow.ts");
    const source = `
      import { agent, schema as s, workflow } from "pi/workflows";

      const Result = s.object({
        summary: s.string({ minLength: 1, maxLength: 4000 }),
      });
      const implement = agent({
        profile: "builtin:implementer",
        access: "write",
        output: Result,
      });

      export default workflow({
        description: "Apply one reviewed personal change.",
        input: s.object({
          objective: s.string({ minLength: 1, maxLength: 20000 }),
        }),
        output: Result,
        async run(flow, input) {
          const result = await flow.agent(implement, {
            prompt: input.objective,
          });
          return result.output;
        },
      });
    `;
    await fs.promises.writeFile(sourcePath, source);
    const parsed = parseWorkflow(source, { fileName: sourcePath });
    const policy = defaultWorkflowRegistryPolicy(root, "user");
    const workflowId = "user:personal-coding";
    const definition: WorkflowDefinitionRef = {
      id: workflowId,
      namespace: "user",
      name: "personal-coding",
      description: parsed.metadata.description,
      input: parsed.metadata.input,
      output: parsed.metadata.output,
      exposure: "human",
      policy,
      path: sourcePath,
      source,
      sourceHash: parsed.sourceHash,
      definitionHash: workflowDefinitionHash(workflowId, parsed),
      parsed,
    };
    const snapshot = createWorkflowInvocationSnapshot(
      definition,
      { objective: "Make the requested change." },
      { authority: "user" },
    );
    const runDirectory = path.join(root, "run");
    await writePreparedWorkflowInvocationSnapshot(runDirectory, snapshot);

    const reviewed = await readPrivilegedProposalInvocation(
      runDirectory,
      {
        proposalAuthority: {
          workflows: [],
        },
      } as unknown as VerifiedWorkflowRelease,
    );

    expect(reviewed).toMatchObject({
      workflowId,
      snapshotHash: snapshot.snapshotHash,
      definitionHash: snapshot.definitionHash,
      proposalAuthority: "settlement",
    });
    expect(reviewed.capabilities).toEqual([
      "proposal-write",
      "read-project",
    ]);
    expect(parsed.review.verificationProfiles).toContain("builtin:coding");
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "privileged-workflow-review-"),
  );
  temporaryDirectories.push(directory);
  return await fs.promises.realpath(directory);
}
