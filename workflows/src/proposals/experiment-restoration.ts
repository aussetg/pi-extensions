import type {
  WorkflowRunDatabaseReader,
} from "../persistence/run-database.js";
import { stableHash } from "../utils/hashes.js";
import {
  workflowWorkspaceReplacementReceiptHash,
} from "../workspaces/workspace-graph.js";
import type {
  ProposalExperimentRestorationFact,
} from "./experiment-domain.js";

type RestorationReader = Pick<
  WorkflowRunDatabaseReader,
  | "readPhysicalWorkspaceCheckpoint"
  | "readWorkspaceGeneration"
  | "readWorkspaceReplacementByOperation"
>;

export function readProposalExperimentRestoration(
  database: RestorationReader,
  operationId: string,
): ProposalExperimentRestorationFact | undefined {
  const replacement = database.readWorkspaceReplacementByOperation(
    operationId,
  );
  if (!replacement) return undefined;
  const generation = database.readWorkspaceGeneration(
    replacement.newGenerationId,
  );
  const source = database.readPhysicalWorkspaceCheckpoint(
    replacement.sourceCheckpointId,
  );
  const target = database.readPhysicalWorkspaceCheckpoint(
    replacement.targetCheckpointId,
  );
  if (!generation || !source || !target) {
    throw new Error(
      "Proposal experiment restoration lost its physical evidence",
    );
  }
  const identity = {
    format: "pi-workflow-workspace-replacement",
    runId: replacement.runId,
    scopeId: replacement.scopeId,
    operationId: replacement.operationId,
    sourceCheckpointId: replacement.sourceCheckpointId,
    targetCheckpointId: replacement.targetCheckpointId,
  };
  const { recordHash: replacementRecordHash, ...replacementBody } =
    replacement;
  const {
    recordHash: generationRecordHash,
    roots,
    ...generationBody
  } = generation;
  if (
    replacement.operationId !== operationId
    || replacement.state !== "retired"
    || replacement.replacementId !== `replacement_${
      stableHash(identity).slice(7, 39)
    }`
    || replacement.newGenerationId !== `generation_${
      stableHash({ ...identity, kind: "generation" }).slice(7, 39)
    }`
    || replacement.newObjectId !== `obj_${
      stableHash({ ...identity, kind: "object" }).slice(7, 39)
    }`
    || replacementRecordHash !== stableHash({
      format: "pi-workflow-workspace-replacement-record",
      ...replacementBody,
    })
    || generation.generationId !== replacement.newGenerationId
    || generation.runId !== replacement.runId
    || generation.scopeId !== replacement.scopeId
    || generation.objectId !== replacement.oldObjectId
    || generation.sourceCheckpointId !== target.checkpointId
    || generationRecordHash !== stableHash({
      format: "pi-workflow-workspace-generation",
      ...generationBody,
    })
    || roots.length < 1
    || roots.some(root => {
      const { rootHash, ...body } = root;
      return rootHash !== stableHash({
        format: "pi-workflow-workspace-generation-root",
        ...body,
      });
    })
    || source.runId !== replacement.runId
    || target.runId !== replacement.runId
    || source.scopeId !== replacement.scopeId
    || target.scopeId !== replacement.scopeId
  ) {
    throw new Error(
      "Proposal experiment restoration changed physical identity",
    );
  }
  return {
    sourceCheckpointId: source.checkpointId,
    sourceCheckpointHash: source.checkpointHash,
    targetCheckpointId: target.checkpointId,
    targetCheckpointHash: target.checkpointHash,
    receiptHash: workflowWorkspaceReplacementReceiptHash({
      replacementId: replacement.replacementId,
      generationId: generation.generationId,
      targetCheckpointHash: target.checkpointHash,
      authorityHash: generation.authorityHash,
    }),
  };
}
