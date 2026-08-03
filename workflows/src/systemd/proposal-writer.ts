import fs from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import type { AgentProtocolWorkspaceAuthority } from "../agents/mediation.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson, toStableJsonValue } from "../utils/stable-json.js";

const TRANSITION_ID = /^transition_[a-f0-9]{32}$/u;
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const REQUEST_ID = /^writer_request_[a-f0-9]{32}$/u;
const HASH = /^sha256:[a-f0-9]{64}$/u;
const MAX_RECORD_BYTES = 20 * 1024 * 1024;
const MAX_REQUESTS = 100_000;
const MAX_PATH_BYTES = 4_096;
const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_FRAME_BYTES = MAX_RECORD_BYTES;

export const WORKFLOW_PROPOSAL_WRITER_UID = 2_000;
export const WORKFLOW_PROPOSAL_WRITER_GID = 2_000;
export const WORKFLOW_PROPOSAL_STORAGE_UID = 1_000;
export const WORKFLOW_PROPOSAL_STORAGE_GID = 1_000;

/** Deployment-time identity; runtime code never creates or mutates accounts. */
export const WORKFLOW_PROPOSAL_WRITER_ACCOUNT = Object.freeze({
  name: "pi-workflow-writer",
  uid: WORKFLOW_PROPOSAL_WRITER_UID,
  gid: WORKFLOW_PROPOSAL_WRITER_GID,
  home: "/nonexistent",
  shell: "/usr/bin/nologin",
  locked: true,
  system: true,
});

export const WORKFLOW_PROPOSAL_WRITER_LIMITS = Object.freeze({
  maximumRequests: MAX_REQUESTS,
  maximumRecordBytes: MAX_RECORD_BYTES,
  maximumPathBytes: MAX_PATH_BYTES,
  maximumTextBytes: MAX_TEXT_BYTES,
  maximumCommandArguments: 256,
  maximumCommandEnvironmentEntries: 64,
  maximumCommandOutputBytes: 8 * 1024 * 1024,
  maximumCommandMilliseconds: 120_000,
});

/**
 * The writer has a separate mechanism policy. It does not change the semantic
 * handoff policy: writer launch and capture evidence bind both hashes.
 */
export const WORKFLOW_PROPOSAL_WRITER_POLICY = Object.freeze({
  format: "pi-workflow-proposal-writer-policy",
  formatVersion: 1,
  identity: {
    storageUid: WORKFLOW_PROPOSAL_STORAGE_UID,
    storageGid: WORKFLOW_PROPOSAL_STORAGE_GID,
    writerUid: WORKFLOW_PROPOSAL_WRITER_UID,
    writerGid: WORKFLOW_PROPOSAL_WRITER_GID,
    supplementaryGroups: "primary-only",
    capabilities: "all-five-empty",
    noNewPrivileges: true,
    nestedUserNamespaces: false,
  },
  topology: {
    service: "one-systemd-system-service",
    delegated: false,
    childCgroups: false,
    writableObject: "root-hidden",
    writerView: {
      access: "read-write",
      idmap: "storage-1000-to-writer-2000",
    },
    providerView: {
      access: "read-only",
      idmap: "storage-1000-to-provider-1000",
    },
    nodeFlags: ["--jitless", "--no-expose-wasm"],
    control: "anonymous-stdin-stdout-pipes",
  },
  ordering: [
    "durable-request",
    "writer-delivery",
    "durable-handoff",
    "freeze",
    "revalidate",
    "immutable-proposal",
    "terminate",
    "collect",
    "absence",
  ],
  limits: WORKFLOW_PROPOSAL_WRITER_LIMITS,
  productionAdmission: false,
});

export const WORKFLOW_PROPOSAL_WRITER_POLICY_HASH = stableHash(
  WORKFLOW_PROPOSAL_WRITER_POLICY,
);

export type WorkflowWriterOperation =
  | {
      kind: "edit";
      path: string;
      oldText: string;
      newText: string;
    }
  | {
      kind: "write";
      path: string;
      content: string;
    }
  | {
      kind: "delete";
      path: string;
    }
  | {
      kind: "command";
      argv: string[];
      cwd: string;
      environment: Record<string, string>;
      timeoutMs: number;
      outputLimitBytes: number;
    };

export interface WorkflowWriterRequest {
  format: "pi-workflow-writer-request";
  formatVersion: 1;
  transitionId: string;
  writableObjectId: string;
  requestId: string;
  sequence: number;
  executionId: string;
  attemptId: string;
  toolCallId: string;
  operation: WorkflowWriterOperation;
  policyHash: string;
  requestedAt: string;
  requestHash: string;
}

export interface WorkflowWriterResult {
  format: "pi-workflow-writer-result";
  formatVersion: 1;
  transitionId: string;
  writableObjectId: string;
  requestId: string;
  requestHash: string;
  sequence: number;
  status:
    | "completed"
    | "failed"
    | "timed-out"
    | "output-limited"
    | "cancelled";
  value: JsonValue;
  startedAt: string;
  completedAt: string;
  resultHash: string;
}

export interface WorkflowWriterHandoffIntent {
  format: "pi-workflow-writer-handoff";
  formatVersion: 1;
  transitionId: string;
  writableObjectId: string;
  writableBindingHash: string;
  lastRequestSequence: number;
  policyHash: string;
  requestedAt: string;
  handoffHash: string;
}

export interface WorkflowWriterReadyEvidence {
  format: "pi-workflow-writer-ready";
  formatVersion: 1;
  transitionId: string;
  writableObjectId: string;
  policyHash: string;
  pid: string;
  uid: string;
  gid: string;
  groups: string[];
  capabilityMasks: {
    inheritable: string;
    permitted: string;
    effective: string;
    bounding: string;
    ambient: string;
  };
  noNewPrivileges: true;
  cgroup: string;
  workspace: {
    device: string;
    inode: string;
    uid: string;
    gid: string;
    mode: number;
    readOnly: false;
  };
  readyHash: string;
}

