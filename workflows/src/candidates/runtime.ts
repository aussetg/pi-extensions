import path from "node:path";
import { canonicalJsonValue, deepFreezeJson } from "../definition/canonical-json.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import type {
  WorkflowProductIdentity,
  WorkflowReferenceIdentity,
} from "../definition/workflow-language.js";
import type {
  WorkflowArtifactRecord,
  WorkflowCandidatePathStateRecord,
  WorkflowCandidateRecord,
  WorkflowCandidateWorkspaceRecord,
  WorkflowOperationRecord,
  WorkflowProjectBindingRecord,
  WorkflowRunRecord,
  WorkflowScopeRecord,
  WorkflowSubvolumeObjectRecord,
  WorkflowWorkspaceCheckpointRecord,
  WorkflowWorkspaceEpochRecord,
} from "../persistence/run-database-types.js";
import {
  WorkflowRunDatabase,
  WorkflowRunDatabaseRevisionConflictError,
} from "../persistence/run-database.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  WorkflowControlAuthorityRegistry,
  type WorkflowControlAuthorityDescription,
} from "../runtime/control-authority.js";
import type {
  WorkflowCandidateRuntimeContext,
  WorkflowCandidateRuntimeValue,
  WorkflowSemanticCandidateRuntime,
} from "../runtime/semantic-engine.js";
import { WorkflowArtifactStore } from "../artifacts/store.js";
import type { CandidateWriteScope } from "../runtime/durable-types.js";
import {
  WorkflowBtrfsObjectStore,
  mintWorkflowSubvolumeActionId,
  mintWorkflowSubvolumeObjectId,
} from "../workspaces/btrfs-object-store.js";

const MAX_REVISION_RETRIES = 16;

export const EMPTY_WORKSPACE_MUTATION_HEAD = stableHash({
  format: "pi-workflow-mutation-head-v1",
  parent: null,
});

export class CandidateWriteScopeError extends Error {
  constructor(readonly offending: string[]) {
    super(
      `Candidate changes escape the fixed write scope: ${offending
        .slice(0, 16)
        .join(", ")}`,
    );
    this.name = "CandidateWriteScopeError";
  }
}

export function normalizeCandidateWriteScope(
  value: CandidateWriteScope | undefined,
): CandidateWriteScope {
  if (value === undefined || value === "all-semantic-project-paths") {
    return "all-semantic-project-paths";
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Candidate write scope must be an object");
  }
  const allow = normalizeScopeRules(value.allow, "allow");
  if (!allow.length) throw new Error("Candidate write scope allow list is empty");
  const deny = value.deny ? normalizeScopeRules(value.deny, "deny") : undefined;
  if (allow.length + (deny?.length ?? 0)
    > DEFINITION_LIMITS.candidateScopeRules) {
    throw new Error("Candidate write scope has too many rules");
  }
  return canonicalJsonValue(
    { allow, ...(deny?.length ? { deny } : {}) },
    {
      maxBytes: 64 * 1024,
      maxDepth: 8,
      maxNodes: 256,
      maxStringScalars: 8_192,
    },
  ) as CandidateWriteScope;
}

export interface WorkflowCandidateWorkspaceHandle {
  record: WorkflowCandidateWorkspaceRecord;
  epoch: WorkflowWorkspaceEpochRecord;
  object: WorkflowSubvolumeObjectRecord;
  root: string;
  cwd: string;
  authorityHash: string;
  mutationHead: string;
}

export interface WorkflowPreparedCandidateWorkspace {
  workspaceId: string;
  baseObjectId: string;
  baseLineageHash: string;
  inheritedMutationHead: string;
  writeScope: CandidateWriteScope;
  writeScopeHash: string;
  initialActionId: string;
  initialObjectId: string;
}

export interface WorkflowFrozenCandidateWorkspace {
  finalObjectId: string;
  mutationHead: string;
  lineageHash: string;
  pathStates: WorkflowCandidatePathStateRecord[];
  authorityArtifact: WorkflowArtifactRecord;
  changesArtifact: WorkflowArtifactRecord;
}

export interface WorkflowWorkspaceMutationProjection {
  current(workspaceId: string): {
    mutationHead: string;
    pathStates: WorkflowCandidatePathStateRecord[];
  };
}

export interface WorkflowCandidateWorkspaceDriver {
  plan(input: {
    run: WorkflowRunRecord;
    operation: WorkflowOperationRecord;
    bodyScope: WorkflowScopeRecord;
    parent?: WorkflowCandidateRecord;
    writeScope: CandidateWriteScope;
    signal: AbortSignal;
  }): Promise<WorkflowPreparedCandidateWorkspace>;
  describe(input: {
    record: WorkflowCandidateWorkspaceRecord;
    signal: AbortSignal;
  }): Promise<WorkflowCandidateWorkspaceHandle>;
  describeCandidate(input: {
    candidate: WorkflowCandidateRecord;
    workspace: WorkflowCandidateWorkspaceRecord;
    signal: AbortSignal;
  }): Promise<WorkflowCandidateWorkspaceHandle>;
  freeze(input: {
    run: WorkflowRunRecord;
    operation: WorkflowOperationRecord;
    workspace: WorkflowCandidateWorkspaceRecord;
    output: JsonValue;
    signal: AbortSignal;
  }): Promise<WorkflowFrozenCandidateWorkspace>;
  checkpoint(input: {
    run: WorkflowRunRecord;
    operation: WorkflowOperationRecord;
    workspace: WorkflowCandidateWorkspaceRecord;
    signal: AbortSignal;
  }): Promise<WorkflowWorkspaceCheckpointRecord>;
}

