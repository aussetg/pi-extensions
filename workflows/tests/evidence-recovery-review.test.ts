import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { materializeAgentEvidence, finalizeAgentEvidence, readAgentEvidenceBoundary } from "../src/evidence/agent-evidence.js";
import { agentCheckpoint } from "../src/evidence/agent-checkpoint.js";
import { stableHash } from "../src/utils/hashes.js";
import { stableJson } from "../src/utils/stable-json.js";

const id = (prefix: string, name: string) => `${prefix}_${stableHash(name).slice(7, 39)}`;
const HASH = stableHash("authority"), AT = "2026-10-04T12:00:00.000Z";

async function producerFixture() {
  // Storage copies deliberately require reflinks; the identified guest source
  // is on Btrfs, whereas /tmp is tmpfs.
  const root = await fs.promises.mkdtemp(path.join(process.cwd(), ".evidence-review-"));
  const runId = id("flow", "run"), scopeId = id("scope", "root");
  const operation = { runId, operationId: id("operation", "producer"), scopeId, ordinal: 0,
    cursor: 0, path: "run/producer", kind: "agent", status: "completed", result: { output: {} } };
  const attempt = { runId, operationId: operation.operationId, attemptId: id("attempt", "producer"),
    executionId: id("execution", "producer") };
  const checkpoint = agentCheckpoint({
    runId, operationId: operation.operationId, attemptId: attempt.attemptId, executionId: attempt.executionId,
    capture: { format: "pi-workflow-private-checkpoint-complete", runId, admissionHash: HASH,
      intentHash: HASH, observationHash: HASH, accountingHash: HASH, objectName: id("obj", "capture"),
      generation: 1, disposition: "captured-not-accepted" },
  });
  const database = {
    readRun: () => ({ runId }), readScope: () => ({ scopeId }),
    listOperations: () => [operation], listWorkspaceEdges: () => [],
    readAgentTelemetry: () => undefined, listRecentAgentActivities: () => [],
  };
  const input = { runDir: root, database: database as never, operation: operation as never,
    executionId: attempt.executionId, instruction: "Exact instruction", notesDirectory: path.join(root, "notes"),
    authority: {} };
  const evidence = await materializeAgentEvidence(input);
  const notesRoot = path.join(root, "sdk-notes");
  await fs.promises.mkdir(path.join(notesRoot, "current/notes"), { recursive: true });
  const names = ["a.md", "B.md", "!note.md", "é.md", "nested/Ω.md", "nested/𐀀.md", "nested/\uE000.md"];
  for (const name of names) {
    const target = path.join(notesRoot, "current/notes", name);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, name);
  }
  const transcriptSource = path.join(root, "session.jsonl");
  await fs.promises.writeFile(transcriptSource, '{"type":"session"}\n');
  const finalInput = { evidence, transcriptSource, notesRoot, runDir: root, database: database as never,
    operation: operation as never, attempt: attempt as never, checkpoint,
    finish: { toolCallId: "finish", schemaHash: HASH, outputSchemaHash: HASH, value: {},
      handoff: "Committed handoff", artifacts: [], committedAt: AT },
    usage: {}, transcriptComplete: true, artifacts: [] };
  const boundary = await finalizeAgentEvidence(finalInput);
  const handoff = { ...boundary, evidenceBoundaryHash: boundary.hash };
  Object.assign(database, { readAgentHandoff: () => handoff });
  const receiver = { ...input, executionId: id("execution", "receiver"),
    operation: { ...operation, operationId: id("operation", "receiver"), cursor: 1 } as never,
    resolveWorkspace: async () => ({ checkpointId: checkpoint.checkpointId, root: path.join(root, "snapshot") }) };
  return { root, boundary, receiver, finalInput };
}