export interface WorkflowProposalWriterAuthority {
  transitionId: string;
  writableObjectId: string;
  writableBindingHash: string;
  writableAuthorityHash: string;
  providerViewRoot: string;
  providerViewCwd: string;
  workspaceId: string;
  writerUnit: string;
  writerMainPid: number;
  writerControlGroup: string;
  launchHash: string;
}

export interface WorkflowWriterTransport {
  ready(signal?: AbortSignal): Promise<WorkflowWriterReadyEvidence>;
  dispatch(
    request: WorkflowWriterRequest,
    signal?: AbortSignal,
  ): Promise<WorkflowWriterResult>;
  closeInput(): Promise<void>;
}

export interface WorkflowWriterCaptureDriver<TCapture> {
  capture(input: {
    authority: WorkflowProposalWriterAuthority;
    ready: WorkflowWriterReadyEvidence;
    handoff: WorkflowWriterHandoffIntent;
    signal?: AbortSignal;
  }): Promise<TCapture>;
}

export function workflowWriterRequestId(input: {
  transitionId: string;
  executionId: string;
  attemptId: string;
  toolCallId: string;
}): string {
  assertPattern(input.transitionId, TRANSITION_ID, "writer transition id");
  for (const [label, value] of [
    ["execution", input.executionId],
    ["attempt", input.attemptId],
    ["tool call", input.toolCallId],
  ] as const) {
    safeId(value, `writer ${label} id`);
  }
  return `writer_request_${stableHash({
    format: "pi-workflow-writer-request-identity",
    transitionId: input.transitionId,
    executionId: input.executionId,
    attemptId: input.attemptId,
    toolCallId: input.toolCallId,
  }).slice(7, 39)}`;
}

export function createWorkflowWriterRequest(input: {
  transitionId: string;
  writableObjectId: string;
  sequence: number;
  executionId: string;
  attemptId: string;
  toolCallId: string;
  operation: WorkflowWriterOperation;
  requestedAt: string;
}): WorkflowWriterRequest {
  const requestId = workflowWriterRequestId(input);
  const body = {
    format: "pi-workflow-writer-request" as const,
    formatVersion: 1 as const,
    transitionId: input.transitionId,
    writableObjectId: input.writableObjectId,
    requestId,
    sequence: input.sequence,
    executionId: input.executionId,
    attemptId: input.attemptId,
    toolCallId: input.toolCallId,
    operation: normalizeWriterOperation(input.operation),
    policyHash: WORKFLOW_PROPOSAL_WRITER_POLICY_HASH,
    requestedAt: input.requestedAt,
  };
  return normalizeWorkflowWriterRequest({
    ...body,
    requestHash: stableHash(body),
  });
}

export function normalizeWorkflowWriterRequest(
  input: unknown,
): WorkflowWriterRequest {
  const value = record(input, "writer request");
  exactKeys(value, [
    "attemptId",
    "executionId",
    "format",
    "formatVersion",
    "operation",
    "policyHash",
    "requestHash",
    "requestId",
    "requestedAt",
    "sequence",
    "toolCallId",
    "transitionId",
    "writableObjectId",
  ], "writer request");
  if (
    value.format !== "pi-workflow-writer-request"
    || value.formatVersion !== 1
  ) {
    throw new TypeError("Writer request uses another format");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "writer transition id");
  assertPattern(value.writableObjectId, OBJECT_ID, "writer object id");
  assertPattern(value.requestId, REQUEST_ID, "writer request id");
  positiveInteger(value.sequence, "writer request sequence", MAX_REQUESTS);
  safeId(value.executionId, "writer execution id");
  safeId(value.attemptId, "writer attempt id");
  safeId(value.toolCallId, "writer tool-call id");
  const operation = normalizeWriterOperation(value.operation);
  if (value.policyHash !== WORKFLOW_PROPOSAL_WRITER_POLICY_HASH) {
    throw new TypeError("Writer request uses another policy");
  }
  isoTime(value.requestedAt, "writer request time");
  assertHash(value.requestHash, "writer request hash");
  const { requestHash: _requestHash, ...body } = value;
  if (
    value.requestHash !== stableHash(body)
    || value.requestId !== workflowWriterRequestId({
      transitionId: value.transitionId,
      executionId: value.executionId,
      attemptId: value.attemptId,
      toolCallId: value.toolCallId,
    })
  ) {
    throw new TypeError("Writer request changed immutable identity");
  }
  return structuredClone({
    ...value,
    operation,
  }) as unknown as WorkflowWriterRequest;
}

export function createWorkflowWriterResult(input: {
  request: WorkflowWriterRequest;
  status: WorkflowWriterResult["status"];
  value: JsonValue;
  startedAt: string;
  completedAt: string;
}): WorkflowWriterResult {
  const request = normalizeWorkflowWriterRequest(input.request);
  const body = {
    format: "pi-workflow-writer-result" as const,
    formatVersion: 1 as const,
    transitionId: request.transitionId,
    writableObjectId: request.writableObjectId,
    requestId: request.requestId,
    requestHash: request.requestHash,
    sequence: request.sequence,
    status: input.status,
    value: toStableJsonValue(input.value),
    startedAt: input.startedAt,
    completedAt: input.completedAt,
  };
  return normalizeWorkflowWriterResult({
    ...body,
    resultHash: stableHash(body),
  }, request);
}