interface CandidatePlan {
  parent?: WorkflowCandidateRecord;
  writeScope: CandidateWriteScope;
  semanticInput: JsonValue;
}

interface LaunchPrivateAuthority {
  runId: string;
  launchObjectId: string;
  projectBindingHash: string;
}

interface WorkspacePrivateAuthority {
  runId: string;
  workspaceId: string;
  planHash: string;
}

interface CandidatePrivateAuthority {
  runId: string;
  candidateId: string;
  recordHash: string;
  accepted: boolean;
  dispositionHash?: string;
}

/** Candidate authority and lifecycle bound to exact Btrfs objects. */
export class WorkflowCandidateRuntime implements WorkflowSemanticCandidateRuntime {
  private readonly workspaces = new Map<string, object>();
  private readonly candidates = new Map<string, { hash: string; value: object }>();
  readonly snapshot: object;
  private readonly launchSemanticAuthority: JsonObject;

  constructor(
    readonly database: WorkflowRunDatabase,
    readonly authority: WorkflowControlAuthorityRegistry,
    readonly driver: WorkflowCandidateWorkspaceDriver,
    private readonly now: () => Date = () => new Date(),
  ) {
    const run = database.readRun();
    const project = requireProjectBinding(database);
    const launch = requireObject(database, project.launchObjectId, "launch");
    this.launchSemanticAuthority = {
      objectId: launch.objectId,
      authorityHash: launch.bindingHash,
    };
    const privateAuthority = freezePrivate<LaunchPrivateAuthority>({
      runId: run.runId,
      launchObjectId: launch.objectId,
      projectBindingHash: project.bindingHash,
    });
    this.snapshot = authority.reference(
      referenceIdentity(
        "launch-snapshot",
        `launch-${launch.objectId.slice(4)}`,
        privateAuthority,
      ),
      {},
      privateAuthority,
    );
  }

  semanticInput(context: { run: WorkflowRunRecord; input: unknown }): JsonValue {
    return structuredClone(this.plan(context.run, context.input).semanticInput);
  }

  launchAuthority(): JsonObject {
    return structuredClone(this.launchSemanticAuthority);
  }

  async existing(
    context: WorkflowCandidateRuntimeContext,
  ): Promise<WorkflowCandidateRuntimeValue | undefined> {
    const candidate = this.database.readCandidateByOperation(
      context.operation.operationId,
    );
    if (!candidate) return undefined;
    if (candidate.bodyScopeId !== context.bodyScope.scopeId
      || context.bodyScope.status !== "completed") {
      throw new WorkflowCandidateAuthorityError(
        "Frozen candidate differs from its body scope",
      );
    }
    return this.runtimeValue(candidate);
  }

  async open(context: WorkflowCandidateRuntimeContext): Promise<unknown> {
    const plan = this.plan(context.run, context.input);
    let workspace = this.database.readCandidateWorkspaceByOperation(
      context.operation.operationId,
    );
    if (!workspace) {
      const prepared = await this.driver.plan({
        run: context.run,
        operation: context.operation,
        bodyScope: context.bodyScope,
        ...(plan.parent ? { parent: plan.parent } : {}),
        writeScope: plan.writeScope,
        signal: context.signal,
      });
      context.signal.throwIfAborted();
      workspace = await revisionRetry(async () =>
        this.database.createCandidateWorkspace({
          expectedRevision: this.database.readRun().revision,
          workspaceId: prepared.workspaceId,
          candidateOperationId: context.operation.operationId,
          bodyScopeId: context.bodyScope.scopeId,
          ...(plan.parent
            ? { parentCandidateId: plan.parent.candidateId }
            : {}),
          baseObjectId: prepared.baseObjectId,
          baseLineageHash: prepared.baseLineageHash,
          inheritedMutationHead: prepared.inheritedMutationHead,
          writeScope: prepared.writeScope as unknown as JsonValue,
          writeScopeHash: prepared.writeScopeHash,
          initialActionId: prepared.initialActionId,
          initialObjectId: prepared.initialObjectId,
          at: timestamp(this.now),
        }));
    }
    assertWorkspacePlan(workspace, context, plan);
    context.signal.throwIfAborted();
    return this.workspaceValue(workspace);
  }

  async freeze(
    context: WorkflowCandidateRuntimeContext & {
      output: JsonValue;
      bodyTerminalKey: string;
    },
  ): Promise<WorkflowCandidateRuntimeValue> {
    const workspace = this.database.readCandidateWorkspaceByOperation(
      context.operation.operationId,
    );
    if (!workspace) {
      throw new WorkflowCandidateAuthorityError(
        "Candidate workspace disappeared before freeze",
      );
    }
    const existing = this.database.readCandidateByOperation(
      context.operation.operationId,
    );
    if (existing) return this.runtimeValue(existing);
    const evidence = await this.driver.freeze({
      run: context.run,
      operation: context.operation,
      workspace,
      output: context.output,
      signal: context.signal,
    });
    context.signal.throwIfAborted();
    let candidate = await revisionRetry(async () =>
      this.database.freezeCandidate({
        expectedRevision: this.database.readRun().revision,
        workspaceId: workspace.workspaceId,
        bodyTerminalKey: context.bodyTerminalKey,
        finalObjectId: evidence.finalObjectId,
        mutationHead: evidence.mutationHead,
        lineageHash: evidence.lineageHash,
        output: context.output,
        pathStates: evidence.pathStates,
        authorityArtifactDigest: evidence.authorityArtifact.digest,
        changesArtifactDigest: evidence.changesArtifact.digest,
        at: timestamp(this.now),
      }));
    if (candidate.changedPaths.length === 0 && candidate.state === "pending") {
      candidate = await revisionRetry(async () =>
        this.database.disposeCandidate({
          expectedRevision: this.database.readRun().revision,
          candidateId: candidate.candidateId,
          disposition: "discarded",
          reason: reason("unchanged", "Candidate has no semantic project changes"),
          at: timestamp(this.now),
        }));
    }
    return this.runtimeValue(candidate);
  }

