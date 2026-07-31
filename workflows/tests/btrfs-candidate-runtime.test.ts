import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkflowArtifactStore } from "../src/artifacts/store.js";
import {
  WorkflowBtrfsCandidateDriver,
} from "../src/candidates/runtime.js";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import { WorkflowRunCatalog } from "../src/persistence/run-catalog.js";
import {
  WORKFLOW_ROOT_SCOPE_SEED,
  WorkflowRunDatabase,
} from "../src/persistence/run-database.js";
import { createWorkflowInvocationSnapshot } from "../src/persistence/workflow-invocation.js";
import {
  workflowDefinitionHash,
  type WorkflowDefinitionRef,
} from "../src/registry/structured-workflows.js";
import { defaultWorkflowRegistryPolicy } from "../src/registry/workflow-policy.js";
import {
  workflowFreshCallKey,
  workflowLaneSeed,
} from "../src/runtime/causal-identity.js";
import { workflowStaticEffectResources } from "../src/runtime/effect-adapters.js";
import {
  applyWorkflowCandidatePaths,
} from "../src/runtime/production-effects.js";
import {
  DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
  materializeWorkflowRun,
} from "../src/runtime/workflow-run-materializer.js";
import { stableHash } from "../src/utils/hashes.js";
import { WorkflowBtrfsProjectStorage } from "../src/workspaces/btrfs-project-storage.js";
import { WorkflowWorkspaceMutationStore } from "../src/workspaces/mutations.js";
import {
  createWorkflowTestSubvolume,
  removeWorkflowTestTree,
} from "./workflow-btrfs-fixture.js";

const roots: string[] = [];
const SOURCE = `
  import { schema as s, workflow } from "pi/workflows";
  export default workflow({
    description: "Native candidate storage fixture.",
    input: s.object({}),
    output: s.object({ ok: s.boolean() }),
    async run(_flow, _input) { return { ok: true }; },
  });
`;

afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeWorkflowTestTree));
});

