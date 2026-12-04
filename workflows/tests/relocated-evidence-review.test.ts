import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { semanticRuntimeFixture, SEMANTIC_TEST_AT as AT } from "./fixtures/semantic-runtime.js";
import { WorkflowRunDatabaseReader } from "../src/persistence/run-database.js";
import { materializeAgentEvidence, finalizeAgentEvidence } from "../src/evidence/agent-evidence.js";
import { agentCheckpoint } from "../src/evidence/agent-checkpoint.js";
import { stableHash } from "../src/utils/hashes.js";
import { readWorkflowRunProjection } from "../src/projection/run-projection.js";

const SOURCE = `
import { agent, schema as s, workflow } from "pi/workflows";
const inspect = agent({ profile: "user:probe", access: "read", output: s.object({}) });
export default workflow({
  description: "Agent handoff, then completion.", input: s.object({}), output: s.object({}),
  async run(flow, _input) {
    await flow.agent(inspect, { prompt: "Inspect the exact source" });
    return {};
  }
});`;
const HASH = stableHash("synthetic capture authority");

it("validates a relocated real database against its held original handoff and refuses corruption", async () => {
  // Evidence publication requires reflinks; the guest source is Btrfs, /tmp is not.
  const f = await semanticRuntimeFixture(SOURCE, "relocated-evidence", { temporaryRoot: process.cwd() });
  let directory: fs.promises.FileHandle | undefined;
  let reader: WorkflowRunDatabaseReader | undefined;
  try {
    const outcome = await f.runtime({
      agent: { async execute(request) {
        const executionId = request.attempt.executionId!;
        const notes = path.join(f.runDirectory, "notes");
        await fs.promises.mkdir(path.join(notes, "current/notes"), { recursive: true });
        const session = path.join(f.runDirectory, "session.jsonl");
        await fs.promises.writeFile(session, '{"type":"session"}\n');
        const evidence = await materializeAgentEvidence({
          runDir: f.runDirectory, database: f.database, operation: request.operation, executionId,
          instruction: request.prompt, notesDirectory: path.join(notes, "current/notes"), authority: {},
        });
        const checkpoint = agentCheckpoint({
          runId: f.runId, operationId: request.operation.operationId,
          attemptId: request.attempt.attemptId, executionId,
          capture: { format: "pi-workflow-private-checkpoint-complete", runId: f.runId,
            admissionHash: HASH, intentHash: HASH, observationHash: HASH, accountingHash: HASH,
            objectName: `obj_${"a".repeat(32)}`, generation: 1, disposition: "captured-not-accepted" },
        });
        const finish = { toolCallId: "finish", schemaHash: HASH, outputSchemaHash: stableHash(request.descriptor.output),
          value: {}, handoff: "Inspect the preserved evidence", artifacts: [], committedAt: AT };
        const boundary = await finalizeAgentEvidence({
          evidence, transcriptSource: session, notesRoot: notes, runDir: f.runDirectory, database: f.database,
          operation: request.operation, attempt: request.attempt, checkpoint, finish,
          usage: {}, transcriptComplete: true, artifacts: [],
        });
        f.database.recordAgentHandoff({
          operationId: request.operation.operationId, attemptId: request.attempt.attemptId, executionId,
          toolCallId: finish.toolCallId, instructionHash: boundary.instructionHash,
          outputSchemaHash: boundary.outputSchemaHash, finishSchemaHash: boundary.finishSchemaHash,
          evidenceBoundaryHash: boundary.hash, checkpointId: checkpoint.checkpointId,
          output: finish.value, handoff: finish.handoff, committedAt: AT,
        });
        return { finish: { receiptId: finish.toolCallId, outputSchemaHash: finish.outputSchemaHash,
          output: finish.value, handoff: finish.handoff }, checkpoint: checkpoint as never, usage: {} };
      } },
    }).run();
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: "completed" });
    const operation = f.database.listOperations().find(operation => operation.kind === "agent")!;
    expect(f.database.readAgentHandoff(operation.operationId)).toBeDefined();
    // The overview carries the start of the handoff for receipts and the console.
    expect(readWorkflowRunProjection(f.database, f.invocation).operations
      .find(entry => entry.operationId === operation.operationId)?.handoff).toBe("Inspect the preserved evidence");
    f.database.validateIntegrity();
    f.database.checkpointForHandoff();
    const snapshot = path.join(path.dirname(f.runDirectory), "validation.sqlite");
    await fs.promises.copyFile(f.database.databasePath, snapshot);
    f.database.close();
    directory = await fs.promises.open(f.runDirectory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const moved = `${f.runDirectory}-moved`;
    await fs.promises.rename(f.runDirectory, moved);
    await fs.promises.mkdir(f.runDirectory); // Namespace substitution cannot redirect the held root.
    reader = WorkflowRunDatabaseReader.open(snapshot);
    expect(() => reader!.validateIntegrity()).toThrow("Agent evidence boundary");
    reader.close();
    reader = WorkflowRunDatabaseReader.open(snapshot, { evidenceRunRoot: `/proc/self/fd/${directory.fd}` });
    expect(() => reader!.validateIntegrity()).not.toThrow();
    const handoff = reader.readAgentHandoff(operation.operationId)!;
    const instruction = path.join(moved, "evidence/agents", handoff.operationId, "current/instruction.md");
    await fs.promises.chmod(instruction, 0o600);
    await fs.promises.writeFile(instruction, "corrupt the original body");
    expect(() => reader!.validateIntegrity()).toThrow();
  } finally {
    reader?.close();
    await directory?.close();
    await f.close();
  }
});

it("refuses relative evidence roots before opening a database", () => {
  expect(() => WorkflowRunDatabaseReader.open("/nonexistent/run.sqlite", { evidenceRunRoot: "relative" }))
    .toThrow("must be absolute");
});