  restore(
    context: WorkflowCandidateRuntimeContext & { result: JsonValue },
  ): unknown {
    const record = candidateResult(context.result);
    const candidate = this.database.readCandidate(record.candidateId);
    if (!candidate || candidate.operationId !== context.operation.operationId
      || stableHash(candidate.output) !== record.outputHash
      || stableHash(candidate.changedPaths) !== record.changedPathsHash) {
      throw new WorkflowCandidateAuthorityError(
        "Candidate result is stale or corrupt",
      );
    }
    return this.candidateValue(candidate);
  }

  async abandon(
    context: WorkflowCandidateRuntimeContext,
    failure: JsonObject,
  ): Promise<void> {
    const workspace = this.database.readCandidateWorkspaceByOperation(
      context.operation.operationId,
    );
    if (!workspace
      || (workspace.state !== "planned" && workspace.state !== "mutable")) {
      return;
    }
    await revisionRetry(async () =>
      this.database.abandonCandidateWorkspace(
        this.database.readRun().revision,
        workspace.workspaceId,
        failure,
        timestamp(this.now),
      ));
  }

  workspace(value: unknown): WorkflowCandidateWorkspaceRecord {
    const description = this.authority.describe(value);
    const privateAuthority = description?.privateAuthority;
    if (!description || description.family !== "reference"
      || description.identity.kind !== "candidate-workspace"
      || !workspacePrivate(
        privateAuthority,
        this.database.readRun().runId,
      )) {
      throw new WorkflowCandidateAuthorityError(
        "Value is not a candidate workspace from this run",
      );
    }
    const workspace = this.database.readCandidateWorkspace(
      privateAuthority.workspaceId,
    );
    if (!workspace
      || (workspace.state !== "planned" && workspace.state !== "mutable")
      || stablePlan(workspace) !== privateAuthority.planHash) {
      throw new WorkflowCandidateAuthorityError(
        "Candidate workspace authority is stale",
      );
    }
    return workspace;
  }

  candidate(
    value: unknown,
    options: { pending?: boolean } = {},
  ): WorkflowCandidateRecord {
    const description = this.authority.describe(value);
    const privateAuthority = candidatePrivate(
      description,
      this.database.readRun().runId,
      false,
    );
    const candidate = this.database.readCandidate(privateAuthority.candidateId);
    if (!candidate
      || candidateImmutableHash(candidate) !== privateAuthority.recordHash) {
      throw new WorkflowCandidateAuthorityError("Candidate authority is stale");
    }
    if (options.pending && candidate.state !== "pending") {
      throw new WorkflowCandidateAuthorityError(
        `Candidate ${candidate.candidateId} is ${candidate.state}`,
      );
    }
    return candidate;
  }

  accepted(value: unknown): WorkflowCandidateRecord {
    const description = this.authority.describe(value);
    const privateAuthority = candidatePrivate(
      description,
      this.database.readRun().runId,
      true,
    );
    const candidate = this.database.readCandidate(privateAuthority.candidateId);
    if (!candidate
      || (candidate.state !== "accepted" && candidate.state !== "applied")
      || !candidate.disposition
      || candidate.disposition.disposition !== "accepted"
      || candidateImmutableHash(candidate) !== privateAuthority.recordHash
      || candidate.disposition.authorityHash
        !== privateAuthority.dispositionHash) {
      throw new WorkflowCandidateAuthorityError(
        "Accepted candidate authority is stale",
      );
    }
    return candidate;
  }

  candidateValue(candidate: WorkflowCandidateRecord): object {
    return this.productValue(candidate, false);
  }

  acceptedValue(candidate: WorkflowCandidateRecord): object {
    if (!candidate.disposition
      || candidate.disposition.disposition !== "accepted") {
      throw new WorkflowCandidateAuthorityError(
        "Cannot mint accepted authority without acceptance",
      );
    }
    return this.productValue(candidate, true);
  }

  workspaceValue(workspace: WorkflowCandidateWorkspaceRecord): object {
    const existing = this.workspaces.get(workspace.workspaceId);
    if (existing) return existing;
    const privateAuthority = freezePrivate<WorkspacePrivateAuthority>({
      runId: workspace.runId,
      workspaceId: workspace.workspaceId,
      planHash: stablePlan(workspace),
    });
    const value = this.authority.reference(
      referenceIdentity(
        "candidate-workspace",
        `workspace-${stableHash(workspace.workspaceId).slice(7, 39)}`,
        privateAuthority,
      ),
      {},
      privateAuthority,
    );
    this.workspaces.set(workspace.workspaceId, value);
    return value;
  }

