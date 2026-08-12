import fs from "node:fs";
import path from "node:path";
import type {
  WorkflowOperationRecord,
} from "../persistence/run-database-types.js";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import type { AgentFinishRecord } from "../runtime/durable-types.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";

const MAX_INCOMING = 256;
const COMPLETE_FORMAT = "pi-workflow-agent-evidence";

export interface AgentEvidenceInput {
  id: string;
  operationId: string;
  operationPath: string;
  root: string;
  handoffPath: string;
  resultPath: string;
  instructionPath?: string;
  workspacePath?: string;
  checkpointId?: string;
}

export interface AgentEvidenceHandle {
  /** Stable path visible inside the worker mount namespace. */
  root: "/evidence";
  /** Coordinator-side source for the read-only /evidence bind. */
  hostRoot: string;
  currentInstruction: "/evidence/current/instruction.md";
  currentNotes: "/evidence/current/notes";
  hostCurrentNotes: string;
  indexPath: "/evidence/index.json";
  inputs: AgentEvidenceInput[];
  workspaceMounts: Array<{
    source: string;
    destination: string;
    checkpointId: string;
  }>;
  joinWorkspaces: Array<{
    id: string;
    operationId: string;
    scopeId: string;
    workspacePath: string;
    checkpointId: string;
  }>;
  hash: string;
}

