import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  normalizeProposalCollectorReceipt,
  type ProposalCollectorReceipt,
} from "../proposals/inventory-collection.js";
import {
  validateBtrfsNoDataSendRequest,
  type BtrfsNoDataSendRequest,
} from "../proposals/btrfs-send-request.js";
import {
  validateProposalInventoryBuilderReceipt,
} from "../proposals/inventory-builder.js";
import type {
  ReviewedProposalInventoryBinary,
} from "./proposal-inventory-native.js";

const MAXIMUM_OUTPUT_BYTES = 64 * 1024;
const UID = 1_000;
const GID = 1_000;

export interface ProposalInventoryParserAbsenceReceipt {
  format: "pi-workflow-proposal-parser-process-absence";
  formatVersion: 1;
  transitionId: string;
  unit: string;
  manifestPath: string;
  parserAbsent: true;
  helperAbsent: true;
  launcherAbsent: true;
  temporaryPrivilegeAbsent: true;
  unitCollected: true;
  checkedAt: string;
  productionAdmission: false;
  receiptHash: string;
}

export interface ProposalInventoryParserCompletion {
  format: "pi-workflow-proposal-inventory-parser-complete";
  formatVersion: 1;
  transitionId: string;
  inventoryHash: string;
  protectedSetHash: string;
  comparisonReceiptHash: string;
  builderReceiptHash: string;
  builderReceiptPath: string;
  productionAdmission: false;
}

/**
 * Launches the parser through the system manager's reviewed root boundary.
 * The fixed setpriv bootstrap clears groups and all five capability masks
 * before the unprivileged parser starts.
 */
export class WorkflowProposalInventoryParserClient {
  constructor(readonly binaries: {
    node: ReviewedProposalInventoryBinary;
    entry: ReviewedProposalInventoryBinary;
    stateReader: ReviewedProposalInventoryBinary;
    setpriv: ReviewedProposalInventoryBinary;
    systemdRunPath?: string;
    systemctlPath?: string;
  }) {}