  async workspaceHandle(
    value: unknown,
    signal: AbortSignal,
  ): Promise<WorkflowCandidateWorkspaceHandle> {
    const workspace = this.workspace(value);
    const handle = await this.driver.describe({ record: workspace, signal });
    signal.throwIfAborted();
    const current = this.database.readCandidateWorkspace(workspace.workspaceId);
    if (!current || current.state !== "mutable"
      || stablePlan(current) !== stablePlan(workspace)
      || stableJson(handle.record) !== stableJson(current)
      || handle.mutationHead !== handle.epoch.currentMutationHead) {
      throw new WorkflowCandidateAuthorityError(
        "Candidate workspace changed while it was resolved",
      );
    }
    return handle;
  }

  async candidateWorkspaceHandle(
    candidate: WorkflowCandidateRecord,
    signal: AbortSignal,
  ): Promise<WorkflowCandidateWorkspaceHandle> {
    const current = this.database.readCandidate(candidate.candidateId);
    const workspace = this.database.readCandidateWorkspace(
      candidate.workspaceId,
    );
    if (!current
      || candidateImmutableHash(current) !== candidateImmutableHash(candidate)
      || !workspace || workspace.state !== "frozen") {
      throw new WorkflowCandidateAuthorityError(
        "Candidate workspace evidence is stale",
      );
    }
    const handle = await this.driver.describeCandidate({
      candidate,
      workspace,
      signal,
    });
    signal.throwIfAborted();
    if (handle.object.objectId !== candidate.finalObjectId
      || handle.authorityHash !== handle.object.bindingHash
      || handle.mutationHead !== candidate.mutationHead) {
      throw new WorkflowCandidateAuthorityError(
        "Frozen candidate object authority changed",
      );
    }
    return handle;
  }

  async checkpoint(
    value: unknown,
    operation: WorkflowOperationRecord,
    signal: AbortSignal,
  ): Promise<WorkflowWorkspaceCheckpointRecord> {
    const workspace = this.workspace(value);
    const checkpoint = await this.driver.checkpoint({
      run: this.database.readRun(),
      operation,
      workspace,
      signal,
    });
    signal.throwIfAborted();
    const existing = this.database.readWorkspaceCheckpoint(
      checkpoint.checkpointId,
    );
    if (existing) {
      if (stableJson(existing) !== stableJson(checkpoint)) {
        throw new WorkflowCandidateAuthorityError(
          "Workspace checkpoint changed identity",
        );
      }
      return existing;
    }
    return await revisionRetry(async () =>
      this.database.insertWorkspaceCheckpoint(
        this.database.readRun().revision,
        checkpoint,
      ));
  }

  checkpointId(value: unknown, operation: WorkflowOperationRecord): string {
    const workspace = this.workspace(value);
    return workflowCheckpointId(
      this.database.readRun().runId,
      operation.operationId,
      workspace.workspaceId,
    );
  }

  private plan(run: WorkflowRunRecord, input: unknown): CandidatePlan {
    const record = plainRecord(input, "workflow candidate options");
    exactKeys(record, ["base", "writes"], "workflow candidate options");
    const project = requireProjectBinding(this.database);
    const launch = requireObject(
      this.database,
      project.launchObjectId,
      "launch",
    );
    let parent: WorkflowCandidateRecord | undefined;
    let base: JsonValue = {
      kind: "launch-snapshot",
      objectId: launch.objectId,
      authorityHash: launch.bindingHash,
      projectBindingHash: project.bindingHash,
    };
    if (record.base !== undefined) {
      const description = this.authority.describe(record.base);
      if (description?.family === "reference"
        && description.identity.kind === "launch-snapshot") {
        const privateAuthority = description.privateAuthority;
        if (!launchPrivate(
          privateAuthority,
          run.runId,
          launch.objectId,
          project.bindingHash,
        )) {
          throw new WorkflowCandidateAuthorityError(
            "Launch snapshot authority is stale",
          );
        }
      } else {
        parent = this.accepted(record.base);
        base = {
          kind: "accepted-candidate",
          candidateId: parent.candidateId,
          finalObjectId: parent.finalObjectId,
          mutationHead: parent.mutationHead,
          lineageHash: parent.lineageHash,
          dispositionHash: parent.disposition!.authorityHash,
        };
      }
    }
    const rawWrites = Array.isArray(record.writes)
      ? { allow: record.writes }
      : record.writes;
    const writeScope = normalizeCandidateWriteScope(
      rawWrites as CandidateWriteScope | undefined,
    );
    return {
      ...(parent ? { parent } : {}),
      writeScope,
      semanticInput: canonicalJsonValue(
        {
          base,
          writeScope: writeScope as unknown as JsonValue,
          writeScopeHash: stableHash(writeScope),
        },
        limits(),
      ),
    };
  }

  private runtimeValue(
    candidate: WorkflowCandidateRecord,
  ): WorkflowCandidateRuntimeValue {
    const authority = this.database.readArtifact(
      candidate.authorityArtifactDigest,
    );
    const changes = this.database.readArtifact(
      candidate.changesArtifactDigest,
    );
    if (!authority || !changes) {
      throw new WorkflowCandidateAuthorityError(
        "Candidate artifact evidence is unavailable",
      );
    }
    return {
      result: {
        candidateId: candidate.candidateId,
        outputHash: stableHash(candidate.output),
        changedPathsHash: stableHash(candidate.changedPaths),
      },
      value: this.candidateValue(candidate),
      artifacts: [
        { role: "evidence", name: "authority", ordinal: 0, artifact: authority },
        { role: "evidence", name: "changes", ordinal: 1, artifact: changes },
      ],
    };
  }