describe("native Btrfs candidate runtime", () => {
  it("mutates, checkpoints, freezes, and delta-applies exact object authority", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.homedir(), ".wf-native-candidate-"),
    );
    roots.push(root);
    const project = path.join(root, "project");
    createWorkflowTestSubvolume(project);
    await fs.promises.mkdir(path.join(project, "src"));
    await Promise.all([
      fs.promises.writeFile(
        path.join(project, "package.json"),
        "{\"private\":true}\n",
      ),
      fs.promises.writeFile(
        path.join(project, "src/value.txt"),
        "before\n",
      ),
      fs.promises.writeFile(
        path.join(project, "src/remove.txt"),
        "remove\n",
      ),
    ]);

    const parsed = parseWorkflow(SOURCE, { fileName: "native.flow.ts" });
    const ref: WorkflowDefinitionRef = {
      id: "user:native",
      namespace: "user",
      name: "native",
      description: parsed.metadata.description,
      input: parsed.metadata.input,
      output: parsed.metadata.output,
      exposure: "human",
      policy: defaultWorkflowRegistryPolicy(root, "user"),
      path: path.join(root, "native.flow.ts"),
      source: SOURCE,
      sourceHash: parsed.sourceHash,
      definitionHash: workflowDefinitionHash("user:native", parsed),
      parsed,
    };
    const snapshot = createWorkflowInvocationSnapshot(ref, {}, {
      authority: "user",
      projectTrusted: true,
    });
    const resources = workflowStaticEffectResources({
      workflow: parsed,
      definitionHash: snapshot.definitionHash,
    });
    const materialized = await materializeWorkflowRun({
      catalog: new WorkflowRunCatalog(root),
      runId: `flow_${"9".repeat(32)}`,
      template: {
        invocation: snapshot,
        staticResources: resources,
        routeSnapshotHash: stableHash("native-routes"),
        contextIdentityHash: stableHash("native-context"),
      },
      cwd: project,
      origin: {
        kind: "interactive",
        authority: "user",
        mode: "await",
        sessionId: "native-candidate-test",
      },
      safety: DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
      createdAt: "2026-07-30T12:00:00.000Z",
    });
    const database = WorkflowRunDatabase.open(materialized.paths.database);
    try {
      database.transitionRun(database.readRun().revision, {
        status: "running",
        at: "2026-07-30T12:00:01.000Z",
      });
      const rootScope = database.readScope(database.readRun().rootScopeId)!;
      const operation = database.claimOperation({
        expectedRevision: database.readRun().revision,
        scopeId: rootScope.scopeId,
        cursor: 0,
        kind: "candidate",
        sourceSite: "native-candidate",
        semanticInputHash: stableHash("native-candidate-input"),
        at: "2026-07-30T12:00:02.000Z",
      }).operation;
      const bodySeed = workflowLaneSeed({
        parentPreviousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
        ownerOperationPath: operation.path,
        ownerKind: "candidate",
        childKind: "candidate-body",
      });
      const body = database.createChildScopes(
        database.readRun().revision,
        operation.operationId,
        [{ kind: "candidate-body", seedKey: bodySeed }],
        "2026-07-30T12:00:03.000Z",
      ).scopes[0]!;
      const workerOperation = database.claimOperation({
        expectedRevision: database.readRun().revision,
        scopeId: body.scopeId,
        cursor: 0,
        kind: "agent",
        sourceSite: "native-worker",
        semanticInputHash: stableHash("native-worker-input"),
        at: "2026-07-30T12:00:03.100Z",
      }).operation;

      const projectStorage = new WorkflowBtrfsProjectStorage(
        materialized.paths.root,
        materialized.runId,
        database,
      );
      const launch = await projectStorage.reconcile();
      const artifacts = new WorkflowArtifactStore(
        materialized.paths.root,
        database,
      );
      const mutations = new WorkflowWorkspaceMutationStore(
        materialized.paths.root,
        database,
        projectStorage.objects,
      );
      const driver = new WorkflowBtrfsCandidateDriver(
        materialized.paths.root,
        database,
        artifacts,
        mutations,
        projectStorage.objects,
      );
      const prepared = await driver.plan({
        run: database.readRun(),
        operation,
        bodyScope: body,
        writeScope: "all-semantic-project-paths",
        signal: new AbortController().signal,
      });
      const workspace = database.createCandidateWorkspace({
        expectedRevision: database.readRun().revision,
        workspaceId: prepared.workspaceId,
        candidateOperationId: operation.operationId,
        bodyScopeId: body.scopeId,
        baseObjectId: prepared.baseObjectId,
        baseLineageHash: prepared.baseLineageHash,
        inheritedMutationHead: prepared.inheritedMutationHead,
        writeScope: prepared.writeScope,
        writeScopeHash: prepared.writeScopeHash,
        initialActionId: prepared.initialActionId,
        initialObjectId: prepared.initialObjectId,
        at: "2026-07-30T12:00:04.000Z",
      });
      const handle = await driver.describe({
        record: workspace,
        signal: new AbortController().signal,
      });
      expect(handle.object).toMatchObject({
        role: "workspace",
        lifecycle: "active",
        authority: { readOnly: false },
      });
      database.insertAttempt(database.readRun().revision, {
        attemptId: "attempt_native_candidate",
        runId: materialized.runId,
        operationId: workerOperation.operationId,
        number: 1,
        effect: "agent",
        executionId: "execution_native_candidate",
        status: "running",
        usage: {},
        createdAt: "2026-07-30T12:00:04.100Z",
        updatedAt: "2026-07-30T12:00:04.100Z",
      });

      await mutations.execute({
        workspaceId: workspace.workspaceId,
        executionId: "execution_native_candidate",
        attemptId: "attempt_native_candidate",
        toolCallId: "call_native_edit",
        toolName: "edit",
        payload: {
          path: "/workspace/src/value.txt",
          oldText: "before",
          newText: "after",
        },
        cwd: handle.cwd,
      });
      await mutations.execute({
        workspaceId: workspace.workspaceId,
        executionId: "execution_native_candidate",
        attemptId: "attempt_native_candidate",
        toolCallId: "call_native_delete",
        toolName: "delete_file",
        payload: {
          path: "/workspace/src/remove.txt",
        },
        cwd: handle.cwd,
      });
      expect(await fs.promises.readFile(
        path.join(handle.root, "src/value.txt"),
        "utf8",
      )).toBe("after\n");
      await expect(fs.promises.lstat(
        path.join(handle.root, "src/remove.txt"),
      )).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.promises.readFile(
        path.join(project, "src/value.txt"),
        "utf8",
      )).toBe("before\n");
      await expect(fs.promises.readFile(
        path.join(project, "src/remove.txt"),
        "utf8",
      )).resolves.toBe("remove\n");

      const checkpoint = await driver.checkpoint({
        run: database.readRun(),
        operation: workerOperation,
        workspace: database.readCandidateWorkspace(workspace.workspaceId)!,
        signal: new AbortController().signal,
      });
      database.insertWorkspaceCheckpoint(
        database.readRun().revision,
        checkpoint,
      );
      expect(database.readSubvolumeObject(checkpoint.checkpointObjectId))
        .toMatchObject({
          role: "checkpoint",
          authority: { readOnly: true },
        });
      database.completeAttempt({
        expectedRevision: database.readRun().revision,
        attemptId: "attempt_native_candidate",
        status: "completed",
        usage: {},
        at: "2026-07-30T12:00:04.200Z",
      });
      const semanticKey = stableHash("native-worker-semantic");
      const workerResult = { changed: true };
      database.settleEffect({
        expectedRevision: database.readRun().revision,
        operationId: workerOperation.operationId,
        semanticKey,
        outcome: "success",
        completionAuthority: "finish-work",
        replayPolicy: "workspace",
        result: workerResult,
        postWorkspaceCheckpointId: checkpoint.checkpointId,
        at: "2026-07-30T12:00:04.300Z",
      });
      const workerCallKey = workflowFreshCallKey({
        runId: materialized.runId,
        previousCallKey: bodySeed,
        operation: {
          path: workerOperation.path,
          kind: workerOperation.kind,
          semanticInputHash: workerOperation.semanticInputHash,
        },
        semanticKey,
        outcome: "success",
        completionAuthority: "finish-work",
        replayPolicy: "workspace",
        result: workerResult,
      });
      database.completeCall({
        expectedRevision: database.readRun().revision,
        operationId: workerOperation.operationId,
        previousCallKey: bodySeed,
        semanticKey,
        callKey: workerCallKey,
        outcome: "success",
        completionAuthority: "finish-work",
        replayPolicy: "workspace",
        result: workerResult,
        postWorkspaceCheckpointId: checkpoint.checkpointId,
        at: "2026-07-30T12:00:04.400Z",
      });

      database.completeScope({
        expectedRevision: database.readRun().revision,
        scopeId: body.scopeId,
        status: "completed",
        terminalKey: workerCallKey,
        at: "2026-07-30T12:00:05.000Z",
      });
      const frozen = await driver.freeze({
        run: database.readRun(),
        operation,
        workspace: database.readCandidateWorkspace(workspace.workspaceId)!,
        output: { ok: true },
        signal: new AbortController().signal,
      });
      const candidate = database.freezeCandidate({
        expectedRevision: database.readRun().revision,
        workspaceId: workspace.workspaceId,
        bodyTerminalKey: workerCallKey,
        finalObjectId: frozen.finalObjectId,
        mutationHead: frozen.mutationHead,
        lineageHash: frozen.lineageHash,
        output: { ok: true },
        pathStates: frozen.pathStates,
        authorityArtifactDigest: frozen.authorityArtifact.digest,
        changesArtifactDigest: frozen.changesArtifact.digest,
        at: "2026-07-30T12:00:06.000Z",
      });
      expect(candidate).toMatchObject({
        finalObjectId: frozen.finalObjectId,
        changedPaths: ["src/remove.txt", "src/value.txt"],
      });
      const candidateObject = database.readSubvolumeObject(
        candidate.finalObjectId,
      )!;
      expect(candidateObject).toMatchObject({
        role: "candidate",
        authority: { readOnly: true },
      });

      await fs.promises.writeFile(
        path.join(project, "unrelated.txt"),
        "preserve\n",
      );
      await applyWorkflowCandidatePaths({
        sourceRoot: project,
        sourceAuthority: database.readProjectBinding()!.liveAuthority,
        candidateRoot: projectStorage.objects.objectPath(candidateObject),
        candidateAuthorityHash: candidateObject.bindingHash,
        pathStates: candidate.pathStates,
        helper: projectStorage.helper,
        signal: new AbortController().signal,
      });
      expect(await fs.promises.readFile(
        path.join(project, "src/value.txt"),
        "utf8",
      )).toBe("after\n");
      await expect(fs.promises.lstat(
        path.join(project, "src/remove.txt"),
      )).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.promises.readFile(
        path.join(project, "unrelated.txt"),
        "utf8",
      )).toBe("preserve\n");
      expect(launch.launch.objectId).toBe(
        database.readProjectBinding()!.launchObjectId,
      );
      database.validateIntegrity();
    } finally {
      database.close();
    }
  }, 30_000);
});