export function normalizeWorkflowWriterResult(
  input: unknown,
  expectedRequest?: WorkflowWriterRequest,
): WorkflowWriterResult {
  const value = record(input, "writer result");
  exactKeys(value, [
    "completedAt",
    "format",
    "formatVersion",
    "requestHash",
    "requestId",
    "resultHash",
    "sequence",
    "startedAt",
    "status",
    "transitionId",
    "value",
    "writableObjectId",
  ], "writer result");
  if (
    value.format !== "pi-workflow-writer-result"
    || value.formatVersion !== 1
    || ![
      "completed",
      "failed",
      "timed-out",
      "output-limited",
      "cancelled",
    ].includes(String(value.status))
  ) {
    throw new TypeError("Writer result uses another format");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "writer transition id");
  assertPattern(value.writableObjectId, OBJECT_ID, "writer object id");
  assertPattern(value.requestId, REQUEST_ID, "writer request id");
  assertHash(value.requestHash, "writer result request hash");
  positiveInteger(value.sequence, "writer result sequence", MAX_REQUESTS);
  toStableJsonValue(value.value as JsonValue);
  isoTime(value.startedAt, "writer result start time");
  isoTime(value.completedAt, "writer result completion time");
  if (Date.parse(value.completedAt) < Date.parse(value.startedAt)) {
    throw new TypeError("Writer result chronology is invalid");
  }
  assertHash(value.resultHash, "writer result hash");
  const { resultHash: _resultHash, ...body } = value;
  if (value.resultHash !== stableHash(body)) {
    throw new TypeError("Writer result hash changed");
  }
  if (expectedRequest) {
    const request = normalizeWorkflowWriterRequest(expectedRequest);
    if (
      value.transitionId !== request.transitionId
      || value.writableObjectId !== request.writableObjectId
      || value.requestId !== request.requestId
      || value.requestHash !== request.requestHash
      || value.sequence !== request.sequence
    ) {
      throw new TypeError("Writer result does not match its request");
    }
  }
  return structuredClone(value) as unknown as WorkflowWriterResult;
}

export function createWorkflowWriterHandoff(input: {
  authority: WorkflowProposalWriterAuthority;
  lastRequestSequence: number;
  requestedAt: string;
}): WorkflowWriterHandoffIntent {
  const authority = normalizeWriterAuthority(input.authority);
  nonnegativeInteger(
    input.lastRequestSequence,
    "writer handoff sequence",
    MAX_REQUESTS,
  );
  const body = {
    format: "pi-workflow-writer-handoff" as const,
    formatVersion: 1 as const,
    transitionId: authority.transitionId,
    writableObjectId: authority.writableObjectId,
    writableBindingHash: authority.writableBindingHash,
    lastRequestSequence: input.lastRequestSequence,
    policyHash: WORKFLOW_PROPOSAL_WRITER_POLICY_HASH,
    requestedAt: input.requestedAt,
  };
  return normalizeWorkflowWriterHandoff({
    ...body,
    handoffHash: stableHash(body),
  });
}

export function normalizeWorkflowWriterHandoff(
  input: unknown,
): WorkflowWriterHandoffIntent {
  const value = record(input, "writer handoff");
  exactKeys(value, [
    "format",
    "formatVersion",
    "handoffHash",
    "lastRequestSequence",
    "policyHash",
    "requestedAt",
    "transitionId",
    "writableBindingHash",
    "writableObjectId",
  ], "writer handoff");
  if (
    value.format !== "pi-workflow-writer-handoff"
    || value.formatVersion !== 1
    || value.policyHash !== WORKFLOW_PROPOSAL_WRITER_POLICY_HASH
  ) {
    throw new TypeError("Writer handoff uses another format or policy");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "writer transition id");
  assertPattern(value.writableObjectId, OBJECT_ID, "writer object id");
  assertHash(value.writableBindingHash, "writer binding hash");
  nonnegativeInteger(
    value.lastRequestSequence,
    "writer handoff sequence",
    MAX_REQUESTS,
  );
  isoTime(value.requestedAt, "writer handoff time");
  assertHash(value.handoffHash, "writer handoff hash");
  const { handoffHash: _handoffHash, ...body } = value;
  if (value.handoffHash !== stableHash(body)) {
    throw new TypeError("Writer handoff hash changed");
  }
  return structuredClone(value) as unknown as WorkflowWriterHandoffIntent;
}

export function normalizeWorkflowWriterReady(
  input: unknown,
): WorkflowWriterReadyEvidence {
  const value = record(input, "writer ready evidence");
  exactKeys(value, [
    "capabilityMasks",
    "cgroup",
    "format",
    "formatVersion",
    "gid",
    "groups",
    "noNewPrivileges",
    "pid",
    "policyHash",
    "readyHash",
    "transitionId",
    "uid",
    "workspace",
    "writableObjectId",
  ], "writer ready evidence");
  if (
    value.format !== "pi-workflow-writer-ready"
    || value.formatVersion !== 1
    || value.policyHash !== WORKFLOW_PROPOSAL_WRITER_POLICY_HASH
    || value.uid !== String(WORKFLOW_PROPOSAL_WRITER_UID)
    || value.gid !== String(WORKFLOW_PROPOSAL_WRITER_GID)
    || value.noNewPrivileges !== true
    || !Array.isArray(value.groups)
    || value.groups.length !== 1
    || value.groups[0] !== String(WORKFLOW_PROPOSAL_WRITER_GID)
    || typeof value.cgroup !== "string"
    || !value.cgroup.startsWith("/")
    || value.cgroup.includes("\0")
  ) {
    throw new TypeError("Writer ready evidence has unsafe identity");
  }
  assertPattern(value.transitionId, TRANSITION_ID, "writer transition id");
  assertPattern(value.writableObjectId, OBJECT_ID, "writer object id");
  unsigned(value.pid, "writer pid", false);
  const masks = record(value.capabilityMasks, "writer capability masks");
  exactKeys(masks, [
    "ambient",
    "bounding",
    "effective",
    "inheritable",
    "permitted",
  ], "writer capability masks");
  if (Object.values(masks).some(mask => mask !== "0000000000000000")) {
    throw new TypeError("Writer capability masks are not empty");
  }
  const workspace = record(value.workspace, "writer workspace evidence");
  exactKeys(workspace, [
    "device",
    "gid",
    "inode",
    "mode",
    "readOnly",
    "uid",
  ], "writer workspace evidence");
  unsigned(workspace.device, "writer workspace device");
  unsigned(workspace.inode, "writer workspace inode", false);
  if (
    workspace.uid !== String(WORKFLOW_PROPOSAL_WRITER_UID)
    || workspace.gid !== String(WORKFLOW_PROPOSAL_WRITER_GID)
    || !Number.isSafeInteger(workspace.mode)
    || (workspace.mode as number) < 0
    || (workspace.mode as number) > 0o7777
    || workspace.readOnly !== false
  ) {
    throw new TypeError("Writer workspace view is invalid");
  }
  assertHash(value.readyHash, "writer ready hash");
  const { readyHash: _readyHash, ...body } = value;
  if (value.readyHash !== stableHash(body)) {
    throw new TypeError("Writer ready evidence hash changed");
  }
  return structuredClone(value) as unknown as WorkflowWriterReadyEvidence;
}

