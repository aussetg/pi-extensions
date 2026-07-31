import fs from "node:fs";
import path from "node:path";
import type {
  BeginWorkflowWorkspaceMutationInput,
} from "../persistence/run-database.js";
import {
  WorkflowRunDatabase,
  workflowWorkspaceMutationHead,
} from "../persistence/run-database.js";
import type {
  WorkflowCandidatePathStateRecord,
  WorkflowWorkspaceMutationRecord,
} from "../persistence/run-database-types.js";
import type { JsonObject, JsonValue } from "../types.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import type { WorkflowWorkspaceMutationProjection } from "../candidates/runtime.js";
import { BtrfsNativeHelper } from "./btrfs-native.js";
import {
  WorkflowBtrfsObjectAuthorityError,
  WorkflowBtrfsObjectStore,
} from "./btrfs-object-store.js";

const MAX_MUTATION_BYTES = 16 * 1024 * 1024;
const MUTATION_ID = /^mutation_[a-f0-9]{32}$/u;

type MutationToolName = WorkflowWorkspaceMutationRecord["toolName"];

export interface WorkflowWorkspaceMutationRequest {
  workspaceId: string;
  executionId: string;
  attemptId: string;
  toolCallId: string;
  toolName: MutationToolName;
  payload: JsonValue;
  cwd: string;
  signal?: AbortSignal;
}

/**
 * Coordinator-owned durable one-path mutation engine. Filesystem authority
 * crosses an SQLite intent before the candidate namespace can change.
 */
