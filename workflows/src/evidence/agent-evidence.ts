import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  WorkflowAgentHandoffRecord,
  WorkflowArtifactRecord,
  WorkflowAttemptRecord,
  WorkflowOperationRecord,
} from "../persistence/run-database-types.js";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import { AGENT_TELEMETRY_LIMITS } from "../runtime/agent-progress-limits.js";
import type { AgentFinishRecord } from "../runtime/durable-types.js";
import type { JsonObject, JsonValue } from "../types.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { cloneStorageFile } from "../utils/storage-clone.js";
import { assertAgentCheckpoint, type AgentCheckpoint } from "./agent-checkpoint.js";
import { WorkflowArtifactStore } from "../artifacts/store.js";
import { completeWorkflowOperations } from "../persistence/complete-operations.js";

const MAX_INCOMING = 256;
const MAX_BOUNDARY_FILES = 2_048;
const MAX_BOUNDARY_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_BOUNDARY_FILE_BYTES = 64 * 1024 * 1024;
const MAX_BOUNDARY_TOTAL_BYTES = 192 * 1024 * 1024;
const MAX_NOTE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_NOTE_TOTAL_BYTES = 64 * 1024 * 1024;
const INDEX_FORMAT = "pi-workflow-agent-evidence-index";
const BOUNDARY_FORMAT = "pi-workflow-agent-evidence-boundary";
const HASH = /^sha256:[a-f0-9]{64}$/u;

interface EvidenceFileRecord {
  path: string;
  bytes: number;
  hash: string;
}

export interface AgentEvidenceInput {
  id: string;
  operationId: string;
  operationPath: string;
  root: string;
  instructionPath: string;
  invocationPath: string;
  handoffPath: string;
  resultPath: string;
  boundaryPath: string;
  boundaryHash: string;
  causalIndexPath: string;
  checkpointPath: string;
  transcriptPath: string;
  toolsPath: string;
  resourcesPath: string;
  activitiesPath: string;
  artifactsPath: string;
  notesPath: string;
  workspacePath?: string;
  checkpointId: string;
  checkpointHash: string;
}

export interface AgentEvidenceHandle {
  /** Stable path visible inside the worker mount namespace. */
  root: "/inputs";
  /** Coordinator-side source for the read-only /inputs bind. */
  hostRoot: string;
  currentInstruction: "/inputs/current/instruction.md";
  currentNotes: "/evidence/current/notes";
  hostCurrentNotes: string;
  indexPath: "/inputs/index.json";
  inputs: AgentEvidenceInput[];
  effects?: Array<{
    operationId: string;
    operationPath: string;
    kind: string;
    resultPath: string;
    artifactsPath: string;
  }>;
  workspaceMounts: Array<{
    source: string;
    destination: string;
    checkpointId: string;
  }>;
  joinWorkspaces: Array<{
    id: string;
    operationId: string;
    scopeId: string;
    terminalKey: string;
    outcome: "success" | "failure" | "cancelled";
    failure?: JsonObject;
    workspacePath: string;
    checkpointId: string;
    checkpointHash: string;
  }>;
  inputIndexHash: string;
}

export interface AgentBoundaryArtifact {
  role: "output" | "evidence";
  ordinal: number;
  name?: string;
  artifact: WorkflowArtifactRecord;
  bodyPath: string;
}

/** Private-owner terminal captures, separate from the public admission DB's
 * workspace graph. A root selector is not mount authority; the live private
 * owner must resolve it to a causally visible held immutable descriptor. */
export type PrivateJoinedWorkspaceEvidence =
  Omit<AgentEvidenceHandle["joinWorkspaces"][number], "id" | "workspacePath">
  & { root: string };

export interface AgentEvidenceBoundary {
  format: typeof BOUNDARY_FORMAT;
  formatVersion: 2;
  runId: string;
  operationId: string;
  attemptId: string;
  executionId: string;
  checkpointId: string;
  checkpointHash: string;
  inputIndexHash: string;
  instructionHash: string;
  outputSchemaHash: string;
  finishSchemaHash: string;
  outputHash: string;
  handoffHash: string;
  transcriptComplete: boolean;
  files: EvidenceFileRecord[];
  committedAt: string;
  hash: string;
}