  private productValue(
    candidate: WorkflowCandidateRecord,
    accepted: boolean,
  ): object {
    const key = `${accepted ? "accepted" : "candidate"}:${candidate.candidateId}`;
    const recordHash = candidateImmutableHash(candidate);
    const authorityHash = stableHash({
      kind: accepted
        ? "workflow-accepted-candidate-authority"
        : "workflow-candidate-authority",
      runId: candidate.runId,
      candidateId: candidate.candidateId,
      recordHash,
      ...(accepted
        ? { dispositionHash: candidate.disposition!.authorityHash }
        : {}),
    });
    const existing = this.candidates.get(key);
    if (existing) {
      if (existing.hash !== authorityHash) {
        throw new WorkflowCandidateAuthorityError(
          `Candidate ${candidate.candidateId} changed authority`,
        );
      }
      return existing.value;
    }
    const privateAuthority = freezePrivate<CandidatePrivateAuthority>({
      runId: candidate.runId,
      candidateId: candidate.candidateId,
      recordHash,
      accepted,
      ...(accepted
        ? { dispositionHash: candidate.disposition!.authorityHash }
        : {}),
    });
    const identity: WorkflowProductIdentity = {
      kind: accepted ? "accepted-candidate" : "candidate",
      authorityId:
        `${accepted ? "accepted" : "candidate"}-${candidate.candidateId.slice(-32)}`,
      authorityHash,
    };
    const value = this.authority.product(
      identity,
      {
        output: deepFreezeJson(structuredClone(candidate.output)),
        changedPaths: Object.freeze([...candidate.changedPaths]),
      },
      privateAuthority,
    );
    this.candidates.set(key, { hash: authorityHash, value });
    return value;
  }
}