export class WorkflowWorkspaceMutationStore
implements WorkflowWorkspaceMutationProjection {
  private readonly queues = new Map<string, Promise<void>>();

  constructor(
    readonly runDir: string,
    readonly database: WorkflowRunDatabase,
    readonly objects: WorkflowBtrfsObjectStore,
    readonly helper: BtrfsNativeHelper = objects.helper,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.runDir = path.resolve(runDir);
  }

  current(workspaceId: string): {
    mutationHead: string;
    pathStates: WorkflowCandidatePathStateRecord[];
  } {
    const epoch = this.database.readActiveWorkspaceEpoch(workspaceId)
      ?? this.database.readLatestWorkspaceEpoch(workspaceId);
    const workspace = this.database.readCandidateWorkspace(workspaceId);
    if (!workspace || !epoch) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Workspace ${workspaceId} has no mutation authority`,
      );
    }
    return {
      mutationHead: epoch.currentMutationHead,
      pathStates: this.database.listWorkspacePathStates(workspaceId),
    };
  }

  async validateAuthority(input: {
    mode: "read-only" | "candidate";
    root: string;
    cwd: string;
    workspaceId: string;
    objectId: string;
    authorityHash: string;
    mutationHead: string;
  }, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const object = this.database.readSubvolumeObject(input.objectId);
    if (!object || object.bindingHash !== input.authorityHash
      || path.resolve(input.root) !== this.objects.objectPath(object)
      || containedRelative(input.root, input.cwd).startsWith("../")) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Mediated workspace object authority changed",
      );
    }
    if (input.mode === "candidate") {
      const workspace = this.database.readCandidateWorkspace(
        input.workspaceId,
      );
      const epoch = workspace
        ? this.database.readActiveWorkspaceEpoch(workspace.workspaceId)
        : undefined;
      if (!workspace || workspace.state !== "mutable" || !epoch
        || epoch.objectId !== object.objectId
        || epoch.currentMutationHead !== input.mutationHead
        || object.role !== "workspace"
        || object.lifecycle !== "active"
        || object.authority.readOnly) {
        throw new WorkflowBtrfsObjectAuthorityError(
          "Mediated candidate workspace authority changed",
        );
      }
    } else if (!["launch", "candidate", "checkpoint", "replay"].includes(
      object.role,
    )
      || object.lifecycle !== "retained"
      || !object.authority.readOnly) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Mediated launch workspace authority changed",
      );
    }
    await this.objects.validateObject(object, signal);
  }

  async execute(request: WorkflowWorkspaceMutationRequest): Promise<JsonValue> {
    return await this.serialize(request.workspaceId, async () => {
      request.signal?.throwIfAborted();
      const requestHash = stableHash({
        toolName: request.toolName,
        payload: request.payload,
      });
      const existing = this.database.readWorkspaceMutationByToolCall(
        request.executionId,
        request.toolCallId,
      );
      if (existing) {
        if (existing.toolName !== request.toolName
          || existing.requestHash !== requestHash
          || existing.workspaceId !== request.workspaceId
          || existing.attemptId !== request.attemptId) {
          throw new WorkflowBtrfsObjectAuthorityError(
            "Workspace mutation tool call changed identity",
          );
        }
        return await this.settle(existing, request.signal);
      }
      const workspace = this.database.readCandidateWorkspace(
        request.workspaceId,
      );
      const epoch = this.database.readActiveWorkspaceEpoch(request.workspaceId);
      if (!workspace || workspace.state !== "mutable" || !epoch) {
        throw new WorkflowBtrfsObjectAuthorityError(
          "Workspace mutation requires one active epoch",
        );
      }
      const object = this.database.readSubvolumeObject(epoch.objectId);
      if (!object || object.role !== "workspace" || object.authority.readOnly) {
        throw new WorkflowBtrfsObjectAuthorityError(
          "Workspace mutation object is unavailable",
        );
      }
      await this.objects.validateObject(object, request.signal);
      const root = this.objects.objectPath(object);
      const relativeCwd = containedRelative(root, request.cwd);
      const operation = await prepareMutation({
        root,
        relativeCwd,
        toolName: request.toolName,
        payload: request.payload,
      });
      enforceWriteScope(
        workspace.writeScope,
        operation.path,
      );
      const mutationId = `mutation_${stableHash({
        runId: workspace.runId,
        workspaceId: workspace.workspaceId,
        executionId: request.executionId,
        toolCallId: request.toolCallId,
        requestHash,
      }).slice(7, 39)}`;
      const beforeFingerprintHash = stableHash(operation.before);
      const afterFingerprintHash = stableHash(operation.after);
      const resultHead = workflowWorkspaceMutationHead({
        mutationId,
        parentHead: epoch.currentMutationHead,
        requestHash,
        beforeFingerprintHash,
        afterFingerprintHash,
      });
      const postimagePath = operation.content === undefined
        ? undefined
        : `mutation-blobs/${mutationId}`;
      if (operation.content !== undefined) {
        await writePrivateBlob(
          path.join(this.runDir, postimagePath!),
          operation.content,
        );
      }
      const intent: BeginWorkflowWorkspaceMutationInput = {
        mutationId,
        workspaceId: workspace.workspaceId,
        epoch: epoch.epoch,
        executionId: request.executionId,
        attemptId: request.attemptId,
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        requestHash,
        parentHead: epoch.currentMutationHead,
        resultHead,
        path: operation.path,
        steps: operation.steps,
        beforeFingerprint: operation.before,
        afterFingerprint: operation.after,
        ...(postimagePath ? { postimagePath } : {}),
        response: operation.response,
        intentAt: this.timestamp(),
      };
      const mutation = this.database.beginWorkspaceMutation(intent);
      return await this.settle(mutation, request.signal);
    });
  }

  async reconcile(signal?: AbortSignal): Promise<void> {
    for (const mutation of this.database.listPendingWorkspaceMutations()) {
      signal?.throwIfAborted();
      await this.serialize(
        mutation.workspaceId,
        async () => { await this.settle(mutation, signal); },
      );
    }
  }

  private async settle(
    mutation: WorkflowWorkspaceMutationRecord,
    signal?: AbortSignal,
  ): Promise<JsonValue> {
    if (mutation.state === "committed") {
      return structuredClone(mutation.response);
    }
    if (mutation.state === "quarantined") {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Workspace mutation ${mutation.mutationId} is quarantined`,
      );
    }
    const epoch = this.database.readWorkspaceEpoch(
      mutation.workspaceId,
      mutation.epoch,
    );
    const object = epoch
      ? this.database.readSubvolumeObject(epoch.objectId)
      : undefined;
    if (!epoch || epoch.state !== "active" || !object) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Workspace mutation ${mutation.mutationId} lost its epoch`,
      );
    }
    await this.objects.validateObject(object, signal);
    const root = this.objects.objectPath(object);
    const target = resolveSemanticPath(root, mutation.path);
    const current = await fingerprintWorkflowPath(target);
    if (sameWorkflowPathFingerprint(current, mutation.afterFingerprint)) {
      const committed = this.database.commitWorkspaceMutation(
        mutation.mutationId,
        this.timestamp(),
      );
      return structuredClone(committed.response);
    }
    if (!sameWorkflowPathFingerprint(current, mutation.beforeFingerprint)) {
      const failure = {
        category: "workspace",
        code: "mutation-third-state",
        summary: `Workspace path ${mutation.path} differs from both mutation states`,
        retryable: false,
      };
      this.database.quarantineWorkspaceMutation(
        mutation.mutationId,
        failure,
        this.timestamp(),
      );
      throw new WorkflowBtrfsObjectAuthorityError(failure.summary);
    }
    signal?.throwIfAborted();
    if (mutation.toolName === "delete_file") {
      await fs.promises.unlink(target);
      await syncDirectory(path.dirname(target));
    } else {
      if (!mutation.postimagePath) {
        throw new WorkflowBtrfsObjectAuthorityError(
          `Workspace mutation ${mutation.mutationId} lost its postimage`,
        );
      }
      const content = await readPrivateBlob(
        path.join(this.runDir, mutation.postimagePath),
      );
      await replaceFile(
        target,
        content,
        fingerprintMode(mutation.afterFingerprint),
        mutation.mutationId,
      );
    }
    const after = await fingerprintWorkflowPath(target);
    if (!sameWorkflowPathFingerprint(after, mutation.afterFingerprint)) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Workspace mutation ${mutation.mutationId} failed postimage verification`,
      );
    }
    await this.helper.sync(root);
    const committed = this.database.commitWorkspaceMutation(
      mutation.mutationId,
      this.timestamp(),
    );
    return structuredClone(committed.response);
  }

  private async serialize<T>(
    workspaceId: string,
    body: () => Promise<T>,
  ): Promise<T> {
    const prior = this.queues.get(workspaceId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>(resolve => { release = resolve; });
    this.queues.set(workspaceId, prior.then(() => next));
    await prior;
    try {
      return await body();
    } finally {
      release();
      if (this.queues.get(workspaceId) === next) {
        this.queues.delete(workspaceId);
      }
    }
  }

  private timestamp(): string {
    const value = this.now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new TypeError("Workflow mutation clock is invalid");
    }
    return value.toISOString();
  }
}

