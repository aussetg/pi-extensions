import { stableHash } from "../utils/hashes.js";

const RUN_ID = /^flow_[a-f0-9]{32}$/u;
const SCOPE_ID = /^scope_[a-f0-9]{32}$/u;
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;

export interface WorkflowRootWorkspaceIdentity {
  actionId: string;
  objectId: string;
  lineageHash: string;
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