/** Native Btrfs workspace, checkpoint, and candidate driver. */
export class WorkflowBtrfsCandidateDriver
implements WorkflowCandidateWorkspaceDriver {
  readonly objects: WorkflowBtrfsObjectStore;

  constructor(
    readonly runDir: string,
    readonly database: WorkflowRunDatabase,
    readonly store: WorkflowArtifactStore,
    readonly mutations: WorkflowWorkspaceMutationProjection,
    objects?: WorkflowBtrfsObjectStore,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.runDir = path.resolve(runDir);
    const run = database.readRun();
    this.objects = objects
      ?? new WorkflowBtrfsObjectStore(this.runDir, run.runId, database);
  }

  async plan(input: {
    run: WorkflowRunRecord;
    operation: WorkflowOperationRecord;
    bodyScope: WorkflowScopeRecord;
    parent?: WorkflowCandidateRecord;
    writeScope: CandidateWriteScope;
    signal: AbortSignal;
  }): Promise<WorkflowPreparedCandidateWorkspace> {
    input.signal.throwIfAborted();
    const project = requireProjectBinding(this.database);
    const baseObjectId = input.parent?.finalObjectId ?? project.launchObjectId;
    const base = requireObject(
      this.database,
      baseObjectId,
      input.parent ? "candidate" : "launch",
    );
    if (!base.authority.readOnly || base.lifecycle !== "retained") {
      throw new WorkflowCandidateAuthorityError(
        "Candidate base is not immutable authority",
      );
    }
    const inheritedMutationHead = input.parent?.mutationHead
      ?? EMPTY_WORKSPACE_MUTATION_HEAD;
    const writeScopeHash = stableHash(input.writeScope);
    const workspaceId = `workspace_${stableHash({
      runId: input.run.runId,
      operationId: input.operation.operationId,
      parentCandidateId: input.parent?.candidateId ?? null,
      baseObjectId,
      inheritedMutationHead,
      writeScopeHash,
    }).slice(7, 39)}`;
    return {
      workspaceId,
      baseObjectId,
      baseLineageHash: input.parent?.lineageHash ?? project.bindingHash,
      inheritedMutationHead,
      writeScope: input.writeScope,
      writeScopeHash,
      initialActionId: mintWorkflowSubvolumeActionId(),
      initialObjectId: mintWorkflowSubvolumeObjectId(),
    };
  }

  async describe(input: {
    record: WorkflowCandidateWorkspaceRecord;
    signal: AbortSignal;
  }): Promise<WorkflowCandidateWorkspaceHandle> {
    let record = this.database.readCandidateWorkspace(input.record.workspaceId);
    if (!record || stablePlan(record) !== stablePlan(input.record)) {
      throw new WorkflowCandidateAuthorityError(
        "Candidate workspace plan changed identity",
      );
    }
    if (record.state === "planned") {
      const prior = this.database.readSubvolumeAction(record.initialActionId);
      const object = prior
        ? await this.objects.recoverSnapshot(record.initialActionId, {
            signal: input.signal,
          })
        : await this.objects.createSnapshot({
            actionId: record.initialActionId,
            objectId: record.initialObjectId,
            source: { kind: "object", objectId: record.baseObjectId },
            role: "workspace",
            lifecycle: "active",
            readOnly: false,
            ownerKind: "workspace-epoch",
            ownerId: record.workspaceId,
            signal: input.signal,
          });
      this.database.activateWorkspaceEpoch({
        workspaceId: record.workspaceId,
        epoch: 1,
        objectId: object.objectId,
        at: timestamp(this.now),
      });
      record = this.database.readCandidateWorkspace(record.workspaceId)!;
    }
    if (record.state !== "mutable") {
      throw new WorkflowCandidateAuthorityError(
        `Candidate workspace ${record.workspaceId} is ${record.state}`,
      );
    }
    const epoch = this.database.readActiveWorkspaceEpoch(record.workspaceId);
    if (!epoch) {
      throw new WorkflowCandidateAuthorityError(
        "Candidate workspace has no active epoch",
      );
    }
    const object = requireObject(this.database, epoch.objectId, "workspace");
    await this.objects.validateObject(object, input.signal);
    const projection = this.mutations.current(record.workspaceId);
    if (projection.mutationHead !== epoch.currentMutationHead) {
      throw new WorkflowCandidateAuthorityError(
        "Candidate mutation projection differs from its epoch",
      );
    }
    return this.handle(record, epoch, object);
  }

  async describeCandidate(input: {
    candidate: WorkflowCandidateRecord;
    workspace: WorkflowCandidateWorkspaceRecord;
    signal: AbortSignal;
  }): Promise<WorkflowCandidateWorkspaceHandle> {
    const row = this.database.readLatestWorkspaceEpoch(
      input.workspace.workspaceId,
    );
    if (!row || row.state !== "frozen") {
      throw new WorkflowCandidateAuthorityError(
        "Frozen candidate workspace epoch is unavailable",
      );
    }
    const object = requireObject(
      this.database,
      input.candidate.finalObjectId,
      "candidate",
    );
    await this.objects.validateObject(object, input.signal);
    return this.handle(input.workspace, row, object, input.candidate.mutationHead);
  }

  async freeze(input: {
    run: WorkflowRunRecord;
    operation: WorkflowOperationRecord;
    workspace: WorkflowCandidateWorkspaceRecord;
    output: JsonValue;
    signal: AbortSignal;
  }): Promise<WorkflowFrozenCandidateWorkspace> {
    const handle = await this.describe({
      record: input.workspace,
      signal: input.signal,
    });
    const projection = this.mutations.current(input.workspace.workspaceId);
    enforceCandidateWriteScope(
      input.workspace.writeScope as CandidateWriteScope,
      projection.pathStates.map(state => state.path),
    );
    const ownerId = input.operation.operationId;
    const prior = findSnapshotAction(this.database, "candidate", ownerId);
    const final = prior
      ? await this.objects.recoverSnapshot(prior.actionId, {
          signal: input.signal,
        })
      : await this.objects.createSnapshot({
          actionId: mintWorkflowSubvolumeActionId(),
          objectId: mintWorkflowSubvolumeObjectId(),
          source: { kind: "object", objectId: handle.object.objectId },
          role: "candidate",
          lifecycle: "retained",
          readOnly: true,
          ownerKind: "candidate",
          ownerId,
          signal: input.signal,
        });
    const lineageHash = stableHash({
      operationId: input.operation.operationId,
      baseLineageHash: input.workspace.baseLineageHash,
      finalObjectId: final.objectId,
      finalObjectBindingHash: final.bindingHash,
      mutationHead: projection.mutationHead,
      writeScopeHash: input.workspace.writeScopeHash,
    });
    const authority = await this.store.putJson({
      kind: "candidate-authority",
      value: {
        format: "pi-workflow-candidate-authority-v1",
        operationId: input.operation.operationId,
        workspaceId: input.workspace.workspaceId,
        sourceEpoch: handle.epoch.epoch,
        sourceObjectId: handle.object.objectId,
        finalObjectId: final.objectId,
        finalObjectBindingHash: final.bindingHash,
        mutationHead: projection.mutationHead,
        lineageHash,
        writeScopeHash: input.workspace.writeScopeHash,
      },
    });
    const changes = await this.store.putJson({
      kind: "candidate-changes",
      value: {
        format: "pi-workflow-candidate-changes-v1",
        mutationHead: projection.mutationHead,
        paths: structuredClone(
          projection.pathStates,
        ) as unknown as JsonValue,
      },
    });
    return {
      finalObjectId: final.objectId,
      mutationHead: projection.mutationHead,
      lineageHash,
      pathStates: projection.pathStates,
      authorityArtifact: authority.record,
      changesArtifact: changes.record,
    };
  }

  async checkpoint(input: {
    run: WorkflowRunRecord;
    operation: WorkflowOperationRecord;
    workspace: WorkflowCandidateWorkspaceRecord;
    signal: AbortSignal;
  }): Promise<WorkflowWorkspaceCheckpointRecord> {
    const handle = await this.describe({
      record: input.workspace,
      signal: input.signal,
    });
    const checkpointId = workflowCheckpointId(
      input.run.runId,
      input.operation.operationId,
      input.workspace.workspaceId,
    );
    const prior = findSnapshotAction(this.database, "checkpoint", checkpointId);
    const checkpoint = prior
      ? await this.objects.recoverSnapshot(prior.actionId, {
          signal: input.signal,
        })
      : await this.objects.createSnapshot({
          actionId: mintWorkflowSubvolumeActionId(),
          objectId: mintWorkflowSubvolumeObjectId(),
          source: { kind: "object", objectId: handle.object.objectId },
          role: "checkpoint",
          lifecycle: "retained",
          readOnly: true,
          ownerKind: "checkpoint",
          ownerId: checkpointId,
          signal: input.signal,
        });
    return {
      checkpointId,
      runId: input.run.runId,
      operationId: input.operation.operationId,
      workspaceId: input.workspace.workspaceId,
      sourceEpoch: handle.epoch.epoch,
      sourceObjectId: handle.object.objectId,
      mutationHead: handle.mutationHead,
      checkpointObjectId: checkpoint.objectId,
      lineageHash: input.workspace.baseLineageHash,
      writeScopeHash: input.workspace.writeScopeHash,
      createdAt: timestamp(this.now),
    };
  }

  private handle(
    record: WorkflowCandidateWorkspaceRecord,
    epoch: WorkflowWorkspaceEpochRecord,
    object: WorkflowSubvolumeObjectRecord,
    mutationHead = epoch.currentMutationHead,
  ): WorkflowCandidateWorkspaceHandle {
    const project = requireProjectBinding(this.database);
    const root = this.objects.objectPath(object);
    const cwd = path.join(
      root,
      project.cwdRelative === "." ? "" : project.cwdRelative,
    );
    return {
      record: structuredClone(record),
      epoch: structuredClone(epoch),
      object: structuredClone(object),
      root,
      cwd,
      authorityHash: object.bindingHash,
      mutationHead,
    };
  }
}

export class WorkflowCandidateAuthorityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowCandidateAuthorityError";
  }
}

export function workflowCheckpointId(
  runId: string,
  operationId: string,
  workspaceId: string,
): string {
  return `checkpoint_${stableHash({
    kind: "workflow-workspace-checkpoint",
    runId,
    operationId,
    workspaceId,
  }).slice(7, 39)}`;
}

function findSnapshotAction(
  database: WorkflowRunDatabase,
  role: "candidate" | "checkpoint",
  ownerId: string,
) {
  const matches = database.listSubvolumeActions().filter(action =>
    action.kind === "snapshot"
      && action.targetRole === role
      && action.ownerId === ownerId);
  if (matches.length > 1) {
    throw new WorkflowCandidateAuthorityError(
      `Multiple ${role} snapshot actions have the same owner`,
    );
  }
  return matches[0];
}

function requireProjectBinding(
  database: WorkflowRunDatabase,
): WorkflowProjectBindingRecord {
  const project = database.readProjectBinding();
  const run = database.readRun();
  if (!project || project.runId !== run.runId
    || project.bindingHash !== run.projectBindingHash) {
    throw new WorkflowCandidateAuthorityError(
      "Workflow project binding is unavailable",
    );
  }
  return project;
}

function requireObject(
  database: WorkflowRunDatabase,
  objectId: string,
  role: WorkflowSubvolumeObjectRecord["role"],
): WorkflowSubvolumeObjectRecord {
  const object = database.readSubvolumeObject(objectId);
  if (!object || object.runId !== database.readRun().runId
    || object.role !== role
    || object.lifecycle === "deleted"
    || object.lifecycle === "quarantined") {
    throw new WorkflowCandidateAuthorityError(
      `Workflow ${role} object ${objectId} is unavailable`,
    );
  }
  return object;
}

function candidateResult(value: JsonValue): {
  candidateId: string;
  outputHash: string;
  changedPathsHash: string;
} {
  const record = plainRecord(value, "workflow candidate result");
  exactKeys(
    record,
    ["candidateId", "outputHash", "changedPathsHash"],
    "workflow candidate result",
  );
  if (typeof record.candidateId !== "string"
    || typeof record.outputHash !== "string"
    || typeof record.changedPathsHash !== "string") {
    throw new WorkflowCandidateAuthorityError(
      "Workflow candidate result is invalid",
    );
  }
  return record as unknown as ReturnType<typeof candidateResult>;
}

function candidateImmutableHash(candidate: WorkflowCandidateRecord): string {
  return stableHash({
    candidateId: candidate.candidateId,
    runId: candidate.runId,
    operationId: candidate.operationId,
    workspaceId: candidate.workspaceId,
    bodyScopeId: candidate.bodyScopeId,
    parentCandidateId: candidate.parentCandidateId ?? null,
    finalObjectId: candidate.finalObjectId,
    mutationHead: candidate.mutationHead,
    lineageHash: candidate.lineageHash,
    writeScopeHash: candidate.writeScopeHash,
    outputHash: candidate.outputHash,
    pathStates: candidate.pathStates,
    authorityArtifactDigest: candidate.authorityArtifactDigest,
    changesArtifactDigest: candidate.changesArtifactDigest,
    frozenAt: candidate.frozenAt,
  });
}

function referenceIdentity(
  kind: WorkflowReferenceIdentity["kind"],
  authorityId: string,
  privateAuthority: object,
): WorkflowReferenceIdentity {
  return {
    kind,
    authorityId,
    authorityHash: stableHash(privateAuthority),
  };
}

function candidatePrivate(
  description: WorkflowControlAuthorityDescription | undefined,
  runId: string,
  accepted: boolean,
): CandidatePrivateAuthority {
  const privateAuthority = description?.privateAuthority;
  if (!description || description.family !== "product"
    || description.identity.kind
      !== (accepted ? "accepted-candidate" : "candidate")
    || !plainPrivate(privateAuthority)
    || privateAuthority.runId !== runId
    || privateAuthority.accepted !== accepted
    || typeof privateAuthority.candidateId !== "string"
    || typeof privateAuthority.recordHash !== "string") {
    throw new WorkflowCandidateAuthorityError(
      accepted
        ? "Value is not an accepted candidate from this run"
        : "Value is not a candidate from this run",
    );
  }
  return privateAuthority as unknown as CandidatePrivateAuthority;
}

