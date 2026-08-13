import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { sha256 } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import type {
  BtrfsSubvolumeInspection,
} from "../workspaces/btrfs-native.js";
import {
  isWorkflowQuotaUnavailable,
  normalizeStorageError,
  WORKFLOW_STORAGE_POLICY,
  WORKFLOW_STORAGE_POLICY_HASH,
  workflowRunQgroupId,
} from "../workspaces/storage-policy.js";

const PHYSICAL_SOCKET = "/run/pi-workflows/physical.sock";
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const HASH = /^sha256:[a-f0-9]{64}$/u;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const UNSIGNED = /^(?:0|[1-9][0-9]*)$/u;
const MAXIMUM_OUTPUT_BYTES = 64 * 1024;

interface WorkflowPrivilegedPhysicalApi {
  client: string;
  clientHash: string;
  quotaClient: string;
  quotaClientHash: string;
}

export interface WorkflowBtrfsQuotaObservation {
  qgroupId: string;
  statusFlags: string;
  referencedBytes: string;
  exclusiveBytes: string;
  maximumExclusiveBytes: string;
  relation: boolean;
  synced: true;
}

export interface WorkflowPrivilegedPhysicalClientOptions {
  requireRootOwnership?: boolean;
}

/**
 * Descriptor-bound client for the one process that retains host
 * CAP_SYS_ADMIN. The executable and socket are fixed by the installed
 * release; callers can supply only an already-open object parent and its
 * exact Btrfs identity.
 */
export class WorkflowPrivilegedPhysicalClient {
  private constructor(
    readonly releaseRoot: string,
    readonly executable: string,
    readonly quotaExecutable: string,
  ) {}

  static async open(
    releaseRootInput: string,
    options: WorkflowPrivilegedPhysicalClientOptions = {},
  ): Promise<WorkflowPrivilegedPhysicalClient> {
    const releaseRoot = path.resolve(releaseRootInput);
    if (releaseRoot !== releaseRootInput) {
      throw new TypeError("Privileged physical release root is not canonical");
    }
    const api = await readWorkflowPrivilegedPhysicalApi(
      releaseRoot,
      options,
    );
    await assertReviewedBinary(
      api.client,
      api.clientHash,
      options.requireRootOwnership ?? true,
    );
    await assertReviewedBinary(
      api.quotaClient,
      api.quotaClientHash,
      options.requireRootOwnership ?? true,
    );
    return new WorkflowPrivilegedPhysicalClient(
      releaseRoot,
      api.client,
      api.quotaClient,
    );
  }

  async ensureRunQuota(input: {
    root: string;
    runId: string;
    filesystemUuid: string;
    metadataUuid: string;
    signal?: AbortSignal;
  }): Promise<WorkflowBtrfsQuotaObservation | undefined> {
    try {
      return await this.quota({
        ...input,
        operation: "ensure",
      });
    } catch (error) {
      if (isWorkflowQuotaUnavailable(error)) return undefined;
      throw error;
    }
  }

  async inspectRunQuota(input: {
    root: string;
    runId: string;
    filesystemUuid: string;
    metadataUuid: string;
    signal?: AbortSignal;
  }): Promise<WorkflowBtrfsQuotaObservation> {
    return await this.quota({
      ...input,
      operation: "inspect",
    });
  }

  async inspectRunQuotaMember(input: {
    root: string;
    runId: string;
    filesystemUuid: string;
    metadataUuid: string;
    subvolumeId: string;
    signal?: AbortSignal;
  }): Promise<WorkflowBtrfsQuotaObservation> {
    return await this.quota({
      ...input,
      operation: "inspect-member",
    });
  }

  async removeRunQuota(input: {
    root: string;
    runId: string;
    filesystemUuid: string;
    metadataUuid: string;
    signal?: AbortSignal;
  }): Promise<void> {
    await this.quota({
      ...input,
      operation: "remove",
    });
  }

