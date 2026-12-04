import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkflowArtifactStore } from "../../src/artifacts/store.js";
import { parseWorkflow } from "../../src/definition/workflow-frontend.js";
import { workflowDefinitionHash } from "../../src/definition/workflow-identity.js";
import { WorkflowRunDatabase, workflowHostProjectId } from "../../src/persistence/run-database.js";
import { createWorkflowInvocationSnapshot } from "../../src/persistence/workflow-invocation.js";
import { defaultWorkflowRegistryPolicy } from "../../src/registry/workflow-policy.js";
import { WorkflowControlAuthorityRegistry } from "../../src/runtime/control-authority.js";
import { workflowStaticEffectResources } from "../../src/runtime/effect-adapters.js";
import { WorkflowExecutableRuntime, type WorkflowExecutableRuntimeOptions } from "../../src/runtime/executable-runtime.js";
import { WorkflowLaunchAuthority } from "../../src/runtime/launch-authority.js";
import { DEFAULT_WORKFLOW_SAFETY_CONFIGURATION } from "../../src/runtime/workflow-run-materializer.js";

export const SEMANTIC_TEST_AT = "2026-10-04T12:00:00.000Z";
const HASH = `sha256:${"a".repeat(64)}`;

/** Real SQLite, artifacts and authored control. Launch/resource identities are
 * synthetic; this fixture never grants or claims physical authority. */
export async function semanticRuntimeFixture(source: string, name: string, fixtureOptions: { projectRoot?: string; temporaryRoot?: string } = {}) {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(fixtureOptions.temporaryRoot ?? os.tmpdir(), ".semantic-review-")));
  const runId = `flow_${crypto.randomBytes(16).toString("hex")}`;
  const project = fixtureOptions.projectRoot ?? path.join(root, "project"), runDirectory = path.join(root, runId);
  await fs.promises.mkdir(project, { recursive: true });
  await fs.promises.mkdir(runDirectory);
  const sourcePath = path.join(root, `${name}.flow.ts`);
  const workflow = parseWorkflow(source, { fileName: sourcePath });
  const id = `user:${name}` as const;
  const definitionHash = workflowDefinitionHash(id, workflow);
  const invocation = createWorkflowInvocationSnapshot({
    id, name, namespace: "user", exposure: "human", path: sourcePath, source,
    sourceHash: workflow.sourceHash, definitionHash, parsed: workflow,
    description: workflow.metadata.description, input: workflow.metadata.input, output: workflow.metadata.output,
    policy: defaultWorkflowRegistryPolicy(project, "user"),
  }, {}, { authority: "user", projectTrusted: true });
  const resources = workflowStaticEffectResources({
    workflow, definitionHash,
    agents: Object.fromEntries(workflow.descriptors.filter(d => d.kind === "agent-task").map(d => [
      d.identity.sourceSite, { selector: d.profile, authority: { capsuleHash: HASH, profileHash: HASH, routeHash: HASH } },
    ])),
    commands: Object.fromEntries(workflow.descriptors.filter(d => d.kind === "command-task").map(d => [
      d.identity.sourceSite, { selector: d.profile, authority: { profileHash: HASH, executorHash: HASH } },
    ])),
    verifications: Object.fromEntries(workflow.review.verificationProfiles.map(selector => [
      selector, { selector, authority: { profileHash: HASH, environmentHash: HASH } },
    ])),
  });
  const liveAuthority = {
    format: "pi-workflow-btrfs-physical-authority" as const,
    filesystemUuid: "11111111-1111-1111-1111-111111111111",
    metadataUuid: "22222222-2222-2222-2222-222222222222",
    subvolumeUuid: "33333333-3333-3333-3333-333333333333",
    parentUuid: "00000000-0000-0000-0000-000000000000",
    receivedUuid: "00000000-0000-0000-0000-000000000000",
    readOnly: false,
  };
  const objectId = `obj_${"4".repeat(32)}`;
  const database = WorkflowRunDatabase.create(path.join(runDirectory, "run.sqlite"), {
    runId, snapshot: invocation,
    projectBinding: {
      runId, projectId: workflowHostProjectId({ canonicalRoot: project, liveAuthority }),
      canonicalRoot: project, cwdRelative: ".", liveAuthority,
      storageFilesystemUuid: liveAuthority.filesystemUuid, storageMetadataUuid: liveAuthority.metadataUuid,
      bootstrapFormat: "pi-workflow-ancestor-source", launchActionId: `subvol_action_${"5".repeat(32)}`,
      launchObjectId: objectId, admittedAt: SEMANTIC_TEST_AT,
    },
    routeSnapshotHash: HASH, staticResourcesHash: resources.hash, contextIdentityHash: HASH,
    origin: { kind: "interactive", authority: "user", mode: "await", sessionId: name, projectRoot: project },
    safety: { ...DEFAULT_WORKFLOW_SAFETY_CONFIGURATION, concurrency: 2 }, createdAt: SEMANTIC_TEST_AT,
  });
  const authority = new WorkflowControlAuthorityRegistry(runId);
  const artifacts = new WorkflowArtifactStore(runDirectory, database);
  const options: WorkflowExecutableRuntimeOptions = {
    workflow, invocation, database, authority, artifacts, resources,
    launchAuthority: new WorkflowLaunchAuthority(database, authority, { objectId, authorityHash: HASH }),
    segmentTimeoutMs: 5000, now: () => new Date(SEMANTIC_TEST_AT),
  };
  return {
    ...options, runId, runDirectory,
    runtime(extra: Partial<WorkflowExecutableRuntimeOptions> = {}) {
      return new WorkflowExecutableRuntime({ ...options, ...extra });
    },
    async close() { database.close(); await fs.promises.rm(root, { recursive: true, force: true }); },
  };
}
