import type { WorkflowReferenceIdentity } from "../definition/workflow-language.js";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import type { WorkflowProjectBindingRecord } from "../persistence/run-database-types.js";
import type { JsonObject } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { WorkflowControlAuthorityRegistry } from "./control-authority.js";

/**
 * The workspace authority exposed by the runtime.
 *
 * Mutation work uses the proposal lifecycle. Ordinary workflows receive this
 * immutable launch reference and cannot manufacture mutable workspace authority.
 */
export class WorkflowLaunchAuthority {
  readonly snapshot: object;
  private readonly semanticAuthority: JsonObject;

  constructor(
    readonly database: WorkflowRunDatabase,
    readonly authority: WorkflowControlAuthorityRegistry,
  ) {
    const run = database.readRun();
    const project = requireProjectBinding(database, run.runId);
    const launch = database.readSubvolumeObject(project.launchObjectId);
    if (
      !launch
      || launch.runId !== run.runId
      || launch.role !== "launch"
      || launch.lifecycle === "deleted"
      || launch.lifecycle === "quarantined"
    ) {
      throw new Error("Workflow launch object is unavailable");
    }
    this.semanticAuthority = {
      objectId: launch.objectId,
      authorityHash: launch.bindingHash,
    };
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