  async retireSubvolume(input: {
    parent: string;
    objectId: string;
    inspection: BtrfsSubvolumeInspection;
    signal?: AbortSignal;
  }): Promise<void> {
    if (!OBJECT_ID.test(input.objectId)) {
      throw new TypeError("Privileged physical object ID is invalid");
    }
    input.signal?.throwIfAborted();
    const parent = await fs.promises.open(
      input.parent,
      fs.constants.O_RDONLY
        | fs.constants.O_DIRECTORY
        | fs.constants.O_NOFOLLOW,
    );
    const status = await parent.stat();
    let child;
    try {
      child = spawn(this.executable, [
        "delete-subvolume",
        input.objectId,
        input.inspection.filesystemUuid,
        input.inspection.metadataUuid,
        input.inspection.subvolumeUuid,
        input.inspection.parentUuid,
        input.inspection.readOnly ? "1" : "0",
        String(status.dev),
        String(status.ino),
        "5000",
      ], {
        cwd: "/",
        stdio: ["ignore", "pipe", "pipe", parent.fd],
        env: {
          PATH: "/usr/bin",
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
        },
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } finally {
      await parent.close();
    }
    if (!child.stdout || !child.stderr) {
      child.kill("SIGKILL");
      throw new Error("Privileged physical client lacks evidence pipes");
    }
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    child.stdout.on("data", chunk => {
      stdout = appendOutput(stdout, chunk);
    });
    child.stderr.on("data", chunk => {
      stderr = appendOutput(stderr, chunk);
    });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => {
        try {
          const lines = stdout.toString("utf8").trim().split("\n");
          const result = lines.length === 1 && lines[0]
            ? JSON.parse(lines[0]) as Record<string, unknown>
            : undefined;
          if (
            code !== 0
            || !result
            || result.ok !== true
            || result.operation !== "delete-subvolume"
            || result.name !== input.objectId
            || result.synced !== true
            || result.subvolumeId !== input.inspection.subvolumeId
          ) {
            throw new Error(
              `Privileged physical retirement failed: ${
                stderr.toString("utf8").trim()
                || JSON.stringify(result)
              }`,
            );
          }
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  private async quota(input: {
    operation:
      | "ensure"
      | "inspect"
      | "inspect-member"
      | "remove";
    root: string;
    runId: string;
    filesystemUuid: string;
    metadataUuid: string;
    subvolumeId?: string;
    signal?: AbortSignal;
  }): Promise<WorkflowBtrfsQuotaObservation> {
    const qgroupId = workflowRunQgroupId(
      input.runId,
      input.filesystemUuid,
    );
    if (
      !UUID.test(input.filesystemUuid)
      || !UUID.test(input.metadataUuid)
      || (
        input.operation === "inspect-member"
        && !UNSIGNED.test(input.subvolumeId ?? "")
      )
    ) {
      throw new TypeError("Privileged quota request is invalid");
    }
    input.signal?.throwIfAborted();
    const root = await fs.promises.open(
      input.root,
      fs.constants.O_RDONLY
        | fs.constants.O_DIRECTORY
        | fs.constants.O_NOFOLLOW,
    );
    let child;
    try {
      child = spawn(this.quotaExecutable, [
        "quota",
        input.operation,
        input.runId,
        input.filesystemUuid,
        input.metadataUuid,
        ...(
          input.operation === "inspect-member"
            ? [input.subvolumeId!]
            : []
        ),
      ], {
        cwd: "/",
        stdio: ["ignore", "pipe", "pipe", root.fd],
        env: {
          PATH: "/usr/bin",
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
        },
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } finally {
      await root.close();
    }
    if (!child.stdout || !child.stderr) {
      child.kill("SIGKILL");
      throw new Error("Privileged quota client lacks evidence pipes");
    }
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    child.stdout.on("data", chunk => {
      stdout = appendOutput(stdout, chunk);
    });
    child.stderr.on("data", chunk => {
      stderr = appendOutput(stderr, chunk);
    });
    return await new Promise<WorkflowBtrfsQuotaObservation>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("close", code => {
          try {
            const line = stdout.toString("utf8").trim();
            const match = /^error-v1 ([1-9][0-9]*)$/u.exec(line);
            if (match) {
              const error = Object.assign(new Error(
                `Privileged quota ${input.operation} failed with errno ${
                  match[1]
                }`,
              ), { errno: Number(match[1]) });
              throw normalizeStorageError(
                error,
                `Btrfs quota ${input.operation}`,
              );
            }
            let result: Record<string, unknown> | undefined;
            try {
              result = line
                ? JSON.parse(line) as Record<string, unknown>
                : undefined;
            } catch {
              result = undefined;
            }
            if (
              code !== 0
              || !result
              || result.ok !== true
              || result.qgroupId !== qgroupId
              || result.synced !== true
            ) {
              const error = Object.assign(new Error(
                `Privileged quota ${input.operation} failed: ${
                  stderr.toString("utf8").trim() || line
                }`,
              ), {});
              throw normalizeStorageError(
                error,
                `Btrfs quota ${input.operation}`,
              );
            }
            if (input.operation === "remove") {
              resolve({
                qgroupId,
                statusFlags: "0",
                referencedBytes: "0",
                exclusiveBytes: "0",
                maximumExclusiveBytes: "0",
                relation: false,
                synced: true,
              });
              return;
            }
            for (const key of [
              "statusFlags",
              "referencedBytes",
              "exclusiveBytes",
              "maximumExclusiveBytes",
            ]) {
              if (!UNSIGNED.test(String(result[key]))) {
                throw new Error("Privileged quota evidence is invalid");
              }
            }
            if (
              result.maximumExclusiveBytes
                !== String(
                  WORKFLOW_STORAGE_POLICY.qgroup
                    .maximumExclusiveBytesPerRunAndFilesystem,
                )
              || typeof result.relation !== "boolean"
              || (
                input.operation === "inspect-member"
                && result.relation !== true
              )
            ) {
              throw new Error("Privileged quota authority changed");
            }
            resolve(result as unknown as WorkflowBtrfsQuotaObservation);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
  }
}

export async function readWorkflowPrivilegedPhysicalApi(
  releaseRoot: string,
  options: WorkflowPrivilegedPhysicalClientOptions = {},
): Promise<WorkflowPrivilegedPhysicalApi> {
  const target = path.join(
    releaseRoot,
    "native",
    "privileged-physical-api.json",
  );
  const status = await fs.promises.lstat(target);
  const requireRootOwnership = options.requireRootOwnership ?? true;
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || (
      requireRootOwnership
      && (status.uid !== 0 || status.gid !== 0)
    )
    || (status.mode & 0o022) !== 0
    || status.size < 2
    || status.size > 64 * 1024
  ) {
    throw new Error("Privileged physical API manifest is unsafe");
  }
  const source = await fs.promises.readFile(target, "utf8");
  const value = JSON.parse(source) as Record<string, unknown>;
  if (`${stableJson(value)}\n` !== source) {
    throw new Error("Privileged physical API manifest is not canonical");
  }
  const socket = record(value.socket, "physical API socket");
  const broker = record(value.broker, "physical API broker");
  const operations = value.operations;
  if (
    Object.keys(value).sort().join(",")
      !== [
        "broker",
        "format",
        "formatVersion",
        "operations",
        "productionAdmission",
        "socket",
      ].join(",")
    || value.format !== "pi-workflow-privileged-physical-api"
    || value.formatVersion !== 1
    || value.productionAdmission !== false
    || socket.path !== PHYSICAL_SOCKET
    || socket.type !== "SOCK_SEQPACKET"
    || socket.maximumRequestBytes !== 64 * 1024
    || stableJson(socket.peers) !== stableJson([
      { uid: 0, gid: 0, cgroup: "root-physical-client" },
      {
        uid: 1000,
        gid: 1000,
        cgroup: [
          "system.slice/pi-workflow-proposal-coordinator-<run>.service",
          "user.slice/.../pi-workflow-coordinator-<run>.service",
        ],
      },
    ])
    || typeof broker.file !== "string"
    || broker.file !== "workflow-physical-broker"
    || typeof broker.sha256 !== "string"
    || !HASH.test(broker.sha256)
    || typeof broker.storagePolicySourceSha256 !== "string"
    || !HASH.test(broker.storagePolicySourceSha256)
    || stableJson(broker.capabilities) !== stableJson([
      "CAP_CHOWN",
      "CAP_DAC_OVERRIDE",
      "CAP_DAC_READ_SEARCH",
      "CAP_FOWNER",
      "CAP_SETGID",
      "CAP_SETFCAP",
      "CAP_SETPCAP",
      "CAP_SETUID",
      "CAP_SYS_ADMIN",
    ])
    || !Array.isArray(operations)
    || operations.length !== 6
  ) {
    throw new Error("Privileged physical API changed authority");
  }
  const operation = record(
    operations.find(entry =>
      record(entry, "physical API operation").operation
        === "retire-subvolume"),
    "physical API operation",
  );
  const quota = record(
    operations.find(entry =>
      record(entry, "physical API operation").operation
        === "manage-run-quota"),
    "physical quota API operation",
  );
  if (
    quota.protocol
      !== "quota-v2-peer-bound-run-and-broker-derived-policy"
    || quota.clientFile !== "workflow-btrfs-quota-client"
    || typeof quota.clientSha256 !== "string"
    || !HASH.test(quota.clientSha256)
    || quota.policyHash !== WORKFLOW_STORAGE_POLICY_HASH
    || quota.qgroupAuthority
      !== "sha256-run-filesystem-policy-level-1"
    || quota.maximumExclusiveBytes !== String(
      WORKFLOW_STORAGE_POLICY.qgroup
        .maximumExclusiveBytesPerRunAndFilesystem,
    )
    || quota.availability !== "existing-traditional-qgroups-only"
    || stableJson(quota.commands)
      !== stableJson([
        "ensure",
        "inspect",
        "inspect-member",
        "remove",
      ])
    || stableJson(quota.inheritedDescriptors) !== stableJson(["root"])
    || stableJson(quota.callerCapabilities) !== stableJson([])
  ) {
    throw new Error("Privileged physical quota operation changed authority");
  }
  if (
    operation.operation !== "retire-subvolume"
    || operation.protocol
      !== "retire-v1-exact-parent-fd-and-btrfs-identity"
    || operation.clientFile !== "workflow-btrfs-delete-broker"
    || typeof operation.clientSha256 !== "string"
    || !HASH.test(operation.clientSha256)
    || stableJson(operation.inheritedDescriptors)
      !== stableJson(["parent"])
    || stableJson(operation.callerCapabilities) !== stableJson([])
  ) {
    throw new Error("Privileged physical operation changed authority");
  }
  const replacement = record(
    operations.find(entry =>
      record(entry, "physical API operation").operation
        === "replace-workspace"),
    "physical replacement API operation",
  );
  if (
    replacement.protocol
      !== "replace-v2-sealed-btrfs-worker-optional-existing-qgroups"
    || replacement.snapshotQuota
      !== "peer-run-required-when-qgroups-enabled"
    || replacement.clientFile !== "workflow-btrfs-helper-client"
    || typeof replacement.clientSha256 !== "string"
    || !HASH.test(replacement.clientSha256)
    || replacement.workerFile !== "workflow-btrfs-helper-worker"
    || typeof replacement.workerSha256 !== "string"
    || !HASH.test(replacement.workerSha256)
    || stableJson(replacement.commands)
      !== stableJson(["snapshot", "inspect", "children", "host-rename"])
    || stableJson(replacement.inheritedDescriptors)
      !== stableJson(["source", "parent"])
    || stableJson(replacement.callerCapabilities) !== stableJson([])
    || replacement.clientFile !== executionClientFile(operations, "btrfs")
  ) {
    throw new Error("Privileged physical replacement changed authority");
  }
  const view = record(
    operations.find(entry =>
      record(entry, "physical API operation").operation
        === "manage-idmapped-view"),
    "physical view API operation",
  );
  if (
    view.protocol !== "view-v1-reviewed-argv"
    || view.clientFile !== "workflow-idmap-mount"
    || typeof view.clientSha256 !== "string"
    || !HASH.test(view.clientSha256)
    || view.workerFile !== "workflow-idmap-mount-worker"
    || typeof view.workerSha256 !== "string"
    || !HASH.test(view.workerSha256)
    || stableJson(view.commands) !== stableJson([
      "create",
      "create-prefix",
      "inspect",
      "inspect-prefix",
      "graft-prefix",
      "inspect-graft",
      "detach",
      "retire-private-root",
    ])
    || stableJson(view.callerCapabilities) !== stableJson([])
  ) {
    throw new Error("Privileged physical view operation changed authority");
  }
  const send = record(
    operations.find(entry =>
      record(entry, "physical API operation").operation
        === "collect-btrfs-send"),
    "physical send API operation",
  );
  if (
    send.protocol !== "send-v1-exact-source-target-output-fds"
    || send.clientFile !== "workflow-btrfs-send-broker"
    || typeof send.clientSha256 !== "string"
    || !HASH.test(send.clientSha256)
    || send.workerFile !== "workflow-btrfs-send-broker-worker"
    || typeof send.workerSha256 !== "string"
    || !HASH.test(send.workerSha256)
    || stableJson(send.inheritedDescriptors)
      !== stableJson(["source", "target", "output"])
    || stableJson(send.callerCapabilities) !== stableJson([])
  ) {
    throw new Error("Privileged physical send operation changed authority");
  }
  const execution = record(
    operations.find(entry =>
      record(entry, "physical API operation").operation
        === "execute-reviewed-physical-worker"),
    "physical execution API operation",
  );
  if (
    execution.protocol !== "exec-v1-fixed-worker-and-inherited-fds"
    || typeof execution.clientSourceSha256 !== "string"
    || !HASH.test(execution.clientSourceSha256)
    || !Array.isArray(execution.clients)
    || stableJson(
      execution.clients.map(entry => {
        const client = record(entry, "physical execution client");
        return {
          role: client.role,
          file: client.file,
          workerFile: client.workerFile,
        };
      }),
    ) !== stableJson([
      {
        role: "btrfs",
        file: "workflow-btrfs-helper-client",
        workerFile: "workflow-btrfs-helper-worker",
      },
      {
        role: "systemd",
        file: "workflow-systemd-client",
        workerFile: "workflow-systemd-manager-worker",
      },
      {
        role: "inventory",
        file: "workflow-proposal-inventory-runner",
        workerFile: "workflow-proposal-inventory-runner-worker",
      },
      {
        role: "publisher",
        file: "workflow-proposal-publisher-runner",
        workerFile: "workflow-proposal-publisher-runner-worker",
      },
    ])
    || execution.clients.some(entry => {
      const client = record(entry, "physical execution client");
      return typeof client.sha256 !== "string"
        || !HASH.test(client.sha256)
        || typeof client.workerSha256 !== "string"
        || !HASH.test(client.workerSha256);
    })
    || stableJson(execution.callerCapabilities) !== stableJson([])
  ) {
    throw new Error("Privileged physical execution changed authority");
  }
  return {
    client: path.join(
      releaseRoot,
      "native",
      operation.clientFile,
    ),
    clientHash: operation.clientSha256,
    quotaClient: path.join(
      releaseRoot,
      "native",
      quota.clientFile,
    ),
    quotaClientHash: quota.clientSha256,
  };
}

function executionClientFile(
  operations: unknown[],
  role: string,
): unknown {
  const execution = record(
    operations.find(entry =>
      record(entry, "physical API operation").operation
        === "execute-reviewed-physical-worker"),
    "physical execution API operation",
  );
  if (!Array.isArray(execution.clients)) return undefined;
  const client = execution.clients.find(entry =>
    record(entry, "physical execution client").role === role);
  return client
    ? record(client, "physical execution client").file
    : undefined;
}

async function assertReviewedBinary(
  target: string,
  expectedHash: string,
  requireRootOwnership: boolean,
): Promise<void> {
  const handle = await fs.promises.open(
    target,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  try {
    const status = await handle.stat();
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || (
        requireRootOwnership
        && (status.uid !== 0 || status.gid !== 0)
      )
      || status.nlink !== 1
      || (status.mode & 0o022) !== 0
      || sha256(await handle.readFile()) !== expectedHash
    ) {
      throw new Error(`Privileged physical client changed: ${target}`);
    }
  } finally {
    await handle.close();
  }
}

function record(
  input: unknown,
  label: string,
): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError(`${label} is invalid`);
  }
  return input as Record<string, unknown>;
}

function appendOutput(
  current: Buffer<ArrayBuffer>,
  chunk: unknown,
): Buffer<ArrayBuffer> {
  return Buffer.concat([
    current,
    Buffer.from(chunk as Uint8Array).subarray(
      0,
      Math.max(0, MAXIMUM_OUTPUT_BYTES - current.length),
    ),
  ]);
}