export async function materializeAgentEvidence(input: {
  runDir: string;
  database: WorkflowRunDatabase;
  operation: WorkflowOperationRecord;
  executionId: string;
  instruction: string;
  notesDirectory: string;
  authority: JsonObject;
  privateJoinedWorkspaces?: readonly PrivateJoinedWorkspaceEvidence[];
  resolveWorkspace?: (
    operation: WorkflowOperationRecord,
  ) => Promise<{
    checkpointId: string;
    root: string;
  } | undefined>;
  resolveCheckpoint?: (
    checkpointId: string,
  ) => Promise<{ root: string }>;
}): Promise<AgentEvidenceHandle> {
  const runDir = path.resolve(input.runDir);
  const root = path.join(
    runDir,
    "evidence",
    "agents",
    input.operation.operationId,
  );
  const current = path.join(root, "current");
  const notes = path.resolve(input.notesDirectory);
  const incomingRoot = path.join(root, "incoming");
  const effectsRoot = path.join(root, "effects");
  await Promise.all([
    fs.promises.mkdir(notes, { recursive: true, mode: 0o700 }),
    fs.promises.mkdir(incomingRoot, { recursive: true, mode: 0o700 }),
    fs.promises.mkdir(effectsRoot, { recursive: true, mode: 0o700 }),
  ]);
  await writeOrVerify(
    path.join(current, "instruction.md"),
    exactInstruction(input.instruction),
  );
  await writeJsonOrVerify(path.join(current, "invocation.json"), {
    format: "pi-workflow-agent-invocation",
    formatVersion: 2,
    runId: input.database.readRun().runId,
    operationId: input.operation.operationId,
    operationPath: input.operation.path,
    executionId: input.executionId,
    authority: structuredClone(input.authority),
  });

  const operations = completeWorkflowOperations(input.database);
  const cutoffs = visibleCausalCutoffs(input.database, input.operation, operations);
  const committed = visibleCommittedOperations(operations, cutoffs);
  const visible = committed.filter(operation => operation.kind === "agent").slice(-MAX_INCOMING);
  const effectOperations = committed.filter(operation => ["command", "measure", "record-experiment"].includes(operation.kind));
  if (effectOperations.length > MAX_INCOMING) throw new Error("Agent effect evidence exceeds operation bound");
  const effects: NonNullable<AgentEvidenceHandle["effects"]> = [];
  if (effectOperations.length) {
    const store = new WorkflowArtifactStore(runDir, input.database);
    let bytes = 0;
    for (const operation of effectOperations) {
      const settlement = input.database.readEffectSettlement(operation.operationId);
      if (settlement?.outcome !== "success" || stableHash(settlement.result) !== stableHash(operation.result)) {
        throw new Error("Agent effect evidence lacks its exact committed settlement");
      }
      const target = path.join(effectsRoot, operation.operationId);
      const artifacts: AgentBoundaryArtifact[] = [];
      for (const link of input.database.listOperationArtifacts(operation.operationId)) {
        if (link.role !== "output" && link.role !== "evidence") continue;
        bytes += link.artifact.bytes;
        if (bytes > 32 * 1024 * 1024 || artifacts.length >= MAX_BOUNDARY_FILES) {
          throw new Error("Agent effect evidence exceeds artifact bound");
        }
        const stored = await store.read(link.artifact);
        artifacts.push({ ...link, role: link.role, bodyPath: stored.bodyPath });
      }
      await materializeArtifactEvidence(target, artifacts);
      await writeJsonOrVerify(path.join(target, "result.json"), {
        format: "pi-workflow-committed-effect-evidence", operationId: operation.operationId,
        kind: operation.kind, callKey: operation.callKey!, result: operation.result!,
      });
      effects.push({
        operationId: operation.operationId, operationPath: operation.path, kind: operation.kind,
        resultPath: `/inputs/effects/${operation.operationId}/result.json`,
        artifactsPath: `/inputs/effects/${operation.operationId}/artifacts/index.json`,
      });
    }
  }
  const inputs: AgentEvidenceInput[] = [];
  const workspaceMounts: AgentEvidenceHandle["workspaceMounts"] = [];
  for (const operation of visible) {
    const handoff = input.database.readAgentHandoff(operation.operationId);
    if (!handoff) {
      throw new Error(`Agent evidence ${operation.path} lacks its handoff`);
    }
    const id = `${String(operation.ordinal).padStart(4, "0")}-${
      operation.operationId
    }`;
    const target = path.join(incomingRoot, id);
    await fs.promises.mkdir(target, { recursive: true, mode: 0o700 });
    const source = path.join(
      runDir,
      "evidence",
      "agents",
      operation.operationId,
    );
    const boundary = await readAgentEvidenceBoundary(
      source,
      handoff.evidenceBoundaryHash,
    );
    assertBoundaryHandoff(boundary, handoff);
    await copyIncomingBoundary(source, target, boundary);

    const workspace = await input.resolveWorkspace?.(operation);
    let workspacePath: string | undefined;
    if (workspace) {
      if (workspace.checkpointId !== handoff.checkpointId) {
        throw new Error(
          `Agent evidence ${operation.path} changed checkpoint authority`,
        );
      }
      const mountPoint = path.join(target, "workspace");
      await reopenEvidenceMountpoint(mountPoint);
      workspacePath = `/inputs/incoming/${id}/workspace`;
      workspaceMounts.push({
        source: path.resolve(workspace.root),
        destination: workspacePath,
        checkpointId: workspace.checkpointId,
      });
    }
    const visibleRoot = `/inputs/incoming/${id}`;
    inputs.push({
      id,
      operationId: operation.operationId,
      operationPath: operation.path,
      root: visibleRoot,
      instructionPath: `${visibleRoot}/instruction.md`,
      invocationPath: `${visibleRoot}/invocation.json`,
      handoffPath: `${visibleRoot}/handoff.md`,
      resultPath: `${visibleRoot}/result.json`,
      boundaryPath: `${visibleRoot}/boundary.json`,
      boundaryHash: boundary.hash,
      causalIndexPath: `${visibleRoot}/causal-index.json`,
      checkpointPath: `${visibleRoot}/checkpoint.json`,
      transcriptPath: `${visibleRoot}/transcript.jsonl`,
      toolsPath: `${visibleRoot}/tools`,
      resourcesPath: `${visibleRoot}/resources.json`,
      activitiesPath: `${visibleRoot}/activities.json`,
      artifactsPath: `${visibleRoot}/artifacts`,
      notesPath: `${visibleRoot}/notes`,
      checkpointId: boundary.checkpointId,
      checkpointHash: boundary.checkpointHash,
      ...(workspacePath
        ? {
            workspacePath,
          }
        : {}),
    });
  }

  const joinWorkspaces: AgentEvidenceHandle["joinWorkspaces"] = [];
  for (const edge of visibleJoinEvidenceEdges(
    input.database,
    cutoffs,
  )) {
    if (!input.resolveCheckpoint) {
      throw new Error("Agent join evidence lacks a checkpoint resolver");
    }
    const child = input.database.readScope(edge.childScopeId!);
    const checkpoint = input.database.readPhysicalWorkspaceCheckpoint(
      edge.sourceCheckpointId!,
    );
    if (!child || !checkpoint) {
      throw new Error("Agent join evidence lost its durable authority");
    }
    const id = `join-${String(child.siblingOrdinal).padStart(4, "0")}-${
      child.scopeId
    }`;
    const target = path.join(incomingRoot, id);
    const mountPoint = path.join(target, "workspace");
    await fs.promises.mkdir(target, { recursive: true, mode: 0o700 });
    await reopenEvidenceMountpoint(mountPoint);
    const lane = {
      format: "pi-workflow-agent-lane-evidence",
      formatVersion: 2,
      operationId: edge.operationId,
      scopeId: child.scopeId,
      scopePath: child.path,
      laneKey: child.laneKey ?? null,
      terminalKey: edge.laneTerminalKey!,
      outcome: edge.laneOutcome!,
      ...(child.failure
        ? { failure: structuredClone(child.failure) }
        : {}),
      checkpointId: checkpoint.checkpointId,
      checkpointHash: checkpoint.checkpointHash,
    };
    await writeJsonOrVerify(path.join(target, "lane.json"), {
      ...lane,
      hash: stableHash(lane),
    });
    const workspace = await input.resolveCheckpoint(checkpoint.checkpointId);
    const workspacePath = `/inputs/incoming/${id}/workspace`;
    workspaceMounts.push({
      source: path.resolve(workspace.root),
      destination: workspacePath,
      checkpointId: checkpoint.checkpointId,
    });
    joinWorkspaces.push({
      id,
      operationId: edge.operationId,
      scopeId: child.scopeId,
      terminalKey: edge.laneTerminalKey!,
      outcome: edge.laneOutcome!,
      ...(child.failure
        ? { failure: structuredClone(child.failure) }
        : {}),
      workspacePath,
      checkpointId: checkpoint.checkpointId,
      checkpointHash: checkpoint.checkpointHash,
    });
  }

  for (const entry of input.privateJoinedWorkspaces ?? []) {
    if (!/^scope_[a-f0-9]{32}$/u.test(entry.scopeId)
      || !["success", "failure", "cancelled"].includes(entry.outcome)
      || !/^sha256:[a-f0-9]{64}$/u.test(entry.checkpointHash)
      || !/^sha256:[a-f0-9]{64}$/u.test(entry.terminalKey)) {
      throw new Error("Private joined filesystem evidence is malformed");
    }
    const id = `private-join-${entry.scopeId}`;
    if (joinWorkspaces.some(workspace => workspace.id === id)) throw new Error("Duplicate private joined filesystem");
    const target = path.join(incomingRoot, id);
    await fs.promises.mkdir(target, { recursive: true, mode: 0o700 });
    await reopenEvidenceMountpoint(path.join(target, "workspace"));
    const { root: source, ...metadata } = entry;
    const lane = { format: "pi-workflow-agent-lane-evidence", formatVersion: 2, ...metadata };
    await writeJsonOrVerify(path.join(target, "lane.json"), { ...lane, hash: stableHash(lane) });
    const workspacePath = `/inputs/incoming/${id}/workspace`;
    workspaceMounts.push({ source: path.resolve(source), destination: workspacePath, checkpointId: entry.checkpointId });
    joinWorkspaces.push({ id, ...metadata, workspacePath });
  }

  const body = {
    format: INDEX_FORMAT,
    formatVersion: 2,
    runId: input.database.readRun().runId,
    operationId: input.operation.operationId,
    current: {
      instructionPath: "/inputs/current/instruction.md",
      invocationPath: "/inputs/current/invocation.json",
      notesPath: "/evidence/current/notes",
    },
    inputs: inputs.map(entry => ({
      id: entry.id,
      operationId: entry.operationId,
      operationPath: entry.operationPath,
      root: entry.root,
      instructionPath: entry.instructionPath,
      invocationPath: entry.invocationPath,
      handoffPath: entry.handoffPath,
      resultPath: entry.resultPath,
      boundaryPath: entry.boundaryPath,
      boundaryHash: entry.boundaryHash,
      causalIndexPath: entry.causalIndexPath,
      checkpointPath: entry.checkpointPath,
      transcriptPath: entry.transcriptPath,
      toolsPath: entry.toolsPath,
      resourcesPath: entry.resourcesPath,
      activitiesPath: entry.activitiesPath,
      artifactsPath: entry.artifactsPath,
      notesPath: entry.notesPath,
      checkpointId: entry.checkpointId,
      checkpointHash: entry.checkpointHash,
      ...(entry.workspacePath
        ? {
            workspacePath: entry.workspacePath,
          }
        : {}),
    })),
    joinWorkspaces,
    effects,
  };
  const inputIndexHash = stableHash(body);
  await writeJsonOrVerify(
    path.join(root, "index.json"),
    {
      ...body,
      hash: inputIndexHash,
    } as unknown as JsonValue,
  );
  return {
    root: "/inputs",
    hostRoot: root,
    currentInstruction: "/inputs/current/instruction.md",
    currentNotes: "/evidence/current/notes",
    hostCurrentNotes: notes,
    indexPath: "/inputs/index.json",
    inputs,
    effects,
    workspaceMounts,
    joinWorkspaces,
    inputIndexHash,
  };
}