  async run(input: {
    request: BtrfsNoDataSendRequest;
    collectorReceipt: ProposalCollectorReceipt;
    sourcePath: string;
    proposalPath: string;
    streamPath: string;
    evidenceDirectory: string;
    manifestPath: string;
    absenceReceiptPath: string;
    completedAt: string;
    signal?: AbortSignal;
  }): Promise<{
    completion: ProposalInventoryParserCompletion;
    absence: ProposalInventoryParserAbsenceReceipt;
  }> {
    if ((process.geteuid?.() ?? -1) !== 0) {
      throw new Error(
        "Proposal parser launcher requires the reviewed root boundary",
      );
    }
    input.signal?.throwIfAborted();
    const request = validateBtrfsNoDataSendRequest(input.request);
    const collectorReceipt = normalizeProposalCollectorReceipt(
      input.collectorReceipt,
      request,
    );
    const [node, entry, stateReader, setpriv] = await Promise.all([
      assertReviewed(this.binaries.node),
      assertReviewed(this.binaries.entry),
      assertReviewed(this.binaries.stateReader),
      assertReviewed(this.binaries.setpriv),
    ]);
    const evidenceDirectory = safeAbsolute(
      input.evidenceDirectory,
      "evidence directory",
    );
    const manifestPath = safeAbsolute(input.manifestPath, "parser manifest");
    const absenceReceiptPath = safeAbsolute(
      input.absenceReceiptPath,
      "parser absence receipt",
    );
    if (
      path.dirname(manifestPath) !== evidenceDirectory
      || path.dirname(absenceReceiptPath) !== evidenceDirectory
    ) {
      throw new TypeError("Proposal parser evidence paths changed directory");
    }
    const unit = `pi-workflow-inventory-parser-${
      request.transitionId.slice("transition_".length)
    }.service`;
    const manifest = {
      format: "pi-workflow-proposal-inventory-parser-manifest",
      formatVersion: 1,
      request,
      collectorReceipt,
      stateReader,
      sourcePath: safeAbsolute(input.sourcePath, "source object"),
      proposalPath: safeAbsolute(input.proposalPath, "proposal object"),
      streamPath: safeAbsolute(input.streamPath, "send stream"),
      evidenceDirectory,
      completedAt: exactTime(input.completedAt),
      productionAdmission: false,
    };
    await writePrivateJson(manifestPath, manifest);
    const systemdRun = path.resolve(
      this.binaries.systemdRunPath ?? "/usr/bin/systemd-run",
    );
    const properties = [
      "Type=exec",
      "ExitType=cgroup",
      "CollectMode=inactive-or-failed",
      "Delegate=no",
      "KillMode=control-group",
      "TimeoutStopSec=5s",
      "RuntimeMaxSec=10min",
      "MemoryMax=1G",
      "MemorySwapMax=0",
      "MemoryZSwapMax=0",
      "TasksMax=16",
      "UMask=0077",
      "NoNewPrivileges=yes",
      "CapabilityBoundingSet=CAP_SETGID CAP_SETPCAP CAP_SETUID",
      "AmbientCapabilities=",
      "PrivateNetwork=yes",
      "PrivateIPC=yes",
      "PrivateDevices=yes",
      "PrivateTmp=yes",
      "ProtectSystem=strict",
      "ProtectHome=read-only",
      "ProtectControlGroups=yes",
      "ProtectKernelTunables=yes",
      "ProtectKernelModules=yes",
      "ProtectKernelLogs=yes",
      "ProtectClock=yes",
      "ProtectHostname=yes",
      "ProtectProc=invisible",
      "ProcSubset=pid",
      "RestrictNamespaces=yes",
      "RestrictRealtime=yes",
      "LockPersonality=yes",
      "MemoryDenyWriteExecute=yes",
      "KeyringMode=private",
      `ReadWritePaths=${evidenceDirectory}`,
    ];
    const child = spawn(systemdRun, [
      "--quiet",
      "--wait",
      "--pipe",
      "--collect",
      "--service-type=exec",
      "--expand-environment=no",
      `--unit=${unit}`,
      ...properties.map(value => `--property=${value}`),
      "--",
      setpriv.path,
      "--reuid=1000",
      "--regid=1000",
      "--clear-groups",
      "--inh-caps=-all",
      "--ambient-caps=-all",
      "--bounding-set=-all",
      "--no-new-privs",
      "--reset-env",
      node.path,
      "--jitless",
      "--no-expose-wasm",
      entry.path,
      manifestPath,
    ], {
      cwd: "/",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: "/usr/bin",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
      },
    });
    const [exit, stdout, stderr] = await Promise.all([
      waitForExit(child),
      collectBounded(child.stdout, child),
      collectBounded(child.stderr, child),
    ]);
    if (exit !== 0 || stderr.length !== 0) {
      throw new Error(
        stderr.toString("utf8").trim()
        || `Proposal parser service exited ${exit ?? "without status"}`,
      );
    }
    const completion = parseCompletion(stdout, request, evidenceDirectory);
    const builderReceipt = validateProposalInventoryBuilderReceipt(
      await readPrivateJson(completion.builderReceiptPath),
      { request, collectorReceipt },
    );
    if (
      builderReceipt.receiptHash !== completion.builderReceiptHash
      || builderReceipt.inventoryHash !== completion.inventoryHash
      || builderReceipt.protectedSetHash !== completion.protectedSetHash
      || builderReceipt.comparisonReceiptHash
        !== completion.comparisonReceiptHash
    ) {
      throw new Error("Proposal parser completion changed durable evidence");
    }
    const systemctl = path.resolve(
      this.binaries.systemctlPath ?? "/usr/bin/systemctl",
    );
    const collected = await waitUnitCollected(systemctl, unit);
    const processAbsent = await exactManifestProcessAbsent(manifestPath);
    if (!collected || !processAbsent) {
      throw new Error("Proposal parser process authority remains");
    }
    const absenceBody = {
      format: "pi-workflow-proposal-parser-process-absence" as const,
      formatVersion: 1 as const,
      transitionId: request.transitionId,
      unit,
      manifestPath,
      parserAbsent: true as const,
      helperAbsent: true as const,
      launcherAbsent: true as const,
      temporaryPrivilegeAbsent: true as const,
      unitCollected: true as const,
      checkedAt: exactTime(input.completedAt),
      productionAdmission: false as const,
    };
    const absence: ProposalInventoryParserAbsenceReceipt = {
      ...absenceBody,
      receiptHash: stableHash(absenceBody),
    };
    await writePrivateJson(absenceReceiptPath, absence);
    const directory = await fs.promises.open(
      evidenceDirectory,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    input.signal?.throwIfAborted();
    return { completion, absence };
  }
}