/**
 * Append-only physical journal. The request record and parent directory are
 * synchronized before the transport can observe the request.
 */
export class WorkflowWriterRequestJournal {
  readonly root: string;
  readonly requestsDir: string;
  readonly resultsDir: string;
  readonly handoffPath: string;

  constructor(root: string) {
    this.root = path.resolve(root);
    this.requestsDir = path.join(this.root, "requests");
    this.resultsDir = path.join(this.root, "results");
    this.handoffPath = path.join(this.root, "handoff.json");
  }

  async initialize(): Promise<void> {
    await controlledDirectory(this.root);
    await controlledDirectory(this.requestsDir);
    await controlledDirectory(this.resultsDir);
  }

  async nextSequence(): Promise<number> {
    const requests = await this.listRequests();
    if (requests.length >= MAX_REQUESTS) {
      throw new Error("Writer request journal reached its request limit");
    }
    return (requests.at(-1)?.sequence ?? 0) + 1;
  }

  async commitRequest(
    requestInput: WorkflowWriterRequest,
  ): Promise<WorkflowWriterRequest> {
    await this.initialize();
    if (await this.readHandoff()) {
      throw new Error("Writer admission is closed at handoff");
    }
    const request = normalizeWorkflowWriterRequest(requestInput);
    const existing = await this.readRequest(request.requestId);
    if (existing) {
      if (stableJson(existing) !== stableJson(request)) {
        throw new Error("Writer request identity was reused with other input");
      }
      return existing;
    }
    const requests = await this.listRequests();
    const expectedSequence = (requests.at(-1)?.sequence ?? 0) + 1;
    if (request.sequence !== expectedSequence) {
      throw new Error("Writer request sequence is not contiguous");
    }
    await writeRecord(
      this.requestPath(request.requestId),
      request,
      normalizeWorkflowWriterRequest,
    );
    return request;
  }

  async commitResult(
    requestInput: WorkflowWriterRequest,
    resultInput: WorkflowWriterResult,
  ): Promise<WorkflowWriterResult> {
    await this.initialize();
    const request = normalizeWorkflowWriterRequest(requestInput);
    const storedRequest = await this.readRequest(request.requestId);
    if (!storedRequest || stableJson(storedRequest) !== stableJson(request)) {
      throw new Error("Writer result cannot precede its durable request");
    }
    const result = normalizeWorkflowWriterResult(resultInput, request);
    const existing = await this.readResult(request.requestId);
    if (existing) {
      if (stableJson(existing) !== stableJson(result)) {
        throw new Error("Writer result identity was reused");
      }
      return existing;
    }
    await writeRecord(
      this.resultPath(request.requestId),
      result,
      value => normalizeWorkflowWriterResult(value, request),
    );
    return result;
  }

  async commitHandoff(
    handoffInput: WorkflowWriterHandoffIntent,
  ): Promise<WorkflowWriterHandoffIntent> {
    await this.initialize();
    const handoff = normalizeWorkflowWriterHandoff(handoffInput);
    const requests = await this.listRequests();
    if ((requests.at(-1)?.sequence ?? 0) !== handoff.lastRequestSequence) {
      throw new Error("Writer handoff does not cover the durable request head");
    }
    const existing = await this.readHandoff();
    if (existing) {
      if (stableJson(existing) !== stableJson(handoff)) {
        throw new Error("Writer handoff changed immutable identity");
      }
      return existing;
    }
    await writeRecord(
      this.handoffPath,
      handoff,
      normalizeWorkflowWriterHandoff,
    );
    return handoff;
  }

  async readRequest(
    requestId: string,
  ): Promise<WorkflowWriterRequest | undefined> {
    assertPattern(requestId, REQUEST_ID, "writer request id");
    return await readOptionalRecord(
      this.requestPath(requestId),
      normalizeWorkflowWriterRequest,
    );
  }

  async readResult(
    requestId: string,
  ): Promise<WorkflowWriterResult | undefined> {
    assertPattern(requestId, REQUEST_ID, "writer request id");
    const request = await this.readRequest(requestId);
    if (!request) return undefined;
    return await readOptionalRecord(
      this.resultPath(requestId),
      value => normalizeWorkflowWriterResult(value, request),
    );
  }

  async readHandoff(): Promise<WorkflowWriterHandoffIntent | undefined> {
    return await readOptionalRecord(
      this.handoffPath,
      normalizeWorkflowWriterHandoff,
    );
  }