export async function finalizeAgentEvidence(input: {
  evidence: Pick<AgentEvidenceHandle, "hostRoot" | "inputIndexHash">;
  /** Validated durable SDK session artifact, resolved by the unprivileged finalizer. */
  transcriptSource: string;
  /** Issued evidence-storage view; current/notes contains the actual SDK notes. */
  notesRoot: string;
  runDir: string;
  database: WorkflowRunDatabase;
  operation: WorkflowOperationRecord;
  attempt: WorkflowAttemptRecord;
  finish: AgentFinishRecord;
  checkpoint: AgentCheckpoint;
  usage: JsonObject;
  resources?: JsonObject;
  transcriptComplete: boolean;
  artifacts: AgentBoundaryArtifact[];
}): Promise<AgentEvidenceBoundary> {
  const {
    evidence,
    database,
    operation,
    attempt,
    finish,
    checkpoint,
  } = input;
  const executionId = finishExecutionId(attempt);
  const run = database.readRun();
  assertAgentCheckpoint(checkpoint);
  if (
    operation.runId !== run.runId
    || attempt.runId !== run.runId
    || checkpoint.runId !== run.runId
    || operation.operationId !== checkpoint.operationId
    || attempt.attemptId !== checkpoint.attemptId
    || executionId !== checkpoint.executionId
    || attempt.operationId !== operation.operationId
  ) {
    throw new Error("Agent evidence boundary changed operation authority");
  }
  const root = path.resolve(evidence.hostRoot);
  const runDir = path.resolve(input.runDir);
  if (
    path.dirname(path.dirname(root))
      !== path.join(runDir, "evidence")
  ) {
    throw new Error("Agent evidence boundary escapes its run");
  }
  const notes = await inventoryFiles(input.notesRoot, "current/notes");
  if (notes.reduce((total, file) => total + file.bytes, 0) > MAX_NOTE_TOTAL_BYTES) {
    throw new Error("Agent notes exceed their total byte bound");
  }
  await fs.promises.mkdir(path.join(root, "current/notes"), { recursive: true, mode: 0o700 });
  for (const file of notes) {
    await copyFileOrVerify(containedEvidencePath(input.notesRoot, file.path), containedEvidencePath(root, file.path));
    await verifyEvidenceFile(root, file);
  }
  if (await regularFile(path.join(root, "boundary.json"))) {
    const existing = await readAgentEvidenceBoundary(root);
    if (
      existing.runId !== run.runId
      || existing.operationId !== operation.operationId
      || existing.attemptId !== attempt.attemptId
      || existing.executionId !== executionId
      || existing.checkpointId !== checkpoint.checkpointId
      || existing.checkpointHash !== checkpoint.checkpointHash
      || existing.inputIndexHash !== evidence.inputIndexHash
      || existing.outputSchemaHash !== finish.outputSchemaHash
      || existing.finishSchemaHash !== finish.schemaHash
      || existing.outputHash !== stableHash(finish.value ?? null)
      || existing.handoffHash !== stableHash({
        format: "pi-workflow-agent-handoff-text",
        handoff: finish.handoff,
      })
    ) {
      throw new Error("Agent evidence boundary changed terminal identity");
    }
    return existing;
  }

  await Promise.all([
    writeOrVerify(path.join(root, "handoff.md"), finish.handoff),
    writeJsonOrVerify(path.join(root, "result.json"), finish.value ?? null),
    writeJsonOrVerify(path.join(root, "checkpoint.json"), {
      format: "pi-workflow-agent-checkpoint-evidence",
      formatVersion: 2,
      checkpoint: structuredClone(checkpoint) as unknown as JsonValue,
    }),
  ]);

  const telemetry = database.readAgentTelemetry(attempt.attemptId);
  const activities = database.listRecentAgentActivities(
    attempt.attemptId,
    AGENT_TELEMETRY_LIMITS.retainedActivities,
  );
  const resourceEvidence = await writeJsonOnce(
    path.join(root, "resources.json"),
    {
      format: "pi-workflow-agent-resource-evidence",
      formatVersion: 1,
      attemptId: attempt.attemptId,
      executionId,
      usage: structuredClone(input.usage),
      resources: input.resources
        ? structuredClone(input.resources)
        : null,
      transcriptComplete: input.transcriptComplete,
      telemetry: telemetry
        ? structuredClone(telemetry) as unknown as JsonValue
        : null,
    },
  );
  if (
    resourceEvidence.format !== "pi-workflow-agent-resource-evidence"
    || resourceEvidence.formatVersion !== 1
    || resourceEvidence.attemptId !== attempt.attemptId
    || resourceEvidence.executionId !== executionId
    || typeof resourceEvidence.transcriptComplete !== "boolean"
  ) {
    throw new Error("Agent resource evidence changed identity");
  }
  await writeJsonOrVerify(path.join(root, "activities.json"), {
    format: "pi-workflow-agent-activity-evidence",
    formatVersion: 1,
    attemptId: attempt.attemptId,
    retained: structuredClone(activities) as unknown as JsonValue,
    activityCount: telemetry?.activityCount ?? 0,
    omittedActivityCount: telemetry?.omittedActivityCount ?? 0,
  });

  await copyFileOrVerify(
    input.transcriptSource,
    path.join(root, "transcript.jsonl"),
  );
  await materializeToolEvidence(
    runDir,
    executionId,
    path.join(root, "tools"),
  );
  await materializeArtifactEvidence(root, input.artifacts);

  const files = await boundaryFiles(root);
  const instructionHash = stableHash({
    format: "pi-workflow-agent-instruction",
    instruction: await fs.promises.readFile(
      path.join(root, "current", "instruction.md"),
      "utf8",
    ),
  });
  const outputHash = stableHash(finish.value ?? null);
  const handoffHash = stableHash({
    format: "pi-workflow-agent-handoff-text",
    handoff: finish.handoff,
  });
  const body: Omit<AgentEvidenceBoundary, "hash"> = {
    format: BOUNDARY_FORMAT,
    formatVersion: 2 as const,
    runId: run.runId,
    operationId: operation.operationId,
    attemptId: attempt.attemptId,
    executionId,
    checkpointId: checkpoint.checkpointId,
    checkpointHash: checkpoint.checkpointHash,
    inputIndexHash: evidence.inputIndexHash,
    instructionHash,
    outputSchemaHash: finish.outputSchemaHash,
    finishSchemaHash: finish.schemaHash,
    outputHash,
    handoffHash,
    transcriptComplete: resourceEvidence.transcriptComplete,
    files,
    committedAt: finish.committedAt,
  };
  const boundary: AgentEvidenceBoundary = {
    ...body,
    hash: stableHash(body),
  };
  await writeJsonOrVerify(
    path.join(root, "boundary.json"),
    boundary as unknown as JsonValue,
  );
  return await readAgentEvidenceBoundary(root, boundary.hash);
}