async function assertReviewed(
  input: ReviewedProposalInventoryBinary,
): Promise<ReviewedProposalInventoryBinary> {
  const target = safeAbsolute(input.path, "reviewed parser executable");
  if (!/^sha256:[a-f0-9]{64}$/u.test(input.sha256)) {
    throw new TypeError("Reviewed parser executable hash is invalid");
  }
  const handle = await fs.promises.open(
    target,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  try {
    const status = await handle.stat();
    if (
      !status.isFile()
      || status.nlink !== 1
      || status.uid !== 0
      || status.gid !== 0
      || (status.mode & 0o022) !== 0
      || sha256(await handle.readFile()) !== input.sha256
    ) {
      throw new Error("Reviewed proposal parser executable changed");
    }
  } finally {
    await handle.close();
  }
  return { path: target, sha256: input.sha256 };
}

function parseCompletion(
  bytes: Buffer,
  request: BtrfsNoDataSendRequest,
  evidenceDirectory: string,
): ProposalInventoryParserCompletion {
  if (
    bytes.length < 2
    || bytes[bytes.length - 1] !== 0x0a
    || bytes.subarray(0, -1).includes(0x0a)
  ) {
    throw new Error("Proposal parser completion encoding is invalid");
  }
  const value = JSON.parse(
    bytes.subarray(0, -1).toString("utf8"),
  ) as Record<string, unknown>;
  const keys = [
    "builderReceiptHash",
    "builderReceiptPath",
    "comparisonReceiptHash",
    "format",
    "formatVersion",
    "inventoryHash",
    "productionAdmission",
    "protectedSetHash",
    "transitionId",
  ];
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-proposal-inventory-parser-complete"
    || value.formatVersion !== 1
    || value.transitionId !== request.transitionId
    || !["inventoryHash", "protectedSetHash", "comparisonReceiptHash",
      "builderReceiptHash"].every(name =>
      /^sha256:[a-f0-9]{64}$/u.test(String(value[name])))
    || typeof value.builderReceiptPath !== "string"
    || path.dirname(value.builderReceiptPath) !== evidenceDirectory
    || value.productionAdmission !== false
  ) {
    throw new Error("Proposal parser completion is invalid");
  }
  return structuredClone(value) as unknown as ProposalInventoryParserCompletion;
}

async function waitUnitCollected(
  systemctl: string,
  unit: string,
): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const child = spawn(systemctl, [
      "show",
      unit,
      "--property=LoadState",
      "--value",
      "--no-pager",
    ], {
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        PATH: "/usr/bin",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
      },
    });
    const [code, output] = await Promise.all([
      waitForExit(child),
      collectBounded(child.stdout, child),
    ]);
    if (code !== 0 || output.toString("utf8").trim() === "not-found") {
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}

async function exactManifestProcessAbsent(manifest: string): Promise<boolean> {
  for (let scan = 0; scan < 2; scan++) {
    const entries = await fs.promises.readdir("/proc", {
      withFileTypes: true,
    });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[1-9][0-9]*$/u.test(entry.name)) continue;
      try {
        const command = await fs.promises.readFile(
          `/proc/${entry.name}/cmdline`,
        );
        if (command.includes(Buffer.from(manifest))) return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return true;
}

async function collectBounded(
  stream: NodeJS.ReadableStream,
  child: ReturnType<typeof spawn>,
): Promise<Buffer> {
  let result = Buffer.alloc(0);
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    if (result.length + bytes.length > MAXIMUM_OUTPUT_BYTES) {
      child.kill("SIGKILL");
      throw new Error("Proposal parser output exceeded its bound");
    }
    result = Buffer.concat([result, bytes]);
  }
  return result;
}

function waitForExit(
  child: ReturnType<typeof spawn>,
): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
}

async function writePrivateJson(target: string, value: unknown): Promise<void> {
  const handle = await fs.promises.open(
    target,
    fs.constants.O_WRONLY
      | fs.constants.O_CREAT
      | fs.constants.O_EXCL
      | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.chown(UID, GID);
    await handle.chmod(0o600);
    await handle.writeFile(`${stableJson(value)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  const status = await fs.promises.lstat(target);
  if (
    status.uid !== UID
    || status.gid !== GID
    || (status.mode & 0o777) !== 0o600
  ) {
    throw new Error("Proposal parser evidence ownership is invalid");
  }
}

async function readPrivateJson(target: string): Promise<unknown> {
  const status = await fs.promises.lstat(target, { bigint: true });
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1n
    || status.uid !== BigInt(UID)
    || status.gid !== BigInt(GID)
    || (status.mode & 0o777n) !== 0o600n
    || status.size < 2n
    || status.size > 16n * 1024n * 1024n
  ) {
    throw new Error("Proposal parser durable receipt is unsafe");
  }
  return JSON.parse(await fs.promises.readFile(target, "utf8"));
}

function exactTime(value: string): string {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError("Invalid proposal parser time");
  }
  return value;
}

function safeAbsolute(value: string, label: string): string {
  if (
    typeof value !== "string"
    || value !== path.resolve(value)
    || value.includes("\0")
    || value.includes("\\")
    || value.includes("//")
    || value.split("/").some(component =>
      component === "." || component === "..")
  ) {
    throw new TypeError(`Invalid proposal ${label} path`);
  }
  return value;
}