interface PreparedMutation {
  path: string;
  before: JsonObject;
  after: JsonObject;
  content?: Buffer;
  steps: JsonValue;
  response: JsonValue;
}

async function prepareMutation(input: {
  root: string;
  relativeCwd: string;
  toolName: MutationToolName;
  payload: JsonValue;
}): Promise<PreparedMutation> {
  const payload = record(input.payload, input.toolName);
  const requested = boundedPath(payload.path);
  const relative = normalizeSemanticPath(input.relativeCwd, requested);
  const target = await safeMutationTarget(input.root, relative);
  const before = await fingerprintWorkflowPath(target);
  if (input.toolName === "delete_file") {
    exactKeys(payload, ["path"], "delete_file");
    if (!["file", "symlink"].includes(String(before.kind))) {
      throw new TypeError("delete_file requires a regular file or symbolic link");
    }
    const after = absentFingerprint();
    return {
      path: relative,
      before,
      after,
      steps: [{ kind: "unlink", path: relative }],
      response: toolResponse(`Deleted ${relative}.`, { path: relative }),
    };
  }
  if (input.toolName === "write") {
    exactKeys(payload, ["path", "content"], "write");
    const content = boundedContent(payload.content);
    if (!["absent", "file"].includes(String(before.kind))) {
      throw new TypeError("write requires an absent path or regular file");
    }
    const mode = before.kind === "file"
      ? Number(before.mode)
      : 0o644;
    const after = fileFingerprint(content, mode);
    return {
      path: relative,
      before,
      after,
      content,
      steps: [{ kind: "replace-file", path: relative }],
      response: toolResponse(
        `Wrote ${content.length} bytes to ${relative}.`,
        { path: relative, bytes: content.length },
      ),
    };
  }
  exactKeys(payload, ["path", "oldText", "newText"], "edit");
  if (before.kind !== "file") {
    throw new TypeError("edit requires a regular file");
  }
  const source = await fs.promises.readFile(target);
  if (source.length > MAX_MUTATION_BYTES) {
    throw new TypeError("edit target exceeds its byte limit");
  }
  const text = decodeUtf8(source, "edit target");
  const oldText = boundedText(payload.oldText, "edit oldText", true);
  const newText = boundedText(payload.newText, "edit newText", false);
  const first = text.indexOf(oldText);
  if (first < 0) throw new Error("edit oldText was not found");
  if (text.indexOf(oldText, first + oldText.length) >= 0) {
    throw new Error("edit oldText is not unique");
  }
  const content = Buffer.from(
    `${text.slice(0, first)}${newText}${text.slice(first + oldText.length)}`,
    "utf8",
  );
  if (content.length > MAX_MUTATION_BYTES) {
    throw new TypeError("edit postimage exceeds its byte limit");
  }
  const after = fileFingerprint(content, Number(before.mode));
  return {
    path: relative,
    before,
    after,
    content,
    steps: [{ kind: "replace-file", path: relative }],
    response: toolResponse(`Edited ${relative}.`, { path: relative }),
  };
}