export async function readAgentEvidenceBoundary(
  rootInput: string,
  expectedHash?: string,
): Promise<AgentEvidenceBoundary> {
  const root = path.resolve(rootInput);
  const value = await readCanonicalJson(
    path.join(root, "boundary.json"),
    MAX_BOUNDARY_MANIFEST_BYTES,
    "Agent evidence boundary",
  );
  const { hash, ...body } = value;
  if (
    Object.keys(value).sort().join(",")
      !== [
        "attemptId",
        "checkpointHash",
        "checkpointId",
        "committedAt",
        "executionId",
        "files",
        "finishSchemaHash",
        "format",
        "formatVersion",
        "handoffHash",
        "hash",
        "inputIndexHash",
        "instructionHash",
        "operationId",
        "outputHash",
        "outputSchemaHash",
        "runId",
        "transcriptComplete",
      ].sort().join(",")
    || body.format !== BOUNDARY_FORMAT
    || body.formatVersion !== 2
    || typeof hash !== "string"
    || !HASH.test(hash)
    || hash !== stableHash(body)
    || expectedHash !== undefined && hash !== expectedHash
    || typeof body.runId !== "string"
    || typeof body.operationId !== "string"
    || typeof body.attemptId !== "string"
    || typeof body.executionId !== "string"
    || typeof body.checkpointId !== "string"
    || typeof body.checkpointHash !== "string"
    || !HASH.test(body.checkpointHash)
    || typeof body.inputIndexHash !== "string"
    || !HASH.test(body.inputIndexHash)
    || typeof body.instructionHash !== "string"
    || !HASH.test(body.instructionHash)
    || typeof body.outputSchemaHash !== "string"
    || !HASH.test(body.outputSchemaHash)
    || typeof body.finishSchemaHash !== "string"
    || !HASH.test(body.finishSchemaHash)
    || typeof body.outputHash !== "string"
    || !HASH.test(body.outputHash)
    || typeof body.handoffHash !== "string"
    || !HASH.test(body.handoffHash)
    || typeof body.transcriptComplete !== "boolean"
    || typeof body.committedAt !== "string"
    || !exactIsoDate(body.committedAt)
    || !Array.isArray(body.files)
    || body.files.length < requiredBoundaryFiles().length
    || body.files.length > MAX_BOUNDARY_FILES
  ) {
    throw new Error("Agent evidence boundary is invalid");
  }
  const files = body.files.map(fileRecord);
  if (!uniquelySorted(files.map(file => file.path))) {
    throw new Error("Agent evidence boundary file inventory is not uniquely byte-sorted");
  }
  if (
    files.reduce((total, file) => total + file.bytes, 0)
      > MAX_BOUNDARY_TOTAL_BYTES
    || files.filter(file => file.path.startsWith("current/notes/"))
      .reduce((total, file) => total + file.bytes, 0)
      > MAX_NOTE_TOTAL_BYTES
    || !requiredBoundaryFiles().every(required =>
      files.some(file => file.path === required))
  ) {
    throw new Error("Agent evidence boundary file inventory is incomplete");
  }
  for (const file of files) {
    await verifyEvidenceFile(root, file);
  }
  const checkpointEvidence = await readCanonicalJson(
    path.join(root, "checkpoint.json"), 65_536, "Private agent checkpoint evidence",
  );
  if (checkpointEvidence.format !== "pi-workflow-agent-checkpoint-evidence"
    || checkpointEvidence.formatVersion !== 2) throw new Error("Invalid private agent checkpoint evidence");
  const checkpoint = assertAgentCheckpoint(checkpointEvidence.checkpoint);
  if (checkpoint.runId !== body.runId || checkpoint.operationId !== body.operationId
    || checkpoint.attemptId !== body.attemptId || checkpoint.executionId !== body.executionId
    || checkpoint.checkpointId !== body.checkpointId || checkpoint.checkpointHash !== body.checkpointHash) {
    throw new Error("Agent evidence boundary changed private checkpoint association");
  }
  return {
    ...body,
    files,
    hash,
  } as AgentEvidenceBoundary;
}