  async listRequests(): Promise<WorkflowWriterRequest[]> {
    await this.initialize();
    const names = await fs.promises.readdir(this.requestsDir);
    if (names.length > MAX_REQUESTS) {
      throw new Error("Writer request journal exceeds its request limit");
    }
    const requests: WorkflowWriterRequest[] = [];
    for (const name of names.sort(compareUtf8)) {
      const match = /^(writer_request_[a-f0-9]{32})\.json$/u.exec(name);
      if (!match) throw new Error("Writer request journal has an unsafe entry");
      requests.push(await readRecord(
        path.join(this.requestsDir, name),
        normalizeWorkflowWriterRequest,
      ));
    }
    requests.sort((left, right) => left.sequence - right.sequence);
    for (let index = 0; index < requests.length; index++) {
      if (requests[index]!.sequence !== index + 1) {
        throw new Error("Writer request journal has a sequence gap");
      }
    }
    return requests;
  }

  private requestPath(requestId: string): string {
    assertPattern(requestId, REQUEST_ID, "writer request id");
    return path.join(this.requestsDir, `${requestId}.json`);
  }

  private resultPath(requestId: string): string {
    assertPattern(requestId, REQUEST_ID, "writer request id");
    return path.join(this.resultsDir, `${requestId}.json`);
  }
}

/**
 * One serialized producer epoch. It has no direct filesystem mutation path:
 * every operation crosses the durable journal and the private supervisor.
 */