async function safeMutationTarget(root: string, relative: string): Promise<string> {
  const target = resolveSemanticPath(root, relative);
  let current = root;
  const parts = relative.split("/");
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const status = await fs.promises.lstat(current);
    if (!status.isDirectory() || status.isSymbolicLink()) {
      throw new TypeError("Workspace mutation traverses a non-directory or symlink");
    }
  }
  return target;
}

function resolveSemanticPath(rootInput: string, relative: string): string {
  const root = path.resolve(rootInput);
  const target = path.resolve(root, relative);
  const difference = path.relative(root, target);
  if (!difference || difference === ".."
    || difference.startsWith(`..${path.sep}`)
    || path.isAbsolute(difference)) {
    throw new TypeError("Workspace mutation path escapes its root");
  }
  return target;
}

function normalizeSemanticPath(cwd: string, requested: string): string {
  const sandboxRelative = requested.startsWith("/workspace/")
    ? requested.slice("/workspace/".length)
    : undefined;
  if (path.posix.isAbsolute(requested) && sandboxRelative === undefined) {
    throw new TypeError("Workspace mutation path is protected or escapes");
  }
  const combined = path.posix.normalize(
    sandboxRelative ?? path.posix.join(cwd || ".", requested),
  );
  if (combined === "." || combined === ".." || combined.startsWith("../")
    || path.posix.isAbsolute(combined)
    || combined.split("/").includes(".git")) {
    throw new TypeError("Workspace mutation path is protected or escapes");
  }
  return combined;
}

function containedRelative(rootInput: string, cwdInput: string): string {
  const root = path.resolve(rootInput);
  const cwd = path.resolve(cwdInput);
  const relative = path.relative(root, cwd);
  if (relative === ".." || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)) {
    throw new TypeError("Workspace cwd escapes its root");
  }
  return relative.split(path.sep).join("/");
}

export async function fingerprintWorkflowPath(
  target: string,
): Promise<JsonObject> {
  let status: fs.Stats;
  try {
    status = await fs.promises.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return absentFingerprint();
    }
    throw error;
  }
  const common = {
    format: "pi-workflow-path-v1",
    mode: status.mode & 0o7777,
    uid: status.uid,
    gid: status.gid,
    xattrs: [],
  };
  if (status.isFile()) {
    if (status.size > MAX_MUTATION_BYTES) {
      throw new TypeError("Workspace file exceeds the mutation byte limit");
    }
    const content = await fs.promises.readFile(target);
    return {
      ...common,
      kind: "file",
      bytes: content.length,
      digest: sha256(content),
    };
  }
  if (status.isSymbolicLink()) {
    const targetBytes = Buffer.from(await fs.promises.readlink(target), "utf8");
    return {
      ...common,
      kind: "symlink",
      targetBase64: targetBytes.toString("base64"),
    };
  }
  if (status.isDirectory()) return { ...common, kind: "directory" };
  throw new TypeError("Workspace mutation encountered an unsupported special file");
}