function visibleCausalCutoffs(
  database: WorkflowRunDatabase,
  current: WorkflowOperationRecord,
  operations: readonly WorkflowOperationRecord[],
): Map<string, number> {
  const cutoffs = new Map<string, number>([
    [current.scopeId, current.cursor],
  ]);
  let scope = database.readScope(current.scopeId);
  const ancestors = new Set<string>();
  while (scope?.parentScopeId && scope.ownerOperationId) {
    if (ancestors.has(scope.scopeId) || ancestors.size >= 64) {
      throw new Error("Agent evidence scope lineage is corrupt");
    }
    ancestors.add(scope.scopeId);
    const owner = database.readOperation(scope.ownerOperationId);
    if (!owner || owner.scopeId !== scope.parentScopeId) {
      throw new Error("Agent evidence scope lineage is corrupt");
    }
    setCutoff(cutoffs, owner.scopeId, owner.cursor);
    scope = database.readScope(scope.parentScopeId);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const operation of operations) {
      const cutoff = cutoffs.get(operation.scopeId);
      if (
        cutoff === undefined
        || operation.cursor >= cutoff
        || !["completed", "failed", "cancelled"].includes(operation.status)
        || (operation.kind !== "parallel" && operation.kind !== "map")
      ) {
        continue;
      }
      const join = database.readStructuralJoin(operation.operationId);
      if (!join) {
        if (operation.status === "completed") throw new Error("Completed evidence join is missing");
        continue;
      }
      // A failed, durably joined structure can contain successful producers.
      // Their committed handoffs remain first-class evidence, not merely
      // files that a receiver might discover in a terminal workspace.
      for (const lane of join.lanes) {
        if (!cutoffs.has(lane.scopeId)) {
          cutoffs.set(lane.scopeId, Number.MAX_SAFE_INTEGER);
          changed = true;
        }
      }
    }
  }

  return cutoffs;
}

function visibleCommittedOperations(
  operations: readonly WorkflowOperationRecord[],
  cutoffs: ReadonlyMap<string, number>,
): WorkflowOperationRecord[] {
  return operations
    .filter(operation =>
      operation.status === "completed"
      && operation.result !== undefined
      && operation.cursor < (cutoffs.get(operation.scopeId) ?? -1))
    .sort((left, right) =>
      left.ordinal - right.ordinal
      || left.operationId.localeCompare(right.operationId));
}