export class DurableWorkflowProposalWriter {
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    readonly authority: WorkflowProposalWriterAuthority,
    readonly journal: WorkflowWriterRequestJournal,
    readonly transport: WorkflowWriterTransport,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.authority = normalizeWriterAuthority(authority);
  }

  owns(workspace: AgentProtocolWorkspaceAuthority): boolean {
    return workspace.workspaceId === this.authority.workspaceId
      && workspace.objectId === this.authority.writableObjectId
      && workspace.authorityHash === this.authority.writableAuthorityHash
      && path.resolve(workspace.root) === this.authority.providerViewRoot;
  }

  async validateAuthority(
    workspace: AgentProtocolWorkspaceAuthority,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (!this.owns(workspace)) {
      throw new Error("Proposal writer workspace authority changed");
    }
    const root = await fs.promises.realpath(workspace.root);
    const cwd = await fs.promises.realpath(workspace.cwd);
    if (
      root !== this.authority.providerViewRoot
      || cwd !== this.authority.providerViewCwd
      || !contained(root, cwd)
    ) {
      throw new Error("Proposal writer provider view changed");
    }
  }

  async executeTool(input: {
    workspace: AgentProtocolWorkspaceAuthority;
    executionId: string;
    attemptId: string;
    toolCallId: string;
    toolName: "edit" | "write" | "delete_file" | "workspace_command";
    payload: JsonValue;
    signal?: AbortSignal;
  }): Promise<JsonValue> {
    return await this.executeOperation({
      workspace: input.workspace,
      executionId: input.executionId,
      attemptId: input.attemptId,
      toolCallId: input.toolCallId,
      operation: operationFromTool(input.toolName, input.payload),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  async executeOperation(input: {
    workspace: AgentProtocolWorkspaceAuthority;
    executionId: string;
    attemptId: string;
    toolCallId: string;
    operation: WorkflowWriterOperation;
    signal?: AbortSignal;
  }): Promise<JsonValue> {
    return await this.serialize(async () => {
      input.signal?.throwIfAborted();
      if (this.closed || await this.journal.readHandoff()) {
        throw new Error("Proposal writer is closed for handoff");
      }
      await this.validateAuthority(input.workspace, input.signal);
      const requestId = workflowWriterRequestId({
        transitionId: this.authority.transitionId,
        executionId: input.executionId,
        attemptId: input.attemptId,
        toolCallId: input.toolCallId,
      });
      const existingRequest = await this.journal.readRequest(requestId);
      const request = existingRequest ?? createWorkflowWriterRequest({
        transitionId: this.authority.transitionId,
        writableObjectId: this.authority.writableObjectId,
        sequence: await this.journal.nextSequence(),
        executionId: input.executionId,
        attemptId: input.attemptId,
        toolCallId: input.toolCallId,
        operation: input.operation,
        requestedAt: timestamp(this.now),
      });
      const expectedOperation = normalizeWriterOperation(input.operation);
      if (stableJson(request.operation) !== stableJson(expectedOperation)) {
        throw new Error("Proposal writer retry changed tool input");
      }
      const existingResult = await this.journal.readResult(request.requestId);
      if (existingResult) return structuredClone(existingResult.value);
      await this.journal.commitRequest(request);
      // The durable request write and directory fsync complete before this
      // await can deliver bytes to the writer process.
      const result = await this.transport.dispatch(request, input.signal);
      await this.journal.commitResult(request, result);
      return structuredClone(result.value);
    });
  }

  async handoff<TCapture>(
    driver: WorkflowWriterCaptureDriver<TCapture>,
    signal?: AbortSignal,
  ): Promise<TCapture> {
    return await this.serialize(async () => {
      signal?.throwIfAborted();
      const requests = await this.journal.listRequests();
      const handoff = createWorkflowWriterHandoff({
        authority: this.authority,
        lastRequestSequence: requests.at(-1)?.sequence ?? 0,
        requestedAt: timestamp(this.now),
      });
      await this.journal.commitHandoff(handoff);
      this.closed = true;
      const ready = await this.transport.ready(signal);
      if (
        ready.transitionId !== this.authority.transitionId
        || ready.writableObjectId !== this.authority.writableObjectId
      ) {
        throw new Error("Writer supervisor readiness changed epoch authority");
      }
      return await driver.capture({
        authority: this.authority,
        ready,
        handoff,
        ...(signal ? { signal } : {}),
      });
    });
  }

  async closeInput(): Promise<void> {
    this.closed = true;
    await this.transport.closeInput();
  }

  ready(signal?: AbortSignal): Promise<WorkflowWriterReadyEvidence> {
    return this.transport.ready(signal);
  }

  private async serialize<T>(body: () => Promise<T>): Promise<T> {
    const prior = this.tail;
    let release!: () => void;
    const next = new Promise<void>(resolve => { release = resolve; });
    this.tail = prior.then(() => next);
    await prior;
    try {
      return await body();
    } finally {
      release();
    }
  }
}

/** Line-bounded transport for the anonymous pipes transferred by systemd. */
export class StdioWorkflowWriterTransport implements WorkflowWriterTransport {
  private buffer = Buffer.alloc(0);
  private readyValue?: WorkflowWriterReadyEvidence;
  private readyFailure?: Error;
  private readyWaiters: Array<{
    resolve: (value: WorkflowWriterReadyEvidence) => void;
    reject: (error: Error) => void;
  }> = [];
  private pending?: {
    request: WorkflowWriterRequest;
    resolve: (value: WorkflowWriterResult) => void;
    reject: (error: Error) => void;
  };
  private ended = false;

  constructor(
    input: Readable,
    private readonly output: Writable,
    ready?: WorkflowWriterReadyEvidence,
  ) {
    if (ready) this.readyValue = normalizeWorkflowWriterReady(ready);
    input.on("data", chunk => this.onData(Buffer.from(chunk)));
    input.once("error", error => this.fail(error));
    input.once("end", () => this.fail(new Error(
      "Writer supervisor response pipe ended",
    )));
    output.once("error", error => this.fail(error));
  }

  async ready(signal?: AbortSignal): Promise<WorkflowWriterReadyEvidence> {
    signal?.throwIfAborted();
    if (this.readyValue) return structuredClone(this.readyValue);
    if (this.readyFailure) throw this.readyFailure;
    return await abortablePromise(
      new Promise<WorkflowWriterReadyEvidence>((resolve, reject) => {
        this.readyWaiters.push({ resolve, reject });
      }),
      signal,
    );
  }

  async dispatch(
    requestInput: WorkflowWriterRequest,
    signal?: AbortSignal,
  ): Promise<WorkflowWriterResult> {
    const request = normalizeWorkflowWriterRequest(requestInput);
    await this.ready(signal);
    if (this.ended || this.pending) {
      throw new Error("Writer transport does not permit concurrent delivery");
    }
    const response = new Promise<WorkflowWriterResult>((resolve, reject) => {
      this.pending = { request, resolve, reject };
    });
    const line = Buffer.from(`${stableJson(request)}\n`, "utf8");
    if (line.length > MAX_FRAME_BYTES) {
      this.pending = undefined;
      throw new Error("Writer request frame exceeds its byte limit");
    }
    await writeStream(this.output, line);
    return await abortablePromise(response, signal);
  }

  async closeInput(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => reject(error);
      this.output.once("error", failed);
      this.output.end(() => {
        this.output.off("error", failed);
        resolve();
      });
    });
  }

  private onData(chunk: Buffer): void {
    if (this.ended && chunk.length) {
      this.fail(new Error("Writer supervisor emitted output after close"));
      return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_FRAME_BYTES) {
      this.fail(new Error("Writer supervisor frame exceeds its byte limit"));
      return;
    }
    for (;;) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline < 0) return;
      const line = this.buffer.subarray(0, newline);
      this.buffer = this.buffer.subarray(newline + 1);
      if (!line.length || line.includes(0x0a)) {
        this.fail(new Error("Writer supervisor emitted an invalid frame"));
        return;
      }
      let parsed: unknown;
      try {
        const text = line.toString("utf8");
        if (!Buffer.from(text, "utf8").equals(line)) {
          throw new Error("non-UTF-8 frame");
        }
        parsed = JSON.parse(text);
      } catch (error) {
        const preview = line.subarray(0, 2_048).toString("utf8");
        this.fail(new Error(
          `Writer supervisor emitted invalid JSON: ${
            error instanceof Error ? error.message : String(error)
          }; frame=${JSON.stringify(preview)}`,
        ));
        return;
      }
      try {
        if (!this.readyValue) {
          const ready = normalizeWorkflowWriterReady(parsed);
          this.readyValue = ready;
          for (const waiter of this.readyWaiters.splice(0)) {
            waiter.resolve(structuredClone(ready));
          }
          continue;
        }
        if (!this.pending) {
          throw new Error("Writer supervisor emitted an unsolicited result");
        }
        const pending = this.pending;
        const result = normalizeWorkflowWriterResult(parsed, pending.request);
        this.pending = undefined;
        pending.resolve(result);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
  }

  private fail(error: Error): void {
    this.readyFailure ??= error;
    for (const waiter of this.readyWaiters.splice(0)) waiter.reject(error);
    this.pending?.reject(error);
    this.pending = undefined;
  }
}