function launchPrivate(
  value: unknown,
  runId: string,
  launchObjectId: string,
  projectBindingHash: string,
): boolean {
  return plainPrivate(value)
    && value.runId === runId
    && value.launchObjectId === launchObjectId
    && value.projectBindingHash === projectBindingHash;
}

function workspacePrivate(
  value: unknown,
  runId: string,
): value is WorkspacePrivateAuthority {
  return plainPrivate(value)
    && value.runId === runId
    && typeof value.workspaceId === "string"
    && typeof value.planHash === "string";
}

function assertWorkspacePlan(
  workspace: WorkflowCandidateWorkspaceRecord,
  context: WorkflowCandidateRuntimeContext,
  plan: CandidatePlan,
): void {
  if (workspace.candidateOperationId !== context.operation.operationId
    || workspace.bodyScopeId !== context.bodyScope.scopeId
    || workspace.parentCandidateId !== plan.parent?.candidateId
    || workspace.writeScopeHash !== stableHash(plan.writeScope)
    || stableJson(workspace.writeScope) !== stableJson(plan.writeScope)) {
    throw new WorkflowCandidateAuthorityError(
      "Candidate workspace differs from its reviewed plan",
    );
  }
}

function stablePlan(workspace: WorkflowCandidateWorkspaceRecord): string {
  return stableHash({
    workspaceId: workspace.workspaceId,
    runId: workspace.runId,
    candidateOperationId: workspace.candidateOperationId,
    bodyScopeId: workspace.bodyScopeId,
    parentCandidateId: workspace.parentCandidateId ?? null,
    baseObjectId: workspace.baseObjectId,
    baseLineageHash: workspace.baseLineageHash,
    inheritedMutationHead: workspace.inheritedMutationHead,
    writeScope: workspace.writeScope,
    writeScopeHash: workspace.writeScopeHash,
    initialActionId: workspace.initialActionId,
    initialObjectId: workspace.initialObjectId,
  });
}

export function enforceCandidateWriteScope(
  scope: CandidateWriteScope,
  changedPaths: string[],
): void {
  if (scope === "all-semantic-project-paths") return;
  const offending = changedPaths.filter(pathValue =>
    !scope.allow.some(rule => matches(rule, pathValue))
      || (scope.deny ?? []).some(rule => matches(rule, pathValue)));
  if (offending.length) throw new CandidateWriteScopeError(offending);
}

function matches(rule: string, value: string): boolean {
  return rule.endsWith("/") ? value.startsWith(rule) : value === rule;
}

function normalizeScopeRules(value: string[], label: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Candidate write scope ${label} must be an array`);
  }
  const rules = value.map(rule => {
    if (typeof rule !== "string") {
      throw new Error(
        `Candidate write scope ${label} contains a non-string rule`,
      );
    }
    if (/[?*\[\]{}]/u.test(rule)) {
      throw new Error(`Candidate write scope does not accept globs: ${rule}`);
    }
    return validateCandidatePath(rule, rule.endsWith("/"));
  }).sort((left, right) =>
    Buffer.compare(Buffer.from(left), Buffer.from(right)));
  for (const [index, rule] of rules.entries()) {
    if (rules.indexOf(rule) !== index) {
      throw new Error(`Duplicate candidate write-scope rule ${rule}`);
    }
    if (rules.some((other, otherIndex) =>
      otherIndex !== index && other.endsWith("/") && rule.startsWith(other))) {
      throw new Error(`Redundant candidate write-scope rule ${rule}`);
    }
  }
  return rules;
}

function validateCandidatePath(value: string, directory = false): string {
  if (typeof value !== "string" || !value || value.includes("\\")
    || value.includes("\0") || value.startsWith("/")
    || Buffer.byteLength(value, "utf8") > 4_096) {
    throw new Error(`Invalid candidate path ${String(value)}`);
  }
  const body = directory && value.endsWith("/") ? value.slice(0, -1) : value;
  if (!body || body.split("/").some(part =>
    !part || part === "." || part === "..")
    || body === ".git" || body.startsWith(".git/")) {
    throw new Error(`Invalid candidate path ${value}`);
  }
  return directory ? `${body}/` : body;
}

async function revisionRetry<T>(
  body: () => T | Promise<T>,
): Promise<T> {
  for (let retry = 0; retry < MAX_REVISION_RETRIES; retry++) {
    try {
      return await body();
    } catch (error) {
      if (error instanceof WorkflowRunDatabaseRevisionConflictError) continue;
      throw error;
    }
  }
  throw new Error("Workflow candidate lifecycle exceeded revision retries");
}

function reason(code: string, summary: string): JsonObject {
  return { category: "candidate", code, summary, retryable: false };
}

function timestamp(now: () => Date): string {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("Workflow candidate clock is invalid");
  }
  return value.toISOString();
}

function limits() {
  return {
    maxBytes: 1024 * 1024,
    maxDepth: 32,
    maxNodes: 20_000,
    maxStringScalars: 100_000,
  };
}

function plainRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function plainPrivate(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(
  value: object,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length
    || actual.some((key, index) => key !== wanted[index])) {
    throw new TypeError(`${label} contains unexpected fields`);
  }
}

function freezePrivate<T extends object>(value: T): T {
  return Object.freeze(structuredClone(value));
}