function visibleJoinEvidenceEdges(
  database: WorkflowRunDatabase,
  cutoffs: ReadonlyMap<string, number>,
): import("../persistence/run-database-types.js").WorkflowWorkspaceEdgeRecord[] {
  return database.listWorkspaceEdges().filter(edge => {
    if (edge.kind !== "join-evidence"
      || !edge.childScopeId
      || !edge.sourceCheckpointId) return false;
    const owner = database.readOperation(edge.operationId);
    if (
      !owner
      || !["completed", "failed", "cancelled"].includes(owner.status)
      || owner.scopeId !== edge.parentScopeId
      || owner.cursor >= (cutoffs.get(owner.scopeId) ?? -1)
    ) {
      return false;
    }
    const join = database.readStructuralJoin(owner.operationId);
    if (!join) return false;
    if (!join.lanes.some(lane => lane.scopeId === edge.childScopeId)) {
      throw new Error("Agent join evidence changed structural membership");
    }
    const checkpoint = database.readPhysicalWorkspaceCheckpoint(
      edge.sourceCheckpointId,
    );
    const child = database.readScope(edge.childScopeId);
    const workspace = database.readScopeWorkspace(edge.childScopeId);
    if (
      !checkpoint
      || !child
      || child.ownerOperationId !== owner.operationId
      || child.parentScopeId !== owner.scopeId
      || child.status === "active"
      || child.terminalKey !== edge.laneTerminalKey
      || scopeLaneOutcome(child.status) !== edge.laneOutcome
      || (edge.laneOutcome === "success") === Boolean(child.failure)
      || !workspace
      || workspace.currentCheckpointId !== checkpoint.checkpointId
      || checkpoint.scopeId !== child.scopeId
    ) {
      throw new Error("Agent join evidence changed checkpoint authority");
    }
    return true;
  }).sort((left, right) =>
    left.operationId.localeCompare(right.operationId)
    || left.childScopeId!.localeCompare(right.childScopeId!)
  );
}

function scopeLaneOutcome(
  status: import("../persistence/run-database-types.js").WorkflowScopeRecord["status"],
): "success" | "failure" | "cancelled" {
  if (status === "completed") return "success";
  if (status === "failed") return "failure";
  if (status === "cancelled") return "cancelled";
  throw new Error("Active scope has no joined evidence outcome");
}

async function copyIncomingBoundary(
  sourceRoot: string,
  targetRoot: string,
  boundary: AgentEvidenceBoundary,
): Promise<void> {
  await fs.promises.mkdir(path.join(targetRoot, "notes"), {
    recursive: true,
    mode: 0o700,
  });
  for (const file of boundary.files) {
    const destination = incomingRelativePath(file.path);
    await copyFileOrVerify(
      containedEvidencePath(sourceRoot, file.path),
      containedEvidencePath(targetRoot, destination),
    );
  }
  await copyFileOrVerify(
    path.join(sourceRoot, "boundary.json"),
    path.join(targetRoot, "boundary.json"),
  );
}

function incomingRelativePath(relative: string): string {
  if (relative === "index.json") return "causal-index.json";
  if (relative === "current/instruction.md") return "instruction.md";
  if (relative === "current/invocation.json") return "invocation.json";
  if (relative === "current/notes") return "notes";
  if (relative.startsWith("current/notes/")) {
    return `notes/${relative.slice("current/notes/".length)}`;
  }
  return relative;
}

async function materializeToolEvidence(
  runDir: string,
  executionId: string,
  targetRoot: string,
): Promise<void> {
  const sourceRoot = path.join(
    runDir,
    "sessions",
    executionId,
    "protocol",
    "receipts",
  );
  const targetReceipts = path.join(targetRoot, "receipts");
  await fs.promises.mkdir(targetReceipts, {
    recursive: true,
    mode: 0o700,
  });
  let names: string[];
  try {
    names = (await fs.promises.readdir(sourceRoot))
      .filter(name => name.endsWith(".json"))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") names = [];
    else throw error;
  }
  if (
    names.length > 1_024
    || names.some(name => !/^[a-f0-9]{64}\.json$/u.test(name))
  ) {
    throw new Error("Agent tool receipt evidence is invalid");
  }
  for (const name of names) {
    await copyFileOrVerify(
      path.join(sourceRoot, name),
      path.join(targetReceipts, name),
    );
  }
  const receipts = await inventoryFiles(targetRoot, "receipts");
  await writeJsonOrVerify(path.join(targetRoot, "index.json"), {
    format: "pi-workflow-agent-tool-evidence",
    formatVersion: 1,
    executionId,
    transcriptPath: "../transcript.jsonl",
    receipts: receipts as unknown as JsonValue,
  });
}

async function materializeArtifactEvidence(
  evidenceRoot: string,
  artifacts: AgentBoundaryArtifact[],
): Promise<void> {
  const root = path.join(evidenceRoot, "artifacts");
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
  const keys = new Set<string>();
  const entries: JsonObject[] = [];
  for (const entry of [...artifacts].sort((left, right) =>
    left.role.localeCompare(right.role)
    || left.ordinal - right.ordinal
    || left.artifact.digest.localeCompare(right.artifact.digest)
  )) {
    const key = `${entry.role}:${entry.ordinal}`;
    if (
      keys.has(key)
      || entry.artifact.digest !== sha256(
        await fs.promises.readFile(entry.bodyPath),
      )
    ) {
      throw new Error("Agent artifact evidence changed identity");
    }
    keys.add(key);
    const extension = entry.artifact.mediaType === "application/json"
      ? "json"
      : entry.artifact.mediaType === "text/plain; charset=utf-8"
        ? "txt"
        : "bin";
    const name = `${String(entry.ordinal).padStart(4, "0")}-${
      entry.role
    }-${entry.artifact.digest.slice(7)}.${extension}`;
    await copyFileOrVerify(entry.bodyPath, path.join(root, name));
    entries.push({
      role: entry.role,
      ordinal: entry.ordinal,
      ...(entry.name ? { name: entry.name } : {}),
      path: name,
      artifact: structuredClone(entry.artifact) as unknown as JsonValue,
    });
  }
  await writeJsonOrVerify(path.join(root, "index.json"), {
    format: "pi-workflow-agent-artifact-evidence",
    formatVersion: 1,
    artifacts: entries,
  });
}

async function boundaryFiles(root: string): Promise<EvidenceFileRecord[]> {
  const files = [
    await evidenceFile(root, "index.json"),
    await evidenceFile(root, "current/instruction.md"),
    await evidenceFile(root, "current/invocation.json"),
    await evidenceFile(root, "handoff.md"),
    await evidenceFile(root, "result.json"),
    await evidenceFile(root, "checkpoint.json"),
    await evidenceFile(root, "transcript.jsonl"),
    await evidenceFile(root, "resources.json"),
    await evidenceFile(root, "activities.json"),
    ...await inventoryFiles(root, "current/notes"),
    ...await inventoryFiles(root, "tools"),
    ...await inventoryFiles(root, "artifacts"),
    ...await inventoryFiles(root, "effects"),
  ].sort((left, right) => compareEvidencePaths(left.path, right.path));
  if (
    files.length > MAX_BOUNDARY_FILES
    || files.reduce((total, file) => total + file.bytes, 0)
      > MAX_BOUNDARY_TOTAL_BYTES
    || files.filter(file => file.path.startsWith("current/notes/"))
      .reduce((total, file) => total + file.bytes, 0)
      > MAX_NOTE_TOTAL_BYTES
    || !uniquelySorted(files.map(file => file.path))
  ) {
    throw new Error("Agent evidence boundary exceeds its file bound");
  }
  return files;
}