function operationFromTool(
  toolName: "edit" | "write" | "delete_file" | "workspace_command",
  payloadInput: JsonValue,
): WorkflowWriterOperation {
  const payload = record(payloadInput, `${toolName} payload`);
  if (toolName === "edit") {
    exactKeys(payload, ["newText", "oldText", "path"], "edit payload");
    return normalizeWriterOperation({
      kind: "edit",
      path: payload.path,
      oldText: payload.oldText,
      newText: payload.newText,
    });
  }
  if (toolName === "write") {
    exactKeys(payload, ["content", "path"], "write payload");
    return normalizeWriterOperation({
      kind: "write",
      path: payload.path,
      content: payload.content,
    });
  }
  if (toolName === "delete_file") {
    exactKeys(payload, ["path"], "delete payload");
    return normalizeWriterOperation({
      kind: "delete",
      path: payload.path,
    });
  }
  exactKeys(payload, ["argv", "timeoutMs"], "workspace_command payload", true);
  return normalizeWriterOperation({
    kind: "command",
    argv: payload.argv,
    cwd: ".",
    environment: {},
    timeoutMs: payload.timeoutMs ?? 60_000,
    outputLimitBytes:
      WORKFLOW_PROPOSAL_WRITER_LIMITS.maximumCommandOutputBytes,
  });
}

function normalizeWriterOperation(input: unknown): WorkflowWriterOperation {
  const value = record(input, "writer operation");
  if (value.kind === "edit") {
    exactKeys(value, ["kind", "newText", "oldText", "path"], "writer edit");
    return {
      kind: "edit",
      path: semanticPath(value.path),
      oldText: boundedText(value.oldText, "writer edit old text", true),
      newText: boundedText(value.newText, "writer edit new text", false),
    };
  }
  if (value.kind === "write") {
    exactKeys(value, ["content", "kind", "path"], "writer write");
    return {
      kind: "write",
      path: semanticPath(value.path),
      content: boundedText(value.content, "writer write content", false),
    };
  }
  if (value.kind === "delete") {
    exactKeys(value, ["kind", "path"], "writer delete");
    return { kind: "delete", path: semanticPath(value.path) };
  }
  exactKeys(value, [
    "argv",
    "cwd",
    "environment",
    "kind",
    "outputLimitBytes",
    "timeoutMs",
  ], "writer command");
  if (
    value.kind !== "command"
    || !Array.isArray(value.argv)
    || value.argv.length < 1
    || value.argv.length
      > WORKFLOW_PROPOSAL_WRITER_LIMITS.maximumCommandArguments
  ) {
    throw new TypeError("Writer command argv is invalid");
  }
  const argv = value.argv.map((argument, index) => {
    if (
      typeof argument !== "string"
      || argument.includes("\0")
      || Buffer.byteLength(argument, "utf8") > 16_384
    ) {
      throw new TypeError(`Writer command argv[${index}] is invalid`);
    }
    return argument;
  });
  if (!path.isAbsolute(argv[0]!)) {
    throw new TypeError("Writer command executable must be absolute");
  }
  const environmentValue = record(
    value.environment,
    "writer command environment",
  );
  const environmentEntries = Object.entries(environmentValue);
  if (
    environmentEntries.length
      > WORKFLOW_PROPOSAL_WRITER_LIMITS.maximumCommandEnvironmentEntries
  ) {
    throw new TypeError("Writer command environment exceeds its limit");
  }
  const environment: Record<string, string> = {};
  for (const [name, entry] of environmentEntries.sort(([left], [right]) =>
    compareUtf8(left, right))) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(name)
      || typeof entry !== "string"
      || entry.includes("\0")
      || Buffer.byteLength(entry, "utf8") > 64 * 1024
    ) {
      throw new TypeError(`Writer command environment ${name} is invalid`);
    }
    environment[name] = entry;
  }
  positiveInteger(
    value.timeoutMs,
    "writer command timeout",
    WORKFLOW_PROPOSAL_WRITER_LIMITS.maximumCommandMilliseconds,
  );
  positiveInteger(
    value.outputLimitBytes,
    "writer command output limit",
    WORKFLOW_PROPOSAL_WRITER_LIMITS.maximumCommandOutputBytes,
  );
  return {
    kind: "command",
    argv,
    cwd: relativeDirectory(value.cwd),
    environment,
    timeoutMs: value.timeoutMs,
    outputLimitBytes: value.outputLimitBytes,
  };
}

function normalizeWriterAuthority(
  input: WorkflowProposalWriterAuthority,
): WorkflowProposalWriterAuthority {
  const value = record(input, "writer authority");
  exactKeys(value, [
    "launchHash",
    "providerViewCwd",
    "providerViewRoot",
    "transitionId",
    "workspaceId",
    "writableAuthorityHash",
    "writableBindingHash",
    "writableObjectId",
    "writerControlGroup",
    "writerMainPid",
    "writerUnit",
  ], "writer authority");
  assertPattern(value.transitionId, TRANSITION_ID, "writer transition id");
  assertPattern(value.writableObjectId, OBJECT_ID, "writer object id");
  assertHash(value.writableBindingHash, "writer binding hash");
  assertHash(value.writableAuthorityHash, "writer authority hash");
  if (
    typeof value.workspaceId !== "string"
    || !/^workspace_[a-z0-9_]+$/u.test(value.workspaceId)
    || typeof value.providerViewRoot !== "string"
    || path.resolve(value.providerViewRoot) !== value.providerViewRoot
    || typeof value.providerViewCwd !== "string"
    || path.resolve(value.providerViewCwd) !== value.providerViewCwd
    || !contained(value.providerViewRoot, value.providerViewCwd)
    || value.writerUnit !== `pi-workflow-writer-${
      value.transitionId.slice("transition_".length)
    }.service`
    || !Number.isSafeInteger(value.writerMainPid)
    || (value.writerMainPid as number) < 1
    || value.writerControlGroup !== `/system.slice/${value.writerUnit}`
  ) {
    throw new TypeError("Writer provider-view authority is invalid");
  }
  assertHash(value.launchHash, "writer launch hash");
  return structuredClone(value) as unknown as WorkflowProposalWriterAuthority;
}

