import type { WorkflowReferenceIdentity } from "../definition/workflow-language.js";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import type { WorkflowProjectBindingRecord } from "../persistence/run-database-types.js";
import type { JsonObject } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { WorkflowControlAuthorityRegistry } from "./control-authority.js";

interface WorkflowLaunchSemanticAuthority extends JsonObject {
  objectId: string;
  authorityHash: string;
}

/**
 * The workspace authority exposed by the runtime.
 *
 * Mutation work uses the proposal lifecycle. Ordinary workflows receive this
 * immutable launch reference and cannot manufacture mutable workspace authority.
 */
export class WorkflowLaunchAuthority {
  readonly snapshot: object;
  private readonly semanticAuthority: WorkflowLaunchSemanticAuthority;

  constructor(
    readonly database: WorkflowRunDatabase,
    readonly authority: WorkflowControlAuthorityRegistry,
    proposalSource?: {
      objectId: string;
      authorityHash: string;
    },
  ) {
    const run = database.readRun();
    const project = requireProjectBinding(database, run.runId);
    const launch = proposalSource
      ? exactProposalSource(project.bootstrapFormat, proposalSource)
      : exactManagedLaunch(database, run.runId, project.launchObjectId);
    this.semanticAuthority = launch;
    const privateAuthority = Object.freeze({
      runId: run.runId,
      launchObjectId: launch.objectId,
      projectBindingHash: project.bindingHash,
    });
    const identity: WorkflowReferenceIdentity = {
      kind: "launch-snapshot",
      authorityId: `launch-${launch.objectId.slice(4)}`,
      authorityHash: stableHash(privateAuthority),
    };
    this.snapshot = authority.reference(
      identity,
      {},
      privateAuthority,
    );
  }

  launchAuthority(): JsonObject {
    return structuredClone(this.semanticAuthority);
  }
}

function exactManagedLaunch(
  database: WorkflowRunDatabase,
  runId: string,
  objectId: string,
): WorkflowLaunchSemanticAuthority {
  const launch = database.readSubvolumeObject(objectId);
  if (
    !launch
    || launch.runId !== runId
    || launch.role !== "launch"
    || launch.lifecycle === "deleted"
    || launch.lifecycle === "quarantined"
  ) {
    throw new Error("Workflow launch object is unavailable");
  }
  return {
    objectId: launch.objectId,
    authorityHash: launch.bindingHash,
  };
}

function exactProposalSource(
  bootstrapFormat: string,
  source: { objectId: string; authorityHash: string },
): WorkflowLaunchSemanticAuthority {
  if (
    bootstrapFormat !== "pi-workflow-ancestor-source"
    || !/^obj_[a-f0-9]{32}$/u.test(source.objectId)
    || !/^sha256:[a-f0-9]{64}$/u.test(source.authorityHash)
  ) {
    throw new Error("Workflow proposal launch source is unavailable");
  }
  return {
    objectId: source.objectId,
    authorityHash: source.authorityHash,
  };
}

function requireProjectBinding(
  database: WorkflowRunDatabase,
  runId: string,
): WorkflowProjectBindingRecord {
  const project = database.readProjectBinding();
  if (!project || project.runId !== runId) {
    throw new Error("Workflow project binding is unavailable");
  }
  return project;
}