async function inventoryFiles(
  root: string,
  relativeRoot: string,
): Promise<EvidenceFileRecord[]> {
  const result: EvidenceFileRecord[] = [];
  let entriesVisited = 0;
  const visit = async (relative: string): Promise<void> => {
    const target = containedEvidencePath(root, relative);
    const entries = (await fs.promises.readdir(
      target,
      { withFileTypes: true },
    )).sort((left, right) => compareEvidencePaths(left.name, right.name));
    for (const entry of entries) {
      if (++entriesVisited > MAX_BOUNDARY_FILES) {
        throw new Error("Agent evidence tree exceeds its entry bound");
      }
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        await visit(child);
      } else if (entry.isFile() && !entry.isSymbolicLink()) {
        result.push(await evidenceFile(root, child));
      } else {
        throw new Error("Agent evidence tree contains unsupported state");
      }
    }
  };
  await visit(relativeRoot);
  return result;
}

async function evidenceFile(
  root: string,
  relative: string,
): Promise<EvidenceFileRecord> {
  const target = containedEvidencePath(root, relative);
  const status = await fs.promises.lstat(target);
  const maximumBytes = relative.startsWith("current/notes/")
    ? MAX_NOTE_FILE_BYTES
    : MAX_BOUNDARY_FILE_BYTES;
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.size > maximumBytes
  ) {
    throw new Error(`Agent evidence file ${relative} is unsafe`);
  }
  const bytes = await fs.promises.readFile(target);
  if (bytes.length !== status.size) {
    throw new Error(`Agent evidence file ${relative} changed while read`);
  }
  return {
    path: relative,
    bytes: bytes.length,
    hash: sha256(bytes),
  };
}

async function verifyEvidenceFile(
  root: string,
  expected: EvidenceFileRecord,
): Promise<void> {
  const actual = await evidenceFile(root, expected.path);
  if (
    actual.bytes !== expected.bytes
    || actual.hash !== expected.hash
  ) {
    throw new Error(`Agent evidence file ${expected.path} changed identity`);
  }
}

function fileRecord(value: unknown): EvidenceFileRecord {
  if (
    !value
    || typeof value !== "object"
    || Array.isArray(value)
  ) {
    throw new Error("Agent evidence file record is invalid");
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).sort().join(",") !== "bytes,hash,path"
    || typeof record.path !== "string"
    || typeof record.bytes !== "number"
    || !Number.isSafeInteger(record.bytes)
    || record.bytes < 0
    || record.bytes > (
      record.path.startsWith("current/notes/")
        ? MAX_NOTE_FILE_BYTES
        : MAX_BOUNDARY_FILE_BYTES
    )
    || typeof record.hash !== "string"
    || !HASH.test(record.hash)
  ) {
    throw new Error("Agent evidence file record is invalid");
  }
  containedEvidencePath("/evidence-root", record.path);
  if (
    record.path === "boundary.json"
    || record.path === "incoming"
    || record.path.startsWith("incoming/")
  ) {
    throw new Error("Agent evidence boundary inventories recursive state");
  }
  return {
    path: record.path,
    bytes: record.bytes,
    hash: record.hash,
  };
}

function requiredBoundaryFiles(): string[] {
  return [
    "activities.json",
    "artifacts/index.json",
    "checkpoint.json",
    "current/instruction.md",
    "current/invocation.json",
    "handoff.md",
    "index.json",
    "resources.json",
    "result.json",
    "tools/index.json",
    "transcript.jsonl",
  ];
}

function assertBoundaryHandoff(
  boundary: AgentEvidenceBoundary,
  handoff: WorkflowAgentHandoffRecord,
): void {
  if (
    boundary.hash !== handoff.evidenceBoundaryHash
    || boundary.runId !== handoff.runId
    || boundary.operationId !== handoff.operationId
    || boundary.attemptId !== handoff.attemptId
    || boundary.executionId !== handoff.executionId
    || boundary.checkpointId !== handoff.checkpointId
    || boundary.instructionHash !== handoff.instructionHash
    || boundary.outputSchemaHash !== handoff.outputSchemaHash
    || boundary.finishSchemaHash !== handoff.finishSchemaHash
    || boundary.outputHash !== handoff.outputHash
    || boundary.handoffHash !== handoff.handoffHash
  ) {
    throw new Error("Agent evidence boundary differs from its handoff");
  }
}

function setCutoff(
  cutoffs: Map<string, number>,
  scopeId: string,
  value: number,
): void {
  const current = cutoffs.get(scopeId);
  cutoffs.set(scopeId, current === undefined ? value : Math.min(current, value));
}