describe("canonical and recoverable agent evidence", () => {
  it("finalizes and rereads mixed Unicode note names in UTF-8 order", async () => {
    const f = await producerFixture();
    try {
      const paths = f.boundary.files.map(file => file.path);
      expect(paths).toEqual([...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
      expect(paths.filter(p => p.startsWith("current/notes/"))).toHaveLength(7);
      expect(await finalizeAgentEvidence(f.finalInput)).toEqual(f.boundary);
      expect(await readAgentEvidenceBoundary(f.finalInput.evidence.hostRoot)).toEqual(f.boundary);
    } finally { await fs.promises.rm(f.root, { recursive: true, force: true }); }
  });

  it("materializes the same predecessor twice without changing its index", async () => {
    const f = await producerFixture();
    try {
      const first = await materializeAgentEvidence(f.receiver);
      const second = await materializeAgentEvidence(f.receiver);
      expect(second).toEqual(first);
      expect(second.workspaceMounts).toHaveLength(1);
      expect(second.inputs[0]?.checkpointId).toBe(f.boundary.checkpointId);
    } finally { await fs.promises.rm(f.root, { recursive: true, force: true }); }
  });

  it.each(["symlink", "file", "contents", "mode"])("refuses a %s replacing the owned mountpoint", async kind => {
    const f = await producerFixture();
    try {
      const evidence = await materializeAgentEvidence(f.receiver);
      const mount = path.join(evidence.hostRoot, "incoming", evidence.inputs[0]!.id, "workspace");
      if (kind === "contents") await fs.promises.writeFile(path.join(mount, "foreign"), "preserve");
      else if (kind === "mode") await fs.promises.chmod(mount, 0o755);
      else {
        await fs.promises.rmdir(mount);
        if (kind === "symlink") await fs.promises.symlink(f.root, mount);
        else await fs.promises.writeFile(mount, "preserve");
      }
      await expect(materializeAgentEvidence(f.receiver)).rejects.toThrow("owned empty plain directory");
      if (kind === "contents") expect(await fs.promises.readFile(path.join(mount, "foreign"), "utf8")).toBe("preserve");
    } finally { await fs.promises.rm(f.root, { recursive: true, force: true }); }
  });

  it("rejects a hash-consistent but incorrectly ordered boundary", async () => {
    const f = await producerFixture();
    try {
      const { hash: _hash, ...body } = f.boundary;
      body.files = [...body.files].reverse();
      await fs.promises.chmod(path.join(f.finalInput.evidence.hostRoot, "boundary.json"), 0o600);
      await fs.promises.writeFile(path.join(f.finalInput.evidence.hostRoot, "boundary.json"),
        `${stableJson({ ...body, hash: stableHash(body) })}\n`);
      await expect(readAgentEvidenceBoundary(f.finalInput.evidence.hostRoot)).rejects.toThrow("byte-sorted");
    } finally { await fs.promises.rm(f.root, { recursive: true, force: true }); }
  });

  it.each(["nested", "inherited", "unjoined", "foreign-lane"])("uses the same causal frontier for %s terminal snapshots", async scenario => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "join-frontier-"));
    const scopes = [
      { scopeId: "root", path: "run" },
      { scopeId: "left", parentScopeId: "root", ownerOperationId: "outer", path: "run/left" },
      { scopeId: "inner-lane", parentScopeId: "left", ownerOperationId: "inner", status: "failed",
        failure: { summary: "Failed after writes" }, terminalKey: HASH, siblingOrdinal: 0, path: "run/left/inner" },
      { scopeId: "new-lane", parentScopeId: "root", ownerOperationId: "new-fork", path: "run/new" },
    ];
    const operations = [
      { operationId: "outer", scopeId: "root", cursor: 0, kind: "parallel", status: "completed", ordinal: 0, result: {} },
      { operationId: "inner", scopeId: "left", cursor: 0, kind: "map", status: "failed", ordinal: 1 },
      { operationId: "new-fork", scopeId: "root", cursor: 1, kind: "parallel", status: "running", ordinal: 2 },
    ];
    const edge = { kind: "join-evidence", operationId: "inner", parentScopeId: "left", childScopeId: "inner-lane",
      sourceCheckpointId: "terminal", laneTerminalKey: HASH, laneOutcome: "failure" };
    const database = {
      readRun: () => ({ runId: id("flow", "run") }),
      listOperations: () => operations,
      readScope: (id: string) => scopes.find(s => s.scopeId === id),
      readOperation: (id: string) => operations.find(o => o.operationId === id),
      readStructuralJoin: (id: string) => scenario === "unjoined" ? undefined : {
        lanes: [{ scopeId: id === "outer" ? "left" : scenario === "foreign-lane" ? "foreign" : "inner-lane" }],
      },
      listWorkspaceEdges: () => [edge],
      readPhysicalWorkspaceCheckpoint: () => ({ checkpointId: "terminal", checkpointHash: HASH, scopeId: "inner-lane" }),
      readScopeWorkspace: () => ({ currentCheckpointId: "terminal" }),
    };
    const input = { runDir: root, database: database as never, executionId: "receiver",
      operation: { operationId: "receiver", scopeId: scenario === "inherited" ? "new-lane" : "root",
        path: "run/receiver", cursor: scenario === "inherited" ? 0 : 1 } as never,
      instruction: "Inspect causal evidence", notesDirectory: path.join(root, "notes"), authority: {},
      resolveCheckpoint: async () => ({ root: path.join(root, "terminal-snapshot") }) };
    try {
      if (scenario === "unjoined") {
        // A completed structure without its join is corrupt, not an empty frontier.
        operations[0]!.status = "running";
        expect((await materializeAgentEvidence(input)).joinWorkspaces).toEqual([]);
      } else if (scenario === "foreign-lane") {
        await expect(materializeAgentEvidence(input)).rejects.toThrow("structural membership");
      } else {
        const evidence = await materializeAgentEvidence(input);
        expect(evidence.joinWorkspaces).toMatchObject([{ scopeId: "inner-lane", outcome: "failure",
          failure: { summary: "Failed after writes" }, checkpointId: "terminal" }]);
        expect(evidence.workspaceMounts).toHaveLength(1);
        expect(await materializeAgentEvidence(input)).toEqual(evidence);
      }
    } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
  });
});