async function controlledDirectory(target: string): Promise<void> {
  try {
    await fs.promises.mkdir(target, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const [status, real] = await Promise.all([
    fs.promises.lstat(target),
    fs.promises.realpath(target),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== target
    || (status.mode & 0o7777) !== 0o700
    || status.uid !== (process.getuid?.() ?? status.uid)
    || status.gid !== (process.getgid?.() ?? status.gid)
  ) {
    throw new Error("Writer journal directory is not controlled");
  }
}

async function writeRecord<T>(
  target: string,
  input: T,
  normalize: (value: unknown) => T,
): Promise<void> {
  const value = normalize(input);
  const bytes = Buffer.from(`${stableJson(value)}\n`, "utf8");
  if (bytes.length > MAX_RECORD_BYTES) {
    throw new Error("Writer journal record exceeds its byte limit");
  }
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(
      target,
      fs.constants.O_WRONLY
        | fs.constants.O_CREAT
        | fs.constants.O_EXCL
        | fs.constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await readRecord(target, normalize);
    if (stableJson(existing) !== stableJson(value)) {
      throw new Error("Writer journal record changed immutable identity");
    }
    return;
  }
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  const parent = await fs.promises.open(
    path.dirname(target),
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
  );
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

async function readRecord<T>(
  target: string,
  normalize: (value: unknown) => T,
): Promise<T> {
  const handle = await fs.promises.open(
    target,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  let bytes: Buffer;
  try {
    const before = await handle.stat({ bigint: true });
    if (
      !before.isFile()
      || before.nlink !== 1n
      || (before.mode & 0o7777n) !== 0o600n
      || before.uid !== BigInt(process.getuid?.() ?? Number(before.uid))
      || before.gid !== BigInt(process.getgid?.() ?? Number(before.gid))
      || before.size < 2n
      || before.size > BigInt(MAX_RECORD_BYTES)
    ) {
      throw new Error("Writer journal record is unsafe");
    }
    bytes = await handle.readFile();
    const [after, linked] = await Promise.all([
      handle.stat({ bigint: true }),
      fs.promises.lstat(target, { bigint: true }),
    ]);
    if (
      BigInt(bytes.length) !== before.size
      || before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs
      || before.ctimeNs !== after.ctimeNs
      || after.dev !== linked.dev
      || after.ino !== linked.ino
      || !linked.isFile()
      || linked.isSymbolicLink()
    ) {
      throw new Error("Writer journal record changed while read");
    }
  } finally {
    await handle.close();
  }
  const text = bytes.toString("utf8");
  if (
    !Buffer.from(text, "utf8").equals(bytes)
    || !text.endsWith("\n")
    || text.slice(0, -1).includes("\n")
  ) {
    throw new Error("Writer journal record encoding is invalid");
  }
  const value = normalize(JSON.parse(text.slice(0, -1)));
  if (`${stableJson(value)}\n` !== text) {
    throw new Error("Writer journal record is not canonical");
  }
  return value;
}

async function readOptionalRecord<T>(
  target: string,
  normalize: (value: unknown) => T,
): Promise<T | undefined> {
  try {
    return await readRecord(target, normalize);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function semanticPath(value: unknown): string {
  if (
    typeof value !== "string"
    || !value
    || value.startsWith("/")
    || value.endsWith("/")
    || value.includes("\\")
    || value.includes("\0")
    || Buffer.byteLength(value, "utf8") > MAX_PATH_BYTES
  ) {
    throw new TypeError("Writer semantic path is invalid");
  }
  const components = value.split("/");
  if (components.some(component =>
    !component
    || component === "."
    || component === ".."
    || component === ".git"
    || component.startsWith(".pi-workflow-")
    || Buffer.byteLength(component, "utf8") > 255)) {
    throw new TypeError("Writer semantic path is protected");
  }
  return value;
}

function relativeDirectory(value: unknown): string {
  if (value === ".") return ".";
  return semanticPath(value);
}

function boundedText(
  value: unknown,
  label: string,
  nonempty: boolean,
): string {
  if (
    typeof value !== "string"
    || (nonempty && !value)
    || Buffer.byteLength(value, "utf8") > MAX_TEXT_BYTES
  ) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function record(value: unknown, label: string): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} is not an object`);
  }
  return value as Record<string, any>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
  optional = false,
): void {
  const allowed = new Set(expected);
  const actual = Object.keys(value);
  if (
    actual.some(key => !allowed.has(key))
    || (!optional && expected.some(key => !Object.hasOwn(value, key)))
  ) {
    throw new TypeError(`${label} contains unexpected or missing fields`);
  }
}

function assertPattern(
  value: unknown,
  pattern: RegExp,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertHash(value: unknown, label: string): asserts value is string {
  assertPattern(value, HASH, label);
}

function safeId(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== "string"
    || !value
    || value.length > 512
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function positiveInteger(
  value: unknown,
  label: string,
  maximum: number,
): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 1
    || (value as number) > maximum) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function nonnegativeInteger(
  value: unknown,
  label: string,
  maximum: number,
): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0
    || (value as number) > maximum) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function isoTime(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== "string"
    || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function unsigned(
  value: unknown,
  label: string,
  allowZero = true,
): asserts value is string {
  const pattern = allowZero ? /^(?:0|[1-9][0-9]*)$/u : /^[1-9][0-9]*$/u;
  if (
    typeof value !== "string"
    || !pattern.test(value)
    || BigInt(value) > 0xffff_ffff_ffff_ffffn
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function timestamp(now: () => Date): string {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("Writer clock is invalid");
  }
  return value.toISOString();
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function contained(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

async function writeStream(stream: Writable, bytes: Buffer): Promise<void> {
  if (stream.write(bytes)) return;
  await new Promise<void>((resolve, reject) => {
    stream.once("drain", resolve);
    stream.once("error", reject);
  });
}

async function abortablePromise<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return await promise;
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