async function copyFileOrVerify(
  source: string,
  target: string,
): Promise<void> {
  const sourceStatus = await fs.promises.lstat(source);
  if (!sourceStatus.isFile() || sourceStatus.isSymbolicLink()) {
    throw new Error(`Agent evidence source is unsafe: ${source}`);
  }
  await fs.promises.mkdir(path.dirname(target), {
    recursive: true,
    mode: 0o700,
  });
  await removeStaleEvidenceTemps(target);
  try {
    const targetStatus = await fs.promises.lstat(target);
    if (!targetStatus.isFile() || targetStatus.isSymbolicLink()) {
      throw new Error(`Agent evidence target is unsafe: ${target}`);
    }
    const [sourceBytes, targetBytes] = await Promise.all([
      fs.promises.readFile(source),
      fs.promises.readFile(target),
    ]);
    if (!sourceBytes.equals(targetBytes)) {
      throw new Error(`Agent evidence changed identity: ${target}`);
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${crypto.randomUUID()}.tmp`,
  );
  try {
    await cloneStorageFile(source, temporary);
    await fs.promises.chmod(temporary, 0o400);
    const handle = await fs.promises.open(
      temporary,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.promises.link(temporary, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const targetStatus = await fs.promises.lstat(target);
      if (!targetStatus.isFile() || targetStatus.isSymbolicLink()) {
        throw new Error(`Agent evidence target is unsafe: ${target}`);
      }
      const [sourceBytes, targetBytes] = await Promise.all([
        fs.promises.readFile(source),
        fs.promises.readFile(target),
      ]);
      if (!sourceBytes.equals(targetBytes)) {
        throw new Error(`Agent evidence changed identity: ${target}`);
      }
    }
    await syncDirectory(path.dirname(target));
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

async function writeOrVerify(
  target: string,
  content: string,
): Promise<void> {
  const directory = path.dirname(target);
  await fs.promises.mkdir(directory, {
    recursive: true,
    mode: 0o700,
  });
  await removeStaleEvidenceTemps(target);
  try {
    const status = await fs.promises.lstat(target);
    if (!status.isFile() || status.isSymbolicLink()) {
      throw new Error(`Agent evidence target is unsafe: ${target}`);
    }
    const existing = await fs.promises.readFile(target, "utf8");
    if (Buffer.byteLength(existing, "utf8") !== status.size
      || existing !== content) {
      throw new Error(`Agent evidence changed identity: ${target}`);
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = path.join(
    directory,
    `.${path.basename(target)}.${crypto.randomUUID()}.tmp`,
  );
  const handle = await fs.promises.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    try {
      await fs.promises.link(temporary, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const status = await fs.promises.lstat(target);
      if (!status.isFile() || status.isSymbolicLink()) {
        throw new Error(`Agent evidence target is unsafe: ${target}`);
      }
      const existing = await fs.promises.readFile(target, "utf8");
      if (Buffer.byteLength(existing, "utf8") !== status.size
        || existing !== content) {
        throw new Error(`Agent evidence changed identity: ${target}`);
      }
    }
    await syncDirectory(directory);
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

async function writeJsonOrVerify(
  target: string,
  value: JsonValue,
): Promise<void> {
  await writeOrVerify(target, `${stableJson(value)}\n`);
}

async function writeJsonOnce(
  target: string,
  value: JsonValue,
): Promise<Record<string, unknown>> {
  if (await regularFile(target)) {
    return await readCanonicalJson(
      target,
      MAX_BOUNDARY_MANIFEST_BYTES,
      "Agent evidence JSON",
    );
  }
  await writeJsonOrVerify(target, value);
  return await readCanonicalJson(
    target,
    MAX_BOUNDARY_MANIFEST_BYTES,
    "Agent evidence JSON",
  );
}

async function regularFile(target: string): Promise<boolean> {
  try {
    const status = await fs.promises.lstat(target);
    return status.isFile() && !status.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readCanonicalJson(
  target: string,
  maximumBytes: number,
  label: string,
): Promise<Record<string, unknown>> {
  const status = await fs.promises.lstat(target);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.size < 2
    || status.size > maximumBytes
  ) {
    throw new Error(`${label} is unsafe`);
  }
  const source = await fs.promises.readFile(target, "utf8");
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error(`${label} is invalid JSON`);
  }
  if (
    !value
    || typeof value !== "object"
    || Array.isArray(value)
    || source !== `${stableJson(value)}\n`
  ) {
    throw new Error(`${label} is not canonical`);
  }
  return value as Record<string, unknown>;
}

function containedEvidencePath(rootInput: string, relative: string): string {
  if (
    !relative
    || relative.includes("\0")
    || path.isAbsolute(relative)
    || relative.split("/").some(component =>
      !component || component === "." || component === "..")
  ) {
    throw new Error("Agent evidence path is invalid");
  }
  const root = path.resolve(rootInput);
  const target = path.resolve(root, ...relative.split("/"));
  if (
    target === root
    || !target.startsWith(`${root}${path.sep}`)
  ) {
    throw new Error("Agent evidence path escapes its root");
  }
  return target;
}

function exactInstruction(value: string): string {
  if (
    !value
    || Buffer.byteLength(value, "utf8") > 256 * 1024
    || /[\ud800-\udfff]/u.test(value)
  ) {
    throw new TypeError("Agent evidence instruction is invalid");
  }
  return value;
}

function finishExecutionId(attempt: WorkflowAttemptRecord): string {
  if (!attempt.executionId) {
    throw new Error("Agent evidence attempt lacks an execution id");
  }
  return attempt.executionId;
}

function uniquelySorted(values: readonly string[]): boolean {
  return values.every((value, index) =>
    index === 0 || compareEvidencePaths(values[index - 1]!, value) < 0);
}

function compareEvidencePaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

/** Reuse only our empty, private, unmounted directory; never follow a link
 * or silently reuse a worker's mount or foreign contents. */
async function reopenEvidenceMountpoint(target: string): Promise<void> {
  try {
    await fs.promises.mkdir(target, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = await fs.promises.lstat(target);
  const parent = await fs.promises.lstat(path.dirname(target));
  const mountinfo = await fs.promises.readFile("/proc/self/mountinfo", "utf8");
  const mounted = mountinfo.split("\n").some(line => {
    const point = line.split(" ")[4]?.replace(/\\([0-7]{3})/gu,
      (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    return point === target;
  });
  if (!stat.isDirectory() || stat.isSymbolicLink()
    || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o700
    || stat.dev !== parent.dev || mounted
    || (await fs.promises.readdir(target)).length !== 0) {
    throw new Error("Agent evidence mountpoint is not an owned empty plain directory");
  }
}

function exactIsoDate(value: string): boolean {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds)
    && new Date(milliseconds).toISOString() === value;
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function removeStaleEvidenceTemps(target: string): Promise<void> {
  const directory = path.dirname(target);
  let names: string[];
  try {
    names = await fs.promises.readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const prefix = `.${path.basename(target)}.`;
  await Promise.all(names
    .filter(name => name.startsWith(prefix) && name.endsWith(".tmp"))
    .map(name =>
      fs.promises.rm(path.join(directory, name), { force: true })));
}
