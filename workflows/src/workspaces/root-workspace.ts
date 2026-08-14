import type {
  WorkflowSubvolumeActionRecord,
  WorkflowSubvolumeObjectRecord,
} from "../persistence/run-database-types.js";
import { stableHash } from "../utils/hashes.js";
import type {
  WorkflowBtrfsLaunchAuthority,
  WorkflowBtrfsProjectStorage,
} from "./btrfs-project-storage.js";
import type {
  WorkflowWorkspaceGraph,
} from "./workspace-graph.js";

const RUN_ID = /^flow_[a-f0-9]{32}$/u;
const SCOPE_ID = /^scope_[a-f0-9]{32}$/u;
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;

export interface WorkflowRootWorkspaceIdentity {
  actionId: string;
  objectId: string;
  lineageHash: string;
}

export function workflowHasAgentOperations(
  workflow: { operations: readonly { method: string }[] },
): boolean {
  return workflow.operations.some(operation => operation.method === "agent");
}

export function deriveWorkflowRootWorkspaceIdentity(input: {
  runId: string;
  rootScopeId: string;
  sourceObjectId: string;
  sourceBindingHash: string;
}): WorkflowRootWorkspaceIdentity {
  if (!RUN_ID.test(input.runId)
    || !SCOPE_ID.test(input.rootScopeId)
    || !OBJECT_ID.test(input.sourceObjectId)
    || !/^sha256:[a-f0-9]{64}$/u.test(input.sourceBindingHash)) {
    throw new TypeError("Root workspace source identity is invalid");
  }
  const seed = {
    runId: input.runId,
    rootScopeId: input.rootScopeId,
    sourceObjectId: input.sourceObjectId,
    sourceBindingHash: input.sourceBindingHash,
  };
  return {
    actionId: `subvol_action_${stableHash({
      format: "pi-workflow-root-workspace-action",
      ...seed,
    }).slice(7, 39)}`,
    objectId: `obj_${stableHash({
      format: "pi-workflow-root-workspace-object",
      ...seed,
    }).slice(7, 39)}`,
    lineageHash: stableHash({
      format: "pi-workflow-root-workspace-lineage",
      ...seed,
    }),
  };
}

/**
 * Derive and durably register the ordinary run's single root W from launch Q.
 *
 * The object store owns the snapshot intent and receipt. Repeating this call
 * after coordinator failure recovers that exact action and object.
 */
export async function openWorkflowOrdinaryRootWorkspace(input: {
  storage: Pick<
    WorkflowBtrfsProjectStorage,
    "runId" | "catalog" | "objects"
  >;
  launch: WorkflowBtrfsLaunchAuthority;
  rootScopeId: string;
  graph: Pick<WorkflowWorkspaceGraph, "openRootWorkspace">;
  signal: AbortSignal;
}): Promise<WorkflowSubvolumeObjectRecord> {
  input.signal.throwIfAborted();
  const source = input.launch.launch;
  if (
    input.storage.runId !== input.launch.binding.runId
    || source.runId !== input.storage.runId
    || source.objectId !== input.launch.binding.launchObjectId
    || source.role !== "launch"
    || source.lifecycle !== "retained"
    || source.sourceObjectId !== undefined
    || !source.authority.readOnly
  ) {
    throw new Error("Ordinary workflow Q changed durable authority");
  }
  const sourceInspection = await input.storage.objects.validateObject(
    source,
    input.signal,
  );
  if (!sourceInspection.readOnly
    || sourceInspection.subvolumeUuid !== source.authority.subvolumeUuid) {
    throw new Error("Ordinary workflow Q is not immutable");
  }

  const identity = deriveWorkflowRootWorkspaceIdentity({
    runId: input.storage.runId,
    rootScopeId: input.rootScopeId,
    sourceObjectId: source.objectId,
    sourceBindingHash: source.bindingHash,
  });
  assertSingleRootWorkspaceAction(
    input.storage.catalog.listSubvolumeActions(),
    identity,
    input.rootScopeId,
  );
  const workspace = await input.storage.objects.createSnapshot({
    actionId: identity.actionId,
    objectId: identity.objectId,
    source: { kind: "object", objectId: source.objectId },
    role: "workspace",
    lifecycle: "active",
    readOnly: false,
    ownerKind: "workspace",
    ownerId: input.rootScopeId,
    signal: input.signal,
  });
  assertSingleRootWorkspaceAction(
    input.storage.catalog.listSubvolumeActions(),
    identity,
    input.rootScopeId,
  );
  const inspection = await input.storage.objects.validateObject(
    workspace,
    input.signal,
  );
  if (
    workspace.objectId !== identity.objectId
    || workspace.creationActionId !== identity.actionId
    || workspace.sourceObjectId !== source.objectId
    || workspace.role !== "workspace"
    || workspace.lifecycle !== "active"
    || workspace.authority.readOnly
    || inspection.readOnly
    || inspection.parentUuid !== sourceInspection.subvolumeUuid
    || workspace.authority.parentUuid !== source.authority.subvolumeUuid
  ) {
    throw new Error("Ordinary workflow W is not an exact derivative of Q");
  }
  await input.graph.openRootWorkspace({
    objectId: workspace.objectId,
    roots: [{
      semanticPath: ".",
      objectParent: input.storage.objects.treesDir,
      projectRelative: ".",
      path: input.storage.objects.objectPath(workspace),
      inspection,
    }],
    lineageHash: identity.lineageHash,
    generationAnchorHash: workspace.bindingHash,
    signal: input.signal,
  });
  return workspace;
}

function assertSingleRootWorkspaceAction(
  actions: readonly WorkflowSubvolumeActionRecord[],
  identity: WorkflowRootWorkspaceIdentity,
  rootScopeId: string,
): void {
  const rootActions = actions.filter(action =>
    action.ownerKind === "workspace");
  if (
    rootActions.length > 1
    || rootActions.some(action =>
      action.actionId !== identity.actionId
      || action.objectId !== identity.objectId
      || action.targetRole !== "workspace"
      || action.ownerId !== rootScopeId)
  ) {
    throw new Error("Ordinary workflow has conflicting root W authority");
  }
}