function absentFingerprint(): JsonObject {
  return { format: "pi-workflow-path-v1", kind: "absent" };
}

function fileFingerprint(
  content: Buffer,
  mode: number,
): JsonObject {
  return {
    format: "pi-workflow-path-v1",
    kind: "file",
    mode,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    xattrs: [],
    bytes: content.length,
    digest: sha256(content),
  };
}

function fingerprintMode(value: JsonObject): number {
  if (value.kind !== "file" || !Number.isSafeInteger(value.mode)) {
    throw new TypeError("Workspace postimage fingerprint has no file mode");
  }
  return value.mode as number;
}

export function sameWorkflowPathFingerprint(
  left: JsonObject,
  right: JsonObject,
): boolean {
  return stableHash(left) === stableHash(right)
    && stableJson(left) === stableJson(right);
}

async function writePrivateBlob(file: string, content: Buffer): Promise<void> {
  if (!MUTATION_ID.test(path.basename(file))) {
    throw new TypeError("Invalid workflow mutation blob path");
  }
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const handle = await fs.promises.open(file, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(path.dirname(file));
}

async function readPrivateBlob(file: string): Promise<Buffer> {
  const status = await fs.promises.lstat(file);
  if (!status.isFile() || status.isSymbolicLink()
    || status.size > MAX_MUTATION_BYTES) {
    throw new TypeError("Unsafe workflow mutation postimage");
  }
  return await fs.promises.readFile(file);
}

async function replaceFile(
  target: string,
  content: Buffer,
  mode: number,
  mutationId: string,
): Promise<void> {
  const parent = path.dirname(target);
  const stage = path.join(
    parent,
    `.pi-workflow-${mutationId.slice(9)}.stage`,
  );
  await fs.promises.rm(stage, { force: true });
  const handle = await fs.promises.open(stage, "wx", mode);
  try {
    await handle.writeFile(content);
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.rename(stage, target);
  await syncDirectory(parent);
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(
    directory,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function enforceWriteScope(scopeValue: JsonValue, candidatePath: string): void {
  if (scopeValue === "all-semantic-project-paths") return;
  const scope = record(scopeValue, "candidate write scope");
  const allow = stringArray(scope.allow, "candidate write scope allow");
  const deny = scope.deny === undefined
    ? []
    : stringArray(scope.deny, "candidate write scope deny");
  const matches = (rule: string) =>
    rule.endsWith("/")
      ? candidatePath.startsWith(rule)
      : candidatePath === rule;
  if (!allow.some(matches) || deny.some(matches)) {
    throw new TypeError(
      `Workspace mutation ${candidatePath} escapes the candidate write scope`,
    );
  }
}

function boundedPath(value: unknown): string {
  if (typeof value !== "string" || !value || value.includes("\0")
    || value.includes("\\") || Buffer.byteLength(value, "utf8") > 4_096) {
    throw new TypeError("Workspace mutation path is invalid");
  }
  return value;
}

function boundedContent(value: unknown): Buffer {
  if (typeof value !== "string") throw new TypeError("write content must be text");
  const content = Buffer.from(value, "utf8");
  if (content.length > MAX_MUTATION_BYTES) {
    throw new TypeError("write content exceeds its byte limit");
  }
  return content;
}

function boundedText(
  value: unknown,
  label: string,
  nonempty: boolean,
): string {
  if (typeof value !== "string" || (nonempty && !value)
    || Buffer.byteLength(value, "utf8") > MAX_MUTATION_BYTES) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function decodeUtf8(value: Buffer, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    throw new TypeError(`${label} is not UTF-8 text`);
  }
}

function toolResponse(text: string, details: JsonObject): JsonValue {
  return {
    content: [{ type: "text", text }],
    details,
  };
}

function record(value: unknown, label: string): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} payload must be an object`);
  }
  return value as Record<string, any>;
}

function exactKeys(
  value: Record<string, any>,
  keys: string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length
    || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError(`${label} payload contains unexpected fields`);
  }
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) {
    throw new TypeError(`${label} is invalid`);
  }
  return value as string[];
}
