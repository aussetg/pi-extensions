import type { ParsedWorkflow } from "./workflow-types.js";
import { WORKFLOW_RUNTIME_API_HASH } from "./workflow-language.js";
import type { WorkflowId } from "../registry/structured-workflows.js";
import { stableHash } from "../utils/hashes.js";

/**
 * Identity of the reviewed program consumed by the semantic runtime.
 * Keep this module free of the TypeScript frontend so sealed proposal
 * coordinators can validate authority without loading a compiler.
 */
export function workflowDefinitionHash(
  workflowId: WorkflowId,
  parsed: Pick<
    ParsedWorkflow,
    | "sourceHash"
    | "metadata"
    | "descriptors"
    | "operations"
    | "helpers"
    | "review"
    | "transform"
  >,
): string {
  return stableHash({
    workflowId,
    sourceHash: parsed.sourceHash,
    runtimeApiHash: WORKFLOW_RUNTIME_API_HASH,
    metadata: parsed.metadata,
    descriptors: parsed.descriptors,
    operations: parsed.operations,
    helpers: parsed.helpers,
    review: parsed.review,
    transform: parsed.transform,
  });
}
