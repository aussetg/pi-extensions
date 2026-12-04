import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { sha256 } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  isWorkflowQuotaUnavailable,
  normalizeStorageError,
  WORKFLOW_STORAGE_POLICY,
  WORKFLOW_STORAGE_POLICY_HASH,
  workflowRunQgroupId,
} from "../workspaces/storage-policy.js";

const PHYSICAL_SOCKET = "/run/pi-workflows/physical.sock";
const HASH = /^sha256:[a-f0-9]{64}$/u;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const UNSIGNED = /^(?:0|[1-9][0-9]*)$/u;
const MAXIMUM_OUTPUT_BYTES = 64 * 1024;

interface WorkflowPrivilegedPhysicalApi {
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
      api.quotaClient,
      api.quotaClientHash,
      options.requireRootOwnership ?? true,
    );
    return new WorkflowPrivilegedPhysicalClient(releaseRoot, api.quotaClient);
  }

  async ensureRunQuota(input: {
    root: string | fs.promises.FileHandle;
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

  async inspectRunQuotaMember(input: {
    root: string | fs.promises.FileHandle;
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

  private async quota(input: {
    operation: "ensure" | "inspect-member";
    root: string | fs.promises.FileHandle;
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
    const root = typeof input.root === "string" ? await fs.promises.open(
      input.root,
      fs.constants.O_RDONLY
        | fs.constants.O_DIRECTORY
        | fs.constants.O_NOFOLLOW,
    ) : input.root;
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
      if (typeof input.root === "string") await root.close();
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
      !== "broker,format,formatVersion,operations,productionAdmission,socket"
    || value.format !== "pi-workflow-privileged-physical-api"
    || value.formatVersion !== 2
    || value.productionAdmission !== false
    || socket.path !== PHYSICAL_SOCKET
    || socket.type !== "SOCK_SEQPACKET"
    || socket.maximumRequestBytes !== 64 * 1024
    || stableJson(socket.peers) !== stableJson([{ uid: 0, gid: 0 }])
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
    || stableJson(operations.map(entry => record(entry, "physical API operation").operation))
      !== stableJson(["manage-run-quota", "execute-reviewed-btrfs-worker"])
  ) {
    throw new Error("Privileged physical API changed authority");
  }
  const quota = record(operations[0], "physical quota API operation");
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
      !== stableJson(["ensure", "inspect", "inspect-member", "remove"])
    || stableJson(quota.inheritedDescriptors) !== stableJson(["root"])
    || stableJson(quota.callerCapabilities) !== stableJson([])
  ) {
    throw new Error("Privileged physical quota operation changed authority");
  }
  const btrfs = record(operations[1], "physical Btrfs worker API operation");
  if (
    btrfs.protocol !== "exec-v1-fixed-btrfs-worker-and-inherited-fds"
    || btrfs.clientFile !== "workflow-btrfs-helper-client"
    || typeof btrfs.clientSha256 !== "string"
    || !HASH.test(btrfs.clientSha256)
    || btrfs.workerFile !== "workflow-btrfs-helper-worker"
    || typeof btrfs.workerSha256 !== "string"
    || !HASH.test(btrfs.workerSha256)
    || stableJson(btrfs.callerCapabilities) !== stableJson([])
  ) {
    throw new Error("Privileged physical Btrfs worker changed authority");
  }
  return {
    quotaClient: path.join(releaseRoot, "native", quota.clientFile),
    quotaClientHash: quota.clientSha256,
  };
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