export async function materializeAgentEvidence(input: {
  runDir: string;
  database: WorkflowRunDatabase;
  operation: WorkflowOperationRecord;
  executionId: string;
  instruction: string;
  profileId: string;
  routeId: string;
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
  const root = path.join(
    path.resolve(input.runDir),
    "evidence",
    "agents",
    input.operation.operationId,
  );
  const current = path.join(root, "current");
  const notes = path.join(current, "notes");
  const incomingRoot = path.join(root, "incoming");
  await Promise.all([
    fs.promises.mkdir(notes, { recursive: true, mode: 0o700 }),
    fs.promises.mkdir(incomingRoot, { recursive: true, mode: 0o700 }),
  ]);
  await writeOrVerify(
    path.join(current, "instruction.md"),
    normalizedInstruction(input.instruction),
  );
  await writeJsonOrVerify(path.join(current, "invocation.json"), {
    format: "pi-workflow-agent-invocation",
    formatVersion: 1,
    runId: input.database.readRun().runId,
    operationId: input.operation.operationId,
    operationPath: input.operation.path,
    executionId: input.executionId,
    profileId: input.profileId,
    routeId: input.routeId,
  });

  const visible = visibleAgentOperations(
    input.database,
    input.operation,
  ).slice(-MAX_INCOMING);
  const inputs: AgentEvidenceInput[] = [];
  const workspaceMounts: AgentEvidenceHandle["workspaceMounts"] = [];
  for (const operation of visible) {
    const id = `${String(operation.ordinal).padStart(4, "0")}-${
      operation.operationId
    }`;
    const target = path.join(incomingRoot, id);
    await fs.promises.mkdir(target, { recursive: true, mode: 0o700 });
    const result = agentResult(operation);
    await Promise.all([
      writeOrVerify(
        path.join(target, "handoff.md"),
        `${result.handoff.trim()}\n`,
      ),
      writeJsonOrVerify(path.join(target, "result.json"), result.output),
      writeJsonOrVerify(path.join(target, "operation.json"), {
        operationId: operation.operationId,
        operationPath: operation.path,
        scopeId: operation.scopeId,
        cursor: operation.cursor,
        ordinal: operation.ordinal,
      }),
    ]);
    const sourceInstruction = path.join(
      path.resolve(input.runDir),
      "evidence",
      "agents",
      operation.operationId,
      "current",
      "instruction.md",
    );
    let instructionPath: string | undefined;
    if (await regularFile(sourceInstruction)) {
      const instruction = await fs.promises.readFile(
        sourceInstruction,
        "utf8",
      );
      await writeOrVerify(
        path.join(target, "instruction.md"),
        instruction,
      );
      instructionPath = `/evidence/incoming/${id}/instruction.md`;
    }
    const workspace = await input.resolveWorkspace?.(operation);
    let workspacePath: string | undefined;
    if (workspace) {
      const mountPoint = path.join(target, "workspace");
      await fs.promises.mkdir(mountPoint, { mode: 0o700 });
      workspacePath = `/evidence/incoming/${id}/workspace`;
      workspaceMounts.push({
        source: path.resolve(workspace.root),
        destination: workspacePath,
        checkpointId: workspace.checkpointId,
      });
    }
    inputs.push({
      id,
      operationId: operation.operationId,
      operationPath: operation.path,
      root: `/evidence/incoming/${id}`,
      handoffPath: `/evidence/incoming/${id}/handoff.md`,
      resultPath: `/evidence/incoming/${id}/result.json`,
      ...(instructionPath ? { instructionPath } : {}),
      ...(workspacePath && workspace
        ? {
            workspacePath,
            checkpointId: workspace.checkpointId,
          }
        : {}),
    });
  }
  const joinWorkspaces: AgentEvidenceHandle["joinWorkspaces"] = [];
  for (const edge of visibleJoinEvidenceEdges(
    input.database,
    input.operation,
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
    await fs.promises.mkdir(mountPoint, {
      recursive: true,
      mode: 0o700,
    });
    await writeJsonOrVerify(path.join(target, "lane.json"), {
      operationId: edge.operationId,
      scopeId: child.scopeId,
      scopePath: child.path,
      laneKey: child.laneKey ?? null,
      terminalKey: child.terminalKey ?? null,
      checkpointId: checkpoint.checkpointId,
    });
    const workspace = await input.resolveCheckpoint(checkpoint.checkpointId);
    const workspacePath = `/evidence/incoming/${id}/workspace`;
    workspaceMounts.push({
      source: path.resolve(workspace.root),
      destination: workspacePath,
      checkpointId: checkpoint.checkpointId,
    });
    joinWorkspaces.push({
      id,
      operationId: edge.operationId,
      scopeId: child.scopeId,
      workspacePath,
      checkpointId: checkpoint.checkpointId,
    });
  }

  const body = {
    format: COMPLETE_FORMAT,
    formatVersion: 1,
    runId: input.database.readRun().runId,
    operationId: input.operation.operationId,
    current: {
      instructionPath: "/evidence/current/instruction.md",
      notesPath: "/evidence/current/notes",
    },
    inputs: inputs.map(entry => ({
      id: entry.id,
      operationId: entry.operationId,
      operationPath: entry.operationPath,
      root: entry.root,
      handoffPath: entry.handoffPath,
      resultPath: entry.resultPath,
      ...(entry.instructionPath
        ? { instructionPath: entry.instructionPath }
        : {}),
      ...(entry.workspacePath && entry.checkpointId
        ? {
            workspacePath: entry.workspacePath,
            checkpointId: entry.checkpointId,
          }
        : {}),
    })),
    joinWorkspaces,
  };
  const hash = stableHash(body);
  await writeJsonOrVerify(path.join(root, "index.json"), {
    ...body,
    hash,
  });
  return {
    root: "/evidence",
    hostRoot: root,
    currentInstruction: "/evidence/current/instruction.md",
    currentNotes: "/evidence/current/notes",
    hostCurrentNotes: notes,
    indexPath: "/evidence/index.json",
    inputs,
    workspaceMounts,
    joinWorkspaces,
    hash,
  };
}

export async function finalizeAgentEvidence(
  evidence: AgentEvidenceHandle,
  finish: AgentFinishRecord,
): Promise<void> {
  await Promise.all([
    writeOrVerify(
      path.join(evidence.hostRoot, "handoff.md"),
      `${finish.handoff.trim()}\n`,
    ),
    writeJsonOrVerify(
      path.join(evidence.hostRoot, "result.json"),
      finish.value ?? null,
    ),
  ]);
  const notes = await inventoryNotes(evidence.hostCurrentNotes);
  const body = {
    format: COMPLETE_FORMAT,
    formatVersion: 1,
    evidenceHash: evidence.hash,
    outputSchemaHash: finish.outputSchemaHash,
    handoffHash: stableHash(finish.handoff),
    resultHash: stableHash(finish.value ?? null),
    notes,
    committedAt: finish.committedAt,
  };
  await writeJsonOrVerify(path.join(evidence.hostRoot, "complete.json"), {
    ...body,
    hash: stableHash(body),
  });
}

function visibleAgentOperations(
  database: WorkflowRunDatabase,
  current: WorkflowOperationRecord,
): WorkflowOperationRecord[] {
  const cutoffs = new Map<string, number>([
    [current.scopeId, current.cursor],
  ]);
  let scope = database.readScope(current.scopeId);
  while (scope?.parentScopeId && scope.ownerOperationId) {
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
    for (const operation of database.listOperations()) {
      const cutoff = cutoffs.get(operation.scopeId);
      if (
        cutoff === undefined
        || operation.cursor >= cutoff
        || operation.status !== "completed"
        || (operation.kind !== "parallel" && operation.kind !== "map")
      ) {
        continue;
      }
      const join = database.readStructuralJoin(operation.operationId);
      if (!join) throw new Error("Completed evidence join is missing");
      for (const lane of join.lanes) {
        if (!cutoffs.has(lane.scopeId)) {
          cutoffs.set(lane.scopeId, Number.MAX_SAFE_INTEGER);
          changed = true;
        }
      }
    }
  }

  return database.listOperations()
    .filter(operation =>
      operation.kind === "agent"
      && operation.status === "completed"
      && operation.result !== undefined
      && operation.cursor < (cutoffs.get(operation.scopeId) ?? -1))
    .sort((left, right) =>
      left.ordinal - right.ordinal
      || left.operationId.localeCompare(right.operationId));
}

function visibleJoinEvidenceEdges(
  database: WorkflowRunDatabase,
  current: WorkflowOperationRecord,
): import("../persistence/run-database-types.js").WorkflowWorkspaceEdgeRecord[] {
  return database.listWorkspaceEdges().filter(edge => {
    if (edge.kind !== "join-evidence"
      || edge.parentScopeId !== current.scopeId
      || !edge.childScopeId
      || !edge.sourceCheckpointId) return false;
    const owner = database.readOperation(edge.operationId);
    if (
      !owner
      || owner.status !== "completed"
      || owner.scopeId !== current.scopeId
      || owner.cursor >= current.cursor
    ) {
      return false;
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
      || child.parentScopeId !== current.scopeId
      || child.status !== "completed"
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

function setCutoff(
  cutoffs: Map<string, number>,
  scopeId: string,
  value: number,
): void {
  const current = cutoffs.get(scopeId);
  cutoffs.set(scopeId, current === undefined ? value : Math.min(current, value));
}

function agentResult(operation: WorkflowOperationRecord): {
  output: JsonObject;
  handoff: string;
} {
  const value = operation.result;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Agent evidence ${operation.path} lacks a result`);
  }
  const record = value as JsonObject;
  if (
    !record.output
    || typeof record.output !== "object"
    || Array.isArray(record.output)
    || typeof record.handoff !== "string"
  ) {
    throw new Error(`Agent evidence ${operation.path} is not a handoff`);
  }
  return {
    output: structuredClone(record.output as JsonObject),
    handoff: record.handoff,
  };
}

async function inventoryNotes(root: string): Promise<Array<{
  path: string;
  bytes: number;
  hash: string;
}>> {
  const entries: Array<{ path: string; bytes: number; hash: string }> = [];
  const visit = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of (await fs.promises.readdir(
      directory,
      { withFileTypes: true },
    )).sort((left, right) => left.name.localeCompare(right.name))) {
      if (entries.length >= 1_024) {
        throw new Error("Agent evidence notes exceed their entry bound");
      }
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(target, relative);
        continue;
      }
      if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new Error("Agent evidence notes contain unsupported state");
      }
      const status = await fs.promises.lstat(target);
      if (status.size > 16 * 1024 * 1024) {
        throw new Error("Agent evidence note exceeds its byte bound");
      }
      const bytes = await fs.promises.readFile(target);
      entries.push({
        path: relative,
        bytes: bytes.length,
        hash: stableHash(bytes.toString("base64")),
      });
    }
  };
  await visit(root, "");
  return entries;
}

async function writeOrVerify(
  target: string,
  content: string,
): Promise<void> {
  try {
    const existing = await fs.promises.readFile(target, "utf8");
    if (existing !== content) {
      throw new Error(`Agent evidence changed identity: ${target}`);
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const handle = await fs.promises.open(target, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeJsonOrVerify(
  target: string,
  value: JsonValue,
): Promise<void> {
  await writeOrVerify(target, `${stableJson(value)}\n`);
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

function normalizedInstruction(value: string): string {
  if (!value || Buffer.byteLength(value, "utf8") > 256 * 1024) {
    throw new TypeError("Agent evidence instruction is invalid");
  }
  return `${value.replace(/\r\n?/gu, "\n").replace(/\n*$/u, "")}\n`;
}
