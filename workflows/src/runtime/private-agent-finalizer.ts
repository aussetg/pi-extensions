import fs from "node:fs";
import path from "node:path";
import { WorkflowRunDatabase } from "../persistence/run-database.js";
import { completeWorkflowOperations } from "../persistence/complete-operations.js";
import { WorkflowArtifactStore } from "../artifacts/store.js";
import { AgentProtocolServer } from "../agents/sdk-protocol-server.js";
import { agentCheckpoint } from "../evidence/agent-checkpoint.js";
import { finalizeAgentEvidence, type AgentBoundaryArtifact } from "../evidence/agent-evidence.js";
import { stableHash } from "../utils/hashes.js";
import type { PrivateCheckpointReceipt } from "./private-workspace.js";
import type { PrivateSemanticResult } from "./private-semantic.js";
import { READ } from "./held.js";

/** Finalize one scoped agent inside unprivileged control. The owner supplies
 * the capture from held private state after drain; this parser grants no
 * physical permission, constructs no SDK executor and settles no effect. */
export async function finalizePrivateAgentCompletion(
  runDirectory: string, capture: PrivateCheckpointReceipt,
  scoped: { operationId: string; notesRoot: string }, signal?: AbortSignal,
): Promise<PrivateSemanticResult> {
  if (process.geteuid?.() === 0) throw new Error("Private agent finalization must run unprivileged");
  signal?.throwIfAborted();
  const database = WorkflowRunDatabase.open(path.join(runDirectory, "run.sqlite"));
  const errors: unknown[] = [];
  let result: PrivateSemanticResult | undefined;
  try {
    database.validateIntegrity();
    const run = database.readRun(), operations = completeWorkflowOperations(database);
    const operation = operations.find(operation => operation.operationId === scoped.operationId);
    if (!operation || operation.kind !== "agent" || run.status !== "running") {
      throw new Error(`Private finalizer for run ${run.runId} requires running agent ${scoped.operationId}`);
    }
    const completion = database.readAgentCompletion(operation.operationId);
    if (!completion || !completion.transcriptComplete || completion.finalization !== "scope-local"
      || operation.status !== "running" || database.readAgentHandoff(operation.operationId)) {
      throw new Error(`Private finalizer for run ${run.runId} lacks the durable SDK completion of ${operation.operationId}`);
    }
    const output = completion.finish.value;
    if (!output || typeof output !== "object" || Array.isArray(output)) throw new Error("Private finalizer requires structured SDK output");
    const attempt = database.readAttempt(completion.attemptId);
    if (!attempt || attempt.status !== "running" || attempt.executionId !== completion.executionId) {
      throw new Error("Private finalizer changed SDK attempt");
    }
    const checkpoint = agentCheckpoint({ runId: run.runId, operationId: operation.operationId,
      attemptId: attempt.attemptId, executionId: completion.executionId, capture });
    const artifacts = new WorkflowArtifactStore(runDirectory, database);
    const protocol = new AgentProtocolServer(runDirectory, database, artifacts);
    // Receipt readers only: no authorization, listener or SDK session is opened.
    const finish = await protocol.finish(completion.executionId);
    if (stableHash(finish ?? null) !== stableHash(completion.finish)) {
      throw new Error("Private finalizer finish differs from durable completion");
    }
    const session = await artifacts.read(completion.sessionArtifactDigest);
    if (session.record.kind !== "agent-session") throw new Error("Private finalizer session artifact changed kind");
    const hostRoot = path.join(runDirectory, "evidence", "agents", operation.operationId);
    const indexFile = await fs.promises.open(path.join(hostRoot, "index.json"), READ);
    let indexError: unknown;
    try {
      const stat = await indexFile.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error("Private finalizer input index refused");
      const bytes = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await indexFile.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== stat.size) throw new Error("Private finalizer input index changed size");
      const { hash, ...body } = JSON.parse(bytes.subarray(0, bytesRead).toString());
      if (hash !== completion.inputIndexHash || stableHash(body) !== hash) {
        throw new Error("Private finalizer input index changed identity");
      }
    } catch (error) { indexError = error; throw error; }
    finally {
      try { await indexFile.close(); } catch (error) {
        if (indexError) throw new AggregateError([indexError, error], "Finalizer index read and close failed");
        throw error;
      }
    }
    const published = await protocol.published(completion.executionId);
    const evidenceArtifacts: AgentBoundaryArtifact[] = [];
    for (const [ordinal, artifact] of published.entries()) {
      const stored = await artifacts.read(artifact);
      evidenceArtifacts.push({ role: "evidence", ordinal, artifact: stored.record, bodyPath: stored.bodyPath });
    }
    signal?.throwIfAborted();
    const boundary = await finalizeAgentEvidence({
      runDir: runDirectory, database, operation, attempt, finish: completion.finish, checkpoint,
      evidence: { hostRoot, inputIndexHash: completion.inputIndexHash },
      transcriptSource: session.bodyPath, notesRoot: scoped.notesRoot, usage: completion.usage,
      ...(completion.resources ? { resources: completion.resources } : {}),
      transcriptComplete: completion.transcriptComplete, artifacts: evidenceArtifacts,
    });
    signal?.throwIfAborted();
    database.recordAgentHandoff({
      operationId: operation.operationId, attemptId: attempt.attemptId, executionId: completion.executionId,
      toolCallId: completion.finish.toolCallId, instructionHash: boundary.instructionHash,
      outputSchemaHash: boundary.outputSchemaHash, finishSchemaHash: boundary.finishSchemaHash,
      evidenceBoundaryHash: boundary.hash, checkpointId: checkpoint.checkpointId,
      output, handoff: completion.finish.handoff,
      committedAt: completion.finish.committedAt,
    });
    database.validateIntegrity();
    signal?.throwIfAborted();
    result = { outcome: { status: "waiting", failure:
      { code: "agent-awaiting-finalization", operationId: operation.operationId, retryable: false } }, finalizedAgent: {
      operationId: operation.operationId, attemptId: attempt.attemptId, executionId: completion.executionId,
      checkpointId: checkpoint.checkpointId, checkpointHash: checkpoint.checkpointHash,
    } };
  } catch (error) { errors.push(error); }
  finally { try { database.close(); } catch (error) { errors.push(error); } }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "Private agent finalization failed; retain for reconciliation");
  return result!;
}
